// lib/signedDocsEmail.ts
// One email to the customer (and one office copy) with every signed form attached:
// the Payment Authorization, the Autopay Authorization, or both together.
import nodemailer from "nodemailer";

export interface SignedDoc {
  title: string; // "Payment Authorization"
  filename: string; // "Payment_Authorization_Maria_Lopez.pdf"
  pdfBase64: string;
  rows: [string, string][]; // shown in the email, e.g. ["Card", "****1234"]
  envelopeId: string;
  documentId: string;
}

const esc = (s: string) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export async function sendSignedDocs(opts: {
  to: string[]; // customer (+ cardholder) emails; empty = office copy only
  customerName: string;
  spanish: boolean;
  docs: SignedDoc[];
  officeNote?: string; // extra lines for the office copy (HTML-safe text)
}) {
  const { customerName, spanish, docs } = opts;
  const to = [...new Set(opts.to.map((e) => e.trim()).filter(Boolean))];
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
  });
  const attachments = docs.map((d) => ({
    filename: d.filename,
    content: d.pdfBase64,
    encoding: "base64" as const,
  }));
  const names = docs.map((d) => d.title).join(spanish ? " y " : " and ");

  const blocks = docs
    .map(
      (d) => `
      <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f9fafb;border-radius:6px;border:1px solid #e5e7eb;margin-top:16px;">
        <tr><td style="padding:16px 20px;">
          <p style="color:#6b7280;font-size:13px;margin:0 0 10px;font-weight:600;text-transform:uppercase;">${esc(d.title)}</p>
          <table width="100%" cellpadding="0" cellspacing="0">
            ${d.rows
              .map(
                ([k, v]) =>
                  `<tr><td style="padding:5px 0;color:#6b7280;font-size:14px;">${esc(k)}</td><td style="padding:5px 0;color:#111827;font-size:14px;text-align:right;">${esc(v)}</td></tr>`,
              )
              .join("")}
          </table>
        </td></tr>
      </table>`,
    )
    .join("");

  if (to.length) {
    const html = `
      <!DOCTYPE html><html><head><meta charset="UTF-8"></head>
      <body style="margin:0;padding:0;font-family:Arial,sans-serif;background-color:#f5f5f5;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f5f5f5;padding:20px 0;"><tr><td align="center">
          <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;">
            <tr><td style="padding:20px;text-align:center;"><img src="https://www.texaspremiumins.com/logo.png" alt="Texas Premium Insurance Services" style="height:50px;"></td></tr>
            <tr><td style="background:#1e40af;padding:32px 20px;text-align:center;">
              <h1 style="color:#ffffff;margin:0 0 8px;font-size:22px;">✓ ${spanish ? "Documentos firmados" : "Documents Signed"}</h1>
              <p style="color:rgba(255,255,255,0.9);margin:0;font-size:15px;">${esc(names)}</p>
            </td></tr>
            <tr><td style="padding:32px 30px;">
              <p style="color:#374151;font-size:16px;">${spanish ? "Hola" : "Hello"} <strong>${esc(customerName)}</strong>,</p>
              <p style="color:#374151;font-size:15px;">${
                spanish
                  ? `Adjuntamos ${docs.length > 1 ? "sus documentos firmados" : "su documento firmado"}, cada uno con su Certificado de Finalización. Guárdelos para sus registros.`
                  : `Your signed ${docs.length > 1 ? "documents are" : "document is"} attached, each with its Certificate of Completion. Please keep ${docs.length > 1 ? "them" : "it"} for your records.`
              }</p>
              ${blocks}
              <p style="color:#6b7280;font-size:13px;margin:20px 0 0;line-height:1.5;">${
                spanish
                  ? 'Si tiene preguntas sobre su póliza o sus pagos, llámenos al (469) 729-5185 o escriba a <a href="mailto:support@texaspremiumins.com" style="color:#2563eb;">support@texaspremiumins.com</a>.'
                  : 'If you have any questions about your policy or payments, call us at (469) 729-5185 or email <a href="mailto:support@texaspremiumins.com" style="color:#2563eb;">support@texaspremiumins.com</a>.'
              }</p>
            </td></tr>
            <tr><td style="padding:20px 30px;background-color:#f9fafb;border-top:1px solid #e5e7eb;">
              <p style="color:#9ca3af;font-size:11px;margin:0;">${docs
                .map((d) => `${esc(d.title)}: Envelope ${esc(d.envelopeId)} · Document ${esc(d.documentId)}`)
                .join("<br>")}</p>
            </td></tr>
          </table>
        </td></tr></table>
      </body></html>`;
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: to.join(", "),
      subject: spanish ? `✓ Documentos firmados - ${names}` : `✓ Signed - ${names}`,
      html,
      attachments,
    });
  }

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to: process.env.NOTIFICATION_EMAIL,
    subject: `[INTERNAL] ${names} - ${customerName}`,
    html: `
      <h2>${esc(names)}</h2>
      <p><strong>Customer:</strong> ${esc(customerName)}</p>
      <p><strong>Emailed to:</strong> ${to.length ? esc(to.join(", ")) : "(no customer email on file)"}</p>
      ${opts.officeNote || ""}
      ${blocks}
      <p style="color:#666;font-size:12px;">The full audit trail is in each attached Certificate of Completion.</p>`,
    attachments,
  });
}

// ── Turning the saved audit records into email attachments ─────────────────
/* eslint-disable @typescript-eslint/no-explicit-any */
const fmtDate = (d: any, spanish: boolean) =>
  new Date(d || Date.now()).toLocaleDateString(spanish ? "es-US" : "en-US", {
    timeZone: "America/Chicago", month: "long", day: "numeric", year: "numeric",
  });
const fileName = (title: string, name: string) =>
  `${title.replace(/\s+/g, "_")}_${String(name || "Customer").replace(/[^A-Za-z0-9]+/g, "_")}.pdf`;

/** A consent_audit_log record (Payment Authorization) */
export function consentDoc(c: any, spanish: boolean): SignedDoc {
  const title = spanish ? "Autorización de Pago" : "Payment Authorization";
  return {
    title,
    filename: fileName("Payment_Authorization", c.customerName),
    pdfBase64: c.pdfBase64,
    envelopeId: c.envelopeId,
    documentId: c.documentId,
    rows: [
      [spanish ? "Monto" : "Amount", `$${c.amount} USD`],
      [spanish ? "Tarjeta" : "Card", `****${c.cardLast4}`],
      [spanish ? "Código postal" : "Billing Zip", c.billingZip || "—"],
      [spanish ? "Fecha" : "Date", fmtDate(c.timestamps?.documentSignedAt || c.createdAt, spanish)],
    ],
  };
}

/** An autopay_authorization_log record (Autopay Authorization) */
export function autopayDoc(a: any, spanish: boolean): SignedDoc {
  const title = spanish ? "Autorización de Pago Automático" : "Autopay Authorization";
  return {
    title,
    filename: fileName("Autopay_Authorization", a.signerName),
    pdfBase64: a.pdfBase64,
    envelopeId: a.envelopeId,
    documentId: a.documentId,
    rows: [
      [spanish ? "Pago con" : "Pays with", a.methodLabel],
      [spanish ? "Titular" : "Account holder", a.signerName],
      [spanish ? "Monto" : "Amount", spanish ? "El monto debido en cada vencimiento" : "The amount due on each due date"],
      [spanish ? "Fecha" : "Date", fmtDate(a.signedAt, spanish)],
    ],
  };
}