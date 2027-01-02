// app/api/consent-email-fallback/route.ts
// Called every few minutes by the Railway server (Bearer CRON_SECRET).
// 1. A payment authorization held for the autopay form, when the customer never
//    finished autopay: after 30 minutes it's emailed on its own.
// 2. A signed autopay authorization whose email failed: sent again (with the held
//    payment authorization if that's still waiting).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { buildLinkQuery } from "@/lib/autopayLink";
import { sendSignedDocs, consentDoc, autopayDoc } from "@/lib/signedDocsEmail";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const isEmail = (e: unknown): e is string => typeof e === "string" && /\S+@\S+\.\S+/.test(e);

export async function POST(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const db = (await connectToDatabase).db("db");
  const consents = db.collection("consent_audit_log");
  const autopays = db.collection("autopay_authorization_log");
  const now = new Date();
  const sent = { consentOnly: 0, autopay: 0, failed: 0 };

  // Claim first (so two runs can't both send), release if the email fails
  const claim = async (coll: any, documentId: string, extra: any = {}) =>
    (await coll.updateOne({ documentId, emailSentAt: null, ...extra }, { $set: { emailSentAt: new Date() } }))
      .modifiedCount === 1;
  const release = (coll: any, documentId: string) =>
    coll.updateOne({ documentId }, { $set: { emailSentAt: null } }).catch(() => {});

  // 2) Autopay forms not emailed yet (the email after signing failed), up to 3 days back
  const pendingAutopay = await autopays
    .find({ emailSentAt: null, createdAt: { $lte: new Date(now.getTime() - 5 * 60_000), $gte: new Date(now.getTime() - 3 * 86400_000) } })
    .limit(10)
    .toArray();
  for (const a of pendingAutopay) {
    if (!(await claim(autopays, a.documentId))) continue;
    const es = a.language === "es";
    const consent = a.paymentAuthDocumentId ? await consents.findOne({ documentId: a.paymentAuthDocumentId }) : null;
    const withConsent = !!consent && (await claim(consents, consent.documentId, { emailHeldForAutopay: true }));
    const q = a.linkId ? buildLinkQuery(String(a.linkId)) : null;
    const link: any = q ? await db.collection("payment_link_generated").findOne(q, { projection: { customerEmail: 1 } }) : null;
    try {
      await sendSignedDocs({
        to: [consent?.email, consent?.cardholderEmail, link?.customerEmail].filter(isEmail),
        customerName: a.signerName,
        spanish: es,
        docs: withConsent ? [consentDoc(consent, es), autopayDoc(a, es)] : [autopayDoc(a, es)],
      });
      sent.autopay++;
    } catch (e: any) {
      console.error(`consent-email-fallback: autopay ${a.documentId}:`, e?.message || e);
      await release(autopays, a.documentId);
      if (withConsent && consent) await release(consents, consent.documentId);
      sent.failed++;
    }
  }

  // 1) Payment authorizations still held after 30 minutes (autopay never finished)
  const held = await consents
    .find({ emailHeldForAutopay: true, emailSentAt: null, emailHoldUntil: { $lte: now } })
    .limit(10)
    .toArray();
  for (const c of held) {
    if (!(await claim(consents, c.documentId, { emailHeldForAutopay: true }))) continue;
    const es = c.language === "es";
    try {
      await sendSignedDocs({
        to: [c.email, c.cardholderEmail].filter(isEmail),
        customerName: c.customerName,
        spanish: es,
        docs: [consentDoc(c, es)],
        officeNote: "<p>Sent on its own: the customer didn't finish the autopay form within 30 minutes.</p>",
      });
      sent.consentOnly++;
    } catch (e: any) {
      console.error(`consent-email-fallback: consent ${c.documentId}:`, e?.message || e);
      await release(consents, c.documentId);
      sent.failed++;
    }
  }

  if (sent.consentOnly || sent.autopay || sent.failed) console.log("📧 consent-email-fallback:", sent);
  return NextResponse.json({ success: true, ...sent });
}