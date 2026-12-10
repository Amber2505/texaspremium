// app/api/accounting/raw-rows/route.ts
// One day's Matrix lines (as imported), trimmed to what the Daily check needs: agent (CSR),
// method, total, receipt. Voided lines are left out.
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import { requireAdmin } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const date = req.nextUrl.searchParams.get("date") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return NextResponse.json({ error: "Bad date" }, { status: 400 });
  const docs = await (await clientPromise)
    .db("db")
    .collection("accounting_raw_rows")
    .find({ dateKey: date })
    .sort({ line: 1 })
    .toArray();
  const rows = docs
    .filter((d) => !Object.values(d.cells || {}).some((v) => String(v).trim().toUpperCase() === "VOIDED"))
    .map((d) => ({
      csr: d.cells?.["CSR"] || "",
      method: d.cells?.["Method"] || "",
      total: parseFloat(String(d.cells?.["Total"] || "0").replace(/[$,\s]/g, "")) || 0,
      receipt: d.cells?.["Receipt"] || "",
    }));
  return NextResponse.json({ rows });
}