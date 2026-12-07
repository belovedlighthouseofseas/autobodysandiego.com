-- =====================================================================
-- R1.2 rollback, LEVEL C — remove the R1.2 database objects.
-- Last resort. Run Level B (20261206000000_r1_2_rollback.sql) first.
--
-- Before running: put the website back on the R1.1 frontend (Vercel Instant
-- Rollback), and EXPORT the notification history if it matters:
--   select * from public.lead_notifications order by id;   (CSV download)
--
-- Data preservation: every lead row, inquiry_type, contact_topic and ip_hint are
-- KEPT (dropping them would erase which rows are general contact messages).
-- The relaxed NOT NULLs are not re-imposed (contact rows would violate them).
-- The lead_notifications outbox IS dropped.
-- =====================================================================

do $$
begin
  perform cron.unschedule('r1-2-lead-notification-sweep');
exception when others then
  null;
end;
$$;

drop trigger if exists r12_leads_enqueue_notification on public.leads;
drop trigger if exists r12_leads_before_public_insert on public.leads;

drop function if exists public.r12_claim_lead_notifications(bigint, integer);
drop function if exists public.r12_begin_lead_notification_send(bigint, uuid, jsonb);
drop function if exists public.r12_record_lead_notification(bigint, uuid, text, text, text, integer, boolean, boolean);
drop function if exists public.r12_record_lead_notification(bigint, text, text, text, integer);
drop function if exists private.r12_sweep_lead_notifications();
drop function if exists private.r12_reconcile_missing_notifications();
drop function if exists private.r12_enqueue_lead_notification();
drop function if exists private.r12_dispatch_lead_notifications(bigint);
drop function if exists private.r12_set_notifications(boolean);
drop function if exists private.r12_leads_before_public_insert();
drop function if exists private.r12_assert_inquiry_rate(text);
drop function if exists public.r12_connection_check();
drop function if exists private.r12_client_ip_hint();
drop function if exists private.r12_is_inquiry_admin();

drop table if exists public.lead_notifications;
drop table if exists private.r12_settings;

alter table public.leads drop constraint if exists leads_estimate_requires_phone;
alter table public.leads drop constraint if exists leads_contact_requires_email_and_message;
alter table public.leads drop constraint if exists leads_public_field_lengths;
drop index if exists public.leads_ip_hint_created_idx;
-- leads_created_at_idx is NOT dropped: it pre-exists in production (identical definition,
-- confirmed by the 2026-12-05 supplement); the migration's create-if-not-exists skipped it.

-- Kept on purpose: leads.inquiry_type, leads.contact_topic, leads.ip_hint,
-- leads_inquiry_type_check, leads_contact_topic_len, leads_inquiry_type_idx,
-- schema private (now empty), extensions pg_net / pg_cron (shared, harmless).

delete from vault.secrets where name in ('lead_notify_url', 'lead_notify_secret');
