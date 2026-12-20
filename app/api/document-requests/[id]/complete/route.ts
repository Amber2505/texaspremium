// app/api/document-requests/[id]/complete/route.ts
// Agent marks a request done (or undoes it). Done = moves to Completed and
// the customer stops getting reminder texts.
import { after, NextRequest, NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { requestsCollection } from "@/lib/documentRequests";
import { maybeSendReview, recordManualReview } from "@/lib/reviewRequests";

export const runtime = "nodejs";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!ObjectId.isValid(id))
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    const body = await req.json().catch(() => ({}));
    const col = await requestsCollection();
    const update = body.undo
      ? { $set: { completedAt: null, completedBy: null } }
      : {
          $set: {
            completedAt: new Date(),
            completedBy: body.by ? String(body.by).slice(0, 60) : null,
            lastViewedAt: new Date(),
          },
        };
    const res = await col.updateOne({ _id: new ObjectId(id) }, update);
    if (!res.matchedCount)
      return NextResponse.json({ error: "Not found" }, { status: 404 });

        // Completed → thank the customer and ask for a Google review (rules in lib/reviewRequests).
    // Runs after the response is sent, so the agent's click is instant.
    if (!body.undo) {
      const origin = req.nextUrl.origin;
      const by = body.by ? String(body.by).slice(0, 60) : null;
      after(async () => {
        try {
          const doc = await col.findOne({ _id: new ObjectId(id) });
          if (!doc) return;
          if (body.skipReview) {
            await recordManualReview({ requestId: id, phone: doc.customerPhone, by });
            console.log(`Review text for ${id}: skipped by agent (asked manually)`);
            return;
          }
          const r = await maybeSendReview({
            requestId: id,
            phone: doc.customerPhone,
            customerName: doc.customerName,
            language: doc.language === "es" ? "es" : "en",
            by,
            origin,
          });
          console.log(`Review text for ${id}:`, r);
        } catch (e) {
          console.error("Review request error:", e); // never blocks completing
        }
      });
    }
    return NextResponse.json({ success: true });
  } catch (e) {
    console.error("Complete document request error:", e);
    return NextResponse.json(
      { error: "Couldn't update the request." },
      { status: 500 },
    );
  }
}