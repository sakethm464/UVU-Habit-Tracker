-- Notification rework. Source: architecture/02-BACKEND.md §6.
--   * Replaces the end-of-day "streak_broken" check with two scheduled pushes, both driven ONLY by
--     Daily UVU (daily-frequency habits; Weekly UVU never notifies):
--       evening_reminder  10:00 PM user-local  (2 h before midnight)
--       streak_reset      10:00 AM user-local  (10 h after midnight)
--   * Milestones are unchanged in the DB (on-completion trigger) but are Daily-only in the Edge Function.
--
-- run_notification_check() only SELECTS candidates; the send-push Edge Function makes the final
-- decision (lib/notifications/decide.ts) and writes notification_log.

-- ---------------------------------------------------------------------------
-- 1. notification_log types
-- ---------------------------------------------------------------------------
alter table public.notification_log drop constraint if exists notification_log_type_check;

-- Old streak_broken rows described the same event as the new streak_reset notice.
update public.notification_log set type = 'streak_reset' where type = 'streak_broken';

alter table public.notification_log
  add constraint notification_log_type_check
  check (type in ('evening_reminder', 'streak_reset', 'streak_milestone'));

-- ---------------------------------------------------------------------------
-- 2. Replace run_streak_broken_check() with run_notification_check()
-- ---------------------------------------------------------------------------
drop function if exists public.run_streak_broken_check();

-- Acts for users whose LOCAL clock hour is 22 (evening) or 10 (morning). The hour is read from
-- profiles.timezone on every run with `now() at time zone <iana>`, so DST and travel are handled by
-- the timezone database; local 10 AM / 10 PM exist exactly once on every day (DST changes happen
-- around 02:00). The whole local hour is the window: pg_cron ticks every 15 minutes, a user is
-- skipped once a notification_log row exists for that day, and send-push deletes its row if
-- publishing fails, so the next tick retries.
--
-- The habit predicates mirror isScheduledOn() restricted to frequency_type = 'daily'
-- (lib/streaks/schedule.ts, copied to functions/_shared/streaks.ts). Keep them in sync.
-- Hours mirror EVENING_HOUR / MORNING_HOUR in lib/notifications/decide.ts.
create or replace function public.run_notification_check()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r          record;
  local_now  timestamp;
  local_hour int;
  the_day    date;
  kind       text;
  called     integer := 0;
begin
  for r in
    select p.user_id, p.timezone
    from public.profiles p
    where p.push_enabled
  loop
    begin
      local_now  := now() at time zone r.timezone;
      local_hour := extract(hour from local_now)::int;

      if local_hour = 22 then
        kind    := 'evening_reminder';
        the_day := local_now::date;          -- today
      elsif local_hour = 10 then
        kind    := 'streak_reset';
        the_day := local_now::date - 1;      -- yesterday
      else
        continue;
      end if;

      -- max one per type per user per local day
      continue when exists (
        select 1 from public.notification_log n
        where n.user_id = r.user_id and n.type = kind and n.detail = the_day::text
      );

      -- cheap pre-filter: a daily habit due on the_day with no completion
      if exists (
        select 1
        from public.habits h
        where h.user_id = r.user_id
          and h.frequency_type = 'daily'
          and (h.created_at at time zone r.timezone)::date <= the_day
          and (h.archived_at is null or (h.archived_at at time zone r.timezone)::date > the_day)
          and not exists (
            select 1 from public.completions c where c.habit_id = h.id and c.completed_for = the_day
          )
      ) then
        perform public.uvu_edge_call(
          'send-push',
          jsonb_build_object('user_id', r.user_id, 'type', kind)
        );
        called := called + 1;
      end if;
    exception when others then
      continue; -- one bad row (e.g. an invalid timezone) must not stop the rest
    end;
  end loop;
  return called;
end;
$$;

revoke all on function public.run_notification_check() from public, anon, authenticated;
