-- =====================================================================
-- R1.2 POST-MIGRATION VERIFICATION (read-only). One SELECT, one row, column
-- "r12_verify": a JSON object of named checks, each true when correct, plus
-- "all_ok". No customer rows, no secret values.
-- Run in the SQL Editor right after r1_2_apply_production.sql commits, and again any
-- time to confirm the dormant state.
--
-- Live inquiries are expected: an inquiry submitted after the migration correctly gets
-- ONE queued job (status 'pending'). That is not backfill and must NOT be deleted.
-- Backfill would be a job for a lead created BEFORE the migration; that is what is checked.
-- migration_at = private.r12_settings.updated_at, written by the migration transaction
-- and unchanged until notifications are first enabled (only valid while dormant).
-- =====================================================================
with m as (
  select updated_at as migration_at from private.r12_settings where id = 1
),
c as (
  select
    to_regclass('public.lead_notifications') is not null                                             as outbox_exists,
    to_regclass('private.r12_settings') is not null                                                  as settings_exists,
    not exists (select 1 from public.lead_notifications n join public.leads l on l.id = n.lead_id
                where l.created_at < (select migration_at from m))                                   as no_backfill_of_pre_migration_leads,
    (select count(*) = 0 from public.leads l where l.created_at >= (select migration_at from m)
       and not exists (select 1 from public.lead_notifications n where n.lead_id = l.id))             as every_new_inquiry_has_one_job,
    (select count(*) = 0 from public.lead_notifications where status <> 'pending')                   as dormant_jobs_all_pending,
    (select not notifications_enabled and notify_since is null from private.r12_settings where id = 1) as dormant,
    not exists (select 1 from vault.secrets where name in ('lead_notify_url', 'lead_notify_secret')) as no_dispatch_secrets,
    exists (select 1 from pg_extension where extname = 'pg_net')                                     as pg_net_installed,
    exists (select 1 from pg_extension where extname = 'pg_cron')                                    as pg_cron_installed,
    exists (select 1 from cron.job where jobname = 'r1-2-lead-notification-sweep' and schedule = '*/5 * * * *' and active) as sweep_scheduled,
    (select count(*) = 2 from pg_trigger where tgrelid = 'public.leads'::regclass
       and tgname in ('r12_leads_before_public_insert', 'r12_leads_enqueue_notification'))           as r12_triggers_present,
    exists (select 1 from pg_trigger where tgrelid = 'public.leads'::regclass and tgname = 'leads_set_updated_at') as existing_trigger_kept,
    (select count(*) = 3 from pg_policies where schemaname = 'public' and tablename = 'leads')       as leads_policies_unchanged_count,
    exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'leads'
              and column_name = 'inquiry_type' and is_nullable = 'NO' and column_default like '''estimate''%') as inquiry_type_default_estimate,
    (select is_nullable = 'YES' from information_schema.columns where table_schema = 'public' and table_name = 'leads' and column_name = 'phone') as phone_relaxed,
    (select relrowsecurity from pg_class where oid = 'public.lead_notifications'::regclass)           as outbox_rls_on,
    not has_table_privilege('anon', 'public.lead_notifications', 'SELECT')                           as anon_cannot_read_outbox,
    not has_table_privilege('anon', 'private.r12_settings', 'SELECT')
      and not has_table_privilege('authenticated', 'private.r12_settings', 'SELECT')                 as settings_private,
    not has_function_privilege('anon', 'public.r12_claim_lead_notifications(bigint, integer)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.r12_claim_lead_notifications(bigint, integer)', 'EXECUTE') as claim_service_only,
    not has_function_privilege('service_role', 'private.r12_set_notifications(boolean)', 'EXECUTE')  as switch_owner_only,
    (select count(*) from public.leads)                                                              as leads_total
)
select jsonb_build_object(
  'checks', to_jsonb(c) - 'leads_total',
  'leads_total', c.leads_total,
  -- informational: inquiries received since the migration (each must have exactly one pending job)
  'migration_at', (select migration_at from m),
  'inquiries_since_migration', (select count(*) from public.leads where created_at >= (select migration_at from m)),
  'jobs_queued', (select count(*) from public.lead_notifications),
  -- informational: true until step 5a's revoke, false afterwards (not part of all_ok)
  'connection_check_enabled', has_function_privilege('anon', 'public.r12_connection_check()', 'EXECUTE'),
  'all_ok', (select bool_and(v::boolean) from jsonb_each_text(to_jsonb(c) - 'leads_total') t(k, v))
) as r12_verify
from c;
