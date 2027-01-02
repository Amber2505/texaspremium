// lib/email.ts
import nodemailer from 'nodemailer';

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
  // Higher timeout for serverless stability
  connectionTimeout: 10000, 
});

// Square's receipt page (view, print, save as PDF) from the webhook payload.
// Only a real squareup.com link is used.
function receiptUrlFrom(paymentJson?: string | null): string | null {
  if (!paymentJson) return null;
  try {
    const data = JSON.parse(paymentJson);
    const payment = data?.data?.object?.payment ?? data?.payment ?? data;
    const url = payment?.receipt_url;
    return typeof url === 'string' && /^https:\/\/squareup\.com\/[\w\/\-.?=&]+$/.test(url)
      ? url
      : null;
  } catch {
    return null;
  }
}

export async function sendPaymentNotification(paymentDetails: {
  amount?: string;
  customerName?: string;
  customerEmail?: string;
  method?: string;
  transactionId?: string;
  timestamp: Date;
  paymentJson?: string | null;
}) {
  // Verify connection first
  try {
    await transporter.verify();
  } catch (error) {
    console.error("Transporter Verify Failed:", error);
    throw error;
  }

  const cstTimestamp = paymentDetails.timestamp.toLocaleString('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }) + ' CST';

  const receiptUrl = receiptUrlFrom(paymentDetails.paymentJson);

  const mailOptions = {
    from: process.env.EMAIL_USER,
    to: process.env.NOTIFICATION_EMAIL,
    subject: `✅ Payment: ${paymentDetails.amount} - ${paymentDetails.customerName}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 20px auto; border: 1px solid #ddd; border-radius: 12px; overflow: hidden;">
        <div style="background: #A0103D; padding: 25px; text-align: center;">
          <h2 style="color: white; margin: 0;">New Payment Received</h2>
          <p style="color: #ffcdd2; margin: 5px 0 0 0;">Texas Premium Insurance Services</p>
        </div>
        <div style="padding: 30px; background: #ffffff;">
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Amount</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold; font-size: 20px; color: #059669;">${paymentDetails.amount}</td>
            </tr>
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Customer</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold;">${paymentDetails.customerName}</td>
            </tr>
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Email</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right;">${paymentDetails.customerEmail}</td>
            </tr>
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Method</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right;">${paymentDetails.method}</td>
            </tr>
            <tr>
              <td style="padding: 12px 0; color: #666;">Time</td>
              <td style="padding: 12px 0; text-align: right; font-size: 13px;">${cstTimestamp}</td>
            </tr>
          </table>
          ${
            receiptUrl
              ? `<div style="margin-top: 24px; text-align: center;">
                  <a href="${receiptUrl}" target="_blank"
                     style="display: inline-block; background: #A0103D; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 14px; padding: 12px 28px; border-radius: 8px;">
                    View / Print Receipt
                  </a>
                  <p style="margin: 8px 0 0 0; font-size: 11px; color: #999;">Opens the Square receipt. Print it or save it as a PDF from there.</p>
                </div>`
              : `<p style="margin-top: 20px; font-size: 12px; color: #999; text-align: center;">Square receipt link not available</p>`
          }
        </div>
      </div>
    `,
  };

  return await transporter.sendMail(mailOptions);
}


export async function sendAutopayNotification(autopayDetails: {
  customerName: string;
  customerPhone: string;
  method: 'card' | 'bank';
  timestamp: Date;
  // Card fields (optional)
  cardBrand?: string;
  cardLast4?: string;
  expiryMonth?: string;
  expiryYear?: string;
  zipCode?: string;
  // Bank fields (optional)
  accountLast4?: string;
  accountType?: string;        // checking/savings
  accountHolderType?: string;  // personal/business
  bankName?: string | null;    // from the routing number
}) {
  try {
    await transporter.verify();
  } catch (error) {
    console.error("Transporter Verify Failed:", error);
    throw error;
  }

  const cstTimestamp = autopayDetails.timestamp.toLocaleString('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }) + ' CST';

  // Format phone for display
  const phoneDigits = autopayDetails.customerPhone.replace(/\D/g, '');
  const formattedPhone = phoneDigits.length === 10
    ? `(${phoneDigits.slice(0, 3)}) ${phoneDigits.slice(3, 6)}-${phoneDigits.slice(6)}`
    : autopayDetails.customerPhone;

  // Build method-specific rows
  const methodRows = autopayDetails.method === 'card'
    ? `
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Card</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold;">
          ${(autopayDetails.cardBrand || 'CARD').toUpperCase()} **** ${autopayDetails.cardLast4 || ''}
        </td>
      </tr>
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Expires</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right;">
          ${autopayDetails.expiryMonth || ''}/${autopayDetails.expiryYear || ''}
        </td>
      </tr>
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">ZIP</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right;">${autopayDetails.zipCode || ''}</td>
      </tr>
    `
    : `
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Bank</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold;">
          ${autopayDetails.bankName || 'Not in our bank list, check the routing number'}
        </td>
      </tr>
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Account</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold;">
          Bank **** ${autopayDetails.accountLast4 || ''}
        </td>
      </tr>
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Account Type</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; text-transform: capitalize;">
          ${autopayDetails.accountType || ''}
        </td>
      </tr>
      <tr>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Holder Type</td>
        <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; text-transform: capitalize;">
          ${autopayDetails.accountHolderType || ''}
        </td>
      </tr>
    `;

  const methodLabel = autopayDetails.method === 'card' ? 'Card Autopay' : 'Bank Autopay';

  const mailOptions = {
    from: process.env.EMAIL_USER,
    to: process.env.NOTIFICATION_EMAIL,
    subject: `🔄 Autopay Setup: ${methodLabel} - ${autopayDetails.customerName}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 20px auto; border: 1px solid #ddd; border-radius: 12px; overflow: hidden;">
        <div style="background: #102a56; padding: 25px; text-align: center;">
          <h2 style="color: white; margin: 0;">New Autopay Setup</h2>
          <p style="color: #a7bde0; margin: 5px 0 0 0;">Texas Premium Insurance Services</p>
        </div>
        <div style="padding: 30px; background: #ffffff;">
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Method</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold; font-size: 18px; color: #102a56;">${methodLabel}</td>
            </tr>
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Customer</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right; font-weight: bold;">${autopayDetails.customerName}</td>
            </tr>
            <tr>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; color: #666;">Phone</td>
              <td style="padding: 12px 0; border-bottom: 1px solid #eee; text-align: right;">${formattedPhone}</td>
            </tr>
            ${methodRows}
            <tr>
              <td style="padding: 12px 0; color: #666;">Time</td>
              <td style="padding: 12px 0; text-align: right; font-size: 13px;">${cstTimestamp}</td>
            </tr>
          </table>
        </div>
      </div>
    `,
  };

  return await transporter.sendMail(mailOptions);
}