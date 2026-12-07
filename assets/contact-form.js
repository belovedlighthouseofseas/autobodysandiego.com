/*
 * Auto Body Fix (AutoBodySanDiego.com) — general contact form handler (R1.2)
 *
 * Saves the message to the same Supabase inquiry table as estimate requests
 * (public.leads) with inquiry_type = 'contact', so it appears in the admin
 * dashboard and triggers the server-side owner email. Replaces FormSubmit,
 * which was never activated and silently lost messages.
 *
 * No vehicle, city or damage data is sent for a general message.
 * The confirmation on /thank-you is shown only after the insert succeeded.
 * Analytics: docs/analytics-event-register.md (no personal data in events).
 */
(function () {
  var CONFIRM_KEY = 'abf_estimate_confirmed'; // shared marker read by /thank-you
  var ERROR_TEXT = 'We could not send your message. Please try again, or call or text Auto Body Fix at (858) 239-9921.';
  var TOPICS = ['General question', 'Repair question (no photos)', 'Insurance question', 'Other'];

  function val(form, name) {
    var el = form.elements[name];
    var v = el && typeof el.value === 'string' ? el.value.trim() : '';
    return v || null;
  }

  function track(name, props) {
    if (typeof window.abfTrack === 'function') window.abfTrack(name, props);
    else if (typeof window.va === 'function') window.va('track', name, props || {});
  }

  function setStatus(form, message, isError) {
    var note = form.querySelector('.quote-form-status');
    if (!note) {
      note = document.createElement('p');
      note.className = 'form-note quote-form-status';
      note.setAttribute('role', 'status');
      note.style.marginTop = '0.75rem';
      form.appendChild(note);
    }
    note.textContent = message;
    note.style.color = isError ? 'var(--danger-bright)' : 'var(--muted)';
  }

  async function handleSubmit(event) {
    var form = event.target;
    event.preventDefault();
    if (form.dataset.submitting === 'true') return;

    try { sessionStorage.removeItem(CONFIRM_KEY); } catch (e) { /* storage blocked */ }

    // Spam trap: invisible to people; bots that fill it get no record and no email.
    if (val(form, 'company_website')) {
      window.location.href = '/thank-you';
      return;
    }

    var sb = window.initSupabase && window.initSupabase();
    if (!sb) {
      track('contact_submit_attempted', { path: 'unavailable' });
      setStatus(form, ERROR_TEXT, true);
      return;
    }

    form.dataset.submitting = 'true';
    track('contact_submit_attempted', { path: 'supabase' });
    var btn = form.querySelector('button[type="submit"]');
    if (btn) {
      btn.disabled = true;
      btn.dataset.originalText = btn.textContent;
      btn.textContent = 'Sending…';
    }
    setStatus(form, 'Sending your message…');

    var topic = val(form, 'topic');
    var row = {
      inquiry_type: 'contact',
      name: val(form, 'name'),
      email: val(form, 'email'),
      phone: val(form, 'phone'),
      contact_topic: TOPICS.indexOf(topic) >= 0 ? topic : null,
      what_happened: val(form, 'message'),
      preferred_contact: 'email',
      photo_paths: [],
      source_url: window.location.pathname,
      user_agent: navigator.userAgent.slice(0, 256),
    };

    try {
      // Insert only (no read-back): anon has INSERT but not SELECT on leads.
      var ins = await sb.from('leads').insert(row);
      if (ins.error) throw ins.error;
      track('contact_form_submitted', { topic: row.contact_topic || 'none' });
      try {
        sessionStorage.setItem(CONFIRM_KEY, JSON.stringify({ at: Date.now(), photosFailed: 0, kind: 'contact' }));
      } catch (e) { /* storage blocked: thank-you page stays neutral */ }
      window.location.href = '/thank-you';
    } catch (err) {
      console.error('Contact message failed:', err && err.message ? err.message : err);
      form.dataset.submitting = 'false';
      setStatus(form, ERROR_TEXT, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = btn.dataset.originalText || 'Send Message';
      }
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('form[data-contact-form]').forEach(function (form) {
      form.addEventListener('submit', handleSubmit);
    });
  });
})();
