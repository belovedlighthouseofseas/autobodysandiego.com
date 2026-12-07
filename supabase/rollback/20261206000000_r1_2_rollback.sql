-- =====================================================================
-- R1.2 rollback, LEVEL B — stop notification automation, KEEP all history.
-- (Level C, removal of the R1.2 objects: 20261206000000_r1_2_rollback_full.sql)
--
-- LEVEL A (kill switch, seconds, no schema change) — use this first:
--   select private.r12_set_notifications(false);
-- Effect: the trigger still records a queued job per inquiry, but nothing new is
-- handed to the email provider: dispatch and sweep do nothing, claim returns no
-- rows, and begin_send refuses even for rows already claimed. In flight at that
-- moment: at most the provider requests already sent (each Edge Function call
-- processes at most 10 rows, one at a time); their outcomes are still recorded.
-- Re-enable with:  select private.r12_set_notifications(true);
-- Queued jobs then resume (the activation boundary is unchanged).
--
-- LEVEL B (this file): Level A, plus removes the sweep schedule, the enqueue
-- trigger and the Vault dispatch secrets. Keeps every lead, every notification
-- row (history and queued jobs), the settings row and the public-insert
-- hardening (compatible with the R1.1 and R1.2 frontends).
-- =====================================================================

select private.r12_set_notifications(false);

do $$
begin
  perform cron.unschedule('r1-2-lead-notification-sweep');
exception when others then
  null; -- job not present
end;
$$;

drop trigger if exists r12_leads_enqueue_notification on public.leads;

delete from vault.secrets where name in ('lead_notify_url', 'lead_notify_secret');
