-- =====================================================================
-- R1.2 — Unified customer inquiries + automatic owner email notification
-- Project: opwpvpxgjgdnfckhxzyu (Auto Body Fix / AutoBodySanDiego.com)
-- Revision 2 (Forge review corrections, 2026-12-05).
--
-- What this migration does (and does not do):
--   1. leads: adds inquiry_type ('estimate' | 'contact') and contact_topic.
--      Every existing row becomes 'estimate'. No existing row is modified
--      otherwise, none is deleted, and no new CHECK is re-validated against them.
--   2. leads: public-insert hardening (BEFORE INSERT, roles anon AND authenticated):
--      server-assigned id/status/notes/timestamps, field-length limits, a
--      pseudonymous connection hint, a per-connection rate limit and a high
--      emergency ceiling. Admin authority is never inferred from authentication.
--   3. lead_notifications: a durable outbox, one row per new inquiry, written by
--      an AFTER INSERT trigger; a sweep re-creates any job that failed to enqueue.
--      UPDATEs of leads (status, notes) never enqueue.
--   4. Delivery: pg_net POSTs the outbox id to the notify-new-inquiry Edge
--      Function (shared secret in Vault). The function claims with a per-claim
--      token, stores an immutable message payload before the first send, and
--      records the outcome. Outbound email is capped below the Resend quota;
--      over the cap, jobs are deferred without consuming attempts.
--
-- Activation is explicit and separate (docs/r1-2-notification-architecture.md):
--   * Vault secrets 'lead_notify_url' and 'lead_notify_secret' must exist, AND
--   * select private.r12_set_notifications(true);   -- sets the activation boundary
-- Inquiries received before the boundary are never emailed.
-- Kill switch (keeps every lead and job): select private.r12_set_notifications(false);
--
-- Existing RLS policies on leads and storage are not altered.
-- Rollback: supabase/rollback/20261206000000_r1_2_rollback.sql (keeps history)
--           supabase/rollback/20261206000000_r1_2_rollback_full.sql (removes R1.2 objects)
-- =====================================================================

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;
-- Supabase's documented pg_cron setup (no-ops where already granted).
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;

-- Helper functions live in a schema PostgREST does not expose.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 0. Settings (single row, not readable by anon/authenticated)
-- ---------------------------------------------------------------------
create table if not exists private.r12_settings (
  id                         integer primary key default 1 check (id = 1),
  notifications_enabled      boolean not null default false,
  -- Activation boundary: only inquiries created at/after this moment are emailed.
  notify_since               timestamptz,
  -- Request headers trusted as the client address, in order. Anything client-
  -- controllable (x-forwarded-for) is deliberately absent. Verified on the preview.
  identity_headers           text[] not null default array['cf-connecting-ip'],
  -- Random per-project salt for the connection hint (not in source control).
  ip_salt                    text not null default (gen_random_uuid()::text || gen_random_uuid()::text),
  per_connection_limit       integer not null default 5,    -- per 10 minutes
  unknown_identity_limit     integer not null default 10,   -- shared bucket when no trusted header, per 10 minutes
  emergency_hourly_ceiling   integer not null default 150,  -- all public inserts per hour (resource backstop)
  email_daily_cap            integer not null default 80,   -- Resend free: 100/day (headroom for admin login email)
  email_monthly_cap          integer not null default 2500, -- Resend free: 3,000/month
  updated_at                 timestamptz not null default now()
);
insert into private.r12_settings (id) values (1) on conflict (id) do nothing;
revoke all on table private.r12_settings from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 1. leads: inquiry type + contact topic
-- ---------------------------------------------------------------------
alter table public.leads add column if not exists inquiry_type text not null default 'estimate';
alter table public.leads add column if not exists contact_topic text;
alter table public.leads add column if not exists ip_hint text;

alter table public.leads drop constraint if exists leads_inquiry_type_check;
alter table public.leads add constraint leads_inquiry_type_check
  check (inquiry_type in ('estimate', 'contact'));

alter table public.leads drop constraint if exists leads_contact_topic_len;
alter table public.leads add constraint leads_contact_topic_len
  check (contact_topic is null or char_length(contact_topic) <= 80);

-- A general message has no phone requirement, vehicle, city or damage category.
-- Relax column-level NOT NULLs (no-ops where a column is already nullable) and move
-- the estimate requirements into type-aware constraints. NOT VALID: existing rows are
-- not re-checked at creation. Both hold for every historical row (all are estimates
-- and phone was NOT NULL), so later admin UPDATEs of those rows stay valid; the
-- preflight counts violations to confirm.
alter table public.leads alter column phone drop not null;
alter table public.leads alter column vehicle_year drop not null;
alter table public.leads alter column vehicle_make drop not null;
alter table public.leads alter column vehicle_model drop not null;
alter table public.leads alter column city drop not null;
alter table public.leads alter column damage_type drop not null;
alter table public.leads alter column pay_type drop not null;
alter table public.leads alter column drivable drop not null;

alter table public.leads drop constraint if exists leads_estimate_requires_phone;
alter table public.leads add constraint leads_estimate_requires_phone
  check (inquiry_type <> 'estimate' or nullif(btrim(phone), '') is not null) not valid;

alter table public.leads drop constraint if exists leads_contact_requires_email_and_message;
alter table public.leads add constraint leads_contact_requires_email_and_message
  check (inquiry_type <> 'contact'
         or (nullif(btrim(email), '') is not null and nullif(btrim(what_happened), '') is not null)) not valid;

-- Revision 2: length limits are enforced on public inserts only (trigger below),
-- never as a table CHECK, so an admin status update of an old long row cannot fail.
alter table public.leads drop constraint if exists leads_public_field_lengths;

create index if not exists leads_inquiry_type_idx on public.leads (inquiry_type);
create index if not exists leads_ip_hint_created_idx on public.leads (ip_hint, created_at desc);
create index if not exists leads_created_at_idx on public.leads (created_at desc);

-- ---------------------------------------------------------------------
-- 2. Public-insert hardening + rate limits
-- ---------------------------------------------------------------------

-- Pseudonymous connection hint: SHA-256 of (random project salt || client address)
-- taken ONLY from the trusted headers in settings. Not anonymous: anyone holding the
-- salt can recover an IPv4 address by enumeration. Null when no trusted header.
create or replace function private.r12_client_ip_hint()
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  h jsonb;
  ip text;
  hdr text;
  s private.r12_settings;
begin
  select * into s from private.r12_settings where id = 1;
  begin
    h := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    h := null;
  end;
  if h is null or s is null then
    return null;
  end if;
  foreach hdr in array s.identity_headers loop
    ip := nullif(btrim(h ->> hdr), '');
    exit when ip is not null;
  end loop;
  if ip is null or char_length(ip) > 64 then
    return null;
  end if;
  return left(encode(sha256(convert_to(s.ip_salt || '|' || lower(ip), 'UTF8')), 'hex'), 32);
end;
$$;

-- Counts across RLS (public roles cannot SELECT leads), hence SECURITY DEFINER.
-- A transaction-scoped advisory lock per identity serializes concurrent inserts from
-- the same connection, so parallel requests cannot all pass the same count.
create or replace function private.r12_assert_inquiry_rate(p_ip_hint text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s private.r12_settings;
  v_bucket_limit integer;
begin
  select * into s from private.r12_settings where id = 1;
  perform pg_advisory_xact_lock(hashtextextended('r12-rate:' || coalesce(p_ip_hint, 'unknown'), 0));

  v_bucket_limit := case when p_ip_hint is null then s.unknown_identity_limit else s.per_connection_limit end;
  if (select count(*) from public.leads
       where ip_hint is not distinct from p_ip_hint
         and created_at > now() - interval '10 minutes') >= v_bucket_limit then
    raise exception 'inquiry_rate_limited'
      using errcode = 'P0001',
            hint = 'Too many requests from this connection. Please call or text (858) 239-9921.';
  end if;

  -- Emergency backstop against bulk resource consumption (about 30x normal volume).
  -- Not the ordinary customer limit: it only trips during a distributed flood.
  if (select count(*) from public.leads where created_at > now() - interval '1 hour') >= s.emergency_hourly_ceiling then
    raise exception 'inquiry_capacity_exceeded'
      using errcode = 'P0001',
            hint = 'The request form is temporarily unavailable. Please call or text (858) 239-9921.';
  end if;
end;
$$;

-- Runs as the inserting role (SECURITY INVOKER) so current_user identifies the
-- caller. Applies to anon AND authenticated: being signed in is not admin authority,
-- and no admin workflow inserts leads. service_role / postgres are untouched.
create or replace function private.r12_leads_before_public_insert()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('anon', 'authenticated') then
    new.id := gen_random_uuid();
    new.status := 'new';
    new.notes := null;
    new.created_at := now();
    new.updated_at := now();

    if char_length(coalesce(new.name, '')) > 200
       or char_length(coalesce(new.phone, '')) > 40
       or char_length(coalesce(new.email, '')) > 254
       or char_length(coalesce(new.what_happened, '')) > 5000
       or char_length(coalesce(new.vehicle_year, '')) > 10
       or char_length(coalesce(new.vehicle_make, '')) > 60
       or char_length(coalesce(new.vehicle_model, '')) > 60
       or char_length(coalesce(new.city, '')) > 100
       or char_length(coalesce(new.source_url, '')) > 500
       or char_length(coalesce(new.user_agent, '')) > 500
       or coalesce(array_length(new.photo_paths, 1), 0) > 20
       or exists (select 1 from unnest(coalesce(new.photo_paths, '{}'::text[])) p where char_length(p) > 300)
    then
      raise exception 'inquiry_field_too_long'
        using errcode = '22001',
              hint = 'One of the fields is too long.';
    end if;

    new.ip_hint := private.r12_client_ip_hint();
    perform private.r12_assert_inquiry_rate(new.ip_hint);
  end if;
  return new;
end;
$$;

revoke all on function private.r12_client_ip_hint() from public;
revoke all on function private.r12_assert_inquiry_rate(text) from public;
revoke all on function private.r12_leads_before_public_insert() from public;
grant execute on function private.r12_client_ip_hint() to anon, authenticated;
grant execute on function private.r12_assert_inquiry_rate(text) to anon, authenticated;

-- Read-only identity diagnostic (revision 3). Lets the operator verify, WITHOUT
-- submitting any inquiry, that the trusted header reaches the database and that
-- forged forwarding headers do not change the identity. Returns header NAMES that
-- are present and the first 8 hex characters of the caller's own connection hint;
-- never an address, never stored, no writes.
create or replace function public.r12_connection_check()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  h jsonb;
  s private.r12_settings;
  hdr text;
  v_trusted text;
begin
  select * into s from private.r12_settings where id = 1;
  begin
    h := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    h := null;
  end;
  if s is not null and h is not null then
    foreach hdr in array s.identity_headers loop
      if nullif(btrim(h ->> hdr), '') is not null then
        v_trusted := hdr;
        exit;
      end if;
    end loop;
  end if;
  return jsonb_build_object(
    'trusted_header', v_trusted,
    'hint8', left(private.r12_client_ip_hint(), 8),
    'headers_present', (
      select coalesce(jsonb_agg(k order by k), '[]'::jsonb)
      from unnest(array['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for', 'true-client-ip', 'x-client-ip', 'forwarded']) k
      where h ? k)
  );
end;
$$;
revoke all on function public.r12_connection_check() from public;
grant execute on function public.r12_connection_check() to anon, authenticated;

drop trigger if exists r12_leads_before_public_insert on public.leads;
create trigger r12_leads_before_public_insert
  before insert on public.leads
  for each row execute function private.r12_leads_before_public_insert();

-- ---------------------------------------------------------------------
-- 3. Notification outbox
-- ---------------------------------------------------------------------
create table if not exists public.lead_notifications (
  id                  bigint generated always as identity primary key,
  lead_id             uuid not null references public.leads (id) on delete cascade,
  kind                text not null default 'new_inquiry' check (kind in ('new_inquiry')),
  -- pending:      waiting for (re)delivery (deferred_reason says why, if deferred)
  -- sending:      claimed by one Edge Function invocation (claim_token)
  -- sent:         accepted by the email provider (NOT proof of inbox delivery)
  -- failed:       gave up; provider definitely did not accept
  -- needs_review: a send may have been accepted but was never confirmed, and the
  --               provider's 24 h idempotency window has passed: not re-sent automatically
  -- suppressed:   inquiry predates the activation boundary: never emailed
  status              text not null default 'pending'
                      check (status in ('pending', 'sending', 'sent', 'failed', 'needs_review', 'suppressed')),
  idempotency_key     text not null unique,
  attempts            integer not null default 0,
  max_attempts        integer not null default 6,
  next_attempt_at     timestamptz not null default now(),
  last_attempt_at     timestamptz,
  claim_token         uuid,
  payload             jsonb,               -- immutable once stored: every retry sends exactly this
  first_send_at       timestamptz,         -- first time the idempotency key was presented to the provider
  -- Sends that may have been accepted but were never confirmed: incremented just
  -- before each provider call, decremented when the provider definitely did NOT
  -- accept, zeroed on acceptance. > 0 means a duplicate is possible.
  uncertain_sends     integer not null default 0,
  deferred_reason     text check (deferred_reason is null or deferred_reason in ('email_capacity', 'provider_rate_limit')),
  provider            text,
  provider_message_id text,
  accepted_at         timestamptz,
  last_error          text check (last_error is null or char_length(last_error) <= 500),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (lead_id, kind)
);

create index if not exists lead_notifications_due_idx
  on public.lead_notifications (status, next_attempt_at);
create index if not exists lead_notifications_accepted_idx
  on public.lead_notifications (accepted_at) where accepted_at is not null;

alter table public.lead_notifications enable row level security;

-- Supabase grants new public tables to anon/authenticated by default: undo that.
revoke all on table public.lead_notifications from public, anon, authenticated;
grant select on table public.lead_notifications to authenticated;

-- Revision 2: no separate admin list. A signed-in user can see a notification row
-- exactly when the EXISTING leads SELECT policy lets them see its lead (the subquery
-- runs under the caller's RLS). One authoritative admin model; it cannot diverge.
drop function if exists private.r12_is_inquiry_admin();
drop policy if exists admin_can_select_lead_notifications on public.lead_notifications;
create policy admin_can_select_lead_notifications
  on public.lead_notifications
  for select
  to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_notifications.lead_id));

-- ---------------------------------------------------------------------
-- 4. Activation switch, dispatch, enqueue trigger, sweep + reconciliation
-- ---------------------------------------------------------------------

-- Owner-operated switch (SQL editor). true: sets the activation boundary on first
-- enable and suppresses jobs for earlier inquiries. false: kill switch; leads keep
-- saving, jobs stay queued, nothing new is handed to the provider.
create or replace function private.r12_set_notifications(p_enabled boolean)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s private.r12_settings;
begin
  update private.r12_settings
     set notifications_enabled = p_enabled,
         notify_since = case when p_enabled then coalesce(notify_since, now()) else notify_since end,
         updated_at = now()
   where id = 1
  returning * into s;
  if p_enabled then
    update public.lead_notifications
       set status = 'suppressed',
           last_error = 'inquiry received before email notifications were activated',
           updated_at = now()
     where status = 'pending' and created_at < s.notify_since;
  end if;
  return format('notifications_enabled=%s notify_since=%s', s.notifications_enabled, s.notify_since);
end;
$$;
revoke all on function private.r12_set_notifications(boolean) from public, anon, authenticated, service_role;

-- Returns the pg_net request id, or null when notifications are not active.
create or replace function private.r12_dispatch_lead_notifications(p_notification_id bigint default null)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_url text;
  v_secret text;
begin
  if not coalesce((select notifications_enabled from private.r12_settings where id = 1), false) then
    return null;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'lead_notify_url' limit 1;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'lead_notify_secret' limit 1;
  if v_url is null or v_secret is null then
    return null;
  end if;
  return net.http_post(
    url := v_url,
    body := jsonb_build_object('notification_id', p_notification_id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-lead-notify-secret', v_secret),
    timeout_milliseconds := 10000
  );
end;
$$;

-- AFTER INSERT only: status changes and note edits (UPDATEs) never notify.
-- Never blocks or rolls back the customer's inquiry: any failure here is logged
-- as a warning and the lead is kept; the sweep's reconciliation re-creates the job.
create or replace function private.r12_enqueue_lead_notification()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id bigint;
begin
  begin
    insert into public.lead_notifications (lead_id, kind, idempotency_key)
    values (new.id, 'new_inquiry', 'lead-' || new.id::text || '-new_inquiry')
    on conflict do nothing
    returning id into v_id;
  exception when others then
    raise warning 'r12: could not enqueue notification for lead %: %', new.id, sqlerrm;
    return null;
  end;
  if v_id is not null then
    begin
      perform private.r12_dispatch_lead_notifications(v_id);
    exception when others then
      raise warning 'r12: dispatch deferred to sweep for notification %: %', v_id, sqlerrm;
    end;
  end if;
  return null;
end;
$$;

revoke all on function private.r12_dispatch_lead_notifications(bigint) from public;
revoke all on function private.r12_enqueue_lead_notification() from public;

drop trigger if exists r12_leads_enqueue_notification on public.leads;
create trigger r12_leads_enqueue_notification
  after insert on public.leads
  for each row execute function private.r12_enqueue_lead_notification();

-- Re-creates missing jobs for inquiries at/after the activation boundary (bounded:
-- last 7 days, 25 per run, older than 2 minutes so the insert trigger is not raced).
-- Returns the number of jobs recovered.
create or replace function private.r12_reconcile_missing_notifications()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s private.r12_settings;
  v_count integer;
begin
  select * into s from private.r12_settings where id = 1;
  if s.notify_since is null then
    return 0;
  end if;
  insert into public.lead_notifications (lead_id, kind, idempotency_key, created_at)
  select l.id, 'new_inquiry', 'lead-' || l.id::text || '-new_inquiry', l.created_at
    from public.leads l
   where l.created_at >= s.notify_since
     and l.created_at >= now() - interval '7 days'
     and l.created_at <= now() - interval '2 minutes'
     and not exists (select 1 from public.lead_notifications n where n.lead_id = l.id and n.kind = 'new_inquiry')
   order by l.created_at
   limit 25
  on conflict do nothing;
  get diagnostics v_count = row_count;
  if v_count > 0 then
    raise warning 'r12: recovered % missing notification job(s)', v_count;
  end if;
  return v_count;
end;
$$;
revoke all on function private.r12_reconcile_missing_notifications() from public;

-- Sweep (every 5 minutes): reconcile, then call the Edge Function only when due.
create or replace function private.r12_sweep_lead_notifications()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not coalesce((select notifications_enabled from private.r12_settings where id = 1), false) then
    return;
  end if;
  perform private.r12_reconcile_missing_notifications();
  if exists (
    select 1 from public.lead_notifications
    where (status = 'pending' and next_attempt_at <= now())
       or (status = 'sending' and last_attempt_at < now() - interval '10 minutes')
  ) then
    perform private.r12_dispatch_lead_notifications(null);
  end if;
end;
$$;
revoke all on function private.r12_sweep_lead_notifications() from public;

select cron.schedule(
  'r1-2-lead-notification-sweep',
  '*/5 * * * *',
  'select private.r12_sweep_lead_notifications()'
);

-- ---------------------------------------------------------------------
-- 5. RPCs for the Edge Function (service_role only)
-- ---------------------------------------------------------------------

-- Old signature from revision 1 (never deployed): remove if present.
drop function if exists public.r12_record_lead_notification(bigint, text, text, text, integer);

-- Claims due notifications. Order of operations:
--   kill switch -> suppress pre-boundary jobs -> settle exhausted / ambiguous rows
--   -> outbound capacity (defer without consuming attempts) -> claim with a fresh
--   claim_token (FOR UPDATE SKIP LOCKED). A row stuck in 'sending' for 10+ minutes
--   is reclaimable; its old token becomes invalid, so the stale worker cannot
--   store a payload, start a send or record an outcome for the newer attempt.
create or replace function public.r12_claim_lead_notifications(
  p_notification_id bigint default null,
  p_limit integer default 10
)
returns setof public.lead_notifications
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s private.r12_settings;
  v_used_day integer;
  v_used_month integer;
  v_room integer;
  v_free_at timestamptz;
begin
  select * into s from private.r12_settings where id = 1;
  if s is null or not s.notifications_enabled or s.notify_since is null then
    return;
  end if;

  -- Revision 4: serialize claims. Capacity is counted and reserved (rows set to
  -- 'sending') under one transaction-scoped lock, so concurrent invocations cannot
  -- both see the same free capacity. Under READ COMMITTED each statement after the
  -- lock sees the previous claimer's committed 'sending' rows. Held only for the
  -- duration of this function's transaction (milliseconds); sending happens later,
  -- outside the lock, in the Edge Function.
  perform pg_advisory_xact_lock(hashtextextended('r12-claim', 0));

  update public.lead_notifications
     set status = 'suppressed', updated_at = now(),
         last_error = 'inquiry received before email notifications were activated'
   where status = 'pending' and created_at < s.notify_since;

  -- A send may have been accepted but never confirmed, and Resend's 24 h idempotency
  -- window has (nearly) passed: re-sending could duplicate. Park for reconciliation.
  update public.lead_notifications
     set status = 'needs_review', updated_at = now(),
         last_error = left(coalesce(last_error, '') || ' | unconfirmed send older than 23 h: not re-sent automatically', 500)
   where uncertain_sends > 0
     and first_send_at < now() - interval '23 hours'
     and (status = 'pending' or (status = 'sending' and last_attempt_at < now() - interval '10 minutes'));

  update public.lead_notifications
     set status = case when uncertain_sends > 0 then 'needs_review' else 'failed' end,
         updated_at = now(),
         last_error = left(coalesce(last_error, 'no error recorded') || ' | gave up after ' || attempts || ' attempts', 500)
   where attempts >= max_attempts
     and (status = 'pending' or (status = 'sending' and last_attempt_at < now() - interval '10 minutes'));

  -- Outbound capacity: accepted in the window plus in-flight claims.
  select count(*) filter (where accepted_at > now() - interval '24 hours' or status = 'sending'),
         count(*) filter (where accepted_at > now() - interval '31 days' or status = 'sending')
    into v_used_day, v_used_month
    from public.lead_notifications
   where accepted_at > now() - interval '31 days' or status = 'sending';
  v_room := least(s.email_daily_cap - v_used_day, s.email_monthly_cap - v_used_month,
                  greatest(1, least(coalesce(p_limit, 10), 25)));

  if v_room <= 0 then
    select case when s.email_daily_cap - v_used_day <= 0
                then min(accepted_at) filter (where accepted_at > now() - interval '24 hours') + interval '24 hours'
                else min(accepted_at) filter (where accepted_at > now() - interval '31 days') + interval '31 days' end
      into v_free_at
      from public.lead_notifications where accepted_at > now() - interval '31 days';
    update public.lead_notifications
       set deferred_reason = 'email_capacity',
           next_attempt_at = greatest(coalesce(v_free_at, now() + interval '1 hour'), now() + interval '5 minutes'),
           updated_at = now()
     where status = 'pending' and next_attempt_at <= now()
       and (p_notification_id is null or id = p_notification_id);
    return;
  end if;

  return query
  update public.lead_notifications n
     set status = 'sending',
         attempts = n.attempts + 1,
         claim_token = gen_random_uuid(),
         deferred_reason = null,
         last_attempt_at = now(),
         updated_at = now()
   where n.id in (
     select c.id from public.lead_notifications c
      where (p_notification_id is null or c.id = p_notification_id)
        and c.attempts < c.max_attempts
        and c.created_at >= s.notify_since
        and ((c.status = 'pending' and c.next_attempt_at <= now())
             or (c.status = 'sending' and c.last_attempt_at < now() - interval '10 minutes'))
      order by c.id
      limit v_room
      for update skip locked
   )
  returning n.*;
end;
$$;

-- Called immediately before contacting the provider. Stores the candidate payload
-- only if none is stored yet, marks the attempt as possibly-delivered, and returns
-- the STORED payload (so retries are byte-identical). Returns null, meaning "do not
-- send", when the token is stale, the row is no longer 'sending', or the kill
-- switch is off.
create or replace function public.r12_begin_lead_notification_send(
  p_id bigint,
  p_claim_token uuid,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payload jsonb;
begin
  if not coalesce((select notifications_enabled from private.r12_settings where id = 1), false) then
    return null;
  end if;
  update public.lead_notifications
     set payload = coalesce(payload, p_payload),
         first_send_at = coalesce(first_send_at, now()),
         uncertain_sends = uncertain_sends + 1,
         updated_at = now()
   where id = p_id
     and claim_token = p_claim_token
     and status = 'sending'
  returning payload into v_payload;
  return v_payload;
end;
$$;

-- Records the provider outcome for the claim identified by p_claim_token.
--   accepted  -> sent (provider accepted; not proof of inbox delivery)
--   retry     -> pending after p_retry_seconds; when out of attempts: failed, or
--                needs_review if any send may have been accepted
--   defer     -> pending, attempt refunded (provider rate limit / quota)
--   permanent -> failed, or needs_review if an earlier send may have been accepted
-- p_attempted: begin_send ran for this claim (the provider was contacted).
-- p_uncertain: the provider's answer does not exclude acceptance (timeout, 5xx).
-- A stale token (row reclaimed by a newer attempt) changes nothing.
create or replace function public.r12_record_lead_notification(
  p_id bigint,
  p_claim_token uuid,
  p_outcome text,
  p_provider_message_id text default null,
  p_error text default null,
  p_retry_seconds integer default 300,
  p_attempted boolean default true,
  p_uncertain boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_found boolean;
begin
  if p_outcome not in ('accepted', 'retry', 'defer', 'permanent') then
    raise exception 'invalid outcome %', p_outcome;
  end if;
  update public.lead_notifications n
     set uncertain_sends = case
                             when p_outcome = 'accepted' then 0
                             when coalesce(p_attempted, true) and not coalesce(p_uncertain, false)
                               then greatest(n.uncertain_sends - 1, 0)
                             else n.uncertain_sends
                           end,
         attempts = case when p_outcome = 'defer' then greatest(n.attempts - 1, 0) else n.attempts end,
         deferred_reason = case when p_outcome = 'defer' then 'provider_rate_limit' else null end,
         claim_token = null,
         provider = 'resend',
         provider_message_id = case when p_outcome = 'accepted' then left(p_provider_message_id, 200) else n.provider_message_id end,
         accepted_at = case when p_outcome = 'accepted' then now() else n.accepted_at end,
         last_error = case when p_outcome = 'accepted' then null else left(p_error, 500) end,
         next_attempt_at = case
                             when p_outcome in ('retry', 'defer') then now() + make_interval(secs => greatest(30, least(coalesce(p_retry_seconds, 300), 86400)))
                             else n.next_attempt_at
                           end,
         updated_at = now()
   where n.id = p_id
     and n.claim_token = p_claim_token
     and n.status = 'sending'
  returning true into v_found;

  if not coalesce(v_found, false) then
    return false;
  end if;

  -- Status from the updated counters.
  update public.lead_notifications n
     set status = case
                    when p_outcome = 'accepted' then 'sent'
                    when p_outcome = 'defer' then 'pending'
                    when p_outcome = 'retry' and n.attempts < n.max_attempts then 'pending'
                    when n.uncertain_sends > 0 then 'needs_review'
                    else 'failed'
                  end
   where n.id = p_id;
  return true;
end;
$$;

revoke all on function public.r12_claim_lead_notifications(bigint, integer) from public, anon, authenticated;
revoke all on function public.r12_begin_lead_notification_send(bigint, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.r12_record_lead_notification(bigint, uuid, text, text, text, integer, boolean, boolean) from public, anon, authenticated;
grant execute on function public.r12_claim_lead_notifications(bigint, integer) to service_role;
grant execute on function public.r12_begin_lead_notification_send(bigint, uuid, jsonb) to service_role;
grant execute on function public.r12_record_lead_notification(bigint, uuid, text, text, text, integer, boolean, boolean) to service_role;
