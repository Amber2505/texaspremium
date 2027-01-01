// app/api/documents-to-review/route.ts
// Document requests where the customer uploaded everything and no agent has marked them
// Completed yet. Shown in the floating panel on every admin page, next to paid links.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { requestsCollection } from "@/lib/documentRequests";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const col = await requestsCollection();
    const docs = await col
      .find(
        { allReceivedAt: { $ne: null }, completedAt: null },
        {
          projection: {
            customerName: 1,
            customerPhone: 1,
            allReceivedAt: 1,
            items: 1,
          },
        },
      )
      .sort({ allReceivedAt: 1 }) // longest waiting on top
      .limit(100)
      .toArray();
    const requests = docs.map((d) => ({
      id: String(d._id),
      customerName: d.customerName || "",
      customerPhone: d.customerPhone || "",
      allReceivedAt: (d.allReceivedAt ?? new Date()).toISOString(), // never null here (the query skips those)
      itemCount: Array.isArray(d.items) ? d.items.length : 0,
    }));
    return NextResponse.json({ success: true, requests });
  } catch (err) {
    console.error("documents-to-review GET:", err);
    return NextResponse.json({ success: false }, { status: 500 });
  }
}