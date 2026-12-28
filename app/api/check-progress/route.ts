// app/api/check-progress/route.ts
import { NextResponse } from "next/server";
import { MongoClient, ObjectId } from "mongodb";
import { ensureRequestForPaymentLink } from "@/lib/documentRequests";

const uri = process.env.MONGODB_URI!;

// ✅ Helper: accepts both new publicLinkId (32-char hex) and legacy ObjectId (24-char)
function buildLinkQuery(linkId: string) {
  if (/^[a-f0-9]{32}$/i.test(linkId)) {
    return { publicLinkId: linkId };
  }
  if (linkId.length === 24 && ObjectId.isValid(linkId)) {
    return { _id: new ObjectId(linkId) };
  }
  return null;
}

export async function GET(request: Request) {
  let client: MongoClient | null = null;

  try {
    const { searchParams } = new URL(request.url);
    const linkId = searchParams.get("linkId");

    if (!linkId) {
      return NextResponse.json(
        { success: false, error: "Missing linkId" },
        { status: 400 }
      );
    }

    const query = buildLinkQuery(linkId);
    if (!query) {
      return NextResponse.json(
        { success: false, error: "Invalid linkId format" },
        { status: 400 }
      );
    }

    client = await MongoClient.connect(uri);
    const db = client.db("db");
    const collection = db.collection("payment_link_generated");

    const link = await collection.findOne(query);

    if (!link) {
      console.error("❌ Link not found for linkId:", linkId);
      return NextResponse.json(
        { success: false, error: "Payment link not found" },
        { status: 404 }
      );
    }

    console.log("✅ Found link:", link._id);
    console.log("📊 completedStages:", link.completedStages);

    // Check if link is disabled
    if (link.disabled) {
      return NextResponse.json({
        success: true,
        disabled: true,
        message: "This link has been disabled",
      });
    }

    const completedStages = link.completedStages || {};
    const paymentMethod = link.paymentMethod;
    const lang = link.language || "en";

    // ✅ If email/card missing, try to get from completed_payments
    let customerEmail = link.customerEmail || "";
    let cardLast4 = link.cardLast4 || "";
    // For the consent form: name typed at Square checkout, the card's billing ZIP
    // and Square's ZIP check (kept on the link once found; payments expire in 24h)
    let payerName = link.payerName || "";
    let billingZip = link.billingZip || "";
    let avsStatus = link.avsStatus || "";

    if (
      !customerEmail ||
      !cardLast4 ||
      (link.completedStages?.consent !== true && !billingZip)
    ) {
      try {
        const paymentsCollection = db.collection("completed_payments");
        // This link's own payment first (the webhook saves its id on the link)
        const payment =
          (link.squarePaymentId
            ? await paymentsCollection.findOne({ _id: link.squarePaymentId })
            : null) ||
          (await paymentsCollection.findOne(
            { customerPhone: link.customerPhone },
            { sort: { processedAt: -1 } }
          ));

        if (payment && (!payerName || !billingZip)) {
          payerName = payerName || payment.payerName || payment.customerName || "";
          if (payerName === "Online Customer") payerName = "";
          billingZip = billingZip || payment.billingZip || "";
          avsStatus = avsStatus || payment.avsStatus || "";
          if (payerName || billingZip)
            await collection.updateOne(
              { _id: link._id },
              { $set: { payerName, billingZip, avsStatus } }
            );
        }

        if (payment) {
          if (!customerEmail && payment.customerEmail) {
            customerEmail = payment.customerEmail;
            await collection.updateOne(
              { _id: link._id },
              {
                $set: {
                  customerEmail: payment.customerEmail,
                  cardLast4: payment.cardLast4,
                },
              }
            );
          }
          if (!cardLast4 && payment.cardLast4) {
            cardLast4 = payment.cardLast4;
          }
        }
      } catch (err) {
        console.error("Error fetching payment data:", err);
      }
    }

    const progress = {
      payment: completedStages.payment === true,
      consent: completedStages.consent === true,
      autopay: completedStages.autopaySetup === true,
    };

    console.log("📊 Progress:", progress);

    // Upload-documents step: only when the agent asked for documents, and
    // only once payment, consent and autopay (if any) are done. The request
    // is created here, so unpaid links never start document reminders.
    let docsStep: { token: string; done: boolean } | null = null;
    const autopayDone = progress.autopay || paymentMethod === "direct-bill";
    if (
      progress.payment &&
      progress.consent &&
      autopayDone &&
      Array.isArray(link.documentSpecs) &&
      link.documentSpecs.length > 0 &&
      !completedStages.documents
    ) {
      try {
        docsStep = await ensureRequestForPaymentLink(
          link as unknown as Parameters<typeof ensureRequestForPaymentLink>[0],
        );
      } catch (err) {
        console.error("Document step error:", err);
      }
    }

    // Determine next step
    let nextStep = "";
    let redirectTo = "";

    if (!progress.payment) {
      nextStep = "payment";
      redirectTo = link.squareLink;
      console.log("➡️ Next: Payment");
    } else if (!progress.consent) {
      nextStep = "consent";
      redirectTo = `/${lang}/sign-consent?linkId=${linkId}&amount=${(link.amount / 100).toFixed(2)}&card=${cardLast4}&email=${encodeURIComponent(customerEmail)}&method=${paymentMethod}&phone=${link.customerPhone}`;
      console.log("➡️ Next: Consent");
    } else if (!progress.autopay && paymentMethod !== "direct-bill") {
      nextStep = "autopay";
      redirectTo = `/${lang}/setup-autopay?${paymentMethod}&phone=${link.customerPhone}&redirect=payment&linkId=${linkId}`;
      console.log("➡️ Next: Autopay");
    } else if (docsStep && !docsStep.done) {
      nextStep = "documents";
      redirectTo = `/${lang}/docs/${docsStep.token}?linkId=${linkId}`;
      console.log("➡️ Next: Upload documents");
    } else {
      nextStep = "complete";
      redirectTo = `/${lang}/payment-thankyou`;
      console.log("➡️ Next: Complete / Thank You");
    }

    return NextResponse.json({
      success: true,
      progress,
      paymentMethod,
      nextStep,
      redirectTo,
      linkData: {
      amount: link.amount,
      description: link.description,
      customerPhone: link.customerPhone,
      customerEmail,
      cardLast4,
      payerName,
      billingZip,
      avsStatus,
      language: link.language,
    },
    });
  } catch (error) {
    console.error("❌ Error checking progress:", error);
    return NextResponse.json(
      { success: false, error: "Failed to check progress" },
      { status: 500 }
    );
  } finally {
    if (client) {
      await client.close();
    }
  }
}