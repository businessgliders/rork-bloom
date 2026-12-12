// Carry: scheduled tick, called every 5 minutes by pg_cron (and by hand for tests).
//  1. Live Activities: start or refresh each taker's card when the day's state changes
//     (a dose comes due, a no-food window ends) even if nobody opened the app.
//  2. Daily note: at each person's chosen time, write a short note with Claude and push it.
//     While pregnancy tracking is paused the note is meds-only: no weeks, no baby.
// deno-lint-ignore-file no-explicit-any
import {
  admin, BUNDLE, buildState, json, LA_TOPIC, localToday, partsIn, safeEqual, secs, send, TZ, webhookSecret,
} from "./shared.ts";

const MODEL = Deno.env.get("DAILY_NOTE_MODEL") ?? "claude-sonnet-5-5";
const NOTE_WINDOW_MIN = 180; // send up to 3 h after the chosen time, never later

// ---------- shared lookups ----------
async function pregnancyContext(pid: string) {
  const [{ data: preg }, { data: members }, { data: meds }, { data: follows }] = await Promise.all([
    admin.from("pregnancies").select("*").eq("id", pid).maybeSingle(),
    admin.from("pregnancy_members").select("user_id,role").eq("pregnancy_id", pid),
    admin.from("medications").select("id,name,friendly_name,taken_by,active").eq("pregnancy_id", pid).eq("active", true),
    admin.from("medication_follows").select("medication_id,user_id,mode"),
  ]);
  const mems = members ?? [];
  const roleOf = (uid: string) => mems.find((m: any) => m.user_id === uid)?.role;
  const nameOf = (uid: string) => {
    const r = roleOf(uid);
    return ((r === "mom" ? preg?.mom_name : preg?.partner_name) ?? "").trim() || (r === "mom" ? "Mom" : "Partner");
  };
  return { preg, mems, meds: meds ?? [], follows: follows ?? [], roleOf, nameOf };
}

// ---------- 1. Live Activity tick ----------
async function liveActivityTick(nowMs: number) {
  const { data: meds } = await admin.from("medications").select("pregnancy_id,taken_by").eq("active", true);
  const pairs = [...new Set((meds ?? []).filter((m: any) => m.taken_by).map((m: any) => `${m.pregnancy_id}|${m.taken_by}`))];
  const out: any[] = [];
  for (const pair of pairs) {
    const [pid, taker] = pair.split("|");
    try {
      const ctx = await pregnancyContext(pid);
      const takerRole = ctx.roleOf(taker) ?? "mom";
      const takerName = ctx.nameOf(taker);
      const takerMeds = ctx.meds.filter((m: any) => m.taken_by === taker);
      const modeFor = (uid: string, medId: string) =>
        ctx.follows.find((f: any) => f.medication_id === medId && f.user_id === uid)?.mode ??
          (uid === taker || takerRole === "mom" ? "live" : "app_only");
      const following = ctx.mems.map((m: any) => m.user_id)
        .filter((uid: string) => takerMeds.some((m: any) => modeFor(uid, m.id) === "live"));
      if (!following.length) continue;
      // Settings > Notifications > Live Activity (either partner can switch it for the other).
      const { data: prefs } = await admin.from("notification_prefs").select("user_id,live_activities").in("user_id", following);
      const switchedOff = following.filter((uid: string) =>
        (prefs ?? []).find((x: any) => x.user_id === uid)?.live_activities === false).sort();
      const liveUsers = following.filter((uid: string) => !switchedOff.includes(uid));

      const state = await buildState(pid, taker, nowMs);
      // The switches are part of the hash, so turning one off ends that phone's card on the next tick.
      const hash = JSON.stringify({
        s: state.shouldEnd ? { end: true, r: state.resolved, t: state.total } : state.contentState,
        off: switchedOff,
      });
      const { data: last } = await admin.rpc("tick_state_get", { p: pid, t: taker });
      if (last === hash) continue;

      const { data: tokens } = await admin.from("device_tokens").select("*").in("user_id", following);
      const ts = secs(nowMs);
      const takerKey = String(taker).toLowerCase();
      const laHeaders = { "apns-push-type": "liveactivity", "apns-topic": LA_TOPIC, "apns-priority": "10" };
      const STALE_MS = 8 * 3600 * 1000;
      let sent = 0;
      const endAps = () => ({ timestamp: ts, event: "end", "content-state": { otherDueCount: 0, resolved: state.resolved, total: state.total, staleReason: "none" }, "dismissal-date": ts });
      for (const uid of switchedOff) {
        // Switched off: end any card still showing, never start one.
        for (const t of (tokens ?? []).filter((t: any) => t.user_id === uid && t.type === "live_activity_update" &&
          String(t.activity_id ?? "").toLowerCase().startsWith(`${takerKey}:`))) {
          const r = await send(t, laHeaders, { aps: endAps() });
          if (r.ok) sent++;
        }
      }
      for (const uid of liveUsers) {
        const mine = (tokens ?? []).filter((t: any) => t.user_id === uid && (!t.pregnancy_id || t.pregnancy_id === pid));
        const updates = mine.filter((t: any) =>
          t.type === "live_activity_update" && String(t.activity_id ?? "").toLowerCase().startsWith(`${takerKey}:`) &&
          nowMs - Date.parse(t.updated_at ?? t.created_at) <= STALE_MS
        );
        if (updates.length) {
          for (const t of updates) {
            const aps: any = state.shouldEnd
              ? { timestamp: ts, event: "end", "content-state": { otherDueCount: 0, resolved: state.resolved, total: state.total, staleReason: "none" }, "dismissal-date": ts + 300 }
              : { timestamp: ts, event: "update", "content-state": state.contentState };
            if (!state.shouldEnd && state.staleDate) aps["stale-date"] = secs(state.staleDate);
            const r = await send(t, laHeaders, { aps });
            if (r.ok) sent++;
          }
        } else if (!state.shouldEnd && state.contentState.dose) {
          // Only start a new card when a dose is due or coming up, not just for a food window.
          const d = state.contentState.dose;
          const title = uid === taker ? `Time for ${d.name}` : `${takerName}: time for ${d.name}`;
          for (const t of mine.filter((t: any) => t.type === "live_activity_start")) {
            const aps: any = {
              timestamp: ts, event: "start", "content-state": state.contentState,
              "attributes-type": "BloomActivityAttributes",
              attributes: { momName: ctx.preg?.mom_name ?? "", takerID: takerKey, takerName, takerRole },
              alert: { title, body: d.isDue ? "Due now" : "Coming up soon" },
            };
            if (state.staleDate) aps["stale-date"] = secs(state.staleDate);
            const r = await send(t, laHeaders, { aps });
            if (r.ok) sent++;
          }
        }
      }
      await admin.rpc("tick_state_set", { p: pid, t: taker, h: hash });
      out.push({ taker: takerRole, sent });
    } catch (e) {
      console.error("la tick", pair, e);
      out.push({ error: String((e as Error)?.message ?? e) });
    }
  }
  return out;
}

// ---------- 2. Daily note ----------
const fmtClock = (ms: number) =>
  new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(new Date(ms));

async function recapFor(pid: string, taker: string, dateStr: string) {
  const { data: plan } = await admin.from("planned_doses")
    .select("medication_id,scheduled_for").eq("pregnancy_id", pid).eq("taker_id", taker).eq("local_date", dateStr);
  if (!plan?.length) return null;
  const ids = [...new Set(plan.map((p: any) => p.medication_id))];
  const [{ data: meds }, { data: logs }] = await Promise.all([
    admin.from("medications").select("id,name,friendly_name").in("id", ids),
    admin.from("dose_logs").select("medication_id,scheduled_for,status,taken_at").in("medication_id", ids)
      .gte("scheduled_for", new Date(Date.parse(plan[0].scheduled_for) - 36 * 3600e3).toISOString()),
  ]);
  const label = (id: string) => { const m = meds?.find((x: any) => x.id === id); return m?.friendly_name?.trim() || m?.name || "a medication"; };
  const items = plan.sort((a: any, b: any) => Date.parse(a.scheduled_for) - Date.parse(b.scheduled_for)).map((p: any) => {
    const at = Date.parse(p.scheduled_for);
    const log = logs?.find((l: any) => l.medication_id === p.medication_id && Math.abs(Date.parse(l.scheduled_for) - at) < 60_000);
    let status = "missed";
    let late_min = 0;
    if (log?.status === "taken") {
      late_min = log.taken_at ? Math.round((Date.parse(log.taken_at) - at) / 60000) : 0;
      status = Math.abs(late_min) <= 30 ? "on_time" : (late_min > 0 ? "late" : "early");
    } else if (log?.status === "skipped") status = "skipped";
    return { med: label(p.medication_id), planned: fmtClock(at), status, minutes_off: late_min };
  });
  const taken = items.filter((i) => ["on_time", "late", "early"].includes(i.status)).length;
  return { date: dateStr, taken, total: items.length, missed: items.filter((i) => i.status === "missed").map((i) => i.med), items };
}

const SYSTEM = `You write the morning note for Carry, an app a couple uses together during pregnancy.
Write for ONE reader. Warm, calm, plain words, like a kind friend. No emoji. No exclamation marks in a row. Never guilt.
Hard rules:
- Never give medical, dosing or diagnostic advice. Never suggest taking, changing, doubling or skipping a medication. Never interpret symptoms.
- Baby development facts must be general and widely known for that week (size comparison, broad milestones). If unsure, keep it vague.
- Meds recap: state it simply ("All 5 taken yesterday", or "4 of 5 taken; Prenatal PM was missed"). If something was missed, be gentle and practical: suggest checking with her care provider only if she is unsure what to do; never tell her what to do with the missed dose.
- If the reader is the partner: speak to them about supporting her (one small, concrete, kind idea). Refer to her by name.
- If the reader is the mom: speak to her directly.
- If an appointment or milestone is within 3 days, mention it in one short line.
- If "paused" is true, pregnancy tracking is paused: do not mention the pregnancy, the baby, weeks, trimesters, the due date or size comparisons in any way. Write only about the meds recap (whose meds it covers is in "recap_for"), plus at most one short kind line. Keep it short.
- If length is "brief": body is 1 or 2 short sentences (max 180 characters) and push is max 100 characters. Keep only the week and size, yesterday's meds in a few words, and anything coming up within 3 days. Skip the support idea and extra detail.
- The title is the greeting (e.g. "Good morning, Jaismine"). The body must not start with a greeting or repeat the title.
Answer with the daily_note tool.`;

async function writeNote(facts: any) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("ANTHROPIC_API_KEY missing");
  // A forced tool call returns parsed JSON, so quotes or line breaks in the text can't break it.
  const tool = {
    name: "daily_note",
    description: "The finished morning note.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Max 40 characters." },
        push: { type: "string", description: "Notification text, max 150 characters." },
        body: { type: "string", description: "2 to 4 short sentences, max 420 characters." },
      },
      required: ["title", "push", "body"],
    },
  };
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL, max_tokens: 700, system: SYSTEM, tools: [tool],
          tool_choice: { type: "auto" },
          messages: [{ role: "user", content: `Facts for today's note (JSON):\n${JSON.stringify(facts)}` }],
        }),
      });
      if (!res.ok) throw new Error(`Claude ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = await res.json();
      let out = (data.content ?? []).find((c: any) => c.type === "tool_use")?.input;
      if (!out) {
        const text = (data.content ?? []).map((c: any) => c.text ?? "").join("");
        const m = text.match(/\{[\s\S]*\}/);
        if (m) out = JSON.parse(m[0]);
      }
      if (!out?.title || !out?.body) throw new Error("bad note shape");
      const clean = (s: string) => String(s).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim();
      return { title: clean(out.title).slice(0, 60), push: clean(out.push || out.body).slice(0, 178), body: clean(out.body).slice(0, 600) };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function fallbackNote(f: any) {
  const recap = f.meds_recap
    ? (f.meds_recap.missed.length ? `Yesterday: ${f.meds_recap.taken} of ${f.meds_recap.total} meds taken.` : `Yesterday: all ${f.meds_recap.total} meds taken.`)
    : "";
  if (f.paused) {
    const soon = f.coming_up?.length ? `Coming up: ${f.coming_up[0].title}, ${f.coming_up[0].when}.` : "";
    const body = `${recap} ${soon}`.trim();
    return { title: `Good morning, ${f.reader_name}`, push: body, body };
  }
  const title = `Week ${f.week}, day ${f.day}`;
  const body = `${f.days_to_go} days to go. ${recap}`.trim();
  return { title, push: body, body };
}

async function dailyNotes(nowMs: number, opts: { force?: boolean; onlyUser?: string; dry?: boolean } = {}) {
  const today = localToday(nowMs);
  const p = partsIn(nowMs);
  const nowMin = p.h * 60 + p.mi;
  const { data: members } = await admin.from("pregnancy_members").select("user_id,role,pregnancy_id");
  const { data: prefs } = await admin.from("notification_prefs").select("*");
  const out: any[] = [];
  for (const mem of members ?? []) {
    if (opts.onlyUser && mem.user_id !== opts.onlyUser && mem.role !== opts.onlyUser) continue;
    const pref = (prefs ?? []).find((x: any) => x.user_id === mem.user_id) ??
      { daily_note: true, note_time: "08:30:00", include_recap: true, share_recap_with_partner: true };
    if (!pref.daily_note && !opts.force) continue;
    const [nh, nm] = String(pref.note_time).split(":").map(Number);
    const due = nh * 60 + nm;
    if (!opts.force && (nowMin < due || nowMin > due + NOTE_WINDOW_MIN)) continue;
    const { data: existing } = await admin.from("daily_notes").select("id,sent_at")
      .eq("user_id", mem.user_id).eq("note_date", today.date).maybeSingle();
    if (existing?.sent_at && !opts.force) continue;

    try {
      const ctx = await pregnancyContext(mem.pregnancy_id);
      const preg = ctx.preg;
      // Pregnancy tracking paused (for both): a meds-only note, nothing about the pregnancy.
      const paused = !!preg?.tracking_paused;
      const dueMs = preg?.due_date ? Date.parse(`${preg.due_date}T12:00:00Z`) : NaN;
      const todayMs = Date.parse(`${today.date}T12:00:00Z`);
      const daysToGo = !paused && Number.isFinite(dueMs) ? Math.round((dueMs - todayMs) / 86400000) : null;
      const gestDays = daysToGo !== null ? 280 - daysToGo : null;
      const mom = ctx.mems.find((m: any) => m.role === "mom");
      const momPref = (prefs ?? []).find((x: any) => x.user_id === mom?.user_id);

      // Recap: the mom's own meds for her; her meds for the partner only if she shares them.
      // Paused: the reader's own meds first, so a partner who takes meds hears about theirs.
      let recap = null;
      let recapFor_ = null as string | null;
      if (pref.include_recap) {
        if (paused && mem.role !== "mom") {
          recap = await recapFor(mem.pregnancy_id, mem.user_id, today.yesterday);
          if (recap) recapFor_ = "reader";
        }
        if (!recap && mom) {
          const allowed = mem.role === "mom" || (momPref?.share_recap_with_partner ?? true);
          if (allowed) {
            recap = await recapFor(mem.pregnancy_id, mom.user_id, today.yesterday);
            if (recap) recapFor_ = mem.role === "mom" ? "reader" : "mom";
          }
        }
      }
      const { data: soon } = await admin.from("milestones").select("title,occurs_at,type")
        .eq("pregnancy_id", mem.pregnancy_id).eq("completed", false)
        .gte("occurs_at", new Date(nowMs).toISOString()).lte("occurs_at", new Date(nowMs + 3 * 86400000).toISOString())
        .order("occurs_at").limit(3);
      // Paused: no milestones either (scans, visits and tests are the hidden timeline).
      const comingUp = paused ? [] : (soon ?? []).map((s: any) => ({ title: s.title, when: new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(s.occurs_at)) }));

      // Paused with no meds recap there's nothing to say: send nothing.
      if (paused && !recap) { out.push({ role: mem.role, skipped: "paused_nothing_to_say" }); continue; }

      const facts: any = paused
        ? {
          paused: true,
          reader_role: mem.role,
          length: pref.note_length === "brief" ? "brief" : "full",
          reader_name: ctx.nameOf(mem.user_id),
          mom_name: (preg?.mom_name ?? "").trim() || "Mom",
          today: new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric" }).format(new Date(nowMs)),
          recap_for: recapFor_ === "mom" ? (preg?.mom_name ?? "").trim() || "Mom" : "the reader",
          meds_recap: recap ? { taken: recap.taken, total: recap.total, missed: recap.missed, details: recap.items } : null,
          coming_up: comingUp,
        }
        : {
          reader_role: mem.role,
          length: pref.note_length === "brief" ? "brief" : "full",
          reader_name: ctx.nameOf(mem.user_id),
          mom_name: (preg?.mom_name ?? "").trim() || "Mom",
          baby_nickname: (preg?.baby_nickname ?? "").trim() || "Baby",
          today: new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric" }).format(new Date(nowMs)),
          week: gestDays !== null ? Math.floor(gestDays / 7) : null,
          day: gestDays !== null ? gestDays % 7 : null,
          days_to_go: daysToGo,
          trimester: gestDays === null ? null : gestDays < 98 ? 1 : gestDays < 196 ? 2 : 3,
          meds_recap: recap ? { taken: recap.taken, total: recap.total, missed: recap.missed, details: recap.items } : null,
          coming_up: comingUp,
        };

      let note: any, source = "ai";
      try { note = await writeNote(facts); } catch (e) {
        console.error("claude", e); note = fallbackNote(facts); source = "fallback";
      }
      if (opts.dry) { out.push({ role: mem.role, paused, source, note, facts }); continue; }

      // week stays null on a paused note: the app hides notes with a week while tracking is paused.
      await admin.from("daily_notes").upsert({
        user_id: mem.user_id, pregnancy_id: mem.pregnancy_id, note_date: today.date, week: paused ? null : facts.week,
        title: note.title, body: note.body, push_text: note.push, recap, source, sent_at: null,
      }, { onConflict: "user_id,note_date" });

      const { data: tokens } = await admin.from("device_tokens").select("*").eq("user_id", mem.user_id).eq("type", "apns");
      let sent = 0;
      for (const t of tokens ?? []) {
        const r = await send(t, { "apns-push-type": "alert", "apns-topic": BUNDLE, "apns-priority": "5" }, {
          aps: { alert: { title: note.title, body: note.push }, sound: "default", "thread-id": "daily-note" },
          link: "carry://meds", type: "daily_note",
        });
        if (r.ok) sent++;
      }
      if (sent) await admin.from("daily_notes").update({ sent_at: new Date().toISOString() }).eq("user_id", mem.user_id).eq("note_date", today.date);
      out.push({ role: mem.role, paused, source, sent });
    } catch (e) {
      console.error("daily note", mem.role, e);
      out.push({ role: mem.role, error: String((e as Error)?.message ?? e) });
    }
  }
  return out;
}

// ---------- handler ----------
Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    if (!safeEqual(req.headers.get("x-bloom-webhook") ?? "", await webhookSecret())) {
      return json({ error: "Unauthorized" }, 401);
    }
    const body = await req.json().catch(() => ({}));
    const nowMs = Date.now();
    if (body.note_test) {
      return json({ notes: await dailyNotes(nowMs, { force: true, onlyUser: body.only, dry: !!body.dry }) });
    }
    const [la, notes] = await Promise.all([liveActivityTick(nowMs), dailyNotes(nowMs)]);
    return json({ ok: true, la, notes });
  } catch (e) {
    console.error("carry-tick error", e);
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
