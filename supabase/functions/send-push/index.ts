// Edge Function: send-push
// Internal. Called by pg_cron (run_notification_check) and by on-completion (milestones).
//
//   POST { user_id, type: 'evening_reminder' | 'streak_reset' }                       (scheduled)
//   POST { user_id, type: 'streak_milestone', detail: 'daily:7', message }            (from on-completion)
//
// Scheduled pushes: skip if push is off -> confirm the user's LOCAL hour is the 10 PM / 10 AM window
// -> dedup against notification_log (one per type per user-local day) -> decide from the user's
// habits/completions (lib/notifications/decide.ts) -> log -> publish to Beams (3 attempts). If every
// attempt fails the log row is removed so the next cron tick retries (the window is a full local hour).
// Nothing is logged when the decision is "send nothing". Weekly UVU never triggers a push.
import { adminClient, fetchAll, isAuthorized, json, publishToUser } from "../_shared/common.ts";
import { completionKey, dedupDetail, decide, dueKind, localDateString, toScheduled, type Habit, type ScheduledKind } from "../_shared/streaks.ts";

type Type = ScheduledKind | "streak_milestone";
type Body = { user_id?: string; type?: Type; detail?: string; habit_id?: string | null; message?: string };

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isAuthorized(req)) return json({ error: "Unauthorized" }, 401);

  const body = (await req.json().catch(() => ({}))) as Body;
  const { user_id, type } = body;
  if (!user_id || (type !== "evening_reminder" && type !== "streak_reset" && type !== "streak_milestone")) {
    return json({ error: "Bad request" }, 400);
  }

  const supabase = adminClient();

  const { data: profile } = await supabase.from("profiles").select("push_enabled, timezone, display_name").eq("user_id", user_id).maybeSingle();
  if (!profile?.push_enabled) return json({ sent: false, reason: "push disabled" });

  let message = body.message ?? "";
  let detail = body.detail ?? "";

  if (type === "streak_milestone") {
    if (!detail || !message) return json({ error: "detail and message are required for streak_milestone" }, 400);
  } else {
    // Timezone is re-read from the profile on every call; the push is only valid in its local-hour window.
    const now = new Date();
    if (dueKind(profile.timezone, now) !== type) return json({ sent: false, reason: "outside local window" });

    // The window can straddle UTC midnight, which the (UTC-day) dedup index would not catch, so also
    // check the user-local day explicitly.
    detail = dedupDetail(type, profile.timezone, now);
    const { data: already } = await supabase.from("notification_log").select("id").eq("user_id", user_id).eq("type", type).eq("detail", detail).limit(1);
    if (already?.length) return json({ sent: false, reason: "duplicate" });

    const [habits, completions] = await Promise.all([
      fetchAll<Habit>((from, to) => supabase.from("habits").select("*").eq("user_id", user_id).order("id").range(from, to)),
      fetchAll<{ habit_id: string; completed_for: string }>((from, to) =>
        supabase.from("completions").select("habit_id, completed_for").eq("user_id", user_id).order("completed_for").order("habit_id").range(from, to),
      ),
    ]);
    const done = new Set(completions.map((c) => completionKey(c.habit_id, c.completed_for)));
    const decision = decide(type, {
      habits: toScheduled(habits, profile.timezone),
      done,
      today: localDateString(profile.timezone, now),
      name: profile.display_name,
    });
    if (!decision) return json({ sent: false, reason: "nothing to send" });
    message = decision.message;
  }

  // Dedup (unique index on user, habit, type, detail, UTC day). A conflict means already sent.
  const { data: logRow, error: logError } = await supabase
    .from("notification_log")
    .insert({ user_id, habit_id: body.habit_id ?? null, type, detail })
    .select("id")
    .single();
  if (logError || !logRow) {
    if (logError?.code === "23505") return json({ sent: false, reason: "duplicate" });
    return json({ error: logError?.message ?? "log insert failed" }, 500);
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await publishToUser(user_id, "UVU", message);
      return json({ sent: true });
    } catch (e) {
      lastError = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  await supabase.from("notification_log").delete().eq("id", logRow.id);
  return json({ error: lastError instanceof Error ? lastError.message : "publish failed" }, 502);
});
