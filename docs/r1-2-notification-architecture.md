# R1.2 — Unified customer inquiries and automatic owner email

Status: **implemented and tested locally; nothing applied to Supabase or production.** Kepler has verified the Resend sending domain (2026-12-05). The production preflight is still pending: the read-only connector awaits approval and sign-in (K1).
Every step marked 🔒 requires Mr. Light's explicit authorization before it is executed.

**Revision 2 (2026-12-05):** Forge's review corrections are applied: rate limits, admin authorization, signed-in inserts, immutable retry payloads, missing-job recovery, the kill switch and the rollback levels. See section 12.

## 1. What changes

| Area | Before (R1.1, live) | After R1.2 |
|---|---|---|
| Estimate form `/get-a-quote` | Saves to `leads`; owner must check `/admin` | Unchanged save; **owner emailed automatically** |
| Contact form `/contact` | Posts to FormSubmit, which was never activated, so **messages are lost** | Saves to `leads` as `inquiry_type = 'contact'`; owner emailed; truthful confirmation |
| JS-failure fallback | Estimate form fell back to FormSubmit (also lost) | Honest error: "call or text (858) 239-9921" |
| Admin dashboard | Estimates only | Same design, plus a "General contact" badge and an email-status chip (sent / queued / failed) |
| Abuse protection | None at database level | Spam-trap field; 5 per trusted connection per 10 min; 10 per 10 min for requests without a trusted identity; emergency ceiling of 150 per hour; field-length limits; public and signed-in callers cannot set id, status, notes or timestamps |

## 2. Inspection findings (2026-12-06)

Checked from the repository and public DNS/HTTP. The Supabase and Vercel connectors are **not authorized in this session**, so live database objects could not be listed. `supabase/inspection/r1_2_preflight.sql` closes that gap: read-only, names only, no customer data.

| Item | Finding | Reuse |
|---|---|---|
| Supabase project | `opwpvpxgjgdnfckhxzyu`, tables `leads` + private bucket `lead-photos`, admin allowlist RLS | Reused as-is |
| Edge Functions | `admin-signup`, `admin-verify` exist (called by `/admin/login`); **source is not in the repo** | — |
| Resend | Kepler (2026-12-05): existing Free account; one key `Onboarding` (last used about 7 months ago); **no custom Edge Function secrets visible**; Supabase custom SMTP disabled | Same account; **new dedicated key** `NOTIFY_RESEND_API_KEY` (K2). The existing key is not reused |
| Sending domain | Kepler (2026-12-05): `notifications.autobodysandiego.com` **verified** in Resend; 3 GoDaddy records confirmed authoritative. Apex/website DNS untouched | Sender `Auto Body Fix <leads@notifications.autobodysandiego.com>` |
| DB webhooks / triggers / notification tables / logs | None in repo history; to be confirmed by preflight | — |
| Contact form storage | None (FormSubmit) | Replaced |
| Public exposure | `vercel.json` serves the repo root, so `/docs/*`, `/scripts/*`, `/data/*`, `/templates/*`, `README.md` and `package.json` were **publicly downloadable**. A local scan of those tracked files found **no credentials, keys or customer data**. It found the owner/admin Gmail address and admin architecture notes, such as the allowlist design. The Gmail address was already public through the old FormSubmit action. `data/` holds only city and sitemap data | R1.2 adds `.vercelignore` (also `.mcp.json`, `.gitignore`). No site page references an excluded path (grep) |

## 3. Architecture

```
Browser (anon key)                Postgres (Supabase)                          Edge Function            Resend
──────────────────                ───────────────────                          ─────────────            ──────
INSERT leads ──► BEFORE INSERT (anon + authenticated): server-set id/status/notes/timestamps, lengths, identity hint, rate limits
                 row saved  ◄── the customer's inquiry is committed here
                 AFTER INSERT: lead_notifications row (pending, idempotency key)
                               └─ pg_net POST {notification_id} + x-lead-notify-secret ──► notify-new-inquiry
                                                                                          claim (SKIP LOCKED, email cap) → sending + claim_token
                                                                                          payload stored? else build from lead
                                                                                          begin_send(token): store payload once, return it
                                                                                          POST /emails (stored payload) ─────► accepted (id)
                                                                                          record(token): sent | retry | defer | failed | needs_review
pg_cron every 5 min: sweep ── reconcile missing jobs ── if anything is due ──► same function, batch mode (max 10)
```

- **Durable:** the job row is written inside the same transaction as the lead. If pg_net, the function or Resend is down, the lead is still saved and the 5-minute sweep retries. The customer's browser is never involved after the insert.
- **Exactly one job per inquiry:** `unique (lead_id, kind)`, AFTER **INSERT** trigger only. Status and note updates never notify, and historical leads are never enqueued.
- **Duplicates suppressed, not mathematically impossible:**
  - The claim takes a row lock (`FOR UPDATE SKIP LOCKED`) and issues a `claim_token`.
  - The message payload is stored before the first send, and every retry sends that stored payload. Resend receives `Idempotency-Key: lead-<uuid>-new_inquiry` (24 h window).
  - A send whose result was never confirmed is not re-sent once 23 hours have passed since the key was first used; it becomes `needs_review` instead.
  - See section 12.
- **Retries:** after 1 min, 5 min, 15 min, 1 h and 3 h, up to 6 attempts.
  - When attempts run out: `failed` if every attempt was definitely rejected, otherwise `needs_review`.
  - 401/403 retry. 408/409/5xx and network errors retry and count as possibly accepted.
  - 429 defers the job and refunds the attempt.
  - 400/404/422 fail immediately.
  - A row stuck in `sending` for 10+ minutes is reclaimed under a new token.
- **"sent" means accepted by Resend, not delivered to the inbox.** The dashboard says "Email sent"; inbox arrival is verified separately (section 7).
- **Dormant until activated:** sending needs both the Vault secrets and `select private.r12_set_notifications(true)`.
  - The first enable sets the **activation boundary** (`notify_since`).
  - Jobs for inquiries received before it are marked `suppressed` and never emailed. Historical leads never get a job at all.

### Email

- Subject: `New Repair Inquiry | Auto Body Fix` (estimates) or `New Contact Message | Auto Body Fix` (general).
- Body, HTML plus plain text:
  - Contact details: name, phone, email, preferred contact.
  - Estimates: vehicle, city, damage category, payment/insurance, drivable, photo **count**.
  - General messages: topic.
  - Description or message, submission time (Pacific), and source page.
  - A link to `/admin/lead?id=…` (sign-in required).
- All customer text is HTML-escaped. No photo paths or URLs are included, and no credentials.
- Recipient: `NOTIFY_TO`, a server-side secret only. Nothing in the request or the customer's input can change it.
- Samples: evidence folder `emails/`.

## 4. Inventory

### Files

| File | Change |
|---|---|
| `supabase/migrations/20261206000000_r1_2_inquiry_notifications.sql` | New. Columns, constraints (NOT VALID), triggers, outbox, RLS, dispatch, sweep, RPCs |
| `supabase/rollback/20261206000000_r1_2_rollback.sql` | New. Level A kill switch plus Level B object removal; keeps all leads |
| `supabase/inspection/r1_2_preflight.sql` | New. Read-only inspection |
| `supabase/functions/notify-new-inquiry/core.ts` | New. Email builder, retry classification, auth, processing (no runtime imports) |
| `supabase/functions/notify-new-inquiry/index.ts` | New. Deno entry: Supabase service client plus Resend |
| `supabase/config.toml` | New. `verify_jwt = false` for this function only |
| `assets/contact-form.js` | New. Contact form → `leads` (`inquiry_type='contact'`) |
| `contact.html` | FormSubmit removed; Supabase scripts; spam trap; maxlengths; noscript notice |
| `get-a-quote.html` | FormSubmit action/hidden fields removed; spam trap; maxlengths; noscript notice |
| `assets/quote-form.js` | Fallback is now an honest error; spam trap; handler scoped to `[data-estimate-form]` |
| `thank-you.html` | "Message Received" variant for contact messages |
| `assets/analytics.js`, `docs/analytics-event-register.md` | `contact_submit_attempted`, `contact_form_submitted`, `inquiry_type` on `thank_you_page_viewed` |
| `admin/index.html`, `admin/lead.html`, `assets/admin.js`, `assets/admin.css` | Type badge, email-status chip/row, contact layout, contact reply wording |
| `assets/styles.css` | `.hp-field` (spam trap), `.form-noscript` |
| `.vercelignore` | New. Stops publishing `supabase/`, `docs/`, `scripts/`, `templates/`, `data/` |

### Database objects (one migration)

- **`public.leads`:**
  - Added `inquiry_type` (default `'estimate'`) and `contact_topic`.
  - Relaxed NOT NULL on phone, vehicle fields, city, damage, pay and drivable; estimates still require a phone through `leads_estimate_requires_phone`.
  - Constraint `leads_contact_requires_email_and_message` (NOT VALID). Length limits are enforced only on public inserts (trigger), so admin updates of old rows can never fail on them.
  - Two new indexes.
- **Triggers on `leads`:** `r12_leads_before_public_insert` and `r12_leads_enqueue_notification`.
- **`public.lead_notifications`:**
  - RLS on; no anon access.
  - Signed-in SELECT is allowed exactly when the **existing `leads` SELECT policy** shows the lead (no separate admin list).
  - Columns added in revision 2: `claim_token`, `payload`, `first_send_at`, `uncertain_sends`, `deferred_reason`.
  - Statuses: `pending`, `sending`, `sent`, `failed`, `needs_review`, `suppressed`.
- **Schema `private`** (not exposed by the API):
  - Table `r12_settings`: switch, activation boundary, trusted identity headers, random hash salt, limits and email caps.
  - Functions: `r12_client_ip_hint`, `r12_assert_inquiry_rate`, `r12_leads_before_public_insert`, `r12_set_notifications`, `r12_dispatch_lead_notifications`, `r12_enqueue_lead_notification`, `r12_reconcile_missing_notifications`, `r12_sweep_lead_notifications`.
- **`public.r12_claim_lead_notifications`, `r12_begin_lead_notification_send` and `r12_record_lead_notification`:** EXECUTE for `service_role` only.
- **Extensions:** `pg_net` and `pg_cron`. Cron job `r1-2-lead-notification-sweep` runs `*/5 * * * *`.
- **Unchanged:** existing `leads` and storage policies.

### Edge Function

`notify-new-inquiry`, deployed with `--no-verify-jwt`; the shared secret is the authentication.

| Secret | Value |
|---|---|
| `LEAD_NOTIFY_SECRET` | Random 32-byte value; must equal Vault `lead_notify_secret` |
| `NOTIFY_RESEND_API_KEY` | **New dedicated** Resend key (see K2). Deliberately not named `RESEND_API_KEY`: Edge Function secrets are project-wide, and a generic name could change what the admin login functions use |
| `NOTIFY_TO` | `davidraymurillo@gmail.com` (approved recipient) |
| `NOTIFY_FROM` | Optional; defaults to `Auto Body Fix <leads@notifications.autobodysandiego.com>` (verified domain) |
| `SITE_URL` | Optional |

## 5. Activation sequence (revised 2026-12-05, after Kepler's completed work)

Done already (by Kepler): Resend domain `notifications.autobodysandiego.com` verified (3 GoDaddy records); recipient approved; read-only Supabase access authorized by the owner; `.mcp.json` with the read-only, project-scoped server is in the repo root.

| # | Step | Who | Gate |
|---|---|---|---|
| 1 | Approve the project MCP server `supabase` and sign in (OAuth) | Owner/Kepler, interactive `claude` session (see K1) | already authorized (read-only) |
| 2 | Read-only preflight, through the MCP server **or** route K1-B (`r1_2_preflight_sqleditor.sql` in the SQL Editor). Claude runs `r1_2_preflight_check.mjs` on the result and resolves every BLOCK | Claude (Kepler for K1-B) | read-only |
| 3 | Forge's independent review of the archive plus preflight findings | Forge | review |
| 4 | ✅ Done by Kepler: dedicated Resend key stored as Edge Function secret `NOTIFY_RESEND_API_KEY` | Kepler | done |
| 5 | Apply the migration. It is **dormant** (no Vault secrets, so no HTTP calls); R1.1 production keeps working (see "Backward compatibility") | Claude (needs a write-capable connection or the SQL editor) | 🔒 production DB migration |
| 5a | **Identity check, zero inquiries** (section 13.3): three calls to `rpc/r12_connection_check`. If no trusted header arrives, fix `identity_headers` before going further | Kepler | read-only call |
| 6 | Deploy `notify-new-inquiry` (`--no-verify-jwt`); set `NOTIFY_TO`, `LEAD_NOTIFY_SECRET` | Claude / Kepler | 🔒 Edge Function deploy |
| 7 | Create Vault secrets `lead_notify_url`, `lead_notify_secret`, then `select private.r12_set_notifications(true);` (sets the activation boundary; from now, every new R1.1 estimate also emails the owner) | Claude / Kepler | 🔒 activate email automation |
| 8 | Commit `release/r1.2`, push, protected preview. Verify: forms; admin; the 29 public routes, sitemap and assets; that excluded paths no longer serve their content; one controlled contact test through the preview (writes to the production DB). Identity check: the test lead has a non-null `ip_hint` whose first 8 characters equal step 5a's `hint8` from the same network | Claude + Kepler | 🔒 preview + real test inquiry |
| 9 | Merge to `main`, production deploy | Claude | 🔒 owner-approved release |
| 10 | Post-release: one estimate test, inbox check, excluded-path check, rollback target recorded | Claude + Kepler | — |

Order matters: the **contact form needs step 5** (the `inquiry_type` column). The R1.2 frontend must not reach preview or production before the migration.

### Backward compatibility with R1.1 production (between steps 5 and 9)

- R1.1's estimate insert sends no `inquiry_type`, `status` or `notes`; the column default (`estimate`) and the trigger cover it. It inserts without read-back, which the migration does not change.
- Relaxed NOT NULLs only widen what is accepted. New NOT VALID constraints apply to new rows only; R1.1 always sends a phone number, so `leads_estimate_requires_phone` holds.
- One narrowing: R1.1 has no `maxlength`, so an estimate note over 5,000 characters (or name over 200) would now be rejected with R1.1's generic error. This is unlikely; if Forge prefers, the length constraint can be deferred to after step 9.
- The rate limit applies to R1.1 too. Photos are uploaded before the insert, so a rate-limited insert leaves orphan photos (same as any failed insert today).
- R1.1 admin pages ignore the new columns and table. Historical rows get no notification job.
- The live contact form keeps posting to FormSubmit until step 9.

## 6. Kepler Workstation handoff (operational dependencies)

**K1. Finish the read-only Supabase connection** (state on 2026-12-05: `.mcp.json` present with the exact approved URL; `claude mcp list` shows `supabase … ⏸ Pending approval`)
- **Action:**
  1. In a terminal in `C:\Users\young\brands\autobodysandiego.com`, run `claude`. Approve the project server `supabase` when prompted (or `/mcp` → `supabase` → approve).
  2. In `/mcp` → `supabase` → **Authenticate**. The browser opens supabase.com; the **owner** signs in and grants access to the organization that holds `autobodysd`.
- **Do not** re-run `claude mcp add`; the configuration already exists and is correct.
- **Verification:** Claude lists the tables of `opwpvpxgjgdnfckhxzyu`, and an attempted write is refused (read-only).
- **Scope:** read-only, one project, `docs` + `database` features only. The migration (step 5) needs a separate, explicitly authorized write path; the read-only server cannot apply it.
- **Fallback:** run `supabase/inspection/r1_2_preflight.sql` in Dashboard → SQL Editor and save the result tables (names only; contains no customer data).

**K2. Dedicated notification credential** (🔒 owner authorization to create a credential)
- **Resend → API Keys → Create API key:**
  - Name: `abf-r12-lead-notifications`
  - Permission: **Sending access** (not Full access)
  - Domain: **`notifications.autobodysandiego.com`** only
- **Placement:** Supabase → project `autobodysd` → Edge Functions → **Secrets** → add secret named **`NOTIFY_RESEND_API_KEY`**, pasting the value directly from Resend. Nowhere else: not chat, files, Mission Control, screenshots or Vercel.
- **Do not** create or change a secret named `RESEND_API_KEY`, and leave the `Onboarding` key and admin login untouched.
- **Verification:** the secret **name** appears in the list; Resend shows the key with "Sending access" and the domain restriction.
- **Rotation/revocation:** delete the key in Resend. Notifications then fail and retry, leads keep saving.

**K3. Done by Kepler: branded sender `leads@notifications.autobodysandiego.com`** (kept for reference; no further DNS work needed)
- **Action:** Resend → Domains → Add domain → `notifications.autobodysandiego.com` (region: us-east-1 default). Resend then shows **3 records**; copy them exactly as displayed into GoDaddy → My Products → autobodysandiego.com → DNS → Add record:

  | Type | Host (GoDaddy "Name") | Value | Priority |
  |---|---|---|---|
  | MX | `send.notifications` | `feedback-smtp.<region>.amazonses.com` (from Resend) | 10 |
  | TXT | `send.notifications` | `v=spf1 include:amazonses.com ~all` | — |
  | TXT | `resend._domainkey.notifications` | DKIM public key shown by Resend (unique per domain) | — |

- **Optional extra:** DMARC TXT at `_dmarc.notifications` → `v=DMARC1; p=none;`.
- **Do not touch:** the apex/`www` A or CNAME records (Vercel) or any other existing record. These records only affect the `notifications` subdomain, so the website and any future mailbox on the main domain are unaffected.
- **Verification:** Resend shows **Verified**. Then Claude sets the Edge Function secret `NOTIFY_FROM = Auto Body Fix <leads@notifications.autobodysandiego.com>`.
- **Cost:** $0 (Resend free plan includes 1 domain).
- **Owner authorization:** 🔒 DNS change.

**K4. Shared webhook secret** (only if Claude has no connector access)
- **Action:** Supabase → SQL Editor:
  `select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'lead_notify_secret');`
- Then Dashboard → Edge Functions → Secrets → add `LEAD_NOTIFY_SECRET` with the **same** value, read from `select decrypted_secret from vault.decrypted_secrets where name = 'lead_notify_secret';` in the SQL editor.
- **Security:** copy directly between the two dashboard screens. Never into chat, files, Mission Control or screenshots.
- **Owner authorization:** 🔒 activation (step 4).

**K5. Controlled real test and inbox check** (after step 5)
- **Action:** submit the two test inquiries (section 5, step 6).
- **Checks:**
  - Both appear in `/admin` with the correct type badge and "Email sent".
  - Two emails arrive in the owner's Gmail. Check Spam/Promotions; mark "Not spam" if needed.
- **Record:** arrival time and whether each email landed in Inbox or Spam.
- **Mission Control:** record "R1.2 delivered: estimate ✓/✗, contact ✓/✗, inbox placement".

**K6. Mission Control record**
- **R1.2 status:** code complete, locally tested (SQL 60/60, function 55/55, browser 41/41); awaiting authorizations 0–6.
- **Open infrastructure items carried from R1:**
  - Revoke the exposed Vercel bypass secret.
  - Redirect `www` → apex.
  - Vercel Web Analytics is disabled.
  - Search Console checklist.

## 7. Verification standard

- **"Delivered" is claimed only after a human sees the email in the inbox** (K5).
- `lead_notifications.status = 'sent'` plus `provider_message_id` only proves Resend accepted it.
- Resend → Emails → the message id shows provider delivery events (delivered, bounced) if needed.

## 8. Costs

**Expected recurring cost: $0.**

| Service | Usage | Plan |
|---|---|---|
| Supabase | `pg_net`, `pg_cron`, about 1 function call per inquiry plus sweeps only when work is due | Free tier (500k function invocations/month) |
| Resend | One email per inquiry | Free tier: 3,000/month, **100/day**, 1 domain |
| GoDaddy DNS | 3 records | Included |

**Risk:** Supabase free projects **pause after about a week without activity**. This already happened once (Gate C) and broke the form. A paused project means no saving and no emails. The owner should decide on Supabase Pro ($25/month), or have Kepler check weekly. No purchase is made without owner approval.

## 9. Security summary

- **Function endpoint:** requires `x-lead-notify-secret`, compared in constant time. The public anon key, wrong secrets and GET requests get 401/405. The request body can only carry a notification id; recipient, sender and content are server-side.
- **RLS unchanged for `leads` and storage.**
  - Anon and signed-in non-admins cannot read leads, photos or the notification log, and cannot call the claim/begin/record RPCs, dispatch or the switch (all tested).
  - Admin can read the notification log but not modify it.
- **Abuse limits:** spam-trap field plus the database controls in the next subsection. Public and signed-in callers cannot set `id`, `status`, `notes`, `created_at`, `updated_at` or `ip_hint`.
- **Worst-case flood:** inquiries stay bounded by the limits below. Email is capped at 80 per day, and the excess waits as "Email queued (sending limit)" without using up attempts.
- **IP handling:** `ip_hint` is a salted SHA-256 prefix. It is pseudonymous, not anonymous; see below.

### Rate limits and resource protection (revision 2)

| Control | Limit | Where it applies |
|---|---|---|
| Per trusted connection | 5 inquiries / 10 min | anon and signed-in inserts |
| No trusted identity (shared bucket) | 10 / 10 min | requests without the trusted header |
| Emergency ceiling (resource backstop, not the customer limit) | 150 / hour across the site | about 30 times normal volume; only a distributed flood reaches it |
| Field sizes | name 200, phone 40, email 254, message 5,000, vehicle fields 10/60/60, city 100, source URL and user agent 500, ≤ 20 photo paths of ≤ 300 chars | public inserts |
| Outbound email | 80 per rolling 24 h and 2,500 per 31 days (Resend free tier: 100/day, 3,000/month; headroom left for admin login email) | the claim step; over the cap, jobs stay `pending` with `deferred_reason = email_capacity`, attempts unchanged |

All limits live in `private.r12_settings` and can be changed with one `update`, without a migration.

- **The 40-per-10-minutes site-wide rejection is removed** (Forge decision). Accepted inquiries no longer compete with outbound email capacity. Tested: 45 more inquiries from distinct connections in one window are all saved.
- **Connection identity:**
  - Taken only from the headers listed in `identity_headers`, by default `cf-connecting-ip`, which Cloudflare sets and overwrites.
  - `x-forwarded-for` and `x-real-ip` are **not trusted**: tested, forged values do not change the identity.
  - If the trusted header is missing, the request falls into one shared "unknown" bucket (10 per 10 minutes) rather than being unlimited.
  - **Unverified on the live project:** whether PostgREST receives `cf-connecting-ip`. Step 8 checks it. If it is absent, every request lands in the unknown bucket, so `identity_headers` would be changed after inspecting the real header set. No migration is needed.
- **Concurrency:** a transaction-scoped advisory lock per identity serializes concurrent inserts from one connection, so parallel requests cannot all pass the same count.
  - **Not tested:** PGlite has a single connection, so this is verified by design review only.
  - The site-wide ceiling count is not locked and can overshoot by the number of truly simultaneous inserts.
- **The connection hint is pseudonymous, not anonymous:**
  - It is a SHA-256 prefix of a random project salt plus the address. The salt is stored in `private.r12_settings`, readable by neither anon nor signed-in users.
  - Anyone with database-owner access and the salt can recover an IPv4 address by enumeration.
  - It is retained with the lead. There is no automatic expiry in R1.2.
- **Remaining exhaustion surfaces:**
  - A distributed flood can still insert up to 150 rows per hour, each bounded in size, and can trip the emergency ceiling, which blocks real customers for up to an hour. They are shown the call-or-text message.
  - Photo uploads to the `lead-photos` bucket are governed by existing storage policies and bucket limits, which R1.2 does not change. The preflight reports the bucket's file size and type limits.
  - Email volume is bounded by the caps above.

### Delivery consistency (revision 2)

- **Exactly-once delivery is not guaranteed.** The system aims for at-least-once acceptance, with provider-side duplicate suppression and an explicit ambiguous state.
- **Immutable payload:** the first attempt builds the message and stores it in `lead_notifications.payload` through `r12_begin_lead_notification_send`, before contacting Resend. Every later attempt sends the stored payload, without re-reading the lead or the configuration.
  - Tested: a retry after an admin edited the lead sends a byte-identical request body.
- **Stale workers:** each claim issues a fresh `claim_token`. Storing a payload, starting a send and recording an outcome all require the current token and `status = 'sending'`. A worker whose row was reclaimed can do none of them. Tested.
- **Accepted but not recorded:**
  - The row stays `sending`, its `uncertain_sends` counter is above zero, and it is reclaimed after 10 minutes.
  - Under 23 hours since the key was first used, it is re-sent with the same key and stored payload, and Resend deduplicates it.
  - At 23 hours or more, it is **not re-sent**: it becomes `needs_review` and admin shows "Email unconfirmed".
- **When doubt is cleared:**
  - A definite provider rejection (401, 403, 429, 4xx) decrements the counter.
  - Acceptance zeroes it.
  - Running out of attempts with doubt remaining gives `needs_review`, not `failed`.
- **Controlled reconciliation of `needs_review`:** check the inbox for the inquiry, or look up the message in Resend. If the email never arrived, the owner already has the inquiry in admin. A deliberate re-send is a manual SQL step (set `status = 'pending'`, `uncertain_sends = 0`, `first_send_at = null`), and only after confirming non-delivery.

## 10. Rollback

Use the lowest level that solves the problem.

| Level | How | Effect |
|---|---|---|
| **A: kill switch** (seconds) | `select private.r12_set_notifications(false);` in the SQL editor | Leads keep saving, and each still gets a queued job. Dispatch, sweep and claim do nothing, and `begin_send` refuses even rows already claimed, so nothing new reaches Resend. **Already in flight:** provider requests sent before the switch complete, at most one per active function invocation, and their outcome is still recorded. Re-enable with `true`; the boundary is unchanged and queued jobs resume. |
| **B: stop automation, keep history** | `supabase/rollback/20261206000000_r1_2_rollback.sql` | Level A, plus removes the cron schedule, the enqueue trigger and the Vault dispatch secrets. **Keeps every lead and every notification row**, the settings and the public-insert hardening. |
| **Frontend** | Vercel → Instant Rollback to `DTvbHgDPXW7BVnenfMJhcgHficeB` | The R1.1 site works against the migrated database. The contact page returns to FormSubmit, which loses messages. |
| **C: remove objects** (last resort) | Export `lead_notifications` first, then `supabase/rollback/20261206000000_r1_2_rollback_full.sql` | Drops R1.2 triggers, functions, the outbox and settings. Keeps all leads and the `inquiry_type` / `contact_topic` / `ip_hint` columns. Tested: the estimate form still saves. |
| **Function** | `supabase functions delete notify-new-inquiry` | With Level A or B in place, nothing calls it. |

## 11. Known limitations

- The live schema could not be inspected (no connector). The migration follows the documented schema and is written defensively (`if not exists`, NOT VALID constraints, idempotent re-run), but **step 1 must run before step 2**.
- Tests ran on Postgres 17 (PGlite) with stubs for Vault, pg_net and pg_cron, plus a mocked Resend; real infrastructure is verified at step 6.
- The admin email link lands on `/admin/login` when signed out; after sign-in the dashboard opens at `/admin/`, not the specific lead.
- **Live-system behavior not yet verified:** the connection identity (`cf-connecting-ip` presence) and the concurrency lock under real parallel requests. Both are checked at step 8.
- `needs_review` rows require a human decision. There is no automatic re-send after 23 hours, by design.
- The source of `admin-signup` / `admin-verify` is not in Git; worth pulling into `supabase/functions/` once connector access exists.

## 12. Revision 2: Forge review corrections

| # | Forge item | Change | Tests |
|---|---|---|---|
| 1 | Global rate limit | 40/10-min rejection removed; per-connection limit, unknown-identity bucket, 150/h emergency ceiling, field-size limits; email capacity is a separate cap that defers jobs without consuming attempts; provider 429 also defers | identity (5), limits (5), capacity (5) |
| 2 | Admin authorization | Hard-coded allowlist removed; notification visibility follows the existing `leads` SELECT policy | two admins, an outsider, an admin added to and removed from the policy |
| 3 | Signed-in inserts | Hardening now applies to `authenticated` as well as `anon`: id, status, notes, timestamps and ip_hint are server-set, plus lengths and rate limits. Service-role writes are untouched | 9 |
| 4 | Retry consistency | Stored immutable payload; claim tokens; uncertainty counter; 23 h `needs_review` guard | 13 SQL + 10 function |
| 5 | Missing jobs | Sweep reconciliation for inquiries at or after the activation boundary, last 7 days, more than 2 minutes old, 25 per run | 7 |
| 6 | Migration and rollback | Length CHECK moved to the insert trigger; preflight counts violating historical rows; non-destructive kill switch; Level B keeps history; Level C is separate | rollback (6), historical update |

## 13. Revision 3: SQL Editor preflight route and operational safeguards

### 13.1 K1-B: read-only preflight through the Supabase SQL Editor

Use this route while the MCP server is still pending approval. It is **an inspection, not authorization to migrate.**

1. Sign in at supabase.com, open project **autobodysd** (`opwpvpxgjgdnfckhxzyu`), then **SQL Editor → New query**.
2. Paste the **entire** contents of `supabase/inspection/r1_2_preflight_sqleditor.sql` and click **Run**.
3. **Expected:**
   - One row with one column, `r12_preflight`.
   - Its value is a JSON object with 24 keys: `meta`, `leads_columns`, `leads_enums`, … `auth_user_count`. `meta.preflight_version` is `r1.2-rev3`.
   - A fictional example is in the evidence folder (`expected-output-example.json`).
   - Any error message instead: copy the error text only and stop.
4. **Export:** use the results toolbar's **Export / Copy as JSON** or **Download CSV**. Do not copy the visible grid cell, which can be truncated.
5. **Save** as `C:\Users\young\brands\autobodysandiego-review\release-r1.2\preflight\r1_2_preflight_result.json` (or `.csv`).
   - This folder is outside the website repository, so the file is never committed or deployed.
   - Do not paste it into chat, Mission Control or ChatGPT.
6. Tell Claude the file is saved. Claude runs `node supabase/inspection/r1_2_preflight_check.mjs <file> <report.md>` and returns a sanitized report: email addresses masked, counts only.

**Guarantees, tested on Postgres 17 against the fixture (18 checks):**
- **No mutation:** it is one `SELECT` that reads only catalogs and built-in describe functions. The test harness compares a catalog and data fingerprint before and after the run; they are identical.
- **No secret values:** it reads Vault secret **names** only. Tested with a planted secret.
- **No customer records:** leads appear as **counts** only.
- **No auth user list:** only the count.
- **Admin addresses** do appear inside the policy text (needed to verify the admin model). The checker masks them in its report.

### 13.2 Limitations of the shared unknown bucket and the emergency ceiling
- **Unknown-identity bucket (10 per 10 min):**
  - Every request without the trusted header shares one bucket.
  - If production never delivers `cf-connecting-ip`, **all visitors share it**, which amounts to a site-wide limit of 10 per 10 minutes.
  - Mitigation: step 5a verifies the header before any frontend release. The fix is `update private.r12_settings set identity_headers = array['<header>']`, with no migration.
- **Emergency ceiling (150 per hour, all inserts):**
  - It is global by design.
  - A distributed flood can exhaust it and block real customers for up to an hour. They see "call or text (858) 239-9921".
  - The owner can raise it with one `update`.
  - The busiest real day is reported by the preflight (`max_per_day_last_90d`).
- **Neither limit protects photo uploads:** those are governed by storage policies and bucket limits, reported by the preflight and unchanged by R1.2.

### 13.3 Verifying header availability and spoofing without real inquiries (step 5a)

These steps run after the migration and before activation or any frontend release. They create **zero** inquiries.
- **Setup:**
  - The anon key used below is the **public** one already shipped in `assets/supabase-config.js`.
  - `r12_connection_check` writes nothing (tested).
- **From Kepler's machine:**
  ```
  curl -s -X POST https://opwpvpxgjgdnfckhxzyu.supabase.co/rest/v1/rpc/r12_connection_check \
    -H "apikey: <public anon key>" -H "Content-Type: application/json" -d "{}"
  curl -s -X POST https://opwpvpxgjgdnfckhxzyu.supabase.co/rest/v1/rpc/r12_connection_check \
    -H "apikey: <public anon key>" -H "Content-Type: application/json" -d "{}" \
    -H "cf-connecting-ip: 203.0.113.9" -H "x-forwarded-for: 203.0.113.9" -H "x-real-ip: 203.0.113.9"
  ```
  Then run the first call again from a **different network**, such as a phone hotspot.
- **Pass when all of these hold:**
  - `trusted_header` is `cf-connecting-ip` in every call.
  - Calls 1 and 2 return the **same** `hint8`, so forged headers are ignored.
  - Call 3 returns a **different** `hint8`, so distinct clients are distinguished.
- **Otherwise:** report `headers_present` (names only) and keep `identity_headers` unchanged until reviewed.
- **Rate limits themselves** are proven by the local tests. They are **not** exercised in production, so there is no flood of test inquiries.

### 13.4 Provider-wide email quota

- **Resend quotas are per account:** 100/day and 3,000/month on the free plan, across all keys and domains.
- **R1.2 caps its own sends below that:** 80 per rolling 24 h and 2,500 per 31 days. The headroom (20/day, 500/month) is for any other use of the account.
- **Current other use is effectively none:**
  - The `Onboarding` key was last used about 7 months ago.
  - Supabase custom SMTP is disabled, so Supabase Auth email does not go through Resend.
  - If other use is added later, lower `email_daily_cap` and `email_monthly_cap` with one `update`.
- **Rolling 24 h** is never looser than a calendar-day quota.
- **If Resend still answers 429** (quota or its per-second request rate), the job is **deferred**, not failed, and the attempt is refunded.
- **Volume check:** the preflight's busiest-day figure shows real volume against the cap.

### 13.5 Manual reconciliation procedures (SQL Editor, owner or Kepler)

The inquiry itself is **always** visible in `/admin`, whatever happens to its email.

**Daily health check (read-only):**
```sql
select status, deferred_reason, count(*) from public.lead_notifications group by 1, 2 order by 1, 2;
```

**A. `needs_review`** (an email may have been accepted but was never confirmed, and is more than 23 h old)
1. List the cases:
   ```sql
   select n.id, n.lead_id, n.first_send_at, n.attempts, n.last_error
   from public.lead_notifications n where n.status = 'needs_review' order by n.id;
   ```
2. For each one, check the owner's Gmail for "New Repair Inquiry" or "New Contact Message" around `first_send_at`, and Resend → **Emails** (tag `category=new_inquiry`, same time).
3. **If it was delivered**, record that:
   ```sql
   update public.lead_notifications set status = 'sent', uncertain_sends = 0,
     last_error = 'manually confirmed delivered', updated_at = now() where id = <id>;
   ```
4. **If it was not delivered**, and an email is still wanted (the lead is already in admin):
   ```sql
   update public.lead_notifications set status = 'pending', uncertain_sends = 0, attempts = 0,
     first_send_at = null, next_attempt_at = now(), last_error = 'manual re-send after review', updated_at = now() where id = <id>;
   ```
   The original 24 h idempotency window has expired, so this sends once. The stored payload is reused.

**B. `failed`** (the provider definitely rejected every attempt): fix the cause, such as the key or the domain, then use the same reset as A.4.

**C. Inquiry without a job, outside the automatic recovery window** (more than 7 days old, or when reconciliation was off)
1. List the cases, ids and dates only:
   ```sql
   select l.id, l.created_at from public.leads l
   where l.created_at >= (select notify_since from private.r12_settings)
     and not exists (select 1 from public.lead_notifications n where n.lead_id = l.id)
   order by l.created_at;
   ```
2. Normally no email is needed for an old inquiry; confirm it has been handled in admin.
3. If an email is explicitly wanted:
   ```sql
   insert into public.lead_notifications (lead_id, kind, idempotency_key)
   values ('<lead id>', 'new_inquiry', 'lead-<lead id>-new_inquiry') on conflict do nothing;
   ```
   The next sweep sends it, as long as notifications are on.

**D. `suppressed`** (before activation): by design, no action. These inquiries are in admin.

## 14. Revision 4: production reconciliation and the migration authorization package (2026-12-05)

### 14.1 Production findings (Kepler, SQL Editor, revision-2 preflight, source SHA-256 `7b73082b…af8b`, matching the repo)

The checker was run on the converted results (`r1_2_convert_rev2_preflight.mjs`): **BLOCK 0 · WARN 0 · EVIDENCE 5.**
- **`leads`:** all 21 columns the migration references exist. `id` is a uuid. `phone` is NOT NULL (the migration relaxes it).
- **Already nullable:** `damage_type`, `pay_type`, `drivable`, `preferred_contact` and `photo_paths`, so those `drop not null` statements are no-ops.
- **Enum type names:** production uses `contact_method`, `damage_type`, `pay_type`, `drivable_status` and `lead_status`. The migration references no enum type by name, and the test fixture now uses the production names.
- **Admin model:** `admin_can_select_leads` and `admin_can_update_leads` hold a two-address allowlist. `lead_notifications` inherits it, with no new list. Storage read/delete uses the same two addresses.
- **Inserts:** `public_can_insert_leads` covers anon **and** authenticated, with check `true`. The R1.2 insert hardening covers both roles; tested on the production-shaped fixture.
- **Existing trigger:** `leads_set_updated_at` is BEFORE **UPDATE** only, with no interaction with R1.2's INSERT triggers. It is kept, and the apply script guards that it is the only existing trigger.
- **History:** zero rows violate any new rule. Two leads, both `new`.
- **No name collisions:** no `private` schema, outbox or settings table. No webhooks, no Vault secret names, no pg_cron.
- **Storage:** `lead-photos` is private, 10 MiB per object, JPEG/PNG/WebP/HEIC/HEIF only.
- **Missing evidence** (the revision-2 queries did not collect it): extension **availability** (not installed is not the same as unavailable), enum labels, `leads` indexes, server version and busiest-day volume. `supabase/inspection/r1_2_preflight_supplement.sql` collects exactly these in one read-only SELECT (5/5 tests).

### 14.2 Grants
- **What production has:** the Supabase default. anon and authenticated hold `DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE` on `leads`.
- **Rows:** RLS governs SELECT, INSERT, UPDATE and DELETE. No DELETE policy exists, so deletes affect 0 rows.
- **Not governed by RLS:** TRUNCATE, REFERENCES and TRIGGER. PostgREST never issues them, so they are not reachable through the API.
- **After R1.2:** the outbox foreign key means TRUNCATE of `leads` would also need privileges on `lead_notifications`, which public roles do not have.
- **Recommendation:** narrow them anyway, as a separate, optional authorization: `supabase/migrations/20261206000100_r1_2_leads_grant_tightening.sql`.
  - Revokes TRUNCATE, REFERENCES, TRIGGER and DELETE from anon and authenticated.
  - Revokes SELECT and UPDATE from anon.
  - Policies, service_role and postgres are untouched.
- **What the source audit shows the site uses:**
  - anon: INSERT only.
  - authenticated: SELECT and UPDATE (admin), plus INSERT (the form while signed in).
- **Tests (10):** inserts, the admin dashboard and notification jobs keep working after tightening; the rollback restores the observed defaults.

### 14.3 Concurrent capacity reservation (correction)
- **The problem:** two concurrent `r12_claim_lead_notifications` calls could each count the same free capacity.
- **The fix:** the claim now takes a transaction-scoped advisory lock (`r12-claim`) before counting. Capacity is counted and reserved (rows set to `sending`) under that lock.
- **Why it works:** under READ COMMITTED, the next claimer's statements see the previous claimer's committed `sending` rows.
- **Lock duration:** milliseconds. Sending happens outside the lock.
- **Not runtime-tested:** PGlite has a single connection, so this is verified by design review.

### 14.4 `r12_connection_check()` review
- **No raw IP is returned.** The output has exactly three fields: `trusted_header` (a header name), `hint8` (8 hex characters of the caller's own salted hash) and `headers_present` (names from a fixed list of 6).
- **No salt, settings or header values are exposed.** It is SECURITY DEFINER, but only those three fields leave the function.
- **No writes:** it is STABLE, and the test shows the lead count is unchanged.
- **Purpose-limited:**
  - It only describes the caller's own connection.
  - It is a spoofing oracle only if spoofing were possible, which is exactly what it exists to detect.
  - **Disable it after step 5a** (recommended):
    ```sql
    revoke execute on function public.r12_connection_check() from anon, authenticated;
    ```
  - Re-enable with `grant execute … to anon, authenticated;`.
  - Level C rollback drops it.

### 14.5 Extensions and transaction
- **Supabase provides both extensions:** pg_net (schema `extensions`, functions in `net`) and pg_cron (schema `pg_catalog`, objects in `cron`). They are installed from the Dashboard or by `create extension`.
  - The supplement confirms availability on this project: `pg_available_extensions`.
  - It also records the SQL Editor role and its CREATE privilege.
- **Vault (`supabase_vault` 0.3.1) is already installed.**
- **One transaction:** every statement in the migration, including both `create extension` statements, `cron.schedule` and the Supabase-documented `cron` grants, can run in **one transaction**. No `CONCURRENTLY` index and no other non-transactional operation is used.
- **Background workers:** the pg_net and pg_cron workers only act on committed data. The sweep's first run is up to 5 minutes after commit, and it does nothing while notifications are disabled.

### 14.6 Production apply procedure (requires the owner's explicit authorization)

**Files:**

| File | SHA-256 |
|---|---|
| `supabase/migrations/20261206000000_r1_2_inquiry_notifications.sql` (raw, CRLF) | `7c33db9927fb19c1608efe63fa032b460330b2cc5c3a8d58a7fdf0eaa823991a` |
| Same migration, LF-normalized (embedded in the apply script) | `ae97a89806d288e7b1bdcc799d86a8140056a31a129f57ee49d3e4163cfde532` |
| `supabase/apply/r1_2_apply_production.sql` (generated by `build-apply.mjs`) | `c250ecbc6103432bace050ddfd69f4d1939360f74011a80485affedaeb043705` |
| `supabase/inspection/r1_2_post_migration_verify.sql` | `aa7eacba5ea0550438aac3013d06c319062540b24959cb681c43bb24289d4770` |
| Optional, separate: `supabase/migrations/20261206000100_r1_2_leads_grant_tightening.sql` | `693611754f619630b073082c106ce47d7a17147bb9f40c2665c77a9974aae769` |

**Procedure:**
1. **Prerequisite:** run the supplement and check it (BLOCK 0 and EVIDENCE 0 required).
2. In the SQL Editor, paste the whole of `r1_2_apply_production.sql` and run it once.
   - It is `BEGIN` → pre-guards → migration → post-assertions → `COMMIT`.
   - **All or nothing.** Tested: a failing guard or a failing post-assertion leaves the database byte-identical.
   - If the editor then reports "current transaction is aborted", run `rollback;`. Nothing will have been committed.
3. **Pre-guards:**
   - `leads` exists with all 21 columns.
   - No outbox, `private` schema or `r12_*` function exists.
   - No historical lead lacks a phone.
   - Exactly 3 `leads` policies.
   - Only `leads_set_updated_at` exists as a trigger.
   - No `lead_notify_*` Vault secrets.
   - It also records the lead count, the lead content hash and the `leads`/storage policy hash.
4. **Post-assertions:**
   - Lead count unchanged, and every historical row byte-identical apart from the two new columns.
   - All history is `estimate`.
   - `leads` and storage policies unchanged.
   - Outbox empty.
   - Dormant (disabled, no boundary).
   - Sweep scheduled.
   - Both R1.2 triggers present.
   - Privileged RPCs and the switch are not executable by public roles; service_role can claim.
   - The outbox and settings are not readable by public roles, and outbox RLS is on.
5. Run `r1_2_post_migration_verify.sql`. It must return `"all_ok": true` (20 checks; inquiries received after the migration are expected and allowed, and only jobs for pre-migration leads count as backfill). `connection_check_enabled` is informational: true until step 6 revokes it.
6. **Step 5a:** the zero-inquiry identity check (section 13.3), then revoke `r12_connection_check`.
7. **Optional and separately authorized:** the grant tightening, then `r1_2_post_migration_verify.sql` again.

**What does NOT change:**
- Every existing lead and its contents.
- Admin accounts and the two-address policies.
- Storage bucket, policies and photos.
- `admin_verifications` and the admin login functions.
- The Edge Function secrets, including `NOTIFY_RESEND_API_KEY`.
- DNS, Resend, Vercel and the live R1.1 site.

**While R1.1 stays live (after the migration, before the R1.2 release):**
- The live estimate form keeps working: it sends no `inquiry_type`, `status` or `notes`, and inserts without read-back. The defaults and the trigger cover it.
- New R1.1 estimates get a queued job, which becomes `suppressed` at activation. They are never emailed retroactively.
- The live contact form still posts to FormSubmit until the R1.2 release.
- The admin dashboard is unchanged (R1.1 pages ignore the new columns).
- Rate limits and length limits apply to the R1.1 form.
- **Risk to verify at step 5a:** if `cf-connecting-ip` does not reach PostgREST, every R1.1 visitor shares the 10-per-10-minutes unknown bucket until `identity_headers` is corrected. Real volume is 2 leads in total.

**Rollback (non-destructive first):**
1. **Level A, kill switch:** `select private.r12_set_notifications(false);`. It is already the state after the migration.
2. **Level B:** `supabase/rollback/20261206000000_r1_2_rollback.sql`. Unschedules the sweep, drops the enqueue trigger and keeps all data.
3. **Level C:** `…_rollback_full.sql`. Last resort; export the outbox first.
4. **Grant tightening:** `supabase/rollback/20261206000100_r1_2_leads_grant_tightening_rollback.sql`.

### 14.7 Revision 4.1 (Forge final-preparation directive)
- **Apply wrapper only; the migration is unchanged** (LF SHA-256 `ae97a898…e532`).
  - Added `set local lock_timeout = '2s'`, below Supabase's 3 s anon statement timeout, so a busy `leads` table aborts the apply cleanly instead of queueing customer inserts.
  - Added `statement_timeout 120s`.
  - Added a guard that the executing role owns `public.leads`. That ownership is what gives the R1.2 definer functions RLS bypass; a non-owner is refused before any change.
  - New apply SHA-256: `c250ecbc6103432bace050ddfd69f4d1939360f74011a80485affedaeb043705`.
- **Grant-tightening compatibility:**
  - The live R1.1 form calls `insert(row)` without `.select()`. supabase-js v2 sends `Prefer: return=minimal`, so there is no RETURNING and no SELECT privilege is needed.
  - The R1.2 forms insert the same way.
  - The admin dashboard uses SELECT and UPDATE as an authenticated user.
  - The admin login functions use `admin_verifications`, not `leads`.
  - The notification function uses service_role.
  - R1.2's INSERT triggers run either as the invoker, calling only granted private functions, or as the definer (owner).
- **Concurrency testing boundary:** every local test runs on PGlite, which has one connection. The claim lock, the per-identity advisory lock and lock waits are verified by design review and statement-order analysis only. Production is not load-tested.
- **Execution handoff:** `docs/r1-2-production-runbook.md`.
