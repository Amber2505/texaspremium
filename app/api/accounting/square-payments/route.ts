// app/api/accounting/square-payments/route.ts
// Square payments, saved in Mongo so a month is only pulled from Square once.
// After that, each load asks Square only for:
//   • payments from the last few days (new ones, and ones that finished later), and
//   • refunds made since the last load (a refund changes an older payment).
// Add &full=1 to the address to pull the whole range from Square again.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";

const SQUARE_BASE = "https://connect.squareup.com";
const OVERLAP_MS = 3 * 86400000; // always re-check the last 3 days
const KEEP = new Set(["COMPLETED", "REFUNDED", "PARTIALLY_REFUNDED"]);

type SquarePayment = {
  id: string;
  status: string;
  amount_money?: { amount: number; currency: string };
  refunded_money?: { amount: number; currency: string };
  created_at: string;
  receipt_number?: string;
  reference_id?: string;
  note?: string;
  card_details?: {
    card?: { card_brand?: string; last_4?: string };
    auth_result_code?: string;
  };
};

type SquarePaymentSummary = {
  id: string;
  amount: number;
  cardBrand: string;
  last4: string;
  createdAt: string;
  receiptNumber: string;
  authCode: string;
  referenceId: string;
  note: string;
};

type DayData = {
  count: number;
  grossAmount: number;
  refundAmount: number;
  payments: SquarePaymentSummary[];
};

const cstDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

function toDoc(p: SquarePayment) {
  return {
    _id: p.id,
    status: p.status,
    amountCents: p.amount_money?.amount || 0,
    refundedCents: p.refunded_money?.amount || 0,
    createdAt: p.created_at,
    dateKey: cstDate(p.created_at),
    cardBrand: p.card_details?.card?.card_brand || "UNKNOWN",
    last4: p.card_details?.card?.last_4 || "????",
    receiptNumber: p.receipt_number || "",
    authCode: p.card_details?.auth_result_code || "",
    referenceId: p.reference_id || "",
    note: p.note || "",
    savedAt: new Date(),
  };
}

async function squareGet(token: string, path: string) {
  const res = await fetch(`${SQUARE_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Square-Version": "2024-01-18",
      "Content-Type": "application/json",
    },
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error("Square API error"), { details: data });
  return data;
}

async function listPayments(token: string, beginTime: string, endTime: string) {
  const out: SquarePayment[] = [];
  let cursor: string | undefined;
  do {
    const params = new URLSearchParams({
      begin_time: beginTime,
      end_time: endTime,
      limit: "200",
      sort_order: "ASC",
    });
    if (cursor) params.set("cursor", cursor);
    const data = await squareGet(token, `/v2/payments?${params}`);
    out.push(...(data.payments || []));
    cursor = data.cursor;
  } while (cursor);
  return out;
}

async function listRefundedPaymentIds(token: string, since: string) {
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const params = new URLSearchParams({ begin_time: since, limit: "100", sort_order: "ASC" });
    if (cursor) params.set("cursor", cursor);
    const data = await squareGet(token, `/v2/refunds?${params}`);
    for (const r of data.refunds || []) if (r.payment_id) ids.add(r.payment_id);
    cursor = data.cursor;
  } while (cursor);
  return [...ids];
}

let indexed = false;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const begin = searchParams.get("begin");
  const end = searchParams.get("end");
  const full = searchParams.get("full") === "1";

  if (!begin || !end) {
    return NextResponse.json({ error: "begin and end dates required" }, { status: 400 });
  }
  const token = process.env.SQUARE_ACCESS_TOKEN;
  if (!token) {
    return NextResponse.json({ error: "SQUARE_ACCESS_TOKEN not set" }, { status: 500 });
  }

  try {
    const beginTime = `${begin}T00:00:00.000Z`;
    const endTime = `${end}T23:59:59.999Z`;
    const now = Date.now();

    const db = (await clientPromise).db("db");
    const cache = db.collection<any>("square_payments_cache");
    const state = db.collection<any>("square_sync_state");
    if (!indexed) {
      await cache.createIndex({ createdAt: 1 }).catch(() => {});
      indexed = true;
    }

    const stateId = `payments:${begin}`;
    const st = full ? null : await state.findOne({ _id: stateId });
    const last = st?.through ? new Date(st.through).getTime() : null;

    // 1) New payments: the whole range the first time, then only the last few days
    const fetchFrom = last
      ? new Date(Math.max(new Date(beginTime).getTime(), last - OVERLAP_MS)).toISOString()
      : beginTime;
    let fetched = 0;
    if (new Date(fetchFrom).getTime() <= Math.min(now, new Date(endTime).getTime())) {
      const fresh = await listPayments(token, fetchFrom, endTime);
      fetched = fresh.length;
      if (fresh.length) {
        await cache.bulkWrite(
          fresh.map((p) => ({
            replaceOne: { filter: { _id: p.id }, replacement: toDoc(p), upsert: true },
          })),
        );
      }
    }

    // 2) Refunds since the last load: re-read those payments (only ones in this range)
    let refreshed = 0;
    if (last) {
      const refundedIds = await listRefundedPaymentIds(token, new Date(last - OVERLAP_MS).toISOString());
      if (refundedIds.length) {
        const inRange = await cache
          .find(
            { _id: { $in: refundedIds }, createdAt: { $gte: beginTime, $lte: endTime } },
            { projection: { _id: 1 } },
          )
          .toArray();
        for (const { _id } of inRange) {
          const data = await squareGet(token, `/v2/payments/${_id}`);
          if (data.payment) {
            await cache.replaceOne({ _id }, toDoc(data.payment), { upsert: true });
            refreshed++;
          }
        }
      }
    }

    await state.updateOne(
      { _id: stateId },
      {
        $set: {
          through: new Date(Math.min(now, new Date(endTime).getTime())).toISOString(),
          syncedAt: new Date(),
        },
      },
      { upsert: true },
    );

    // 3) Answer from Mongo, same shape as before
    const docs = await cache.find({ createdAt: { $gte: beginTime, $lte: endTime } }).toArray();
    const byDate: Record<string, DayData> = {};
    let kept = 0;
    for (const p of docs) {
      if (!KEEP.has(p.status)) continue; // failed / canceled / still pending
      kept++;
      const day = (byDate[p.dateKey] ||= { count: 0, grossAmount: 0, refundAmount: 0, payments: [] });
      const amount = p.amountCents / 100;
      day.count++;
      day.grossAmount += amount;
      day.refundAmount += p.refundedCents / 100;
      // Fully refunded or $0 payments aren't matched against receipts
      const fullyRefunded = p.status === "REFUNDED" || p.refundedCents >= (p.amountCents || 1);
      if (!fullyRefunded && p.amountCents !== 0) {
        day.payments.push({
          id: p._id,
          amount,
          cardBrand: p.cardBrand,
          last4: p.last4,
          createdAt: p.createdAt,
          receiptNumber: p.receiptNumber,
          authCode: p.authCode,
          referenceId: p.referenceId,
          note: p.note,
        });
      }
    }
    for (const d of Object.values(byDate)) d.payments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    console.log(`[square-payments] ${begin}..${end}: ${fetched} from Square since ${fetchFrom.slice(0, 10)}, ${refreshed} refund updates, ${kept} total`);
    return NextResponse.json({ byDate, totalPayments: kept, fetchedFromSquare: fetched });
  } catch (error: any) {
    console.error("Square payments fetch error:", error?.details || error);
    return NextResponse.json(
      { error: "Failed to fetch Square payments", details: error?.details },
      { status: error?.details ? 502 : 500 },
    );
  }
}