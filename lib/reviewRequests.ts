// lib/reviewRequests.ts
// After an agent marks a document request completed, text the customer a
// Google review link — one office at a time, rotating to whichever is behind.
//
// Rules:
//  • at most one review text per phone number every 60 days
//  • each customer is asked about each office at most once
//  • completing the same request again (Undo → Mark completed) never re-sends
//
// Offices live in MongoDB (db.google_review_links) — add a row for a new office,
// set active:false to pause one. Every ask is logged in db.review_requests.
/* eslint-disable @typescript-eslint/no-explicit-any */
import crypto from "crypto";
import clientPromise from "@/lib/mongodb";

const GAP_DAYS = 60;

let indexesReady = false;

async function collections() {
  const db = (await clientPromise).db("db");
  const links = db.collection("google_review_links");
  const log = db.collection("review_requests");
  if (!indexesReady) {
    await Promise.all([
      log.createIndex({ phone: 1, sentAt: -1 }),
      log.createIndex({ token: 1 }, { unique: true }),
      log.createIndex({ phone: 1, linkId: 1 }, { unique: true }), // once per office per customer
    ]).catch((e) => console.error("review_requests index:", e));
    indexesReady = true;
  }
  return { links, log };
}

function message(first: string, link: string, es: boolean) {
  return es
    ? `¡Hola ${first}! 🎉 Ya está todo listo. ¡Gracias por confiar en nosotros!\n\n` +
        `Si le dimos un servicio de 5 estrellas ⭐, ¿nos regalaría 30 segundos para contarlo en una reseña? ` +
        `Sus palabras ayudan a otra familia a encontrar a alguien de confianza, y de verdad le alegran el día a todo nuestro equipo 😊\n\n` +
        `${link}\n\nCon gratitud,\nTexas Premium Insurance`
    : `Hi ${first}! 🎉 You're all set, everything's taken care of. Thank you for trusting us!\n\n` +
        `If we earned your 5 stars ⭐, would you take 30 seconds to share it in a review? ` +
        `Your words help another family find someone they can trust, and they honestly make our whole team's day 😊\n\n` +
        `${link}\n\nWith gratitude,\nTexas Premium Insurance`;
}

export async function maybeSendReview(opts: {
  requestId: string;
  phone: string;
  customerName: string;
  language: "en" | "es";
  by: string | null;
  origin: string; // e.g. https://www.texaspremiumins.com
}): Promise<{ sent: boolean; reason?: string; office?: string }> {
  const phone = String(opts.phone || "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) return { sent: false, reason: "no phone" };

  const { links, log } = await collections();
  const active = await links.find({ active: { $ne: false } }).toArray();
  if (!active.length) return { sent: false, reason: "no active review links" };

  const past = await log.find({ phone }).sort({ sentAt: -1 }).toArray();
  if (past.some((r) => r.requestId === opts.requestId)) return { sent: false, reason: "already asked for this request" };
  if (past[0] && Date.now() - new Date(past[0].sentAt).getTime() < GAP_DAYS * 86400000)
    return { sent: false, reason: `asked within ${GAP_DAYS} days` };

  // Offices this customer hasn't been asked about yet
  const asked = new Set(past.map((r) => String(r.linkId)));
  const candidates = active.filter((l) => !asked.has(String(l._id)));
  if (!candidates.length) return { sent: false, reason: "asked about every office" };

  // Whichever office is behind (fewest asks so far) goes next
  const counts = new Map<string, number>(
    (await log.aggregate([{ $group: { _id: "$linkId", n: { $sum: 1 } } }]).toArray()).map((c: any) => [
      String(c._id),
      c.n,
    ]),
  );
  candidates.sort(
    (a, b) => (counts.get(String(a._id)) || 0) - (counts.get(String(b._id)) || 0) || String(a.name).localeCompare(String(b.name)),
  );
  const office = candidates[0];

  // Log first (the unique index stops a double-send if two agents click at once)
  const token = crypto.randomBytes(6).toString("base64url");
  const doc = {
    phone,
    linkId: office._id,
    office: office.name,
    url: office.url,
    token,
    requestId: opts.requestId,
    customerName: opts.customerName,
    language: opts.language,
    by: opts.by,
    sentAt: new Date(),
    clicks: 0,
    clickedAt: null,
  };
  try {
    await log.insertOne(doc);
  } catch {
    return { sent: false, reason: "already asked about this office" };
  }

  const first = String(opts.customerName || "").trim().split(/\s+/)[0] || "";
  const shortLink = `${opts.origin}/api/rate/${token}`;
  try {
    const r = await fetch(`${opts.origin}/api/messages/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: phone, message: message(first, shortLink, opts.language === "es") }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(await r.text());
    return { sent: true, office: office.name };
  } catch (e) {
    // Text didn't go out: forget the ask so they can be asked next time
    console.error("Review SMS failed:", e);
    await log.deleteOne({ token }).catch(() => {});
    return { sent: false, reason: "text failed" };
  }
}

// Agent already asked for a review themselves: send nothing, but record it
// so the 60-day gap still applies and this request never sends later.
export async function recordManualReview(opts: { requestId: string; phone: string; by: string | null }) {
  const phone = String(opts.phone || "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) return;
  const { log } = await collections();
  await log.updateOne(
    { phone, linkId: null },
    {
      $set: { sentAt: new Date(), manual: true, requestId: opts.requestId, by: opts.by },
      $setOnInsert: { token: `manual-${crypto.randomBytes(6).toString("base64url")}`, clicks: 0, clickedAt: null },
    },
    { upsert: true },
  );
}