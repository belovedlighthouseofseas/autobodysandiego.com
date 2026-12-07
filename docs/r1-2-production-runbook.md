# R1.2 production runbook: Supabase SQL Editor execution (Kepler)

**Engineering owner:** Claude. **Operator:** Kepler. **Approver:** the owner, Mr. Light.
**Project:** `opwpvpxgjgdnfckhxzyu` (autobodysd). Use Dashboard → **SQL Editor** → New query.

Each gate below runs **only after the owner's explicit authorization for that gate**. Stop at the first unexpected result and report it to Claude. Never edit a script to get past a guard.

**Preconditions:**
- The supplement result has been checked by Claude: **BLOCK 0, EVIDENCE 0**.
- Forge has reviewed this exact apply script.

---

## Gate M: production migration (dormant)

**File:** `supabase/apply/r1_2_apply_production.sql`
**Required SHA-256:** `c250ecbc6103432bace050ddfd69f4d1939360f74011a80485affedaeb043705`

Verify the hash before pasting:

```powershell
Get-FileHash supabase\apply\r1_2_apply_production.sql -Algorithm SHA256
```

**Execution role:** the SQL Editor's default role, `postgres`. The script checks that this role owns `public.leads`. If it does not, it stops before changing anything.

**Steps:**
1. Paste the entire file and click **Run** once.
2. **Expected:** success, with the notice `R1.2 apply verified: 2 leads unchanged, outbox empty, dormant, sweep scheduled`. The lead number is the current count.
3. **If there is any error:** nothing was committed.
   - If the editor then reports `current transaction is aborted`, run `rollback;`.
   - Copy only the error text to Claude.
   - A `lock timeout` error means `leads` was busy. Wait a minute and run it again unchanged.
4. Run `supabase/inspection/r1_2_post_migration_verify.sql` (SHA-256 `aa7eacba5ea0550438aac3013d06c319062540b24959cb681c43bb24289d4770`).
   - The result must have `"all_ok": true` (20 checks).
   - Save it as `release-r1.2/gate-m/verify.json` in the review folder and tell Claude.
   - **Live inquiries are expected.** If a customer submits after the migration, `inquiries_since_migration` and `jobs_queued` are 1 or more, and each has one `pending` job. That is correct.
   - **Never delete a job or a lead to make a check pass.**
   - Only a job for a lead created *before* `migration_at` is backfill (`no_backfill_of_pre_migration_leads = false`). Report that to Claude.

**Locking and production effect:**
- The extensions are installed first, without locking `leads`.
- The first `ALTER TABLE leads` then holds an exclusive lock until COMMIT. That is milliseconds: a few metadata-only changes on a 2-row table.
- A visitor submitting at that instant waits that long, then their inquiry saves normally.
- The admin dashboard pauses for the same milliseconds.
- `lock_timeout = 2s` limits only how long the migration **waits to acquire** a lock, not how long it holds one.
  - If `leads` is busy, the migration gives up after 2 s and rolls back, so requests queued behind its pending lock request wait at most about 2 s.
  - Once acquired, the lock is held until COMMIT. That is the milliseconds of DDL above, which are not bounded by `lock_timeout`.
  - `statement_timeout = 120s` bounds each statement.

## Gate 5a: connection check, zero inquiries (immediately after Gate M)

Use the **public** anon key, the one already shipped in `assets/supabase-config.js`. Run these in PowerShell on Kepler's machine:

```powershell
$k = '<public anon key>'
$u = 'https://opwpvpxgjgdnfckhxzyu.supabase.co/rest/v1/rpc/r12_connection_check'
$h = @{ apikey = $k; 'Content-Type' = 'application/json' }
Invoke-RestMethod -Method Post -Uri $u -Headers $h -Body '{}' | ConvertTo-Json -Compress          # A: normal
$h2 = $h + @{ 'cf-connecting-ip' = '203.0.113.9'; 'x-forwarded-for' = '203.0.113.9'; 'x-real-ip' = '203.0.113.9' }
Invoke-RestMethod -Method Post -Uri $u -Headers $h2 -Body '{}' | ConvertTo-Json -Compress         # B: forged
```

Then run **A** again from a different network, such as a phone hotspot (**C**).

**Pass when all of these hold:**
- `trusted_header` is `"cf-connecting-ip"` in A, B and C.
- `hint8` is the same in A and B (the forged headers are ignored).
- `hint8` is different in C (distinct clients are distinguished).

**If it does not pass:** send Claude A, B and C. They contain header names and 8-character hints only. **Do not continue to activation.** Claude resolves `identity_headers` first.

**After it passes**, revoke public access to the diagnostic (SQL Editor):

```sql
revoke execute on function public.r12_connection_check() from anon, authenticated;
```

Re-run A. It must now fail with a permission error.

## Gate G: least-privilege grants (optional; separate authorization; after Gate M)

**File:** `supabase/migrations/20261206000100_r1_2_leads_grant_tightening.sql`
**SHA-256:** `693611754f619630b073082c106ce47d7a17147bb9f40c2665c77a9974aae769`

```sql
revoke truncate, references, trigger, delete on table public.leads from anon, authenticated;
revoke select, update on table public.leads from anon;
```

**Result:**
- anon keeps INSERT only.
- authenticated keeps INSERT, SELECT and UPDATE (all still limited by RLS).
- service_role, postgres and every policy are unchanged.

**Zero-row verification.** This probe is an estimate with no phone, so the database rejects it and saves nothing:

```powershell
$lead = 'https://opwpvpxgjgdnfckhxzyu.supabase.co/rest/v1/leads'
$hp = $h + @{ Prefer = 'return=minimal' }
try { Invoke-RestMethod -Method Post -Uri $lead -Headers $hp -Body '{"name":"R12 GRANT PROBE"}' } catch { $_.ErrorDetails.Message }
```

- **Expected:** code `23514`, `leads_estimate_requires_phone`. That proves anon INSERT still works through the API. **Not** `42501`, which would mean permission denied.
- **Anon read check:**
  ```powershell
  try { Invoke-RestMethod -Uri "$($lead)?select=id&limit=1" -Headers $h } catch { $_.ErrorDetails.Message }
  ```
  **Expected:** permission denied (`42501`). Before tightening, it returned `[]`.
- **Admin dashboard:** sign in to `/admin`. The list and lead detail open, and a status change saves.
- **Rollback:** `supabase/rollback/20261206000100_r1_2_leads_grant_tightening_rollback.sql`. It restores the observed defaults exactly.

**Why do this:** the current privileges are **not risk-free**.
- TRUNCATE, REFERENCES and TRIGGER are not governed by RLS.
- DELETE, UPDATE and SELECT for anon are safe **only while RLS stays enabled** on `leads`. One dashboard toggle or an accidental `disable row level security` would expose every lead to anonymous read and delete.
- Nothing in the website uses those privileges (source audit).

## Migration → activation interval

- **Keep it short.** Run Gate M, 5a, the function deploy (Gate F) and activation (Gate A) in **one working session**, after each is authorized.
- **Inquiries in the interval** (estimates from the live R1.1 form) are saved normally and **visible in `/admin`**.
  - They get a queued job that is marked `suppressed` ("No email (before activation)") when activation sets the boundary.
  - **They are never emailed retrospectively**, and nothing is replayed automatically.
- **Kepler checks `/admin`** for new inquiries during the interval and tells the owner about any.

## Gate F: notification function deploy (separate authorization; sends nothing)

**Source** (repo, branch `release/r1.2`):

| File | SHA-256 |
|---|---|
| `supabase/functions/notify-new-inquiry/index.ts` | `dd6b5140d8e10ac94fb204f4f96f1c74753a1cbedfb3bc2c1e80077883da7dbb` |
| `supabase/functions/notify-new-inquiry/core.ts` | `dab589e077c63282d9c0f46f56c9171297dffd61ccb40b202b38ea91378fe5f1` |
| `supabase/config.toml` (sets `verify_jwt = false` for this function) | `60ebe082ce9f0f3d54d0855ea967c05dead069d323e857d0940987915a1bf573` |

**Deploy route, either:**
- **(a) Supabase CLI** (preferred; it deploys both files exactly as reviewed):
  1. The owner signs in once with `npx supabase@latest login`.
  2. From the repo root, run `npx supabase@latest functions deploy notify-new-inquiry --project-ref opwpvpxgjgdnfckhxzyu --no-verify-jwt`.
- **(b) Dashboard:** Edge Functions → Deploy a new function → Via editor, named `notify-new-inquiry`.
  1. Create the files `index.ts` and `core.ts` with the exact contents.
  2. **Turn "Verify JWT" off.**
  3. Deploy.

**Secrets** (Dashboard → Edge Functions → Secrets):
- **Add:** `NOTIFY_TO = davidraymurillo@gmail.com`.
- **Optional:** `NOTIFY_FROM = Auto Body Fix <leads@notifications.autobodysandiego.com>`. This is also the built-in default.
- `NOTIFY_RESEND_API_KEY` already exists; do not touch it.
- **Do NOT set `LEAD_NOTIFY_SECRET` yet.** Without it, the function rejects every call (401), so a deployed function can do nothing until Gate A.

**Zero-email verification:**
```powershell
$f = 'https://opwpvpxgjgdnfckhxzyu.supabase.co/functions/v1/notify-new-inquiry'
try { Invoke-RestMethod -Method Get -Uri $f } catch { $_.Exception.Response.StatusCode.value__; $_.ErrorDetails.Message }
try { Invoke-RestMethod -Method Post -Uri $f -ContentType 'application/json' -Body '{"notification_id":1}' } catch { $_.Exception.Response.StatusCode.value__; $_.ErrorDetails.Message }
```
- **Expected:** `405 {"error":"method_not_allowed"}`, then `401 {"error":"unauthorized"}`.
- These are the function's own JSON responses, which proves JWT verification is off and the function runs.
- **If instead you see** `Missing authorization header` or `Invalid JWT`, JWT verification is still on. Turn it off.

## Gate A: activation (separate authorization; the first real email can follow)

Do these in one sitting, in order:
1. **Generate the shared secret on Kepler's machine.** It is shown only in this window; do not save or share it.
   ```powershell
   $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); (-join ($b | ForEach-Object { $_.ToString('x2') })) | Set-Clipboard
   ```
2. **Edge Functions → Secrets:** add `LEAD_NOTIFY_SECRET` and paste.
3. **SQL Editor:** paste the same value in place of `<paste>`:
   ```sql
   select vault.create_secret('<paste>', 'lead_notify_secret');
   select vault.create_secret('https://opwpvpxgjgdnfckhxzyu.supabase.co/functions/v1/notify-new-inquiry', 'lead_notify_url');
   select private.r12_set_notifications(true);
   ```
4. **Clear the clipboard:** `Set-Clipboard -Value ' '`. Close the SQL tab without saving the query.
5. **Result:**
   - `notifications_enabled=true notify_since=<now>`.
   - Jobs for inquiries received between Gate M and now become `suppressed`. They are visible in `/admin` and **never emailed retrospectively**.
6. **Next:** the controlled inquiries and inbox check (Gate P/R) as authorized.

**Kill switch at any time:**

```sql
select private.r12_set_notifications(false);
```

It keeps all leads and all jobs.
