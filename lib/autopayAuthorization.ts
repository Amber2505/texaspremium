// lib/autopayAuthorization.ts
// The autopay (recurring payment) authorization text. Used by the autopay page (what the
// customer reads and signs) and by the server (what goes on the PDF), so both are always
// the same words. Change AUTH_VERSION whenever the wording changes.
//
// Covers what the ACH rules and card networks look for in a recurring authorization:
// that it's recurring, which account, how the amount is set, when it's charged, how to
// stop it (and how far ahead), a credit to fix errors, and that the signer gets a copy.

export const AUTH_VERSION = "autopay-auth-2027-01b"; // 5 business days to update or stop

export type AutopayMethod = "card" | "bank";

export interface AuthParams {
  method: AutopayMethod;
  holderName: string; // name on the card / bank account = the person signing
  last4: string; // "" while they're still typing
  cardBrand?: string | null; // visa | mastercard | amex | discover
  accountType?: string | null; // checking | savings
  accountHolderType?: string | null; // personal | business
}

const BRAND: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  discover: "Discover",
};

// "maria  LÓPEZ " and "Maria Lopez" are the same person
export function sameName(a?: string | null, b?: string | null) {
  const n = (s?: string | null) =>
    (s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  return !!n(a) && n(a) === n(b);
}

function what(p: AuthParams, es: boolean) {
  const end = p.last4 ? ` ${es ? "que termina en" : "ending in"} ${p.last4}` : "";
  if (p.method === "card") {
    const brand = BRAND[(p.cardBrand || "").toLowerCase()] || (es ? "tarjeta" : "card");
    return es ? `mi tarjeta ${brand}${end}` : `my ${brand} card${end}`;
  }
  const type =
    p.accountType === "savings"
      ? es ? "de ahorros" : "savings"
      : es ? "de cheques" : "checking";
  return es ? `mi cuenta bancaria ${type}${end}` : `my ${type} account${end}`;
}

/** Title + paragraphs, in the customer's language */
export function autopayAuthText(p: AuthParams, es: boolean) {
  const name = p.holderName.trim() || (es ? "el titular" : "the account holder");
  const thing = what(p, es);
  const owner =
    p.method === "card"
      ? es ? "esta tarjeta" : "this card"
      : es ? "esta cuenta" : "this account";
  const business = p.method === "bank" && p.accountHolderType === "business";

  if (es) {
    return {
      title: "Autorización de pago automático (pagos recurrentes)",
      paragraphs: [
        `Yo, ${name}, autorizo a mi compañía de seguros, o a Texas Premium Insurance Services en su nombre, a cobrar de ${thing} los pagos de mi póliza de seguro en cada fecha de vencimiento, de forma recurrente, hasta que yo pida detenerlo.`,
        "El monto de cada pago es el monto que se debe en esa fecha de vencimiento, según lo fije mi compañía de seguros. Si mi póliza cambia, el nuevo monto aparecerá en la solicitud de cambio que yo firme o en mis documentos actualizados de la póliza. También puedo llamar para preguntar el monto antes de cualquier fecha de vencimiento.",
        "También autorizo un crédito a esta misma tarjeta o cuenta para corregir cualquier error.",
        "Para actualizar o detener el pago automático, llamo a Texas Premium Insurance Services al (469) 729-5185 o escribo a support@texaspremiumins.com al menos 5 días hábiles antes de la próxima fecha de vencimiento. Muchas compañías de seguros dan un descuento por pago automático, así que detenerlo puede aumentar mi prima.",
        business
          ? `Confirmo que estoy autorizado(a) para firmar por el negocio dueño de ${owner}, y que esta firma electrónica es legalmente válida conforme a la Ley E-SIGN y la UETA. Recibiré una copia de esta autorización por correo electrónico.`
          : `Confirmo que soy el dueño(a) de ${owner}, y que esta firma electrónica es legalmente válida conforme a la Ley E-SIGN y la UETA. Recibiré una copia de esta autorización por correo electrónico.`,
      ],
    };
  }
  return {
    title: "Autopay Authorization (Recurring Payments)",
    paragraphs: [
      `I, ${name}, authorize my insurance company, or Texas Premium Insurance Services on its behalf, to charge ${thing} for the payments on my insurance policy on each payment due date, on a recurring basis, until I ask to stop.`,
      "The amount of each payment is the amount due on that due date, as set by my insurance company. If my policy changes, the new amount will be shown on the change request I sign or on my updated policy documents. I can also call to ask the amount before any due date.",
      "I also authorize a credit to this same card or account to correct any error.",
      "To update or stop autopay, I will call Texas Premium Insurance Services at (469) 729-5185 or email support@texaspremiumins.com at least 5 business days before the next due date. Many insurance companies give an autopay discount, so stopping autopay may increase my premium.",
      business
        ? `I confirm I am authorized to sign for the business that owns ${owner}, and that this electronic signature is legally binding under the E-SIGN Act and UETA. I will receive a copy of this authorization by email.`
        : `I confirm I am the owner of ${owner}, and that this electronic signature is legally binding under the E-SIGN Act and UETA. I will receive a copy of this authorization by email.`,
    ],
  };
}

/** What's sent to the server as the signer's act (no card or bank numbers in here) */
export interface AuthorizationPayload {
  version: string;
  signerName: string;
  signatureMethod: "consent-signature" | "typed";
  typedSignature?: string;
  agreed: boolean;
  openedAt: string; // when the autopay page was shown (ISO)
  timeOnPageSeconds: number;
  device: {
    userAgent: string;
    timezone: string;
    language: string;
    screen: string;
    viewport: string;
    platform: string;
  };
}