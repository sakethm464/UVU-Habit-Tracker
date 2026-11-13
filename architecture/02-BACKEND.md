# UVU — 02 · Backend & Data

Data model, security, API surface, streak computation, timezone, notifications. Read `01-SYSTEM.md` first for context.

---

## 1. Data model

One Postgres database, four tables. Supabase Auth owns `auth.users`.

```sql
-- One row per user, 1:1 with auth.users
profiles
  user_id        uuid primary key references auth.users on delete cascade
  display_name   text
  timezone       text          -- IANA, e.g. 'America/New_York'
  push_enabled   bool default false
  theme          text default 'system'   -- 'light' | 'dark' | 'system'
  week_start     int                      -- 0=Sun … 6=Sat; set to the weekday of signup
  created_at     timestamptz default now()

-- One row per habit
habits
  id              uuid primary key default gen_random_uuid()
  user_id         uuid references auth.users on delete cascade
  name            text not null
  description     text
  color           text                     -- hex; drives card + Timeline color
  icon            text                     -- key into Claude-generated icon set
  frequency_type  text not null            -- 'daily' | 'specific_days'
  active_days     int[]                    -- [0..6], used when 'specific_days'
  created_at      timestamptz default now()
  archived_at     timestamptz              -- soft-delete so Timeline history survives

-- One row per (habit, day) when completed
completions
  id              uuid primary key default gen_random_uuid()
  habit_id        uuid references habits on delete cascade
  user_id         uuid                     -- denormalized for RLS + speed
  completed_for   date not null            -- the day this counts for (user-local)
  completed_at    timestamptz default now()
  UNIQUE(habit_id, completed_for)

-- Dedup + debug log for notifications
notification_log
  id          uuid primary key default gen_random_uuid()
  user_id     uuid
  habit_id    uuid                         -- nullable
  type        text                         -- 'evening_reminder' | 'streak_reset' | 'streak_milestone'
  sent_at     timestamptz default now()
```

**Design calls:**
- `completed_for` is a `date`, not a timestamp — collapses time; `completed_at` keeps the raw moment for analytics.
- Habits are soft-deleted via `archived_at` so streak history survives.
- `user_id` denormalized on `completions` → simpler RLS, no joins on hot reads.
- `UNIQUE(habit_id, completed_for)` enforces no-double-complete at the DB level.
- No `push_subscriptions` table — Pusher Beams owns device/user mapping.

---

## 2. Row Level Security (non-negotiable)

Every table gets a policy of this shape:

```sql
ALTER TABLE <table> ENABLE ROW LEVEL SECURITY;

CREATE POLICY "own rows" ON <table>
  FOR ALL
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());
```

Apply to `profiles`, `habits`, `completions`, `notification_log`. Without RLS the anon key leaks every user's data.

---

## 3. API / operations

Called either directly from the browser via the Supabase JS client (RLS enforces access) or through Next.js route handlers for server-privileged work.

| Operation | Does |
|---|---|
| `createHabit(data)` | Insert into `habits` |
| `updateHabit(id, patch)` | Edit name, description, color, frequency |
| `archiveHabit(id)` | Set `archived_at = now()` |
| `toggleCompletion(habit_id)` | Upsert (or delete) today's `completions` row for that habit |
| `getToday()` | Active habits where today is a required day, plus completion status |
| `getTimeline(from, to)` | Grid of completions per habit across a range |
| `getStreaks()` | Daily UVU + Weekly UVU + per-habit current/longest |
| `getConsistency(habit_id, window)` | % = completed ÷ required, for 'week' | 'month' | 'year' |

---

## 4. Streak computation

Both computed on the fly from `completions` + `habits.frequency_type`. SQL window functions; no materialized tables unless slow at scale.

**Daily UVU:**
1. Collect user's habits where `frequency_type = 'daily'` and not archived.
2. For each day going back from today, check: did every daily habit have a completion row for that day?
3. Walk back day-by-day while the answer stays yes; break on the first no.
4. Return the count.

**Weekly UVU:**
1. Anchor weeks to the user's `profiles.week_start` weekday.
2. For each 7-day week going back from this week, enumerate every required instance of every habit (daily contributes 7; specific-days contributes the count of active days falling in that week).
3. Check every required instance has a matching `completions` row.
4. Walk back week-by-week while yes; break on the first no.
5. Return the count.

**Consistency % (Timeline detail view):**
- `completed ÷ required` within the selected window (week/month/year).
- For specific-days habits, "required" counts only the active weekdays that fell in the window.
- Today counts as a required day like any other: an unfinished today lowers the percentage until it is completed.
- View-only metric. Not a stored streak.

---

## 5. Timezone handling

- On signup, read `Intl.DateTimeFormat().resolvedOptions().timeZone` from the browser and write to `profiles.timezone`.
- Every "today" computation uses `profiles.timezone`, not UTC and not the server's zone.
- Settings exposes a searchable IANA timezone picker (override for users who travel).
- Cron jobs re-read `profiles.timezone` on every run — no caching.

---

## 6. Notifications architecture

### Stack
- **Pusher Beams** for delivery (Web Push mode).
- **Supabase Edge Function** `send-push` calls Pusher's REST API using `BEAMS_SECRET_KEY`.
- **`pg_cron`** runs `run_notification_check()` every 15 minutes to find users whose local clock is in the 10 PM or 10 AM hour.
- **Postgres trigger** on `completions` insert fires Daily UVU milestone pushes.
- **Beams user auth:** Next.js route `/api/beams/auth` issues Beams user tokens, so devices subscribe by `user_id` (not device interests). Client calls `start()` + `setUserId()` on login.

### Public service worker
`public/service-worker.js`:
```js
importScripts("https://js.pusher.com/beams/service-worker.js");
```
Must be served at `/service-worker.js` from the site root. If `next-pwa` generates a different service worker, merge both by having the PWA worker `importScripts()` Pusher's URL.

### Rules
- Notifications depend **only on Daily UVU**. Weekly UVU never triggers a push.
- "Daily habits due" = daily-frequency, non-archived habits that are live on that user-local day. `specific_days` habits are weekly-only and never count.
- All times are the user's own (`profiles.timezone`); the greeting uses `profiles.display_name`.
- At most **one push of each type per user per local day**. `send-push` checks `notification_log` (keyed on the user-local day in `detail`) before sending and logs after.

### Flow — evening_reminder (10:00 PM local, 2 h before midnight)
1. `pg_cron` runs every 15 min and calls `run_notification_check()`. For each user with `push_enabled` whose **local hour is 22**, with no `evening_reminder` log row for today and at least one daily habit due today without a completion, it calls `send-push` with `{ user_id, type: 'evening_reminder' }`.
2. `send-push` re-reads the timezone, confirms the local hour is 22, dedups, then decides:
   - Some habit due today incomplete **and Daily UVU > 0** → "about to break your streak" copy.
   - Some habit due today incomplete **and Daily UVU = 0** → "LOCK IN" copy.
   - Everything due today complete → nothing is sent.
3. It writes the `notification_log` row (`detail` = local date), then publishes via Beams. If publishing fails the row is removed so the next tick (within the same local hour) retries.

### Flow — streak_reset (10:00 AM local, 10 h after midnight)
1. Same job; for users whose **local hour is 10**, with no `streak_reset` log row for yesterday and a daily habit due yesterday that has no completion, call `send-push` with `{ user_id, type: 'streak_reset' }`.
2. `send-push` sends only if Daily UVU was **> 0 going into yesterday** (the streak as of the end of the day before yesterday) **and** a required daily habit was missed yesterday, i.e. a live streak was just reset. A user with no Daily UVU > 0 gets nothing.
3. Logged with `detail` = yesterday's local date.

### Flow — streak_milestone
1. Postgres trigger on `INSERT INTO completions` fires.
2. Trigger calls `on-completion` Edge Function via `pg_net`.
3. Function recomputes **Daily UVU** only.
4. If today completed the day and Daily UVU just reached a milestone (**7, 30, then every +30 — 60, 90, 120, …**), dedup check, log (`detail` = `daily:N`), publish.

### Message copy
All copy lives in one file, `lib/notifications/copy.ts` (Edge Functions use a generated copy: `npm run sync:edge`). `{Name}` is `profiles.display_name`, falling back to "Hey" when empty.

| Type | Message |
|---|---|
| `evening_reminder`, Daily UVU > 0 | "{Name}, you're about to break your daily streak! Please complete your daily habits" |
| `evening_reminder`, Daily UVU = 0 | "{Name}, LOCK IN! Please complete your daily habits." |
| `streak_reset` | "You missed a habit today — your UVU is reset. Ready to start again tomorrow?" |
| `streak_milestone` | "🔥 {N}-day UVU! Keep it going." |

Decision logic (who gets which message, or none) is `lib/notifications/decide.ts`, covered by `lib/notifications/decide.test.ts`.

### Edge cases
- **Timezone drift (user travels):** cron and `send-push` re-read `profiles.timezone` every run.
- **DST:** the window is the user's local *hour* (22 or 10), computed by the timezone database (`now() at time zone <iana>` in SQL, `Intl` in the Edge Function), never by fixed UTC offsets. DST changes happen around 02:00, so local 10 AM / 10 PM exist exactly once every day.
- **Permission denied:** set `profiles.push_enabled = false`; show a one-time in-app explainer, no nagging.
- **iOS:** push only works for users who've installed the PWA to home screen (iOS 16.4+). Show an install prompt for iOS users.
- **Dedup:** `notification_log` is checked on `(user_id, type, detail)` where `detail` is the user-local day, so the 15-minute ticks inside the one-hour window send at most once per type per day; the table's unique index (`user_id, habit_id, type, detail, UTC day`) backstops concurrent runs.
