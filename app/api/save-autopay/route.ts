// api/save-autopay/route.ts
import { NextResponse, after } from 'next/server';
import connectToDatabase from "@/lib/mongodb";
import { autopayLinkState, buildLinkQuery } from "@/lib/autopayLink";
import { encrypt, validateCardNumber, validateRoutingNumber } from '@/lib/encryption';
import { sendAutopayNotification } from '@/lib/email';
import { notifyAdmin } from '@/lib/notifyAdmin';
import { AUTH_VERSION, sameName, type AuthorizationPayload, type AuthParams } from '@/lib/autopayAuthorization';
import { buildAutopayAuthPdf } from '@/lib/autopayAuthorizationPdf';
import { sendSignedDocs, consentDoc, autopayDoc } from '@/lib/signedDocsEmail';
import { bankNameFor } from '@/lib/routingLookup';
/* eslint-disable @typescript-eslint/no-explicit-any */

export async function POST(request: Request) {
  try {
    const body = await request.json();

    const {
      method,
      customerName,
      customerPhone,
      linkId,
      authorization,
      ...paymentDetails
    } = body as any;
    const auth = (authorization || null) as AuthorizationPayload | null;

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

    // ── Signed autopay authorization (the owner of the card / account signs) ──
    const holderName = String(
      (method === 'card' ? paymentDetails.cardholderName : paymentDetails.accountHolderName) || customerName,
    ).trim();
    const signError = (en: string, sp: string) =>
      NextResponse.json({ error: es ? sp : en, state: "signature" }, { status: 400 });
    if (!auth || auth.agreed !== true || auth.version !== AUTH_VERSION) {
      return signError(
        "Please read and sign the autopay authorization.",
        "Lea y firme la autorización de pago automático.",
      );
    }
    if (!sameName(auth.signerName, holderName)) {
      return signError(
        "The person signing must be the owner of this card or account.",
        "La persona que firma debe ser el dueño(a) de esta tarjeta o cuenta.",
      );
    }
    // Same person who just signed the payment authorization: reuse that signature
    let signatureMethod = auth.signatureMethod;
    let signaturePng: string | null = null;
    const consent = link.consentDocumentId
      ? await db.collection("consent_audit_log").findOne({ documentId: link.consentDocumentId })
      : null;
    if (signatureMethod === "consent-signature") {
      if (!consent || !sameName(consent.customerName, holderName)) {
        return signError(
          "Please type the card or account owner's name to sign.",
          "Escriba el nombre del dueño(a) de la tarjeta o cuenta para firmar.",
        );
      }
      signaturePng = consent.signatureDataUrl || null;
      if (!signaturePng) signatureMethod = "typed"; // older consent without the image saved
    } else if (!sameName(auth.typedSignature, holderName)) {
      return signError(
        "Type the card or account owner's full name to sign.",
        "Escriba el nombre completo del dueño(a) de la tarjeta o cuenta para firmar.",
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
        bankName: bankNameFor(routingNumber), // e.g. "Chase", null if not in the directory
      };
    } else {
      return NextResponse.json({ error: 'Invalid method' }, { status: 400 });
    }

    // ── Build the signed Autopay Authorization PDF (only last 4 digits on it) ──
    const signedAt = new Date();
    const openedAt = auth.openedAt && !isNaN(Date.parse(auth.openedAt)) && Date.parse(auth.openedAt) <= signedAt.getTime()
      ? new Date(auth.openedAt)
      : new Date(signedAt.getTime() - Math.max(0, Number(auth.timeOnPageSeconds) || 0) * 1000);
    const signerIP =
      (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
      request.headers.get("x-real-ip") ||
      "Unknown";
    const params: AuthParams = {
      method,
      holderName,
      last4: method === 'card' ? recordToSave.cardLast4 : recordToSave.accountLast4,
      cardBrand: recordToSave.cardBrand || null,
      accountType: recordToSave.accountType || null,
      accountHolderType: recordToSave.accountHolderType || null,
    };
    const device = {
      userAgent: String(auth.device?.userAgent || request.headers.get("user-agent") || "").slice(0, 400),
      timezone: String(auth.device?.timezone || "").slice(0, 60),
      language: String(auth.device?.language || "").slice(0, 30),
      screen: String(auth.device?.screen || "").slice(0, 30),
      viewport: String(auth.device?.viewport || "").slice(0, 30),
      platform: String(auth.device?.platform || "").slice(0, 60),
    };
    const pdf = await buildAutopayAuthPdf({
      spanish: es,
      params,
      signerName: holderName,
      signatureMethod,
      signaturePng,
      typedSignature: signatureMethod === "typed" ? (auth.typedSignature || holderName) : null,
      customerPhone: recordToSave.customerPhone,
      linkId: String(linkId),
      paymentAuthDocumentId: consent?.documentId || null,
      signerIP,
      device,
      openedAt,
      signedAt,
      timeOnPageSeconds: Math.max(0, Math.round(Number(auth.timeOnPageSeconds) || 0)),
    });
    const methodLabel =
      method === 'card'
        ? `${String(recordToSave.cardBrand || 'card').toUpperCase()} ****${params.last4}`
        : `${recordToSave.accountType === 'savings' ? 'Savings' : 'Checking'} ****${params.last4}`;

    recordToSave.authorization = {
      documentId: pdf.documentId,
      envelopeId: pdf.envelopeId,
      version: AUTH_VERSION,
      signerName: holderName,
      signatureMethod,
      signedAt,
      signerIP,
    };

    // Insert new record
    const result = await autopayCollection.insertOne(recordToSave);

    // Full proof of the authorization, kept with the PDF
    const authLog = {
      documentId: pdf.documentId,
      envelopeId: pdf.envelopeId,
      version: AUTH_VERSION,
      text: pdf.text,
      language: es ? "es" : "en",
      linkId: String(linkId),
      autopayId: result.insertedId,
      paymentAuthDocumentId: consent?.documentId || null,
      signerName: holderName,
      signatureMethod,
      typedSignature: signatureMethod === "typed" ? (auth.typedSignature || holderName) : null,
      method,
      methodLabel,
      last4: params.last4,
      customerPhone: recordToSave.customerPhone,
      signerIP,
      device,
      openedAt,
      signedAt,
      timeOnPageSeconds: Math.round(Number(auth.timeOnPageSeconds) || 0),
      verificationHash: pdf.verificationHash,
      pdfBase64: pdf.pdfBase64,
      emailSentAt: null as Date | null,
      createdAt: new Date(),
    };
    await db.collection("autopay_authorization_log").insertOne(authLog);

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

    // ── One email with both signed forms (after the response, so the customer isn't waiting) ──
    after(async () => {
      let claimedConsent = false;
      try {
        // The payment authorization waits for this step so both go in one email.
        // Claim it so the 30-minute fallback can't send it too.
        if (consent?.documentId) {
          const claim = await db.collection("consent_audit_log").updateOne(
            { documentId: consent.documentId, emailHeldForAutopay: true, emailSentAt: null },
            { $set: { emailSentAt: new Date(), emailSentWith: pdf.documentId } },
          );
          claimedConsent = claim.modifiedCount === 1;
        }
        const docs = claimedConsent
          ? [consentDoc(consent, es), autopayDoc(authLog, es)]
          : [autopayDoc(authLog, es)];
        const to = [
          consent?.email,
          consent?.cardholderEmail,
          link.customerEmail,
          (body as any).customerEmail,
        ].filter((e): e is string => typeof e === "string" && /\S+@\S+\.\S+/.test(e));
        await sendSignedDocs({
          to,
          customerName: holderName,
          spanish: es,
          docs,
          officeNote: `<p><strong>Autopay:</strong> ${methodLabel} · signed by ${holderName} (${signatureMethod === "typed" ? "typed signature" : "same signature as the payment authorization"}) · IP ${signerIP}</p>`,
        });
        await db.collection("autopay_authorization_log").updateOne(
          { documentId: pdf.documentId },
          { $set: { emailSentAt: new Date(), emailedTo: to } },
        );
        console.log(`📧 Signed forms emailed (${docs.length}) for ${holderName}`);
      } catch (err: any) {
        console.error("❌ Signed forms email failed:", err?.message || err);
        // Let the fallback send them later
        if (claimedConsent && consent?.documentId) {
          await db.collection("consent_audit_log").updateOne(
            { documentId: consent.documentId },
            { $set: { emailSentAt: null } },
          ).catch(() => {});
        }
      }
    });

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
        bankName: recordToSave.bankName,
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
      authorizationDocumentId: pdf.documentId,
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