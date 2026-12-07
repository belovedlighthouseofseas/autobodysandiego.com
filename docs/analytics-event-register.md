# Analytics Event Register — AutoBodySanDiego.com (Auto Body Fix)

**Effective from:** Production Package 03 (first released in R1). **Owner of truth:** the `leads` table in Supabase.

## The one rule

> **A saved row in the `leads` table is the authoritative record of a received estimate request.**
> Every analytics event below is a signal about visitor behavior. None of them proves that a call was
> completed, a text was delivered, or an inquiry was received.

Funnel stages and where each is measured:

| Stage | Measured by | Authoritative? |
|---|---|---|
| Search impression / click | Google Search Console (post-release) | Yes, for search |
| Page view | Vercel Analytics automatic page views | Yes, for traffic |
| Contact attempt (call / text) | `call_clicked`, `text_clicked` | No — a tap on a link only |
| Estimate form engagement | `quote_form_started`, `damage_type_selected`, `photo_upload_clicked` | No |
| Submission attempt | `quote_submit_attempted`, `contact_submit_attempted` | No |
| **Inquiry received** | **`leads` row** (mirrored by `quote_form_submitted` / `contact_form_submitted`; `inquiry_type` tells estimates from general messages) | **Yes — the lead row** |
| Qualified lead / booked / completed repair | Not tracked on the website (admin dashboard / shop records) | — |

## Delivery

- `assets/analytics.js` defines `track(name, props)`, also exposed as `window.abfTrack`. It calls Vercel's `window.va('track', …)` from `/_vercel/insights/script.js`. On `localhost` / `127.0.0.1` it logs `[track] …` to the console instead.
- Vercel's **automatic page views** are separate from all custom events and unchanged.
- Custom events reach Vercel only where the Vercel project's plan supports custom events. That has not been verified from this codebase.
- **Privacy:** payloads must never contain names, phone numbers, emails, vehicle identification numbers, free-text descriptions or photos. Only categorical values and counts are sent (listed below).

## Event definitions

| Event | Source | Trigger and conditions | Frequency | Payload | Classification |
|---|---|---|---|---|---|
| `call_clicked` | `assets/analytics.js` (generic binding on `<a data-track>`) | Click on any `tel:+18582399921` link carrying `data-track="call_clicked"` (header phone, footer, contact page, quote page, thank-you, service/city pages) | Once per click | none | Attempt (link activation, not a call) |
| `text_clicked` | same | Click on any `sms:+18582399921` link carrying `data-track="text_clicked"` | Once per click | none | Attempt (link activation, not a sent text) |
| `quote_form_started` | `assets/analytics.js` | First `focusin` inside `form[data-estimate-form]` on `/get-a-quote` | **Once per page load** | none | Engagement |
| `damage_type_selected` | `assets/analytics.js` | `change` on a damage-type radio (`.damage-card-radio input`) | Once per actual change of selection | `damage_type`: the option label (e.g. `"Paint damage"`) | Engagement |
| `photo_upload_clicked` | `assets/analytics.js` | First click or focus on the photo file input | **Once per page load** | none | Engagement only — **not** an uploaded photo |
| `quote_submit_attempted` | `assets/quote-form.js` | A submit that passed browser validation and enters the submission process (repeat submits while one is in progress are ignored) | Once per real attempt | `path`: `"supabase"`, or `"unavailable"` when the Supabase library did not load and nothing could be sent (R1.2; `"formsubmit_fallback"` existed before R1.2) | Attempt |
| `quote_form_submitted` | `assets/quote-form.js` | **Only after** Supabase confirms the `leads` insert succeeded | Once per saved lead | `damage_type` (enum, e.g. `bumper`), `city` (dropdown value or null), `photos_attached` (count), `photos_uploaded` (count) | **Confirmed outcome** (mirrors a saved lead row) |
| `thank_you_page_viewed` | `assets/analytics.js` | Thank-you page initialization (`<body data-page-event="thank_you_page_viewed">`) | **Exactly once per page load** — clicks on the page never fire it | `confirmed`: `true` only if this browser session completed a confirmed save in the last 30 min; `photos_incomplete`: `true` if that save had photo uploads fail; `inquiry_type`: `"estimate"` / `"contact"` when confirmed, else null (R1.2) | Page signal — **not** proof of a received inquiry |
| `contact_submit_attempted` | `assets/contact-form.js` (R1.2) | A valid `/contact` submission starts (repeat submits ignored) | Once per real attempt | `path`: `"supabase"` or `"unavailable"` | Attempt |
| `contact_form_submitted` | `assets/contact-form.js` (R1.2) | **Only after** Supabase confirms the `leads` insert (`inquiry_type = 'contact'`) | Once per saved message | `topic`: one of the four dropdown labels, or `"none"` | **Confirmed outcome** |
| `call_or_text_clicked` | — | **Retired in Package 02** (its only button became separate call and text buttons) | — | — | — |

### Photo upload: engagement vs. success

`photo_upload_clicked` means the visitor opened the photo picker. Actual uploads appear only inside `quote_form_submitted` as `photos_attached` and `photos_uploaded`. If those differ, some uploads failed, but the lead was still saved without them, as designed.

### Thank-you confirmation indicator

- **When it's set:** `assets/quote-form.js` writes `sessionStorage["abf_estimate_confirmed"] = {"at": <timestamp>, "photosFailed": <count>}` only after a confirmed lead insert, just before redirecting to `/thank-you`.
- **When it's cleared (R1):** at the start of every new validated submission, on both the Supabase and fallback paths. An earlier success can't vouch for a later failed or fallback submission.
- **What the page shows:**
  - Indicator present and less than 30 minutes old: "Your repair inquiry has been received…", and `confirmed: true`.
  - Same, but `photosFailed > 0`: "Your repair request has been received, but some photos could not be uploaded. You can text the remaining photos to (858) 239-9921." (with a text link), and `photos_incomplete: true`.
  - Otherwise (direct visit, expired indicator, FormSubmit fallback, or storage blocked): a neutral message offering an estimate request or a call/text, and `confirmed: false`.
- **Expiry:** the indicator is not consumed on display, so a reload within 30 minutes keeps the confirmation. Expired values are removed. It is session-scoped, so it dies with the tab.
- **Limits:** it holds no lead ID or personal data. It is a display hint, **not** an authentication or proof mechanism.

## Submission paths

| Path | When | Required fields (browser-enforced) | Success behavior | Failure behavior |
|---|---|---|---|---|
| Supabase (primary) | `supabase-js` loaded from the CDN | name, phone, vehicle year/make/model, damage type | Photos are uploaded to `lead-photos` (failures are skipped). The lead row is inserted, then `quote_form_submitted`, the indicator is set, and the page redirects to `/thank-you` (confirmed message) | Error message with **(858) 239-9921**; button re-enabled; no success event; no indicator |
| FormSubmit fallback | `supabase-js` failed to load | same | The browser posts multipart (photos attached as files) to FormSubmit, whose `_next` points at `/thank-you`. The page shows the **neutral** message, because delivery can't be confirmed | FormSubmit's own pages. Delivery depends on the FormSubmit recipient being activated, which has not been verified |
| Contact page form | `/contact` | name, email, message | Posts to FormSubmit. No `_next`, so FormSubmit's default confirmation page shows. No custom events | FormSubmit's own pages |

## Change history and historical comparability

| Date | Change | Effect on historical comparison |
|---|---|---|
| Package 02 | `call_clicked` / `text_clicked` buttons now really dial/text (before: they opened `/contact`). `call_or_text_clicked` retired. Header and footer phone links added on every page | Call/text counts **rise structurally** (more links, real actions). Don't compare before and after directly |
| Package 03 | `thank_you_page_viewed` no longer fires on every click (before: 1 + clicks per visit). Adds `confirmed` | Historical thank-you counts are **inflated**; re-baseline from R1 |
| Package 03 | `quote_form_submitted` no longer fires on submit-button clicks, including invalid ones (before: fired on click **and** on success, so up to 2 per lead, plus false positives) | Historical submitted counts are **inflated**; use `leads` rows for history |
| Package 03 | New `quote_submit_attempted` | No history before R1 |
| Package 03 | `quote_form_started` no longer re-fires on each submit; `damage_type_selected` no longer fires 2 extra valueless events per click; `photo_upload_clicked` no longer fires per click | All three were **inflated** before R1 |
| R1 hardening | Confirmation indicator cleared when a new submission starts; partial photo-upload failures disclosed on the thank-you page; `photos_incomplete` added to `thank_you_page_viewed` | None (new properties) |
| R1.2 | Contact form moved from FormSubmit to the `leads` table (`inquiry_type='contact'`); new `contact_submit_attempted` / `contact_form_submitted`; estimate form `formsubmit_fallback` path replaced by `unavailable` (nothing sent, customer told to call/text) | No contact-message history before R1.2 (FormSubmit never delivered) |
| Package 03 | Repeat submits while one is in flight are ignored (before: 5 rapid submits → 5 lead rows in testing) | Historical `leads` may contain **duplicate rows** from double submits; de-duplicate by phone + timestamp when reviewing old data |

Historical analytics data was not altered.

## Verification (Package 03, mocked — no production traffic)

Recorded in the Package 03 review folder (`events-before.json` / `events-after.json`). Summary:

| Scenario | Before | After |
|---|---|---|
| Thank-you: direct visit + 6 clicks | 7 × `thank_you_page_viewed`, "received" message | 1 × (`confirmed:false`), neutral message |
| Empty form, submit clicked | false `quote_form_submitted` | `quote_form_started` only |
| One damage-type click | 3 events (2 without value) | 1 event with value |
| Two photo-zone clicks | 3 events | 1 event |
| One successful (mocked) save | 2 × submitted, 2 × started | started → attempted → 1 × submitted → thank-you `confirmed:true` |
| 5 rapid submits during a slow save | 5 insert requests | 1 insert request |
| Insert error / network failure | generic error, no number | error with (858) 239-9921; button re-enabled; no success event |
| Call / text links on quote page | 6 / 3 events for 6 / 3 links | unchanged (correct) |

## Known limits and future backend hardening (not in R1)

- **Duplicate protection is browser-level only.** The `data-submitting` guard stops repeat submits from the same page while one is in flight. It doesn't stop duplicates from separate tabs or sessions, network retries, or direct API calls. A database-level idempotency key or uniqueness rule would be the future fix.
- **Possible orphaned photos.** Photos upload to `lead-photos` *before* the lead row is inserted. If an upload succeeds and the insert then fails, the stored object has no lead row. Existing storage objects must **not** be deleted in bulk without first matching them to `leads.photo_paths`.
- **The confirmation indicator is client-side**, so it is not proof of a received inquiry; the `leads` table is.
