/*
 * Auto Body Fix (AutoBodySanDiego.com) — analytics + event tracking
 *
 * Page views: tracked automatically by Vercel Analytics (loaded via
 * /_vercel/insights/script.js in each page's <head>). Nothing here changes that.
 *
 * Custom events (full definitions: docs/analytics-event-register.md):
 *   call_clicked            — click on a tel: link (a contact ATTEMPT, not a completed call)
 *   text_clicked            — click on an sms: link (a contact ATTEMPT, not a sent text)
 *   quote_form_started      — first interaction with the estimate form, once per page load
 *   damage_type_selected    — a damage-type radio changes; includes the selected category
 *   photo_upload_clicked    — first engagement with the photo picker, once per page load
 *                             (engagement only; uploads are counted on quote_form_submitted)
 *   quote_submit_attempted  — fired by assets/quote-form.js when a valid submission starts
 *   quote_form_submitted    — fired by assets/quote-form.js ONLY after the lead row is saved
 *   contact_submit_attempted — fired by assets/contact-form.js when a contact message starts (R1.2)
 *   contact_form_submitted  — fired by assets/contact-form.js ONLY after the message is saved (R1.2)
 *   thank_you_page_viewed   — once per thank-you page load; `confirmed` says whether the
 *                             visit followed a confirmed save in this browser session;
 *                             `inquiry_type` (estimate | contact) is set only when confirmed
 *
 * Package 03 change (2026-12): the old generic binding attached click handlers to ANY
 * element with data-track — including <body>, containers and the submit button — which
 * duplicated events. Generic click tracking is now limited to <a>/<button>; every other
 * event has exactly one dedicated handler below.
 *
 * Privacy: never send names, phone numbers, emails, free-text descriptions or photos.
 *
 * Local dev (localhost / 127.0.0.1): events log to the console instead of Vercel.
 */
(function () {
  function track(name, props) {
    if (typeof window.va === 'function') {
      window.va('track', name, props || {});
    } else if (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    ) {
      // eslint-disable-next-line no-console
      console.log('[track]', name, props || {});
    }
  }
  // Shared with assets/quote-form.js so every custom event goes through one path.
  window.abfTrack = track;

  // 1) Links and buttons that carry data-track (call/text CTAs) — one event per click.
  document.querySelectorAll('a[data-track], button[data-track]').forEach(function (el) {
    el.addEventListener('click', function () {
      track(el.dataset.track);
    });
  });

  // 2) Estimate form: started (once), damage type (per change), photo engagement (once).
  var form = document.querySelector('form[data-estimate-form]');
  if (form) {
    var started = false;
    form.addEventListener('focusin', function () {
      if (!started) {
        started = true;
        track('quote_form_started');
      }
    });

    form.querySelectorAll('.damage-card-radio input[type="radio"]').forEach(function (input) {
      input.addEventListener('change', function () {
        track('damage_type_selected', { damage_type: input.value });
      });
    });

    var photoEngaged = false;
    form.querySelectorAll('.photo-upload input[type="file"]').forEach(function (input) {
      function engage() {
        if (!photoEngaged) {
          photoEngaged = true;
          track('photo_upload_clicked');
        }
      }
      input.addEventListener('click', engage);
      input.addEventListener('focus', engage);
    });
  }

  // 3) Thank-you page: exactly one event per page load. The page's inline script sets
  //    data-confirmed="true" only when a confirmed save happened in this browser session.
  var body = document.body;
  if (body && body.dataset.pageEvent === 'thank_you_page_viewed' && !window.__abfThankYouTracked) {
    window.__abfThankYouTracked = true;
    track('thank_you_page_viewed', {
      confirmed: body.dataset.confirmed === 'true',
      photos_incomplete: body.dataset.photosIncomplete === 'true',
      inquiry_type: body.dataset.inquiryType || null,
    });
  }
})();
