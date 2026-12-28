// app/api/update-payment-link/route.ts
import { NextRequest, NextResponse } from "next/server";
import { ObjectId, type Document, type UpdateFilter } from "mongodb";
import clientPromise from "@/lib/mongodb";

// ✅ Helper: accepts both publicLinkId and legacy ObjectId
function buildLinkQuery(linkId: string) {
  if (/^[a-f0-9]{32}$/i.test(linkId)) {
    return { publicLinkId: linkId };
  }
  if (linkId.length === 24 && ObjectId.isValid(linkId)) {
    return { _id: new ObjectId(linkId) };
  }
  return null;
}

async function updateSquareDescription(squareLinkId: string, description: string) {
  try {
    if (!squareLinkId) return;

    const getRes = await fetch(
      `https://connect.squareup.com/v2/online-checkout/payment-links/${squareLinkId}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
          "Square-Version": "2024-01-18",
        },
      }
    );

    const getData = await getRes.json();
    const version = getData.payment_link?.version;

    if (!version) {
      console.error("Could not retrieve Square link version", getData);
      return;
    }

    console.log(
      "Updating Square link:",
      squareLinkId,
      "with description:",
      description,
      "version:",
      version
    );

    const updateRes = await fetch(
      `https://connect.squareup.com/v2/online-checkout/payment-links/${squareLinkId}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
          "Square-Version": "2024-01-18",
        },
        body: JSON.stringify({
          payment_link: {
            version,
            quick_pay: { name: description },
          },
        }),
      }
    );

    const updateData = await updateRes.json();
    console.log("Square update response:", updateRes.status, JSON.stringify(updateData));
    if (!updateRes.ok) {
      console.error("Square update failed:", JSON.stringify(updateData));
    }
  } catch (err) {
    console.error("Failed to update Square description:", err);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const {
      linkId,
      generatedLink,
      squareLink,
      squareLinkId,
      squareTransactionId,
      description,
      remindersEnabled,
      paymentMethod, // switch autopay card <-> bank before autopay is set up
    } = body;
    let existingSquareLinkId: string | null = null;

    if (!linkId) {
      return NextResponse.json(
        { error: "Link ID is required" },
        { status: 400 }
      );
    }

    const query = buildLinkQuery(linkId);
    if (!query) {
      return NextResponse.json(
        { error: "Invalid linkId format" },
        { status: 400 }
      );
    }

    // Shared connection instead of a new one on every request
    const db = (await clientPromise).db("db");
    const collection = db.collection("payment_link_generated");

    // boolean too — remindersEnabled isn't a string
    const updateFields: Record<string, string | boolean> = {};
    if (generatedLink) updateFields.generatedLink = generatedLink;
    if (squareLink) updateFields.squareLink = squareLink;
    if (squareLinkId) updateFields.squareLinkId = squareLinkId;
    if (squareTransactionId) updateFields.squareTransactionId = squareTransactionId;
    if (description !== undefined) updateFields.description = description;
    if (remindersEnabled !== undefined)
      updateFields.remindersEnabled = !!remindersEnabled;

    // Autopay method switch: only card <-> bank, only before autopay is set up.
    // Payment and consent stay as they are (consent covers the payment itself).
    let methodChange: { from: string; to: string; at: string } | null = null;
    if (paymentMethod !== undefined) {
      if (paymentMethod !== "card" && paymentMethod !== "bank")
        return NextResponse.json({ error: "Method must be card or bank" }, { status: 400 });
      const current = await collection.findOne(query, {
        projection: { paymentMethod: 1, completedStages: 1 },
      });
      if (!current)
        return NextResponse.json({ error: "Link not found" }, { status: 404 });
      if (current.completedStages?.autopaySetup === true)
        return NextResponse.json(
          {
            error:
              "Autopay is already set up on this link. Send an Autopay Setup Only link with the new method instead.",
          },
          { status: 409 },
        );
      if (current.paymentMethod !== "card" && current.paymentMethod !== "bank")
        return NextResponse.json(
          { error: "Only card and bank autopay links can be switched" },
          { status: 400 },
        );
      if (current.paymentMethod !== paymentMethod) {
        updateFields.paymentMethod = paymentMethod;
        methodChange = {
          from: current.paymentMethod,
          to: paymentMethod,
          at: new Date().toISOString(),
        };
      }
    }

    if (Object.keys(updateFields).length === 0) {
      if (paymentMethod !== undefined)
        return NextResponse.json({ success: true, message: "Already that method" });
      return NextResponse.json(
        { error: "No fields to update" },
        { status: 400 }
      );
    }

    if (description !== undefined) {
      const existing = await collection.findOne(query, {
        projection: { squareLinkId: 1 },
      });
      existingSquareLinkId = existing?.squareLinkId || null;
    }

    // Kept on the link so the history shows who paid by what, and when it changed
    const update: Record<string, unknown> = { $set: updateFields };
    if (methodChange) update.$push = { methodChanges: methodChange };
    const result = await collection.updateOne(
      query,
      update as unknown as UpdateFilter<Document>,
    );

    if (result.matchedCount === 0) {
      return NextResponse.json({ error: "Link not found" }, { status: 404 });
    }

    if (description !== undefined && existingSquareLinkId) {
      await updateSquareDescription(existingSquareLinkId, description);
    }

    return NextResponse.json({
      success: true,
      message: "Link updated successfully",
    });
  } catch (error: unknown) {
    console.error("Error updating payment link:", error);
    return NextResponse.json(
      { error: "Failed to update link" },
      { status: 500 }
    );
  }
}