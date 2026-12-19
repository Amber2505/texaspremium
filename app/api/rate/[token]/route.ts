// app/api/rate/[token]/route.ts
// Review link in the text: count the click, then go to the office's Google review page.
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";

export const runtime = "nodejs";

export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    const log = (await clientPromise).db("db").collection("review_requests");
    const r = await log.findOne({ token: String(token).slice(0, 32) });
    if (r?.url) {
      const now = new Date();
      await log.updateOne(
        { _id: r._id },
        { $inc: { clicks: 1 }, $set: { lastClickedAt: now, ...(r.clickedAt ? {} : { clickedAt: now }) } },
      );
      return NextResponse.redirect(r.url, 302);
    }
  } catch (e) {
    console.error("Review link error:", e);
  }
  return NextResponse.redirect(new URL("/", req.url), 302);
}