-- Restores the pre-R1.2 Supabase-default privileges on public.leads exactly as
-- observed in the 2026-12-05 production preflight (ALL for anon and authenticated).
grant select, insert, update, delete, truncate, references, trigger on table public.leads to anon, authenticated;
