// api/save-autopay/route.ts
import { NextResponse } from 'next/server';
import connectToDatabase from "@/lib/mongodb";
import { autopayLinkState, buildLinkQuery } from "@/lib/autopayLink";
import { encrypt, validateCardNumber, validateRoutingNumber } from '@/lib/encryption';
import { sendAutopayNotification } from '@/lib/email';
import { notifyAdmin } from '@/lib/notifyAdmin';
/* eslint-disable @typescript-eslint/no-explicit-any */

export async function POST(request: Request) {
  try {
    const body = await request.json();
    
    const { 
      method, 
      customerName, 
      customerPhone,
      linkId,
      ...paymentDetails 
    } = body;

    // Validation: Ensure we have a name and a phone number
    if (!customerName || !customerPhone) {
      return NextResponse.json(
        { error: 'Customer Name and Phone Number are required' }, 
        { status: 400 }
      );
    }

    const client_db = await connectToDatabase;
    const db = client_db.db("db");
    const autopayCollection = db.collection("autopay_customers");

    // ── Only through a valid link ──
    // "Autopay Setup Only" links stop working at 7 PM Central; autopay after a
    // payment needs that payment to have gone through. No link = no save, so
    // the form can't be used by opening /setup-autopay directly or after 7 PM.
    const linkQuery = linkId ? buildLinkQuery(String(linkId)) : null;
    const link = linkQuery
      ? await db.collection("payment_link_generated").findOne(linkQuery)
      : null;
    const linkState = autopayLinkState(link);
    const es = link?.language === "es";

    // Idempotency: reopening the link or a slow double-tap mustn't save the card twice
    if (linkState === "used") {
      console.log(`⏭️ Autopay already completed for linkId ${linkId} — skipping duplicate save`);
      return NextResponse.json({
        success: true,
        alreadyComplete: true,
        message: "Autopay was already set up for this link.",
      });
    }
    if (linkState !== "ok" || !link) {
      const msg: Record<string, string> = es
        ? {
            notfound: "Este formulario necesita el enlace que le enviamos. Comuníquese con nosotros para recibir uno.",
            disabled: "Este enlace ya no está activo. Comuníquese con nosotros para recibir uno nuevo.",
            expired: "Este enlace venció a las 7 PM. Comuníquese con nosotros para recibir uno nuevo.",
            notPaid: "Primero complete su pago con el enlace que le enviamos.",
          }
        : {
            notfound: "This form needs the link we sent you. Please contact us for one.",
            disabled: "This link is no longer active. Please contact us for a new one.",
            expired: "This link expired at 7 PM. Please contact us for a new one.",
            notPaid: "Please finish your payment with the link we sent you first.",
          };
      console.warn(`🚫 Autopay save refused (${linkState}) for linkId ${linkId || "(none)"}`);
      return NextResponse.json(
        { error: msg[linkState] || msg.notfound, state: linkState },
        { status: 403 },
      );
    }
    // Card or bank is the agent's pick on the link (it can be switched in History)
    if (
      (link.paymentMethod === "card" || link.paymentMethod === "bank") &&
      method !== link.paymentMethod
    ) {
      return NextResponse.json(
        {
          error: es
            ? "Su agente cambió el método de pago automático. Abra de nuevo el enlace que le enviamos."
            : "Your agent changed the autopay method. Please open the link we sent you again.",
          state: "methodChanged",
        },
        { status: 409 },
      );
    }

    // Prepare the base record
    let recordToSave: any = {
      customerName: customerName.trim(),
      // The phone comes from the link, not from the address bar
      customerPhone: String(link.customerPhone || customerPhone).replace(/\D/g, ''),
      method: method,
      linkId: linkId || null,
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
      accessLog: []
    };

    // Handle Card Logic
    if (method === 'card') {
      const cardNumber = paymentDetails.cardNumber.replace(/\s/g, '');
      if (!validateCardNumber(cardNumber)) {
        return NextResponse.json({ error: 'Invalid card number' }, { status: 400 });
      }

      recordToSave = {
        ...recordToSave,
        encryptedCardNumber: encrypt(cardNumber),
        encryptedCVV: encrypt(paymentDetails.cvv),
        cardholderName: paymentDetails.cardholderName,
        expiryMonth: paymentDetails.expiryMonth,
        expiryYear: paymentDetails.expiryYear,
        zipCode: paymentDetails.zipCode,
        cardLast4: cardNumber.slice(-4),
        cardBrand: detectCardBrand(cardNumber),
      };
    } 
    // Handle Bank Logic
    else if (method === 'bank') {
      const accountNumber = paymentDetails.accountNumber.replace(/\s/g, '');
      const routingNumber = paymentDetails.routingNumber.replace(/\s/g, '');

      if (!validateRoutingNumber(routingNumber)) {
        return NextResponse.json({ error: 'Invalid routing number' }, { status: 400 });
      }

      recordToSave = {
        ...recordToSave,
        encryptedAccountNumber: encrypt(accountNumber),
        encryptedRoutingNumber: encrypt(routingNumber),
        accountHolderName: paymentDetails.accountHolderName,
        accountType: paymentDetails.accountType, // checking/savings
        accountHolderType: paymentDetails.accountHolderType, // personal/business - ADDED
        accountLast4: accountNumber.slice(-4),
      };
    } else {
      return NextResponse.json({ error: 'Invalid method' }, { status: 400 });
    }

    // Insert new record
    const result = await autopayCollection.insertOne(recordToSave);

    // Autopay-only link: used up now (a payment link is marked by update-progress)
    if (link.linkType === "autopay-only") {
      const now = new Date().toISOString();
      await db.collection("payment_link_generated").updateOne(
        { _id: link._id },
        {
          $set: {
            "completedStages.autopaySetup": true,
            "timestamps.autopaySetup": now,
            "timestamps.completed": now,
            currentStage: "complete",
            lastUpdated: now,
          },
        },
      );
    }

    // ✅ Send notification email (fire-and-forget — don't fail the request if email fails)
    try {
      await sendAutopayNotification({
        customerName: recordToSave.customerName,
        customerPhone: recordToSave.customerPhone,
        method: method,
        timestamp: new Date(),
        // Card fields (undefined if bank)
        cardBrand: recordToSave.cardBrand,
        cardLast4: recordToSave.cardLast4,
        expiryMonth: recordToSave.expiryMonth,
        expiryYear: recordToSave.expiryYear,
        zipCode: recordToSave.zipCode,
        // Bank fields (undefined if card)
        accountLast4: recordToSave.accountLast4,
        accountType: recordToSave.accountType,
        accountHolderType: recordToSave.accountHolderType,
      });
      console.log(`✅ Autopay notification email sent for ${recordToSave.customerName}`);
    } catch (emailError: any) {
      // Log but don't fail — autopay is already saved in MongoDB
      console.error('❌ Autopay email failed:', emailError.message);
    }

    // Keyed on the inserted id so a retry can't double-count the dot.
    await notifyAdmin({
      section: 'autopay',
      title: 'New autopay setup',
      body: `${recordToSave.customerName} added a ${method === 'card' ? 'card' : 'bank account'}`,
      eventId: `autopay-${result.insertedId.toString()}`,
    });

    return NextResponse.json({ 
      success: true, 
      id: result.insertedId,
      message: 'Autopay information saved successfully.' 
    });

  } catch (error) {
    console.error('❌ Save Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

function detectCardBrand(cardNumber: string): string {
  const patterns = {
    visa: /^4/,
    mastercard: /^5[1-5]/,
    amex: /^3[47]/,
    discover: /^6(?:011|5)/,
  };
  for (const [brand, pattern] of Object.entries(patterns)) {
    if (pattern.test(cardNumber)) return brand;
  }
  return 'unknown';
}