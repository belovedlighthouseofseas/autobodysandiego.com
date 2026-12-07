-- =====================================================================
-- R1.2 PRODUCTION PREFLIGHT, SQL Editor edition (read-only)
-- Project: opwpvpxgjgdnfckhxzyu  ·  Run by: Kepler in Supabase Dashboard → SQL Editor
--
-- WHAT IT IS: ONE SELECT statement. It reads system catalogs only and returns
-- ONE row with ONE column, "r12_preflight", containing a JSON document.
--
-- READ-ONLY BY CONSTRUCTION:
--   * a single SELECT; no INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/GRANT, no DO block;
--   * only catalog reads and built-in describe functions (pg_get_*, has_*_privilege,
--     query_to_xml for the optional pg_cron table);
--   * the SQL Editor may still show "Success. No rows returned" for other scripts:
--     this one returns exactly 1 row.
--
-- DATA IT DOES NOT RETURN:
--   * no customer rows: leads are reported as COUNTS only (no names, phones, emails, text);
--   * no secret values: Vault returns secret NAMES only (decrypted_secret is never read);
--   * no auth user list: only the number of auth users;
--   * policy and function definitions ARE returned (they contain the admin allowlist
--     addresses, which are needed to verify the administrator model).
-- =====================================================================
select jsonb_build_object(
  'meta', jsonb_build_object(
    'preflight_version', 'r1.2-rev3',
    'generated_at', now(),
    'server_version', current_setting('server_version'),
    'database', current_database()
  ),

  -- 1. leads columns
  'leads_columns', (
    select jsonb_agg(jsonb_build_object(
             'name', column_name, 'type', data_type, 'udt', udt_name,
             'nullable', is_nullable, 'default', column_default) order by ordinal_position)
    from information_schema.columns
    where table_schema = 'public' and table_name = 'leads'),

  -- 2. enum labels for enum-typed leads columns
  'leads_enums', (
    select jsonb_object_agg(t.typname, (select jsonb_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid))
    from pg_type t
    where t.typtype = 'e'
      and t.typname in (select udt_name from information_schema.columns where table_schema = 'public' and table_name = 'leads')),

  -- 3. constraints and indexes on leads
  'leads_constraints', (
    select jsonb_agg(jsonb_build_object('name', conname, 'type', contype, 'validated', convalidated, 'def', pg_get_constraintdef(oid)) order by conname)
    from pg_constraint where conrelid = to_regclass('public.leads')),
  'leads_indexes', (
    select jsonb_agg(jsonb_build_object('name', indexname, 'def', indexdef) order by indexname)
    from pg_indexes where schemaname = 'public' and tablename = 'leads'),

  -- 4. RLS state, policies and table grants
  'rls', (
    select jsonb_agg(jsonb_build_object('table', n.nspname || '.' || c.relname, 'enabled', c.relrowsecurity, 'forced', c.relforcerowsecurity))
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where (n.nspname, c.relname) in (('public','leads'), ('public','admin_verifications'), ('public','lead_notifications'), ('storage','objects'))),
  'policies', (
    select jsonb_agg(jsonb_build_object('table', schemaname || '.' || tablename, 'name', policyname, 'cmd', cmd,
             'roles', roles, 'permissive', permissive, 'using', qual, 'check', with_check) order by schemaname, tablename, policyname)
    from pg_policies
    where (schemaname = 'public' and tablename in ('leads', 'admin_verifications', 'lead_notifications'))
       or (schemaname = 'storage' and tablename in ('objects', 'buckets'))),
  'leads_grants', (
    select jsonb_object_agg(r.rolname, jsonb_build_object(
             'select', has_table_privilege(r.rolname, 'public.leads', 'SELECT'),
             'insert', has_table_privilege(r.rolname, 'public.leads', 'INSERT'),
             'update', has_table_privilege(r.rolname, 'public.leads', 'UPDATE'),
             'delete', has_table_privilege(r.rolname, 'public.leads', 'DELETE')))
    from pg_roles r where r.rolname in ('anon', 'authenticated', 'service_role') and to_regclass('public.leads') is not null),

  -- 5. triggers on leads (non-internal)
  'leads_triggers', (
    select jsonb_agg(jsonb_build_object('name', tgname, 'enabled', tgenabled, 'def', pg_get_triggerdef(oid)) order by tgname)
    from pg_trigger where tgrelid = to_regclass('public.leads') and not tgisinternal),

  -- 6. functions in public/private: signature + security; full text for admin/lead/r12-related ones
  'functions', (
    select jsonb_agg(jsonb_build_object(
             'schema', n.nspname, 'name', p.proname, 'args', pg_get_function_identity_arguments(p.oid),
             'security_definer', p.prosecdef,
             'def', case when p.proname ~* '(admin|allow|lead|r12|notif)' then pg_get_functiondef(p.oid) end)
           order by n.nspname, p.proname)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.prokind = 'f'),

  -- 7. admin_verifications shape (no rows)
  'admin_verifications_columns', (
    select jsonb_agg(jsonb_build_object('name', column_name, 'type', data_type) order by ordinal_position)
    from information_schema.columns where table_schema = 'public' and table_name = 'admin_verifications'),

  -- 8. extensions: installed and available
  'extensions_installed', (
    select jsonb_agg(jsonb_build_object('name', extname, 'version', extversion, 'schema', extnamespace::regnamespace::text) order by extname)
    from pg_extension),
  'extensions_available', (
    select jsonb_agg(jsonb_build_object('name', name, 'default_version', default_version, 'installed_version', installed_version) order by name)
    from pg_available_extensions where name in ('pg_net', 'pg_cron', 'supabase_vault', 'pgcrypto')),

  -- 9. schemas and name conflicts with objects R1.2 creates
  'schemas', (
    select jsonb_agg(nspname order by nspname) from pg_namespace
    where nspname in ('private', 'net', 'cron', 'vault', 'extensions', 'storage', 'auth', 'supabase_functions')),
  'name_conflicts', jsonb_build_object(
    'public.lead_notifications', to_regclass('public.lead_notifications') is not null,
    'private.r12_settings', to_regclass('private.r12_settings') is not null,
    'r12_functions', (select coalesce(jsonb_agg(n.nspname || '.' || p.proname), '[]'::jsonb)
                      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname like 'r12\_%'),
    'leads_columns_inquiry_type', exists (select 1 from information_schema.columns where table_schema='public' and table_name='leads' and column_name='inquiry_type'),
    'leads_columns_contact_topic', exists (select 1 from information_schema.columns where table_schema='public' and table_name='leads' and column_name='contact_topic'),
    'index_names', (select coalesce(jsonb_agg(indexname), '[]'::jsonb) from pg_indexes
                    where indexname in ('leads_inquiry_type_idx', 'leads_ip_hint_created_idx', 'leads_created_at_idx'))),

  -- 10. historical-record compatibility: COUNTS ONLY
  'leads_counts', (
    select jsonb_build_object(
      'total', count(*),
      'estimate_without_phone', count(*) filter (where nullif(btrim(phone::text), '') is null),
      'name_over_200', count(*) filter (where char_length(coalesce(name::text, '')) > 200),
      'phone_over_40', count(*) filter (where char_length(coalesce(phone::text, '')) > 40),
      'email_over_254', count(*) filter (where char_length(coalesce(email::text, '')) > 254),
      'message_over_5000', count(*) filter (where char_length(coalesce(what_happened::text, '')) > 5000),
      'photos_over_20', count(*) filter (where coalesce(array_length(photo_paths, 1), 0) > 20),
      'created_last_10_min', count(*) filter (where created_at > now() - interval '10 minutes'),
      'created_last_hour', count(*) filter (where created_at > now() - interval '1 hour'),
      'created_last_24h', count(*) filter (where created_at > now() - interval '24 hours'),
      'max_per_day_last_90d', (select coalesce(max(c), 0) from (select count(*) c from public.leads
                                 where created_at > now() - interval '90 days' group by date_trunc('day', created_at)) d),
      'oldest_at', min(created_at),
      'newest_at', max(created_at))
    from public.leads),
  'leads_by_status', (
    select jsonb_object_agg(coalesce(status::text, 'null'), c)
    from (select status, count(*) c from public.leads group by status) s),

  -- 11. storage: bucket limits (no objects listed)
  'storage_buckets', (
    select jsonb_agg(jsonb_build_object('id', id, 'public', public, 'file_size_limit', file_size_limit, 'allowed_mime_types', allowed_mime_types))
    from storage.buckets where id = 'lead-photos'),
  'storage_object_count_lead_photos', (select count(*) from storage.objects where bucket_id = 'lead-photos'),

  -- 12. scheduling and secrets: cron job names (if pg_cron installed), Vault secret NAMES only
  'cron_jobs_xml', case when to_regclass('cron.job') is not null
                     then query_to_xml('select jobname, schedule, active from cron.job order by jobname', false, false, '')::text end,
  'vault_secret_names', (select coalesce(jsonb_agg(name order by name), '[]'::jsonb) from vault.secrets),

  -- 13. other database-level HTTP hooks (pg_net / supabase_functions) on any table
  'http_triggers', (
    select coalesce(jsonb_agg(jsonb_build_object('table', event_object_schema || '.' || event_object_table, 'trigger', trigger_name)), '[]'::jsonb)
    from information_schema.triggers
    where action_statement ilike '%http_request%' or action_statement ilike '%net.%'),

  -- 14. roles and auth (count only)
  'roles', (select jsonb_agg(rolname order by rolname) from pg_roles
            where rolname in ('anon', 'authenticated', 'service_role', 'authenticator', 'postgres', 'supabase_admin')),
  'auth_user_count', (select count(*) from auth.users)
) as r12_preflight;
