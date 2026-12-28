// lib/autopayLink.ts
/* eslint-disable @typescript-eslint/no-explicit-any */
// Autopay setup links ("Autopay Setup Only" on the Payment Links page) work until
// 7 PM Central. A link made at or after 7 PM works until 7 PM the next day.
import { ObjectId } from "mongodb";

export const AUTOPAY_CUTOFF_HOUR = 19; // 7 PM Central

/** Accepts the public id (32-char hex) and the old Mongo _id (24-char) */
export function buildLinkQuery(linkId: string) {
  if (/^[a-f0-9]{32}$/i.test(linkId)) return { publicLinkId: linkId };
  if (linkId.length === 24 && ObjectId.isValid(linkId))
    return { _id: new ObjectId(linkId) };
  return null;
}

function chicagoParts(d: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return {
    y: n("year"),
    m: n("month"),
    d: n("day"),
    h: n("hour"),
    min: n("minute"),
    s: n("second"),
  };
}

/** A Central wall-clock time → the real moment (handles daylight saving) */
function chicagoToDate(y: number, m: number, d: number, h: number) {
  const guess = Date.UTC(y, m - 1, d, h);
  const p = chicagoParts(new Date(guess));
  const asIfUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  return new Date(guess - (asIfUtc - guess));
}

/** When an autopay link made at `created` stops working */
export function autopayLinkExpiry(created: Date) {
  const p = chicagoParts(created);
  // Made at or after 7 PM: good until 7 PM the next day
  const day = new Date(
    Date.UTC(p.y, p.m - 1, p.d + (p.h >= AUTOPAY_CUTOFF_HOUR ? 1 : 0)),
  );
  return chicagoToDate(
    day.getUTCFullYear(),
    day.getUTCMonth() + 1,
    day.getUTCDate(),
    AUTOPAY_CUTOFF_HOUR,
  );
}

export type AutopayLinkState =
  | "ok"
  | "notfound"
  | "disabled"
  | "expired"
  | "used"
  | "notPaid";

/**
 * Can this link be used to save autopay right now?
 * - "Autopay Setup Only" link: not disabled, not used yet, before its 7 PM.
 * - Payment link: not disabled and the payment went through (autopay comes
 *   after paying, so it follows the payment link, not the 7 PM cutoff).
 */
export function autopayLinkState(link: any, now = new Date()): AutopayLinkState {
  if (!link) return "notfound";
  if (link.disabled) return "disabled";
  if (link.completedStages?.autopaySetup === true) return "used";
  if (link.linkType === "autopay-only") {
    const created = new Date(link.createdAt || link.createdAtTimestamp || 0);
    if (now >= autopayLinkExpiry(created)) return "expired";
    return "ok";
  }
  return link.completedStages?.payment === true ? "ok" : "notPaid";
}