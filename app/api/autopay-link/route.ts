// app/api/autopay-link/route.ts
// Checks an "Autopay Setup Only" link before the customer sees the form.
import { NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import {
  autopayLinkExpiry,
  autopayLinkState,
  buildLinkQuery,
} from "@/lib/autopayLink";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const linkId = new URL(request.url).searchParams.get("linkId") || "";
    const query = buildLinkQuery(linkId);
    if (!query)
      return NextResponse.json({ success: false, state: "notfound" }, { status: 404 });

    const link = await (await clientPromise)
      .db("db")
      .collection("payment_link_generated")
      .findOne(query);

    if (!link || link.linkType !== "autopay-only")
      return NextResponse.json({ success: false, state: "notfound" }, { status: 404 });

    const state = autopayLinkState(link);
    const lang = link.language === "es" ? "es" : "en";
    const created = new Date(link.createdAt || link.createdAtTimestamp || 0);
    return NextResponse.json({
      success: true,
      state,
      language: lang,
      expiresAt: autopayLinkExpiry(created).toISOString(),
      // Only an open link gets the form
      redirectTo:
        state === "ok"
          ? `/${lang}/setup-autopay?${link.paymentMethod === "bank" ? "bank" : "card"}&phone=${link.customerPhone}&redirect=autopay&linkId=${linkId}`
          : null,
    });
  } catch (error) {
    console.error("Autopay link check failed:", error);
    return NextResponse.json({ success: false, state: "error" }, { status: 500 });
  }
}