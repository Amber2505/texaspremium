// app/api/save-payment-link/route.ts
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import crypto from "crypto";
import { buildItems, type RequestSpec } from "@/lib/documentRequests";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const {
      linkType,
      amount,
      description,
      customerPhone,
      paymentMethod,
      language,
      generatedLink,
      squareLink,
      squareLinkId,
      remindersEnabled,
      customerName,
      documentSpecs,
    } = body;

    // Documents the agent asked for. Checked now so a bad list fails here,
    // not when the customer reaches the upload step.
    const specs: RequestSpec[] | null =
      Array.isArray(documentSpecs) && documentSpecs.length > 0 ? documentSpecs : null;
    if (specs) {
      try {
        buildItems(specs);
      } catch (e) {
        return NextResponse.json({ error: (e as Error).message }, { status: 400 });
      }
    }

    // Shared connection (reused between requests) instead of a new one every time
    const db = (await clientPromise).db("db");
    const collection = db.collection("payment_link_generated");

    // ✅ Generate cryptographically random public ID (32-char hex = 128 bits of entropy)
    // Unguessable — cannot be enumerated by tweaking characters
    const publicLinkId = crypto.randomBytes(16).toString("hex");

    const linkRecord = {
      publicLinkId, // ✅ Used in public-facing URLs
      linkType,
      amount: amount || null,
      description: description || null,
      customerPhone,
      paymentMethod,
      language,
      // Autopay-only: its own checked link (7 PM cutoff), like /pay/ for payments
      generatedLink:
        linkType === "autopay-only"
          ? `https://www.texaspremiumins.com/${language === "es" ? "es" : "en"}/autopay/${publicLinkId}`
          : generatedLink,
      squareLink: squareLink || null,
      // Square's own ID for the payment link. Lets the server ask Square
      // whether this link's order was actually paid.
      squareLinkId: typeof squareLinkId === "string" && squareLinkId ? squareLinkId : null,
      disabled: false,
      // Default ON — only an explicit false turns reminders off, matching the
      // $ne: false query in the reminder processor.
      remindersEnabled: remindersEnabled !== false,
      customerName: typeof customerName === "string" && customerName.trim() ? customerName.trim().slice(0, 80) : null,
      documentSpecs: specs,
      documentRequestId: null,
      createdAt: new Date(),
      createdAtTimestamp: Date.now(),
      currentStage: null,
      completedStages: {},
      timestamps: {},
      lastUpdated: new Date().toISOString(),
    };

    const result = await collection.insertOne(linkRecord);

    return NextResponse.json({
      success: true,
      message: "Link saved to history",
      linkId: publicLinkId, // ✅ Return the secure public ID (not _id)
      mongoId: result.insertedId.toString(), // For admin-side reference if needed
    });
  } catch (error: unknown) {
    console.error("Error saving payment link:", error);
    return NextResponse.json(
      { error: "Failed to save link to history" },
      { status: 500 }
    );
  }
}