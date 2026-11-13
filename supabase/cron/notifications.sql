-- Schedules the notification check (evening reminder 10 PM + streak-reset notice 10 AM, user-local).
-- Run once in the Supabase SQL editor AFTER `supabase db push` and
-- `supabase functions deploy send-push on-completion`.
--
-- 1) One-time: store the function URL + service-role key in Vault (the DB functions read them).
--    Replace the placeholders, run these two lines once, then delete them from your history.
--
--      select vault.create_secret('https://<project-ref>.supabase.co/functions/v1', 'uvu_functions_url');
--      select vault.create_secret('<service role key>', 'uvu_service_role_key');
--
-- 2) Schedule: every 15 minutes. Each run only acts on users whose local hour (from
--    profiles.timezone, re-read every run) is 22 or 10 and who have no notification_log row for
--    that day yet. NOTE: this file is NOT a migration, so `supabase db push` never applies it;
--    a new environment has no schedule until you run it.

-- Remove the retired job and any previous copy of this one.
select cron.unschedule(jobname)
from cron.job
where jobname in ('uvu-streak-broken', 'uvu-notifications');

select cron.schedule(
  'uvu-notifications',
  '*/15 * * * *',
  $$ select public.run_notification_check(); $$
);
