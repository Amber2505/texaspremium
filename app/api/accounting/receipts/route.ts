// app/api/accounting/receipts/route.ts
import { NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const dateKey = searchParams.get("dateKey"); // optional filter
    const month = searchParams.get("month"); // e.g. "2026-05"
    const summaryFrom = searchParams.get("summaryFrom"); // e.g. "2026-01": totals per month

    const client = await clientPromise;
    const db = client.db("db");

    // Monthly totals for the 12-month chart: one quick query instead of 12 full months
    if (summaryFrom) {
      const rows = await db
        .collection("accounting_info")
        .aggregate([
          { $match: { dateKey: { $gte: `${summaryFrom}-01` }, isVoided: { $ne: true } } },
          {
            $group: {
              _id: { $substrBytes: ["$dateKey", 0, 7] },
              agencyFees: { $sum: "$totalFees" },
              premium: { $sum: "$totalPremium" },
              total: { $sum: "$totalAmount" },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray();
      return NextResponse.json(
        rows.map((r) => ({ month: r._id, agencyFees: r.agencyFees, premium: r.premium, total: r.total })),
      );
    }

    const query: Record<string, unknown> = {};
    if (dateKey) {
      query.dateKey = dateKey;
    } else if (month) {
      query.dateKey = { $regex: `^${month}` };
    }

    const receipts = await db
      .collection("accounting_info")
      .find(query)
      .sort({ dateKey: 1, receiptNo: 1 })
      .toArray();

    return NextResponse.json(receipts.map((r) => ({ ...r, _id: r._id.toString() })));
  } catch (error) {
    console.error("Accounting fetch error:", error);
    return NextResponse.json({ error: "Failed to fetch" }, { status: 500 });
  }
}