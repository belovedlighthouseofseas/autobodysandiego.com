-- =====================================================================
-- R1.2 OPTIONAL — narrow table privileges on public.leads (separate authorization)
-- Project: opwpvpxgjgdnfckhxzyu
--
-- Production preflight (2026-12-05) found the Supabase default: anon and
-- authenticated hold ALL privileges on public.leads (DELETE, INSERT, REFERENCES,
-- SELECT, TRIGGER, TRUNCATE, UPDATE). RLS limits SELECT/INSERT/UPDATE/DELETE rows,
-- but TRUNCATE, REFERENCES and TRIGGER are NOT governed by RLS. They are not
-- reachable through the REST API today (PostgREST never issues them), so this is
-- defense in depth, not an emergency fix.
--
-- What the website actually uses (source audit of assets/*.js, admin/*.html):
--   anon:          INSERT only (estimate + contact forms insert without read-back)
--   authenticated: SELECT, UPDATE (admin dashboard), INSERT (public form while signed in)
--   nobody:        DELETE, TRUNCATE, REFERENCES, TRIGGER
--
-- RLS policies are NOT changed. service_role and postgres are NOT changed.
-- Rollback: supabase/rollback/20261206000100_r1_2_leads_grant_tightening_rollback.sql
-- =====================================================================

revoke truncate, references, trigger, delete on table public.leads from anon, authenticated;
revoke select, update on table public.leads from anon;
