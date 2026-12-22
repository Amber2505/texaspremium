// app/api/due-reminders/route.ts
// Admin-only proxy to astral_api's due-date reminder log.
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
const ASTRAL =
  process.env.ASTRAL_API_URL || "https://astraldbapi.herokuapp.com";
const KEY = process.env.OFFICE_CAPTURE_KEY || "";

export async function GET(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  if (!KEY)
    return NextResponse.json(
      { error: "OFFICE_CAPTURE_KEY not set" },
      { status: 500 },
    );
  // Live cloud browser: what it's doing now + any help request (one call for the page)
  if (req.nextUrl.searchParams.get("live")) {
    const opts = {
      headers: { "X-Office-Key": KEY },
      cache: "no-store" as const,
    };
    const [live, help] = await Promise.all([
      fetch(`${ASTRAL}/reminders/live?watch=1&all=1`, opts)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`${ASTRAL}/reminders/help`, opts)
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({})),
    ]);
    return NextResponse.json({
      screens: (live as { screens?: unknown[] } | null)?.screens || [],
      help: (help as { help?: unknown[] }).help || [],
    });
  }
  // Cloud browser waiting for a person's help (live screenshot)
  if (req.nextUrl.searchParams.get("help")) {
    const r = await fetch(`${ASTRAL}/reminders/help`, {
      headers: { "X-Office-Key": KEY },
      cache: "no-store",
    });
    return NextResponse.json(await r.json().catch(() => ({})), {
      status: r.status,
    });
  }
  // Learned carrier lookups (learning mode)
  if (req.nextUrl.searchParams.get("carriers")) {
    const r = await fetch(`${ASTRAL}/reminders/carriers`, {
      headers: { "X-Office-Key": KEY },
      cache: "no-store",
    });
    return NextResponse.json(await r.json().catch(() => ({})), {
      status: r.status,
    });
  }
  // Book of Business clean-up: one upload (the newest unless ?upload=)
  if (req.nextUrl.searchParams.get("bob")) {
    const upload = req.nextUrl.searchParams.get("upload") || "";
    const r = await fetch(
      `${ASTRAL}/reminders/bob?upload=${encodeURIComponent(upload)}`,
      { headers: { "X-Office-Key": KEY }, cache: "no-store" },
    );
    return NextResponse.json(await r.json().catch(() => ({})), {
      status: r.status,
    });
  }
  const date = req.nextUrl.searchParams.get("date") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return NextResponse.json({ error: "Bad date" }, { status: 400 });
  }
  const res = await fetch(`${ASTRAL}/reminders/day?date=${date}`, {
    headers: { "X-Office-Key": KEY },
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status });
}

export async function POST(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  if (!KEY)
    return NextResponse.json(
      { error: "OFFICE_CAPTURE_KEY not set" },
      { status: 500 },
    );
  const { id, action, by, host, code, act, control, date, undo, computer, text, site, note, near, rows, file, upload, what } = await req
    .json()
    .catch(() => ({}));

  // Book of Business: upload the report, Apply all, Fix profile / Put back on a customer
  if (action === "bob_upload" || action === "bob_apply" || action === "bob_customer") {
    let path = "";
    let payload: Record<string, unknown> = {};
    if (action === "bob_upload") {
      if (!Array.isArray(rows) || !rows.length)
        return NextResponse.json({ error: "No rows in that file" }, { status: 400 });
      path = "/reminders/bob/upload";
      payload = { by: String(by || ""), file: String(file || ""), rows: rows.slice(0, 8000) };
    } else if (action === "bob_apply") {
      if (!upload || !["dates", "profiles", "all"].includes(what))
        return NextResponse.json({ error: "Bad request" }, { status: 400 });
      path = "/reminders/bob/apply";
      payload = { upload: String(upload), what, by: String(by || "") };
    } else {
      if (!id) return NextResponse.json({ error: "Bad request" }, { status: 400 });
      path = "/reminders/bob/customer";
      payload = { id: String(id), by: String(by || ""), undo: !!undo };
    }
    const res = await fetch(`${ASTRAL}${path}`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // Update Matrix (or Put back) on a card: you approved it, the cloud browser does it
  if (action === "am_update") {
    if (!id) return NextResponse.json({ error: "Bad request" }, { status: 400 });
    const res = await fetch(`${ASTRAL}/reminders/am-update`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ id: String(id), by: String(by || ""), undo: !!undo }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // Take control / Stop task / Pause / Resume for the live cloud browser
  if (action === "live") {
    if (!["take", "stop", "pause", "resume"].includes(control))
      return NextResponse.json({ error: "Bad request" }, { status: 400 });
    const res = await fetch(`${ASTRAL}/reminders/live/control`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ control, computer: String(computer || "") }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // A tip typed under a running screen (no Take control): saved for the site, acted on now
  if (action === "live_tip") {
    if (!String(text || "").trim())
      return NextResponse.json({ error: "Type a tip" }, { status: 400 });
    const res = await fetch(`${ASTRAL}/reminders/live/tip`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ computer: String(computer || ""), text: String(text).slice(0, 200) }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // Forget a wrong tip / mark for a site
  if (action === "hint_delete") {
    if (!site) return NextResponse.json({ error: "Bad request" }, { status: 400 });
    const res = await fetch(`${ASTRAL}/reminders/hint/delete`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ site: String(site), note: String(note || ""), near: String(near || "") }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // Run button: pull today's AgencyMatrix report now
  if (action === "run") {
    const res = await fetch(`${ASTRAL}/reminders/run`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ by: String(by || "") }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // Put open checks back in the cloud browser's queue (one card, or every open card that day)
  if (action === "recheck") {
    let payload: Record<string, unknown> = { all_open: true };
    if (id) {
      payload = { ids: [String(id)] };
    } else if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const day = await fetch(`${ASTRAL}/reminders/day?date=${date}`, {
        headers: { "X-Office-Key": KEY },
        cache: "no-store",
      })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
      const ids = ((day as { checks?: { _id: string; status: string }[] }).checks || [])
        .filter((c) => c.status === "review" || c.status === "pending")
        .map((c) => String(c._id));
      if (!ids.length)
        return NextResponse.json({ error: "Nothing open on that day" }, { status: 400 });
      payload = { ids };
    }
    const res = await fetch(`${ASTRAL}/reminders/recheck`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // A click / typing / Done for the cloud browser that asked for help
  if (action === "help") {
    if (!id || !act || typeof act !== "object")
      return NextResponse.json({ error: "Bad request" }, { status: 400 });
    const res = await fetch(`${ASTRAL}/reminders/help/act`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ id: String(id), action: act }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  // Authenticator code the cloud worker is waiting for (e.g. Progressive)
  if (action === "code") {
    if (!host || !code)
      return NextResponse.json({ error: "Bad request" }, { status: 400 });
    const res = await fetch(`${ASTRAL}/reminders/code`, {
      method: "POST",
      headers: { "X-Office-Key": KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ host: String(host), code: String(code) }),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  }

  if (!id || !["send", "skip", "send_now"].includes(action)) {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  const body = new URLSearchParams({
    id: String(id),
    action,
    by: String(by || ""),
  });
  const res = await fetch(`${ASTRAL}/reminders/resolve`, {
    method: "POST",
    headers: { "X-Office-Key": KEY },
    body,
  });
  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status });
}
