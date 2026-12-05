// app/api/unsold-quotes/text/route.ts
// Text a quoted customer from the Unsold Quotes page (same line customers already get texts from).
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";

const ASTRAL =
  process.env.ASTRAL_API_URL || "https://astraldbapi.herokuapp.com";

export async function POST(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const { phone, message } = await req.json().catch(() => ({}));
  const to = String(phone || "").replace(/\D/g, "").slice(-10);
  const text = String(message || "").trim();
  if (to.length !== 10 || !text)
    return NextResponse.json({ error: "Phone or message missing" }, { status: 400 });
  if (text.length > 1000)
    return NextResponse.json({ error: "Message is too long" }, { status: 400 });

  const url = `${ASTRAL}/texas_premium_message_send/?message=${encodeURIComponent(text)}&To=${to}`;
  try {
    const res = await fetch(url, { cache: "no-store" });
    const body = await res.text();
    if (!res.ok) {
      console.error("[unsold-quotes/text] send failed", res.status, body.slice(0, 200));
      return NextResponse.json({ error: `Text didn't send (${res.status})` }, { status: 502 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error("[unsold-quotes/text]", e);
    return NextResponse.json({ error: "Couldn't reach the texting service" }, { status: 502 });
  }
}