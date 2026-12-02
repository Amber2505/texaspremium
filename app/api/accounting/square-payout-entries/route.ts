// app/api/accounting/square-payout-entries/route.ts
// Square payouts and what's inside each one. A PAID payout never changes, so its entries
// are saved in Mongo the first time and never asked from Square again. Only the payout
// list (1–2 quick calls) and money still on its way (SENT / FAILED) are asked every time.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";

const SQUARE_BASE = "https://connect.squareup.com";

function toFloat(money?: { amount?: number }): number {
  return (money?.amount || 0) / 100;
}

type SquarePayout = {
  id: string;
  arrival_date: string;
  status?: string;
  updated_at?: string;
  amount_money?: { amount: number };
  expected_amount_money?: { amount: number };
  net_amount_money?: { amount: number };
};

type SquarePayoutEntry = {
  id: string;
  type: string;
  gross_amount_money?: { amount: number };
  fee_amount_money?: { amount: number };
  net_amount_money?: { amount: number };
  payment_id?: string;
  effective_at?: string;
};

type PayoutEntry = {
  id: string;
  type: string;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  paymentId: string | null;
  effectiveAt: string;
  feePercent: number;
};

type PayoutWithEntries = {
  id: string;
  arrivalDate: string;
  netAmount: number;
  grossAmount: number;
  totalFees: number;
  entries: PayoutEntry[];
};

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const begin = searchParams.get("begin");
  const end = searchParams.get("end");
  if (!begin || !end) {
    return NextResponse.json({ error: "begin and end required" }, { status: 400 });
  }
  const token = process.env.SQUARE_ACCESS_TOKEN;
  if (!token) {
    return NextResponse.json({ error: "SQUARE_ACCESS_TOKEN not set" }, { status: 500 });
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    "Square-Version": "2024-01-18",
    "Content-Type": "application/json",
  };

  try {
    const db = (await clientPromise).db("db");
    const cache = db.collection<any>("square_payouts_cache");

    // 1) PAID payouts in range (cheap: just the list)
    const payouts: SquarePayout[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({
        begin_time: `${begin}T00:00:00.000Z`,
        end_time: `${end}T23:59:59.999Z`,
        status: "PAID",
        limit: "100",
        sort_order: "ASC",
      });
      if (cursor) params.set("cursor", cursor);
      const res = await fetch(`${SQUARE_BASE}/v2/payouts?${params}`, { headers });
      if (!res.ok) {
        const err = await res.json();
        return NextResponse.json({ error: "Square payouts error", details: err }, { status: 502 });
      }
      const data = await res.json();
      payouts.push(...(data.payouts || []));
      cursor = data.cursor;
    } while (cursor);

    // 2) Money on its way (changes daily, always asked)
    const pendingPayouts: { id: string; status: string; amount: number; updatedAt: string }[] = [];
    for (const status of ["SENT", "FAILED"]) {
      let pendingCursor: string | undefined;
      do {
        const params = new URLSearchParams({ status, limit: "100", sort_order: "DESC" });
        if (pendingCursor) params.set("cursor", pendingCursor);
        const res = await fetch(`${SQUARE_BASE}/v2/payouts?${params}`, { headers });
        if (!res.ok) {
          console.error(`Pending payouts fetch failed for ${status}:`, JSON.stringify(await res.json()));
          break;
        }
        const data = await res.json();
        for (const p of (data.payouts || []) as SquarePayout[]) {
          pendingPayouts.push({
            id: p.id,
            status: p.status || status,
            amount:
              toFloat(p.amount_money) || toFloat(p.expected_amount_money) || toFloat(p.net_amount_money),
            updatedAt: p.updated_at || "",
          });
        }
        pendingCursor = data.cursor;
      } while (pendingCursor);
    }

    // 3) Entries: saved ones from Mongo, only new payouts from Square
    const ids = payouts.map((p) => p.id);
    const saved = new Map<string, PayoutWithEntries>(
      (await cache.find({ _id: { $in: ids } }).toArray()).map((d: any) => [
        d._id,
        {
          id: d._id,
          arrivalDate: d.arrivalDate,
          netAmount: d.netAmount,
          grossAmount: d.grossAmount,
          totalFees: d.totalFees,
          entries: d.entries,
        },
      ]),
    );

    let fetchedNew = 0;
    const result: PayoutWithEntries[] = [];
    for (const payout of payouts) {
      const hit = saved.get(payout.id);
      if (hit) {
        result.push(hit);
        continue;
      }
      const entries: PayoutEntry[] = [];
      let entryCursor: string | undefined;
      let complete = true;
      do {
        const params = new URLSearchParams({ limit: "200" });
        if (entryCursor) params.set("cursor", entryCursor);
        const res = await fetch(`${SQUARE_BASE}/v2/payouts/${payout.id}/payout-entries?${params}`, { headers });
        if (!res.ok) {
          console.error(`Payout entries failed for ${payout.id}:`, await res.json());
          complete = false;
          break;
        }
        const data = await res.json();
        const raw: SquarePayoutEntry[] = data.payout_entries || [];
        entries.push(
          ...raw.map((e) => ({
            id: e.id,
            type: e.type,
            grossAmount: toFloat(e.gross_amount_money),
            feeAmount: toFloat(e.fee_amount_money),
            netAmount: toFloat(e.net_amount_money),
            paymentId: e.payment_id || null,
            effectiveAt: e.effective_at || "",
            feePercent: e.gross_amount_money?.amount
              ? Math.abs((toFloat(e.fee_amount_money) / toFloat(e.gross_amount_money)) * 100)
              : 0,
          })),
        );
        entryCursor = data.cursor;
      } while (entryCursor);

      const row: PayoutWithEntries = {
        id: payout.id,
        arrivalDate: payout.arrival_date,
        netAmount: toFloat(payout.amount_money),
        grossAmount: entries.filter((e) => e.type === "CHARGE").reduce((s, e) => s + e.grossAmount, 0),
        totalFees: entries.filter((e) => e.type === "CHARGE").reduce((s, e) => s + Math.abs(e.feeAmount), 0),
        entries,
      };
      result.push(row);
      if (complete) {
        // Only save a payout we read in full, so a failed page is retried next time
        const { id, ...rest } = row;
        await cache.replaceOne({ _id: id }, { _id: id, ...rest, savedAt: new Date() }, { upsert: true });
        fetchedNew++;
      }
    }

    const totalInTransit = pendingPayouts.reduce((s, p) => s + p.amount, 0);
    console.log(
      `[square-payouts] ${begin}..${end}: ${payouts.length} paid (${fetchedNew} new from Square), ${pendingPayouts.length} on the way ($${totalInTransit.toFixed(2)})`,
    );

    return NextResponse.json({
      payouts: result,
      sentPayouts: pendingPayouts,
      totalSent: totalInTransit,
      totalInTransit: 0,
    });
  } catch (error) {
    console.error("Square payout entries error:", error);
    return NextResponse.json({ error: "Failed to fetch payout entries" }, { status: 500 });
  }
}