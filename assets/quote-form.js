/*
 * Auto Body Fix (AutoBodySanDiego.com) — estimate form handler
 *
 * Intercepts the estimate form submit, uploads any photos to Supabase Storage
 * (lead-photos bucket), inserts the lead row, and redirects to /thank-you.
 * Analytics contract: docs/analytics-event-register.md.
 *
 * Lead row schema lives in public.leads. RLS allows anon INSERTs but
 * restricts SELECT/UPDATE to the admin email allowlist.
 *
 * Failure handling:
 *   - If Supabase JS hasn't loaded, nothing is sent and the customer is told to
 *     call or text (R1.2 removed the never-activated FormSubmit fallback, which
 *     silently lost requests).
 *   - If photo upload fails, the lead row still gets inserted minus those
 *     photos — the user is not blocked from submitting.
 *   - A filled-in spam trap field (company_website) is silently dropped.
 *
 * The owner email notification is sent server-side by the database (R1.2,
 * supabase/migrations/20261206000000_r1_2_inquiry_notifications.sql), never from
 * the browser. inquiry_type is deliberately not sent: the column default
 * ('estimate') applies.
 */
(function () {
  // Map free-text radio values from the form to lead-table enum values.
  var DAMAGE_MAP = {
    'Bumper damage': 'bumper',
    'Paint damage': 'paint',
    'Collision damage': 'collision',
    'Accident / insurance help': 'insurance',
    'Not sure': 'not_sure',
  };
  var PAY_MAP = {
    'Customer-pay': 'customer_pay',
    'Insurance claim': 'insurance',
    'Not sure yet': 'not_sure',
  };
  var DRIVABLE_MAP = {
    'Yes': 'yes',
    'No': 'no',
    'Not sure': 'not_sure',
  };
  var CONTACT_MAP = {
    'Text': 'text',
    'Call': 'call',
    'Email': 'email',
  };

  function pickValue(form, name) {
    var el = form.elements[name];
    if (!el) return null;
    if (el.value !== undefined && el.tagName) return el.value || null;
    // RadioNodeList
    for (var i = 0; i < el.length; i++) {
      if (el[i].checked) return el[i].value || null;
    }
    return null;
  }

  function mapped(raw, map) {
    if (!raw) return null;
    return map[raw] || null;
  }

  function setStatus(form, message, isError) {
    var note = form.querySelector('.quote-form-status') ||
      (function () {
        var p = document.createElement('p');
        p.className = 'form-note quote-form-status';
        p.style.marginTop = '0.75rem';
        var submit = form.querySelector('button[type="submit"]');
        if (submit && submit.parentNode === form) form.appendChild(p);
        return p;
      })();
    note.textContent = message;
    note.style.color = isError ? 'var(--danger-bright)' : 'var(--muted)';
  }

  // Analytics goes through the shared helper in assets/analytics.js (logs locally,
  // sends to Vercel in production). Never pass personal data here.
  function trackEvent(name, props) {
    if (typeof window.abfTrack === 'function') window.abfTrack(name, props);
    else if (typeof window.va === 'function') window.va('track', name, props || {});
  }

  // Short-lived, session-only marker read by /thank-you to decide whether to show the
  // "received" confirmation. Value: JSON {"at": <ms timestamp>, "photosFailed": <count>}.
  // No lead ID, photo path or personal data. It is a customer-experience hint, not proof
  // that a lead exists (the leads table is).
  var CONFIRM_KEY = 'abf_estimate_confirmed';

  function clearConfirmation() {
    try { sessionStorage.removeItem(CONFIRM_KEY); } catch (e) { /* storage blocked */ }
  }

  async function handleSubmit(event) {
    var form = event.target;

    // Ignore repeat submits (double-click, Enter key) while one is already in progress.
    if (form.dataset.submitting === 'true') {
      event.preventDefault();
      return;
    }

    // A new validated submission starts: drop any marker left by an earlier successful
    // request, so it cannot vouch for this one if it fails or goes through the fallback.
    clearConfirmation();

    event.preventDefault();

    // Spam trap: people never see this field. Bots that fill it get no record and no email.
    if (pickValue(form, 'company_website')) {
      window.location.href = '/thank-you';
      return;
    }

    var sb = window.initSupabase && window.initSupabase();
    if (!sb) {
      // Supabase JS unavailable (blocked or offline): nothing can be saved, so say so.
      trackEvent('quote_submit_attempted', { path: 'unavailable' });
      setStatus(
        form,
        'We could not send your estimate request. Please try again, or call or text Auto Body Fix at (858) 239-9921.',
        true
      );
      return;
    }

    form.dataset.submitting = 'true';
    trackEvent('quote_submit_attempted', { path: 'supabase' });
    var submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.dataset.originalText = submitBtn.textContent;
      submitBtn.textContent = 'Sending…';
    }
    setStatus(form, 'Sending your estimate request…');

    try {
      // 1. Upload photos to storage (if any)
      var fileInput = form.querySelector('input[type="file"]');
      var files = (fileInput && fileInput.files) ? Array.from(fileInput.files) : [];
      var photoPaths = [];
      if (files.length) {
        var leadFolder = 'lead-' + crypto.randomUUID();
        for (var i = 0; i < files.length; i++) {
          var file = files[i];
          var safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
          var path = leadFolder + '/' + Date.now() + '-' + i + '-' + safeName;
          var up = await sb.storage
            .from(window.SUPABASE_CONFIG.photosBucket)
            .upload(path, file, { upsert: false, contentType: file.type });
          if (up.error) {
            console.warn('Photo upload failed:', up.error.message);
          } else {
            photoPaths.push(path);
          }
        }
      }

      // 2. Build the lead row
      var row = {
        name: pickValue(form, 'name'),
        phone: pickValue(form, 'phone'),
        email: pickValue(form, 'email'),
        preferred_contact: mapped(pickValue(form, 'preferred_contact'), CONTACT_MAP) || 'text',
        vehicle_year: pickValue(form, 'vehicle_year'),
        vehicle_make: pickValue(form, 'vehicle_make'),
        vehicle_model: pickValue(form, 'vehicle_model'),
        city: pickValue(form, 'city'),
        damage_type: mapped(pickValue(form, 'damage_type'), DAMAGE_MAP),
        pay_type: mapped(pickValue(form, 'pay_type'), PAY_MAP),
        drivable: mapped(pickValue(form, 'drivable'), DRIVABLE_MAP),
        what_happened: pickValue(form, 'what_happened'),
        photo_paths: photoPaths,
        source_url: window.location.pathname,
        user_agent: navigator.userAgent.slice(0, 256),
      };

      // 3. Insert the lead
      var ins = await sb.from('leads').insert(row);
      if (ins.error) throw ins.error;

      // 4. Saved. Record the confirmed outcome (categorical data only), mark the
      //    session for the thank-you page, then redirect.
      trackEvent('quote_form_submitted', {
        damage_type: row.damage_type,
        city: row.city,
        photos_attached: files.length,
        photos_uploaded: photoPaths.length,
      });
      try {
        sessionStorage.setItem(CONFIRM_KEY, JSON.stringify({
          at: Date.now(),
          photosFailed: files.length - photoPaths.length,
        }));
      } catch (e) { /* storage blocked: page stays neutral */ }
      window.location.href = '/thank-you';
    } catch (err) {
      console.error('Submission failed:', err);
      form.dataset.submitting = 'false';
      setStatus(
        form,
        'We could not send your estimate request. Please try again, or call or text Auto Body Fix at (858) 239-9921.',
        true
      );
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = submitBtn.dataset.originalText || 'Send My Estimate Request';
      }
    }
  }

  // Photo preview state — maintained per-form so users can review + remove
  // selected photos before submitting. The browser's HTMLInputElement.files
  // is read-only and indexed, so we mirror it into a DataTransfer object
  // that we can mutate (remove items by index), then write back to the
  // input. The handler reads from the same input at submit time.
  function setupPhotoPreview(form) {
    var input = form.querySelector('input[type="file"]');
    if (!input) return;
    var grid = form.querySelector('#photo-preview') || document.getElementById('photo-preview');
    var counter = form.querySelector('#photo-count') || document.getElementById('photo-count');
    if (!grid || !counter) return;

    function bytesToKB(n) { return (n / 1024).toFixed(0) + ' KB'; }

    function render() {
      grid.innerHTML = '';
      var files = Array.from(input.files || []);
      if (!files.length) {
        counter.textContent = '';
        return;
      }
      counter.textContent = files.length + ' photo' + (files.length === 1 ? '' : 's') + ' attached';
      files.forEach(function (file, i) {
        var tile = document.createElement('div');
        tile.className = 'photo-preview-tile';

        var img = document.createElement('img');
        img.alt = 'Damage photo ' + (i + 1);
        var reader = new FileReader();
        reader.onload = function (e) { img.src = e.target.result; };
        reader.readAsDataURL(file);

        var meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = bytesToKB(file.size);

        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'remove';
        remove.setAttribute('aria-label', 'Remove photo ' + (i + 1));
        remove.textContent = '×';
        remove.addEventListener('click', function () {
          var dt = new DataTransfer();
          Array.from(input.files).forEach(function (f, k) {
            if (k !== i) dt.items.add(f);
          });
          input.files = dt.files;
          render();
        });

        tile.appendChild(img);
        tile.appendChild(meta);
        tile.appendChild(remove);
        grid.appendChild(tile);
      });
    }

    input.addEventListener('change', render);
  }

  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('form.quote-form[data-estimate-form]').forEach(function (form) {
      form.addEventListener('submit', handleSubmit);
      setupPhotoPreview(form);
    });
  });
})();
