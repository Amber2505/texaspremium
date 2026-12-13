// app/api/accounting/book/route.ts
// Book of business: every policy paid or written in a period (from the Matrix
// receipts in accounting_info), counted once and grouped by line.
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import { requireAdmin } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

// First match wins: Mexico and commercial auto are checked before plain auto
const LINES: [string, (type: string, company: string) => boolean][] = [
  ["Mexico", (t, c) => /mexic/i.test(c) || /mexic/i.test(t)],
  ["Bond", (t) => /bond/i.test(t)],
  ["Motorcycle", (t) => /motorcycle|cycle/i.test(t)],
  ["Renters", (t) => /renter/i.test(t)],
  ["Home", (t) => /home|dwelling|condo|landlord|fire|manufactured/i.test(t)],
  [
    "Commercial",
    (t) =>
      /\(comm\)|\(cl\)|commercial|general liab|inland marine|workers|business|professional|contractor/i.test(
        t,
      ),
  ],
  ["Auto", (t) => /auto/i.test(t)],
];
const lineOf = (type: string, company: string) =>
  LINES.find(([, test]) => test(type || "", company || ""))?.[0] || "Other";

export async function GET(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const from = req.nextUrl.searchParams.get("from") || "";
  const to = req.nextUrl.searchParams.get("to") || "";
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !day.test(from)) || (to && !day.test(to)))
    return NextResponse.json({ error: "from/to must be YYYY-MM-DD" }, { status: 400 });

  try {
    const col = (await clientPromise).db("db").collection("accounting_info");
    const match: Record<string, unknown> = { isVoided: { $ne: true } };
    const dateKey: Record<string, string> = {};
    if (from) dateKey.$gte = from;
    if (to) dateKey.$lte = to;
    if (from || to) match.dateKey = dateKey;

    const policies = await col
      .aggregate([
        { $match: match },
        { $unwind: "$rows" },
        // Real policies only: no fee lines, no "Prev Balance"
        { $match: { "rows.policyNo": { $nin: ["", null, "Prev Balance"] } } },
        {
          $group: {
            _id: "$rows.policyNo",
            policyType: { $last: "$rows.policyType" },
            company: { $last: "$rows.company" },
            premium: { $sum: "$rows.premium" },
            isNew: { $max: { $cond: [{ $eq: ["$rows.txType", "NEW"] }, 1, 0] } },
            // Imported after the transaction type was kept?
            typed: {
              $min: { $cond: [{ $ifNull: ["$rows.txType", false] }, 1, 0] },
            },
          },
        },
      ])
      .toArray();

    const byLine = new Map<
      string,
      { count: number; newCount: number; premium: number; types: Set<string> }
    >();
    let hasTxType = policies.length > 0;
    for (const p of policies) {
      const line = lineOf(p.policyType, p.company);
      const e =
        byLine.get(line) ||
        { count: 0, newCount: 0, premium: 0, types: new Set<string>() };
      e.count++;
      e.newCount += p.isNew;
      e.premium += p.premium || 0;
      if (p.policyType) e.types.add(p.policyType);
      byLine.set(line, e);
      if (!p.typed) hasTxType = false;
    }
    const lines = [...byLine.entries()]
      .map(([line, e]) => ({
        line,
        count: e.count,
        newCount: e.newCount,
        premium: Math.round(e.premium * 100) / 100,
        types: [...e.types],
      }))
      .sort((a, b) => b.count - a.count);

    const first = await col
      .find({ isVoided: { $ne: true } }, { projection: { dateKey: 1 } })
      .sort({ dateKey: 1 })
      .limit(1)
      .toArray();

    return NextResponse.json({
      lines,
      total: policies.length,
      newTotal: lines.reduce((s, l) => s + l.newCount, 0),
      premium: Math.round(lines.reduce((s, l) => s + l.premium, 0) * 100) / 100,
      hasTxType,
      since: first[0]?.dateKey || null,
    });
  } catch (err) {
    console.error("book of business error:", err);
    return NextResponse.json({ error: "Couldn't load" }, { status: 500 });
  }
}