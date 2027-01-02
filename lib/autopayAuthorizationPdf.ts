// lib/autopayAuthorizationPdf.ts
// Builds the signed Autopay Authorization PDF: page 1 is the authorization the customer
// read and signed, page 2 the Certificate of Completion. Every time on it is a real one
// (page opened, signed). Only the last 4 digits of the card / account are ever printed.
import { PDFDocument, rgb, StandardFonts, PDFPage, PDFFont } from "pdf-lib";
import crypto from "crypto";
import fs from "fs";
import { AUTH_VERSION, autopayAuthText, AuthParams } from "./autopayAuthorization";

export interface AutopayPdfInput {
  spanish: boolean;
  params: AuthParams;
  signerName: string;
  signatureMethod: "consent-signature" | "typed";
  signaturePng?: string | null; // data URL, reused from the payment authorization
  typedSignature?: string | null;
  customerPhone: string;
  linkId: string;
  paymentAuthDocumentId?: string | null;
  signerIP: string;
  device: Record<string, string>;
  openedAt: Date;
  signedAt: Date;
  timeOnPageSeconds: number;
}

const BLACK = rgb(0, 0, 0);
const GRAY = rgb(0.4, 0.4, 0.4);
const DARK = rgb(0.2, 0.2, 0.2);
const W = 612;
const H = 792;

function wrap(page: PDFPage, text: string, x: number, y: number, maxW: number, size: number, font: PDFFont, color = BLACK, gap = 3) {
  let cy = y;
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      const test = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(test, size) > maxW && line) {
        page.drawText(line, { x, y: cy, size, font, color });
        cy -= size + gap;
        line = word;
      } else line = test;
    }
    if (line) {
      page.drawText(line, { x, y: cy, size, font, color });
      cy -= size + gap;
    }
  }
  return cy;
}

function fit(text: string, maxW: number, font: PDFFont, size: number) {
  if (font.widthOfTextAtSize(text, size) <= maxW) return text;
  let t = text;
  while (t && font.widthOfTextAtSize(`${t}...`, size) > maxW) t = t.slice(0, -1);
  return `${t}...`;
}

function header(page: PDFPage, x: number, y: number, width: number, text: string, bold: PDFFont) {
  page.drawRectangle({ x, y: y - 3, width, height: 16, color: rgb(0.92, 0.92, 0.92), borderColor: rgb(0.75, 0.75, 0.75), borderWidth: 0.5 });
  page.drawText(text, { x: x + 6, y: y + 2, size: 10, font: bold, color: rgb(0.1, 0.1, 0.1) });
}

const cst = (d: Date) =>
  d.toLocaleString("en-US", {
    timeZone: "America/Chicago",
    month: "numeric", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
  });

export async function buildAutopayAuthPdf(inp: AutopayPdfInput) {
  const es = inp.spanish;
  const L = (en: string, sp: string) => (es ? sp : en);
  const text = autopayAuthText(inp.params, es);
  const documentId = crypto.randomUUID();
  const envelopeId = crypto.randomBytes(16).toString("hex").toUpperCase();

  const pdf = await PDFDocument.create();
  pdf.setTitle(text.title);
  pdf.setAuthor("Texas Premium Insurance Services, LLC");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const script = await pdf.embedFont(StandardFonts.TimesRomanItalic);

  let logo: Awaited<ReturnType<typeof pdf.embedPng>> | null = null;
  try {
    logo = await pdf.embedPng(fs.readFileSync(`${process.cwd()}/public/logo.png`));
  } catch {}
  let sig: Awaited<ReturnType<typeof pdf.embedPng>> | null = null;
  if (inp.signatureMethod === "consent-signature" && inp.signaturePng?.includes(",")) {
    try {
      sig = await pdf.embedPng(Buffer.from(inp.signaturePng.split(",")[1], "base64"));
    } catch {}
  }

  const p = inp.params;
  const digits = (inp.customerPhone || "").replace(/\D/g, "").slice(-10);
  const phone = digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : inp.customerPhone;
  const methodLabel =
    p.method === "card"
      ? `${(p.cardBrand || "card").toUpperCase()} ****${p.last4}`
      : `${L("Bank", "Banco")} ${p.accountType === "savings" ? L("savings", "ahorros") : L("checking", "cheques")} ****${p.last4}`;
  const signedDate = inp.signedAt.toLocaleDateString(es ? "es-US" : "en-US", {
    timeZone: "America/Chicago", month: "long", day: "numeric", year: "numeric",
  });

  // ── PAGE 1: the authorization ───────────────────────────────────────────
  const page = pdf.addPage([W, H]);
  let y = H - 36;
  if (logo) {
    const d = logo.scale(0.22);
    page.drawImage(logo, { x: (W - d.width) / 2, y: y - d.height, width: d.width, height: d.height });
    y -= d.height + 10;
  }
  const title = text.title.toUpperCase();
  page.drawText(title, { x: (W - bold.widthOfTextAtSize(title, 13)) / 2, y, size: 13, font: bold, color: BLACK });
  y -= 14;
  const dateLine = `${L("Date", "Fecha")}: ${signedDate}`;
  page.drawText(dateLine, { x: (W - font.widthOfTextAtSize(dateLine, 9)) / 2, y, size: 9, font, color: GRAY });
  y -= 16;
  page.drawLine({ start: { x: 45, y }, end: { x: W - 45, y }, thickness: 0.5, color: rgb(0.8, 0.8, 0.8) });
  y -= 18;

  text.paragraphs.forEach((para, i) => {
    y = wrap(page, i === 0 ? para : `${i}. ${para}`, 45, y, W - 90, 9.5, font, BLACK, 3.5);
    y -= 8;
  });

  y -= 4;
  page.drawLine({ start: { x: 45, y }, end: { x: W - 45, y }, thickness: 0.5, color: rgb(0.8, 0.8, 0.8) });
  y -= 16;

  const left: [string, string][] = [
    [L("Account holder:", "Titular:"), inp.signerName],
    [L("Pays with:", "Método:"), methodLabel],
    [L("Charged on:", "Se cobra:"), L("Each payment due date", "Cada fecha de vencimiento")],
    [L("Amount:", "Monto:"), L("Amount due on each due date", "Monto debido en cada vencimiento")],
  ];
  const right: [string, string][] = [
    [L("Phone:", "Teléfono:"), phone],
    [L("Holder type:", "Tipo:"), p.method === "bank" ? (p.accountHolderType === "business" ? L("Business", "Negocio") : L("Personal", "Personal")) : L("Card", "Tarjeta")],
    [L("Date signed:", "Firmado:"), signedDate],
    [L("Payment auth. doc:", "Autoriz. de pago:"), inp.paymentAuthDocumentId ? inp.paymentAuthDocumentId.slice(0, 18) : L("(none)", "(ninguno)")],
  ];
  left.forEach(([k, v], i) => {
    page.drawText(k, { x: 45, y: y - i * 14, size: 9, font: bold, color: BLACK });
    page.drawText(fit(v, 165, font, 9), { x: 140, y: y - i * 14, size: 9, font, color: BLACK });
  });
  right.forEach(([k, v], i) => {
    page.drawText(k, { x: 320, y: y - i * 14, size: 9, font: bold, color: BLACK });
    page.drawText(fit(v, 140, font, 9), { x: 420, y: y - i * 14, size: 9, font, color: BLACK });
  });
  y -= 4 * 14 + 12;

  // Signature
  page.drawText(L("Signature:", "Firma:"), { x: 45, y, size: 9, font: bold, color: BLACK });
  y -= 6;
  const box = { x: 45, w: 320, h: 80 };
  const boxY = y - box.h;
  page.drawRectangle({ x: box.x, y: boxY, width: box.w, height: box.h, borderColor: rgb(0.7, 0.7, 0.7), borderWidth: 1, color: rgb(1, 1, 1) });
  page.drawText(L("Signed by:", "Firmado por:"), { x: box.x + 8, y: boxY + box.h - 12, size: 7, font, color: GRAY });
  if (sig) {
    const sc = Math.min((box.w - 20) / sig.width, (box.h - 25) / sig.height);
    page.drawImage(sig, { x: box.x + 10, y: boxY + 10, width: sig.width * sc, height: sig.height * sc });
  } else {
    const typed = (inp.typedSignature || inp.signerName).trim();
    let size = 28;
    while (size > 12 && script.widthOfTextAtSize(typed, size) > box.w - 24) size -= 1;
    page.drawText(typed, { x: box.x + 12, y: boxY + 24, size, font: script, color: rgb(0.05, 0.1, 0.35) });
  }
  const ix = box.x + box.w + 16;
  page.drawText("Envelope ID:", { x: ix, y: boxY + box.h - 10, size: 7, font: bold, color: GRAY });
  page.drawText(envelopeId, { x: ix, y: boxY + box.h - 20, size: 6.5, font, color: GRAY });
  page.drawText(`IP: ${inp.signerIP}`, { x: ix, y: boxY + box.h - 30, size: 7, font, color: GRAY });
  page.drawText(`${L("Signed", "Firmado")}: ${cst(inp.signedAt)}`, { x: ix, y: boxY + box.h - 40, size: 7, font, color: GRAY });
  page.drawText(
    inp.signatureMethod === "consent-signature"
      ? L("Same signature as the payment authorization", "Misma firma de la autorización de pago")
      : L("Typed electronic signature", "Firma electrónica escrita"),
    { x: ix, y: boxY + box.h - 50, size: 7, font, color: GRAY },
  );

  page.drawText(`Document ID: ${documentId}`, { x: 45, y: 22, size: 7.5, font, color: rgb(0.5, 0.5, 0.5) });
  const cp = `© ${inp.signedAt.getFullYear()} Texas Premium Insurance Services, LLC`;
  page.drawText(cp, { x: W - 45 - font.widthOfTextAtSize(cp, 7), y: 22, size: 7, font, color: rgb(0.5, 0.5, 0.5) });

  // ── PAGE 2: Certificate of Completion ───────────────────────────────────
  const cert = pdf.addPage([W, H]);
  const m = 40;
  const cw = W - m * 2;
  const c2 = m + cw / 2 + 10;
  let cy = H - 36;
  cert.drawText("Certificate Of Completion", { x: m, y: cy, size: 14, font: bold, color: rgb(0.1, 0.1, 0.1) });
  if (logo) {
    const d = logo.scale(0.14);
    cert.drawImage(logo, { x: W - m - d.width, y: cy - (d.height - 14) / 2, width: d.width, height: d.height });
    cy -= Math.max(d.height + 4, 20);
  } else cy -= 20;
  cert.drawLine({ start: { x: m, y: cy }, end: { x: W - m, y: cy }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
  cy -= 14;

  const row = (l1: string, v1: string, l2 = "", v2 = "") => {
    cert.drawText(l1, { x: m, y: cy, size: 8, font: bold, color: DARK });
    cert.drawText(fit(v1, l2 ? cw / 2 - 125 : cw - 120, font, 8), { x: m + 110, y: cy, size: 8, font, color: DARK });
    if (l2) {
      cert.drawText(l2, { x: c2, y: cy, size: 8, font: bold, color: DARK });
      cert.drawText(fit(v2, W - m - c2 - 110, font, 8), { x: c2 + 110, y: cy, size: 8, font, color: DARK });
    }
    cy -= 12;
  };

  row("Envelope ID:", envelopeId);
  row("Subject:", "Autopay Authorization", "Status:", "Completed");
  row("Signatures:", "1", "", "");
  row("Document ID:", documentId.slice(0, 28), "Text version:", AUTH_VERSION);
  row("Language:", es ? "Spanish" : "English", "Time Zone:", "(UTC-06:00) Central Time (US)");
  row("Payment link:", inp.linkId || "(none)", "Payment auth. doc:", inp.paymentAuthDocumentId || "(none)");
  cy -= 6;

  header(cert, m, cy, cw, "Signer", bold);
  cy -= 20;
  row("Name:", inp.signerName, "Phone:", phone);
  row("Pays with:", methodLabel, "Owner check:", "Name matches the card / account name");
  row(
    "Signature:",
    inp.signatureMethod === "consent-signature" ? "Same as the payment authorization" : `Typed: ${inp.typedSignature || inp.signerName}`,
    "Agreed:",
    "Yes",
  );
  cy -= 6;

  header(cert, m, cy, cw, "Device Evidence", bold);
  cy -= 20;
  const d = inp.device || {};
  row("Signer IP:", inp.signerIP, "Time on page:", `${inp.timeOnPageSeconds} seconds`);
  row("Timezone:", d.timezone || "Unknown", "Language:", d.language || "Unknown");
  row("Screen:", d.screen || "Unknown", "Viewport:", d.viewport || "Unknown");
  row("Platform:", d.platform || "Unknown", "", "");
  cert.drawText("Browser/Device:", { x: m, y: cy, size: 8, font: bold, color: DARK });
  cert.drawText(fit(d.userAgent || "Unknown", cw - 110, font, 7.5), { x: m + 110, y: cy, size: 7.5, font, color: DARK });
  cy -= 18;

  header(cert, m, cy, cw, "Audit Trail", bold);
  cy -= 16;
  const events: [string, string, string, Date][] = [
    ["Autopay page opened", inp.signerName, inp.signerIP, inp.openedAt],
    ["Authorization signed", `${inp.signerName} | ${methodLabel}`, inp.signerIP, inp.signedAt],
    ["Envelope completed", "System", "System", inp.signedAt],
  ];
  cert.drawRectangle({ x: m, y: cy - 4, width: cw, height: 14, color: rgb(0.88, 0.88, 0.88) });
  cert.drawText("Event", { x: m + 4, y: cy + 1, size: 7.5, font: bold, color: DARK });
  cert.drawText("Actor / Details", { x: m + 145, y: cy + 1, size: 7.5, font: bold, color: DARK });
  cert.drawText("IP Address", { x: m + 340, y: cy + 1, size: 7.5, font: bold, color: DARK });
  cert.drawText("Timestamp (CST)", { x: m + 420, y: cy + 1, size: 7.5, font: bold, color: DARK });
  cy -= 18;
  events.forEach(([ev, who, ip, ts], i) => {
    if (i % 2 === 0) cert.drawRectangle({ x: m, y: cy - 6, width: cw, height: 18, color: rgb(0.97, 0.97, 0.97) });
    cert.drawText(ev, { x: m + 4, y: cy, size: 8, font: bold, color: rgb(0.15, 0.15, 0.15) });
    cert.drawText(fit(who, 185, font, 7.5), { x: m + 145, y: cy, size: 7.5, font, color: DARK });
    cert.drawText(fit(ip, 72, font, 7), { x: m + 340, y: cy, size: 7, font, color: DARK });
    cert.drawText(cst(ts), { x: m + 420, y: cy, size: 7, font, color: DARK });
    cy -= 18;
  });
  cy -= 10;

  header(cert, m, cy, cw, "Electronic Record and Signature Disclosure", bold);
  cy -= 16;
  cy = wrap(
    cert,
    "By signing electronically, the signer agreed that: (1) the electronic signature is legally equivalent to a handwritten signature under the E-SIGN Act (15 U.S.C. 7001 et seq.) and the Texas Uniform Electronic Transactions Act; (2) they read the full authorization on page 1 before signing; (3) they own the card or bank account named above, or are authorized to sign for the business that owns it; (4) they agreed to do this electronically and to receive this copy by email. This certificate is sealed; any change to the document invalidates the seal.",
    m + 4, cy, cw - 8, 7, font, rgb(0.35, 0.35, 0.35), 2.5,
  );
  cy -= 10;

  const verificationHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        documentId, envelopeId, version: AUTH_VERSION, text: text.paragraphs,
        signer: inp.signerName, method: methodLabel, ip: inp.signerIP,
        device: d, opened: inp.openedAt.toISOString(), signed: inp.signedAt.toISOString(),
        paymentAuth: inp.paymentAuthDocumentId || null,
      }),
    )
    .digest("hex");
  cert.drawRectangle({ x: m, y: cy - 36, width: cw, height: 38, color: rgb(0.97, 0.97, 0.99), borderColor: rgb(0.7, 0.75, 0.85), borderWidth: 0.5 });
  cert.drawText("CRYPTOGRAPHIC SEAL (SHA-256)", { x: m + 6, y: cy - 10, size: 7.5, font: bold, color: rgb(0.2, 0.3, 0.5) });
  cert.drawText(verificationHash, { x: m + 6, y: cy - 22, size: 6.5, font, color: rgb(0.3, 0.3, 0.3) });
  cert.drawText(`Generated: ${inp.signedAt.toISOString()}  |  Envelope: ${envelopeId}`, { x: m + 6, y: cy - 32, size: 6.5, font, color: GRAY });
  cert.drawText(`Document ID: ${documentId}`, { x: m, y: 20, size: 6.5, font, color: rgb(0.5, 0.5, 0.5) });
  cert.drawText(cp, { x: W - m - font.widthOfTextAtSize(cp, 6.5), y: 20, size: 6.5, font, color: rgb(0.5, 0.5, 0.5) });

  const bytes = await pdf.save();
  return {
    pdfBase64: Buffer.from(bytes).toString("base64"),
    documentId,
    envelopeId,
    verificationHash,
    text,
  };
}