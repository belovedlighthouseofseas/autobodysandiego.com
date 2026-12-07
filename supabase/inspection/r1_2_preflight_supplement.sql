-- =====================================================================
-- R1.2 PREFLIGHT SUPPLEMENT (read-only) — collects ONLY what the completed
-- 2026-12-05 dashboard preflight did not: extension AVAILABILITY (not just
-- installation), enum labels, leads indexes, server version, plus three small
-- facts the production apply script relies on.
--
-- ONE SELECT statement -> one row, one column "r12_supplement" (JSON).
-- No customer rows (counts only), no secret values, no auth user data. No writes.
-- Expected runtime: well under a second.
-- =====================================================================
select jsonb_build_object(
  'server_version', current_setting('server_version'),

  -- not installed vs unavailable: pg_available_extensions lists what CAN be installed
  'extensions_available', (
    select coalesce(jsonb_agg(jsonb_build_object('name', name, 'default_version', default_version, 'installed_version', installed_version) order by name), '[]'::jsonb)
    from pg_available_extensions where name in ('pg_net', 'pg_cron', 'supabase_vault', 'pgcrypto')),

  -- enum labels for the enum-typed leads columns (contact form sends preferred_contact 'email')
  'leads_enums', (
    select jsonb_object_agg(t.typname, (select jsonb_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid))
    from pg_type t
    where t.typtype = 'e'
      and t.typname in (select udt_name from information_schema.columns where table_schema = 'public' and table_name = 'leads')),

  'leads_indexes', (
    select coalesce(jsonb_agg(jsonb_build_object('name', indexname, 'def', indexdef) order by indexname), '[]'::jsonb)
    from pg_indexes where schemaname = 'public' and tablename = 'leads'),

  -- schemas the migration creates or uses
  'schemas', (
    select coalesce(jsonb_agg(nspname order by nspname), '[]'::jsonb) from pg_namespace
    where nspname in ('private', 'net', 'cron', 'vault', 'extensions')),

  'r12_functions', (
    select coalesce(jsonb_agg(n.nspname || '.' || p.proname), '[]'::jsonb)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname like 'r12\_%'),
  'conflicting_index_names', (
    select coalesce(jsonb_agg(indexname), '[]'::jsonb) from pg_indexes
    where indexname in ('leads_inquiry_type_idx', 'leads_ip_hint_created_idx', 'leads_created_at_idx', 'lead_notifications_due_idx', 'lead_notifications_accepted_idx')),

  -- the existing UPDATE trigger's function (confirms it only touches updated_at)
  'set_updated_at_def', (
    select pg_get_functiondef(p.oid) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'set_updated_at' limit 1),

  -- Supabase default privileges for new functions/tables in public (explains why the
  -- migration explicitly revokes EXECUTE on the service-only RPCs)
  'public_default_acl', (
    select coalesce(jsonb_agg(jsonb_build_object('owner', pg_get_userbyid(defaclrole), 'objtype', defaclobjtype, 'acl', defaclacl::text)), '[]'::jsonb)
    from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace where n.nspname = 'public'),

  -- the role the SQL Editor runs as, and whether it may create the extensions
  'editor_role', current_user,
  'editor_can_create_in_db', has_database_privilege(current_user, current_database(), 'CREATE'),

  -- remaining volume counts (no row data)
  'phone_over_40',  (select count(*) from public.leads where char_length(coalesce(phone::text, '')) > 40),
  'email_over_254', (select count(*) from public.leads where char_length(coalesce(email::text, '')) > 254),
  'created_last_24h', (select count(*) from public.leads where created_at > now() - interval '24 hours'),
  'max_per_day_last_90d', (select coalesce(max(c), 0) from (select count(*) c from public.leads
                             where created_at > now() - interval '90 days' group by date_trunc('day', created_at)) d)
) as r12_supplement;
