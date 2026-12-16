// app/api/documents-email/route.ts
/* eslint-disable @typescript-eslint/no-explicit-any */
// Called by the socket server (Railway can't send email): all documents uploaded,
// or a document link expired with items still missing.
import { NextRequest, NextResponse } from "next/server";
import nodemailer from "nodemailer";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const phone = (p: string) => {
  const d = String(p || "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p;
};

const day = (d: string) =>
  d ? new Date(d).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";

export async function POST(req: NextRequest) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const b = await req.json().catch(() => null);
  if (!b || !["received", "expired"].includes(b.kind)) {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }

  const items: { label: string; uploaded: boolean }[] = Array.isArray(b.items) ? b.items : [];
  const up = items.filter((i) => i.uploaded).length;
  const received = b.kind === "received";
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://www.texaspremiumins.com";

  const subject = received
    ? `📄 All documents uploaded: ${b.customerName}`
    : `⏰ Document link expired: ${b.customerName} (${up} of ${items.length} uploaded)`;

  const html = `
  <div style="font-family:Arial,sans-serif;max-width:560px;color:#111">
    <h2 style="margin:0 0 6px;color:${received ? "#047857" : "#b45309"}">
      ${received ? "All requested documents were uploaded" : "Document link expired, documents still missing"}
    </h2>
    <p style="margin:0 0 14px;color:#555">
      ${received
        ? "Review them, follow up if anything is wrong, then mark the request Completed."
        : "The 10-day link closed before the customer uploaded everything. Please follow up, or reopen the link from Sent Links."}
    </p>
    <table style="border-collapse:collapse;font-size:14px;margin-bottom:14px">
      <tr><td style="padding:3px 12px 3px 0;color:#666">Customer</td><td><b>${esc(b.customerName)}</b></td></tr>
      <tr><td style="padding:3px 12px 3px 0;color:#666">Phone</td><td>${esc(phone(b.customerPhone))}</td></tr>
      <tr><td style="padding:3px 12px 3px 0;color:#666">Language</td><td>${b.language === "es" ? "Español" : "English"}</td></tr>
      <tr><td style="padding:3px 12px 3px 0;color:#666">Requested</td><td>${esc(day(b.createdAt))}${b.createdBy ? ` by ${esc(b.createdBy)}` : ""}</td></tr>
      ${received ? "" : `<tr><td style="padding:3px 12px 3px 0;color:#666">Expired</td><td>${esc(day(b.expiresAt))}</td></tr>`}
      <tr><td style="padding:3px 12px 3px 0;color:#666">Uploaded</td><td><b>${up} of ${items.length}</b></td></tr>
    </table>
    <ul style="padding-left:18px;margin:0 0 16px;font-size:14px">
      ${items.map((i) => `<li style="color:${i.uploaded ? "#047857" : "#b91c1c"}">${i.uploaded ? "✓" : "✗"} ${esc(i.label)}</li>`).join("")}
    </ul>
    <a href="${appUrl}/en/admin/documents?open=${encodeURIComponent(b.id || "")}&list=${received ? "uploaded" : "pending"}&phone=${String(b.customerPhone || "").replace(/\D/g, "").slice(-10)}" style=    <a href="${appUrl}/en/admin/documents" style="display:inline-block;background:#1e3a8a;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:bold">
      ${received ? "View documents" : "Open request"}
    </a>
  </div>`;

  // Same Gmail account and env names as your other office emails (payment / consent / autopay)
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
  });
  const to = (process.env.DOCS_ALERT_EMAILS || process.env.EMAIL_USER || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (!to.length) return NextResponse.json({ error: "No recipients" }, { status: 500 });

  try {
    await transporter.sendMail({ from: `"Texas Premium Documents" <${process.env.EMAIL_USER}>`, to, subject, html });
    return NextResponse.json({ success: true });
  } catch (e: any) {
    console.error("documents-email failed:", e?.message);
    return NextResponse.json({ error: "Send failed" }, { status: 502 });
  }
}