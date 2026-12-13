// Carry (formerly Bloom): synced Live Activity + partner-alert pushes.
// Called by a database trigger on public.dose_logs (insert / update / delete) via pg_net,
// authenticated with a shared secret kept in Supabase Vault.
// Follows supabase/LIVE_ACTIVITY_PUSH.md from the iOS app.
// v2: reads today's plan from planned_doses (routines, rules, "Just today" overrides).
// v3: partner alerts respect notification_prefs.partner_alerts.
// v4: next meal on the Live Activity.
// v5: Live Activities respect notification_prefs.live_activities (carry-tick ends cards switched off).
// deno-lint-ignore-file no-explicit-any
import { createClient } from "npm:@supabase/supabase-js@2";

const TZ = Deno.env.get("BLOOM_TZ") ?? "America/Toronto";
const BUNDLE = Deno.env.get("APNS_BUNDLE_ID") ?? "app.businessgliders.bloom";
const LA_TOPIC = `${BUNDLE}.push-type.liveactivity`;
const HOSTS: Record<string, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};
const UPCOMING_MS = 60 * 60 * 1000;

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// ---------- webhook auth ----------
let cachedSecret: string | null = null;
async function webhookSecret(): Promise<string> {
  if (cachedSecret) return cachedSecret;
  const { data, error } = await admin.rpc("get_push_webhook_secret");
  if (error || !data) throw new Error("webhook secret unavailable");
  cachedSecret = data as string;
  return cachedSecret;
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- APNs auth (ES256 JWT, reused ~50 min) ----------
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
let jwtCache: { token: string; at: number } | null = null;
async function apnsJwt(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (jwtCache && now - jwtCache.at < 50 * 60) return jwtCache.token;
  const keyId = Deno.env.get("APNS_KEY_ID")?.trim();
  const teamId = Deno.env.get("APNS_TEAM_ID")?.trim();
  const pem = Deno.env.get("APNS_KEY");
  if (!keyId || !teamId || !pem) {
    const missing = [["APNS_KEY", pem], ["APNS_KEY_ID", keyId], ["APNS_TEAM_ID", teamId]]
      .filter(([, v]) => !v).map(([n]) => n);
    let similar: string[] = [];
    try { similar = Object.keys(Deno.env.toObject()).filter((k) => /apns|team|key_id/i.test(k)); } catch { /* not allowed */ }
    throw new Error(`APNs secrets missing: ${missing.join(", ")}. Similar names found: ${similar.join(", ") || "none"}`);
  }
  const b64 = pem.replace(/\\n/g, "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${enc({ alg: "ES256", kid: keyId })}.${enc({ iss: teamId, iat: now })}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input)),
  );
  jwtCache = { token: `${input}.${b64url(sig)}`, at: now };
  return jwtCache.token;
}

async function send(row: any, headers: Record<string, string>, payload: unknown) {
  const host = HOSTS[row.environment === "sandbox" ? "sandbox" : "production"];
  const res = await fetch(`${host}/3/device/${row.token}`, {
    method: "POST",
    headers: { authorization: `bearer ${await apnsJwt()}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    await res.body?.cancel();
    return { ok: true, type: row.type };
  }
  let reason = "";
  try {
    reason = (await res.json())?.reason ?? "";
  } catch { /* empty body */ }
  if (res.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") {
    await admin.from("device_tokens").delete().eq("id", row.id);
  }
  console.warn("apns failed", row.type, row.environment, res.status, reason);
  return { ok: false, type: row.type, status: res.status, reason };
}

// ---------- time helpers (local day in TZ) ----------
function partsIn(ms: number) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const p: any = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}
function zonedToUtc(y: number, m: number, d: number, h = 0, mi = 0, s = 0) {
  const target = Date.UTC(y, m - 1, d, h, mi, s);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = partsIn(guess);
    guess += target - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  }
  return guess;
}
const pad = (n: number) => String(n).padStart(2, "0");
function localToday(nowMs: number) {
  const p = partsIn(nowMs);
  const prev = new Date(Date.UTC(p.y, p.m - 1, p.d - 1));
  return {
    y: p.y, m: p.m, d: p.d,
    date: `${p.y}-${pad(p.m)}-${pad(p.d)}`,
    yesterday: `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-${pad(prev.getUTCDate())}`,
    dow: new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(), // 0 = Sunday
    start: zonedToUtc(p.y, p.m, p.d),
  };
}
const fmtTime = (ms: number) =>
  new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(new Date(ms));
const secs = (ms: number) => Math.floor(ms / 1000);
const medLabel = (m: any) => (m?.friendly_name?.trim() || m?.name || "medication");

// ---------- today's state for one taker ----------
async function buildState(pregnancyId: string, takerId: string, nowMs: number) {
  const { data: meds, error } = await admin
    .from("medications")
    .select("id,name,friendly_name,schedule_type,days_of_week,time_of_day,start_date,end_date,active,no_food_after_min")
    .eq("pregnancy_id", pregnancyId).eq("taken_by", takerId).eq("active", true);
  if (error) throw error;
  const today = localToday(nowMs);
  const all = meds ?? [];
  const byId = new Map(all.map((m: any) => [m.id, m]));

  // Today's plan: prefer planned_doses (written by the app from routines, rules and "Just today"
  // overrides); fall back to each medication's fixed time for older data.
  const { data: plan, error: pErr } = await admin
    .from("planned_doses")
    .select("medication_id,scheduled_for,no_food_after_min,local_date")
    .eq("pregnancy_id", pregnancyId).eq("taker_id", takerId)
    .gte("local_date", today.yesterday).lte("local_date", today.date);
  if (pErr) throw pErr;
  const planRows = (plan ?? []).filter((p: any) => byId.has(p.medication_id));
  const planToday = planRows.filter((p: any) => p.local_date === today.date);

  let scheduled: any[];
  if (planToday.length) {
    scheduled = planToday.map((p: any) => ({ med: byId.get(p.medication_id), at: Date.parse(p.scheduled_for) }));
  } else {
    scheduled = all
      .filter((m: any) =>
        m.time_of_day &&
        (!m.start_date || m.start_date <= today.date) &&
        (!m.end_date || m.end_date >= today.date) &&
        (m.schedule_type === "daily" || (m.days_of_week ?? []).includes(today.dow))
      )
      .map((m: any) => {
        const [h, mi, s] = String(m.time_of_day).split(":").map(Number);
        return { med: m, at: zonedToUtc(today.y, today.m, today.d, h, mi, s || 0) };
      });
  }
  scheduled.sort((a: any, b: any) => a.at - b.at);

  let logs: any[] = [];
  if (all.length) {
    const { data, error: lErr } = await admin
      .from("dose_logs")
      .select("medication_id,scheduled_for,status,taken_at")
      .in("medication_id", all.map((m: any) => m.id))
      .gte("scheduled_for", new Date(today.start - 24 * 3600e3).toISOString());
    if (lErr) throw lErr;
    logs = data ?? [];
  }

  const isResolved = (s: any) =>
    logs.some((l) => l.medication_id === s.med.id && Math.abs(Date.parse(l.scheduled_for) - s.at) < 60_000);
  const resolved = scheduled.filter(isResolved).length;
  const total = scheduled.length;

  // no-food-after minutes for a logged dose: from its planned row if any, else the medication
  const afterFor = (l: any) => {
    const p = planRows.find((p: any) =>
      p.medication_id === l.medication_id && Math.abs(Date.parse(p.scheduled_for) - Date.parse(l.scheduled_for)) < 60_000
    );
    return p ? (p.no_food_after_min ?? 0) : (byId.get(l.medication_id)?.no_food_after_min ?? 0);
  };

  // confirmed no-food windows, counted from the real taken time
  const active = logs
    .filter((l) => l.status === "taken" && l.taken_at && afterFor(l) > 0)
    .map((l) => {
      const start = Date.parse(l.taken_at);
      return { start, end: start + afterFor(l) * 60_000, name: medLabel(byId.get(l.medication_id)) };
    })
    .filter((w) => w.end > nowMs);
  const windowStart = active.length ? Math.min(...active.map((w) => w.start)) : undefined;
  const windowEnd = active.length ? Math.max(...active.map((w) => w.end)) : undefined;
  const windowReason = active.length ? [...new Set(active.map((w) => w.name))].join(" & ") : undefined;

  // Next meal from today's routine (shown on the Live Activity), only outside a no-food window.
  let meal: any;
  if (!windowEnd) {
    const { data: dr } = await admin.from("day_routines").select("meals")
      .eq("pregnancy_id", pregnancyId).eq("taker_id", takerId).eq("local_date", today.date).maybeSingle();
    let meals: any[] = Array.isArray(dr?.meals) ? dr!.meals : [];
    if (!meals.length) {
      const { data: tpl } = await admin.from("schedule_templates").select("meals,days_of_week")
        .eq("pregnancy_id", pregnancyId).eq("taker_id", takerId).eq("active", true);
      meals = (tpl ?? []).find((t: any) => (t.days_of_week ?? []).includes(today.dow))?.meals ?? [];
    }
    const { data: eaten } = await admin.from("meal_logs").select("meal").eq("taker_id", takerId).eq("local_date", today.date);
    const done = new Set((eaten ?? []).map((e: any) => e.meal));
    const keyOf = (n: string) => {
      const k = String(n ?? "").trim().toLowerCase();
      return ["breakfast", "lunch", "dinner"].includes(k) ? k : "snack";
    };
    const next = meals
      .filter((m: any) => m?.time)
      .map((m: any) => {
        const [h, mi] = String(m.time).split(":").map(Number);
        const start = zonedToUtc(today.y, today.m, today.d, h, mi);
        return { key: keyOf(m.name), name: String(m.name ?? "Meal"), start, end: start + (m.duration_min ?? 30) * 60_000 };
      })
      .filter((m: any) => !done.has(m.key) && m.start - nowMs <= UPCOMING_MS && nowMs <= m.end + 90 * 60_000)
      .sort((a: any, b: any) => a.start - b.start)[0];
    if (next) meal = { key: next.key, name: next.name, startAt: secs(next.start), endAt: secs(next.end), isDue: next.start <= nowMs };
  }

  const open = scheduled.filter((s: any) => !isResolved(s));
  const due = open.filter((s: any) => s.at <= nowMs);
  const upcoming = open.filter((s: any) => s.at > nowMs && s.at - nowMs <= UPCOMING_MS);
  const next = due[0] ?? upcoming[0];
  const dose = next
    ? { medID: next.med.id, scheduledAt: secs(next.at), name: medLabel(next.med), emoji: "💊", detail: "", isDue: next.at <= nowMs }
    : undefined;
  const otherDueCount = Math.max(0, due.length - (dose?.isDue ? 1 : 0));

  let staleReason = "none";
  let staleDate: number | undefined;
  if (windowEnd && (!next || windowEnd <= next.at)) { staleReason = "windowEnds"; staleDate = windowEnd; }
  else if (next && !dose!.isDue) { staleReason = "doseDue"; staleDate = next.at; }
  else if (windowEnd) { staleReason = "windowEnds"; staleDate = windowEnd; }
  if (!staleDate && meal && !meal.isDue) { staleReason = "mealDue"; staleDate = meal.startAt * 1000; }

  const contentState: any = { otherDueCount, resolved, total, staleReason };
  if (dose) contentState.dose = dose;
  if (meal) contentState.meal = meal;
  if (windowStart && windowEnd) {
    contentState.windowStart = secs(windowStart);
    contentState.windowEnd = secs(windowEnd);
    contentState.windowReason = windowReason;
  }
  return { contentState, staleDate, windowEnd, shouldEnd: !dose && !windowEnd && !meal, resolved, total };
}

// ---------- handler ----------
Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    if (!safeEqual(req.headers.get("x-bloom-webhook") ?? "", await webhookSecret())) {
      return json({ error: "Unauthorized" }, 401);
    }
    const body = await req.json();
    if (body.diagnose) {
      // Checks the Apple secrets and builds a token without sending anything.
      try { await apnsJwt(); return json({ apns: "ok" }); }
      catch (e) { return json({ apns: "error", detail: String((e as Error)?.message ?? e) }); }
    }
    const rec = body.record ?? body.old_record;
    if (!rec?.medication_id) return json({ skipped: "no record" });

    const { data: med } = await admin
      .from("medications").select("id,pregnancy_id,taken_by,name,friendly_name")
      .eq("id", rec.medication_id).maybeSingle();
    if (!med) return json({ skipped: "medication gone" });
    const pid = med.pregnancy_id;
    const takerId = String(med.taken_by).toLowerCase();

    const [{ data: preg }, { data: members }, { data: follows }] = await Promise.all([
      admin.from("pregnancies").select("mom_name,partner_name").eq("id", pid).maybeSingle(),
      admin.from("pregnancy_members").select("user_id,role").eq("pregnancy_id", pid),
      admin.from("medication_follows").select("user_id,mode").eq("medication_id", med.id),
    ]);
    const mems = members ?? [];
    const ids = mems.map((m: any) => m.user_id);
    const { data: profiles } = await admin.from("profiles").select("id,display_name")
      .in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
    const roleOf = (uid: string) => mems.find((m: any) => m.user_id === uid)?.role;
    const nameOf = (uid: string) => {
      const role = roleOf(uid);
      const fromPreg = role === "mom" ? preg?.mom_name : role === "partner" ? preg?.partner_name : null;
      return (fromPreg?.trim()) || profiles?.find((p: any) => p.id === uid)?.display_name || (role === "mom" ? "Mom" : "Partner");
    };
    const takerRole = roleOf(med.taken_by) ?? "mom";
    const takerName = nameOf(med.taken_by);
    const modeFor = (uid: string) =>
      follows?.find((f: any) => f.user_id === uid)?.mode ??
        (uid === med.taken_by || takerRole === "mom" ? "live" : "app_only");
    const liveUsers = mems.map((m: any) => m.user_id).filter((uid: string) => modeFor(uid) === "live");
    if (!liveUsers.length) return json({ skipped: "nobody follows live" });

    // Settings > Notifications: Live Activity and Partner alerts switches.
    const { data: prefs } = await admin.from("notification_prefs")
      .select("user_id,partner_alerts,live_activities").in("user_id", liveUsers);
    const prefOf = (uid: string) => (prefs ?? []).find((p: any) => p.user_id === uid);
    const laUsers = liveUsers.filter((uid: string) => prefOf(uid)?.live_activities !== false);
    const alertsOff = new Set(liveUsers.filter((uid: string) => prefOf(uid)?.partner_alerts === false));

    const { data: tokens } = await admin.from("device_tokens").select("*").in("user_id", liveUsers);
    const nowMs = Date.now();
    const ts = secs(nowMs);
    const state = await buildState(pid, med.taken_by, nowMs);

    const newlyTaken = body.type !== "DELETE" && body.record?.status === "taken" &&
      body.old_record?.status !== "taken";
    const label = medLabel(med);
    const results: any[] = [];
    const startedFor = new Set<string>();

    // Live Activities (only for people with the Live Activity switch on)
    for (const uid of laUsers) {
      const mine = (tokens ?? []).filter((t: any) => t.user_id === uid && (!t.pregnancy_id || t.pregnancy_id === pid));
      // Live Activities can't run longer than 8 h, so older update tokens point at ended activities:
      // drop them and start a fresh activity instead.
      const STALE_MS = 8 * 3600 * 1000;
      const allUpdates = mine.filter((t: any) =>
        t.type === "live_activity_update" && String(t.activity_id ?? "").toLowerCase().startsWith(`${takerId}:`)
      );
      const stale = allUpdates.filter((t: any) => nowMs - Date.parse(t.updated_at ?? t.created_at) > STALE_MS);
      if (stale.length) await admin.from("device_tokens").delete().in("id", stale.map((t: any) => t.id));
      const updates = allUpdates.filter((t: any) => !stale.includes(t));
      const laHeaders = { "apns-push-type": "liveactivity", "apns-topic": LA_TOPIC, "apns-priority": "10" };
      if (updates.length) {
        for (const t of updates) {
          const aps: any = state.shouldEnd
            ? { timestamp: ts, event: "end", "content-state": { otherDueCount: 0, resolved: state.resolved, total: state.total, staleReason: "none" }, "dismissal-date": ts + 300 }
            : { timestamp: ts, event: "update", "content-state": state.contentState };
          if (!state.shouldEnd && state.staleDate) aps["stale-date"] = secs(state.staleDate);
          results.push(await send(t, laHeaders, { aps }));
        }
      } else if (!state.shouldEnd) {
        for (const t of mine.filter((t: any) => t.type === "live_activity_start")) {
          const title = newlyTaken ? `${takerName} took ${label}` : `${takerName}'s meds`;
          const alertBody = state.windowEnd ? `No food until ${fmtTime(state.windowEnd)}` : "Updated in Carry";
          const aps: any = {
            timestamp: ts,
            event: "start",
            "content-state": state.contentState,
            "attributes-type": "BloomActivityAttributes",
            attributes: { momName: preg?.mom_name ?? "", takerID: takerId, takerName, takerRole },
            alert: { title, body: alertBody },
          };
          if (state.staleDate) aps["stale-date"] = secs(state.staleDate);
          const r = await send(t, laHeaders, { aps });
          results.push(r);
          if (r.ok) startedFor.add(uid);
        }
      }
    }

    // Partner alerts: only to the other member, only if they follow it live, not to whoever logged it,
    // and not to anyone who turned partner alerts off.
    if (newlyTaken) {
      const loggedBy = body.record?.logged_by;
      const pronoun = takerRole === "mom" ? "her" : "his";
      let text = `${takerName} took ${pronoun} ${label}`;
      if (loggedBy && loggedBy !== med.taken_by) text += ` · logged by ${nameOf(loggedBy)}`;
      if (state.windowEnd && state.windowEnd > nowMs) text += ` · no food until ${fmtTime(state.windowEnd)}`;
      for (const uid of liveUsers) {
        if (uid === med.taken_by || uid === loggedBy || startedFor.has(uid) || alertsOff.has(uid)) continue;
        for (const t of (tokens ?? []).filter((t: any) => t.user_id === uid && t.type === "apns")) {
          results.push(await send(t, { "apns-push-type": "alert", "apns-topic": BUNDLE, "apns-priority": "10" }, {
            aps: { alert: { title: "Carry", body: text }, sound: "default", "thread-id": `pregnancy-${pid}` }, link: "carry://meds",
            type: "dose_taken", medication_id: med.id, pregnancy_id: pid, taker_id: med.taken_by,
          }));
        }
      }
    }

    return json({ ok: true, sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok) });
  } catch (e) {
    console.error("dose-push error", e);
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
