// app/api/autopay-consent/route.ts
// Who signed this link's payment authorization, so the autopay page can let the same
// person sign with one tap (their saved signature is reused on the server, never sent
// to the browser).
import { NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { buildLinkQuery } from "@/lib/autopayLink";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const linkId = new URL(req.url).searchParams.get("linkId") || "";
  if (!linkId) return NextResponse.json({ signerName: null, canReuseSignature: false });
  try {
    const db = (await connectToDatabase).db("db");
    const q = buildLinkQuery(linkId);
    const link = q
      ? await db.collection("payment_link_generated").findOne(q, { projection: { consentDocumentId: 1 } })
      : null;
    if (!link?.consentDocumentId) {
      return NextResponse.json({ signerName: null, canReuseSignature: false });
    }
    const consent = await db.collection("consent_audit_log").findOne(
      { documentId: link.consentDocumentId },
      { projection: { customerName: 1, signatureDataUrl: 1 } },
    );
    return NextResponse.json({
      signerName: consent?.customerName || null,
      canReuseSignature: !!consent?.signatureDataUrl,
    });
  } catch (e) {
    console.error("autopay-consent GET:", e);
    return NextResponse.json({ signerName: null, canReuseSignature: false });
  }
}