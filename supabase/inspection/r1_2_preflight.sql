-- R1.2 preflight — READ-ONLY inspection of project opwpvpxgjgdnfckhxzyu.
-- Run before applying the R1.2 migration. Prints names and definitions only:
-- no customer data, no secret values.

-- 1. leads columns, types, nullability, defaults
select column_name, data_type, udt_name, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'leads'
order by ordinal_position;

-- 2. Existing constraints on leads
select conname, pg_get_constraintdef(oid) as definition
from pg_constraint where conrelid = 'public.leads'::regclass order by conname;

-- 3. RLS policies on leads, lead_notifications and storage.objects (lead-photos)
select schemaname, tablename, policyname, roles, cmd, qual, with_check
from pg_policies
where (schemaname = 'public' and tablename in ('leads', 'lead_notifications'))
   or (schemaname = 'storage' and tablename = 'objects')
order by schemaname, tablename, policyname;

-- 4. Triggers on leads
select tgname, pg_get_triggerdef(oid) as definition
from pg_trigger where tgrelid = 'public.leads'::regclass and not tgisinternal;

-- 5. Extensions relevant to R1.2
select extname, extversion, extnamespace::regnamespace as schema
from pg_extension where extname in ('pg_net', 'pg_cron', 'supabase_vault', 'pgcrypto');

-- 6. Existing notification-like tables / functions (reuse check)
select table_schema, table_name from information_schema.tables
where table_name ilike any (array['%notif%', '%outbox%', '%email%', '%contact%', '%otp%'])
  and table_schema not in ('pg_catalog', 'information_schema');
select n.nspname as schema, p.proname as function
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.proname ilike any (array['%notif%', '%email%', '%lead%', '%admin%'])
  and n.nspname not in ('pg_catalog', 'information_schema', 'extensions', 'graphql', 'graphql_public', 'pgsodium', 'vault', 'storage', 'auth', 'realtime', 'net', 'cron');

-- 7. Database webhooks / pg_net triggers already present
select event_object_table, trigger_name, action_statement
from information_schema.triggers
where action_statement ilike '%http_request%' or action_statement ilike '%net.%';

-- 8. Scheduled jobs (names only)
select jobid, jobname, schedule from cron.job;   -- errors if pg_cron is not installed yet: fine

-- 9. Vault secret NAMES only (never select decrypted_secret here)
select name, created_at from vault.secrets order by name;

-- 10. Lead counts by status (no personal data)
select status, count(*) from public.leads group by status order by status;

-- ---------------------------------------------------------------------
-- Revision 2 additions (Forge review). Still read-only; counts and definitions only.
-- ---------------------------------------------------------------------

-- 11. Table grants on leads (which roles may INSERT/SELECT/UPDATE/DELETE)
select grantee, string_agg(privilege_type, ',' order by privilege_type) as privileges
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'leads'
group by grantee order by grantee;

-- 12. Is RLS enabled / forced on leads?
select relname, relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.leads'::regclass;

-- 13. Administrator model: full definitions of every policy and function that decides admin access
select policyname, cmd, roles, qual, with_check from pg_policies
where schemaname = 'public' and tablename in ('leads', 'admin_verifications');
select n.nspname as schema, p.proname, pg_get_functiondef(p.oid) as definition
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'private') and p.proname ilike any (array['%admin%', '%allow%']);
select column_name, data_type from information_schema.columns
where table_schema = 'public' and table_name = 'admin_verifications' order by ordinal_position;

-- 14. Historical rows that would violate R1.2 rules (COUNTS ONLY, no data)
select
  count(*) filter (where nullif(btrim(phone), '') is null)                         as estimate_without_phone,
  count(*) filter (where char_length(coalesce(name, '')) > 200)                    as name_over_200,
  count(*) filter (where char_length(coalesce(what_happened, '')) > 5000)          as message_over_5000,
  count(*) filter (where coalesce(array_length(photo_paths, 1), 0) > 20)           as photos_over_20,
  count(*) filter (where created_at > now() - interval '10 minutes')               as last_10_min,
  count(*) filter (where created_at > now() - interval '1 hour')                   as last_hour,
  max(created_at)                                                                  as newest_lead_at
from public.leads;

-- 15. Column types that the trigger assigns (status enum name, id default, ip_hint presence)
select column_name, udt_name, column_default from information_schema.columns
where table_schema = 'public' and table_name = 'leads'
  and column_name in ('id', 'status', 'notes', 'created_at', 'updated_at', 'ip_hint', 'user_agent', 'source_url');

-- 16. Storage bucket limits for lead-photos (public upload surface)
select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'lead-photos';

-- 17. Objects R1.2 would create: must not already exist with a different shape
select to_regclass('public.lead_notifications') as outbox, to_regclass('private.r12_settings') as settings,
       to_regnamespace('private') as private_schema;

-- 18. Role used by the API for signed-in users vs anon (confirms current_user names)
select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role', 'authenticator');
