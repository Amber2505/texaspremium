// app/api/accounting/sheet-sync/route.ts
// "Sync to Sheet" on the Accounting page: rebuild one month's tab in the Google Sheet now.
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import { requireAdmin } from "@/lib/adminAuth";
import { syncMonthToSheet } from "@/lib/accountingSheet";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const { month } = await req.json().catch(() => ({}));
  if (!/^\d{4}-\d{2}$/.test(month || ""))
    return NextResponse.json({ error: "month (YYYY-MM) required" }, { status: 400 });
  try {
    const db = (await clientPromise).db("db");
    const result = await syncMonthToSheet(db, month);
    return NextResponse.json(result, { status: result.ok ? 200 : 400 });
  } catch (e) {
    console.error("[sheet] manual sync failed", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "Sync failed" }, { status: 500 });
  }
}