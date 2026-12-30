// app/[locale]/admin/pdf-merger/page.tsx
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unused-vars */
"use client";

export const dynamic = "force-dynamic";

import { useState, useRef, useEffect } from "react";
import AdminShell from "../_components/AdminShell";
import {
  FileText,
  Upload,
  Download,
  X,
  Loader2,
  CheckCircle,
  AlertCircle,
  PlusCircle,
  CreditCard,
  Landmark,
  Ban,
  Calendar,
  DollarSign,
  ChevronLeft,
  Sparkles,
} from "lucide-react";

// ─── DOCUMENT SETS PER POLICY TYPE ───────────────────────────────────────────
type TemplateEntry = { key: string; label: string };

const DOCUMENT_SETS: Record<string, TemplateEntry[]> = {
  Auto: [
    { key: "Acknowledgement form", label: "Acknowledgement of Coverage" },
    { key: "515A Exclusion form", label: "Form 515A – Driver Exclusion" },
    { key: "Discount form", label: "Discount & Document Compliance" },
    { key: "Non Business use", label: "Statement of Non-Business Use" },
    { key: "PIP Rejection form", label: "Texas PIP Coverage" },
    { key: "Uninsured Rejection form", label: "Texas UM/UIM Coverage" },
    { key: "VEHICLE PHOTO INSPECTION", label: "Vehicle Photo Inspection" },
    { key: "Verification letter", label: "Verification of Policy Information" },
  ],
  // Commercial Auto: identical to Auto but WITHOUT Non-Business Use form
  CommercialAuto: [
    { key: "Acknowledgement form", label: "Acknowledgement of Coverage" },
    { key: "515A Exclusion form", label: "Form 515A – Driver Exclusion" },
    { key: "Discount form", label: "Discount & Document Compliance" },
    { key: "PIP Rejection form", label: "Texas PIP Coverage" },
    { key: "Uninsured Rejection form", label: "Texas UM/UIM Coverage" },
    { key: "VEHICLE PHOTO INSPECTION", label: "Vehicle Photo Inspection" },
    { key: "Verification letter", label: "Verification of Policy Information" },
  ],
};

const POLICY_TYPES = [
  { value: "Auto", emoji: "🚗", label: "Personal Auto" },
  { value: "CommercialAuto", emoji: "🚛", label: "Commercial Auto" },
];

type PaymentMethod = "none" | "cc" | "eft";
type PaymentMethodChoice = PaymentMethod | "";
type ReceiptType = "card" | "cash";

type PipChoice = "accept" | "reject" | "";
type UmChoice = "full" | "bi" | "pd" | "reject" | "";

interface AppScan {
  effectiveDate: string | null; // YYYY-MM-DD
  expirationDate: string | null; // YYYY-MM-DD
  expirationNote: string | null; // set when worked out from the term length
  principalDriver: string | null;
  driverSource: string | null; // which label the name came from
  pip: Exclude<PipChoice, ""> | null;
  um: Exclude<UmChoice, ""> | null;
  payMethod: PaymentMethod | null;
  installments: { date: string; amount: string }[]; // payment schedule rows
  commercial: boolean | null;
  nonOwner: boolean | null;
  carrier: string | null; // "Safeway Insurance Company"
  policyNumber: string | null; // the one the package repeats most
  nameOnAccount: string | null; // from a filled-in autopay form
  billingZip: string | null;
  cardType: "mastercard" | "visa" | "discover" | "amex" | null;
  cardLast4: string | null; // packages only show masked numbers
  cardExp: string | null; // MM/YY
  text: string; // what PDF.js read, for checking / tuning
  fromScan?: boolean; // read from a picture with OCR — double-check it
}

// Check boxes on our own Texas PIP / UM forms (PDF points, from the bottom)
const CHECK_BOXES: Record<
  string,
  Record<string, { x0: number; y0: number; x1: number; y1: number }>
> = {
  "PIP Rejection form": {
    accept: { x0: 91.7, y0: 426.5, x1: 101.8, y1: 436.6 },
    reject: { x0: 91.7, y0: 381.2, x1: 101.8, y1: 391.3 },
  },
  "Uninsured Rejection form": {
    full: { x0: 91.7, y0: 411.9, x1: 101.8, y1: 422.0 },
    bi: { x0: 91.7, y0: 352.1, x1: 101.8, y1: 362.2 },
    pd: { x0: 91.7, y0: 292.3, x1: 101.8, y1: 302.4 },
    reject: { x0: 91.7, y0: 232.5, x1: 101.8, y1: 242.6 },
  },
};

interface ExtraDoc {
  id: string;
  file: File;
  label: string;
  scanning?: boolean;
  scan?: AppScan | null;
}

// ─── Read dates and the driver from a policy package (plain text, no AI) ─────
const pad2 = (n: number) => String(n).padStart(2, "0");
const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const DATE_RE = String.raw`(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})`;

function toIsoDate(s: string): string | null {
  let y: number, mo: number, d: number;
  const num = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (num) {
    mo = +num[1];
    d = +num[2];
    y = +num[3];
    if (y < 100) y += 2000;
  } else {
    const word = s.match(/^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/i);
    if (!word) return null;
    mo = MONTHS.indexOf(word[1].slice(0, 3).toLowerCase()) + 1;
    d = +word[2];
    y = +word[3];
  }
  if (!mo || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${pad2(mo)}-${pad2(d)}`;
}

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1 + months, d);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

const monthsBetween = (a: string, b: string) =>
  (Date.parse(b) - Date.parse(a)) / (30.44 * 24 * 3600 * 1000);

// Words that end a name ("JUAN PEREZ | DOB 01/02/1990", "MARIA LOPEZ Female")
const NOT_NAME_WORD =
  /^(date|birth|dob|license|lic|address|phone|policy|number|no|vehicle|driver|drivers|insured|status|relation|relationship|gender|marital|male|female|single|married|years?|age|sr22|excluded|rated|listed|occupation|insurance|company|automobile|application|policy)$/i;

function pickName(s: string): string | null {
  const cell = s
    .replace(/^[\s:#\-–.|]+/, "")
    .split("|")[0]
    .trim();
  const words: string[] = [];
  for (const w of cell.split(/\s+/)) {
    const clean = w.replace(/[,;]+$/, "");
    if (!clean || /\d/.test(clean) || NOT_NAME_WORD.test(clean)) break;
    if (!/^[A-Za-z][A-Za-z'’.\-]*$/.test(clean)) break;
    words.push(clean);
    if (words.length === 4) break;
  }
  if (words.length < 2 || !/^[A-Z]/.test(words[0])) return null;
  return words.join(" ");
}

// Pay plan, schedule, policy kind and PIP / UM choices from the package text
function scanPolicyDetails(text: string, lines: string[]) {
  // Lines that only restate a form's options ("I reject Personal Injury
  // Protection Coverage") say nothing about what was chosen — the box does.
  const BOILERPLATE =
    /^\s*I\s+(accept|reject)\b|opportunity|in accordance|hereby|unless the named insured/i;
  const REJECT =
    /\b(reject(ed|s)?|declined?|waived?|not\s+(covered|purchased|selected|carried|included|elected)|excluded|none)\b/i;
  const MONEY = /\$\s?\d|\b\d{1,3}(,\d{3})+\b/;
  const SPLIT = /\$?\d{2,3},?000\s*\/\s*\$?\d{2,3},?000/; // 30,000/60,000
  const coverageLines = (re: RegExp) =>
    lines
      .map((l, i) => {
        if (!re.test(l) || BOILERPLATE.test(l)) return null;
        // A label alone on its line: the value is on the next one
        const bare = !MONEY.test(l) && !REJECT.test(l);
        return bare ? l + " " + (lines[i + 1] || "") : l;
      })
      .filter((l): l is string => !!l);

  // ── PIP ──
  let pip: AppScan["pip"] = null;
  for (const l of coverageLines(/personal\s+injury\s+protection|\bPIP\b/i)) {
    const own = l.split(/(?=uninsured|underinsured|medical\s+payments)/i)[0];
    if (REJECT.test(own)) {
      pip = "reject";
      break;
    }
    if (MONEY.test(own)) {
      pip = "accept";
      break;
    }
  }

  // ── Uninsured / Underinsured ──
  let umBI: boolean | null = null;
  let umPD: boolean | null = null;
  for (const l of coverageLines(
    /uninsured|underinsured|\bUMBI\b|\bUMPD\b|\bUM\s*\/\s*UIM\b/i,
  )) {
    const own = l.split(
      /(?=personal\s+injury|\bPIP\b|medical\s+payments|collision|comprehensive)/i,
    )[0];
    const rej = REJECT.test(own);
    const money = MONEY.test(own);
    if (!rej && !money) continue;
    const isPD = /property\s+damage|\bUMPD\b/i.test(own);
    const isBI = /bodily\s+injury|\bUMBI\b/i.test(own) || SPLIT.test(own);
    if (isPD && !isBI) umPD ??= !rej;
    else if (isBI && !isPD) {
      umBI ??= !rej;
      // "30,000/60,000/25,000" on one line = both
      if (
        !rej &&
        /\d{2,3},?000\s*\/\s*\$?\d{2,3},?000\s*\/\s*\$?\d{1,3},?000/.test(own)
      )
        umPD ??= true;
    } else if (rej) {
      umBI ??= false;
      umPD ??= false;
    } else if (isBI && isPD) {
      umBI ??= true;
      umPD ??= true;
    }
  }
  const um: AppScan["um"] =
    umBI === true && umPD === true
      ? "full"
      : umBI === true && umPD === false
        ? "bi"
        : umBI === false && umPD === true
          ? "pd"
          : umBI === false && umPD === false
            ? "reject"
            : null; // only one side found: let the agent pick

  // ── How they pay ── only from a labelled line, since applications often
  // list every pay plan the carrier offers
  let payMethod: PaymentMethod | null = null;
  for (let i = 0; i < lines.length && !payMethod; i++) {
    if (
      !/pay(ment)?\s*(method|plan|type)|billing\s*(method|plan|type)|bill\s*plan|method\s+of\s+payment/i.test(
        lines[i],
      )
    )
      continue;
    const l = lines[i] + " " + (lines[i + 1] || "");
    const found: PaymentMethod[] = [];
    if (
      /\b(EFT|electronic\s+funds?\s+transfer|bank\s+draft|ACH|automatic\s+(bank\s+)?(withdrawal|draft)|checking|savings)\b/i.test(
        l,
      )
    )
      found.push("eft");
    if (
      /\b(RCC|recurring\s+(credit|debit)\s*card|(credit|debit)\s*card|card)\b/i.test(
        l,
      )
    )
      found.push("cc");
    if (/\b(direct\s*bill(ing)?|bill\s+me|invoice|mail)\b/i.test(l))
      found.push("none");
    // A list of every plan on offer isn't the customer's choice
    if (found.length === 1) payMethod = found[0];
  }
  // A filled-in autopay enrollment form (e.g. Safeway's): the card logos are
  // pictures, so go by which blanks were filled — a routing number means
  // bank; a masked account number on a form with card fields means card.
  if (!payMethod) {
    const masked =
      /(?:account|card)\s*(?:number|no\.?|#)[:\s|]*[*xX•]{4,}\s?\d{4}\b/i.test(
        text,
      );
    const routing = /routing\s*(?:number|no\.?|#)[:\s|]*\d{9}\b/i.test(text);
    const cardFields =
      /expiration\s*date\s*\(?\s*mm\s*\/?\s*yy/i.test(text) ||
      /\b(cvv|cvc|card\s*security\s*code)\b/i.test(text) ||
      /\bcard\s*(?:number|no\.?|#)/i.test(text);
    if (routing) payMethod = "eft";
    else if (masked && cardFields) payMethod = "cc";
  }
  // A schedule of "withdrawal" dates is a bank draft (e.g. Progressive's
  // billing page)
  if (
    !payMethod &&
    /withdrawal\s+date|will\s+be\s+withdrawn|automatic\s+withdrawal/i.test(text)
  ) {
    payMethod = "eft";
  }

  // ── Payment schedule ── rows with a date and a dollar amount under a
  // schedule heading; the last amount on a row is the total due
  const installments: AppScan["installments"] = [];
  const start = lines.findIndex((l) =>
    /(payment|installment|billing)\s+schedule|schedule\s+of\s+(payments|installments)|installment\s+due\s+date|upcoming\s+payments|withdrawal\s+date|due\s+date\s*\|?\s*amount/i.test(
      l,
    ),
  );
  if (start >= 0) {
    for (const l of lines.slice(start + 1, start + 40)) {
      const d = l.match(new RegExp(DATE_RE, "i"));
      const amounts = Array.from(
        l.matchAll(/\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})/g),
      );
      if (!d || amounts.length === 0) continue;
      const iso = toIsoDate(d[1]);
      if (iso)
        installments.push({
          date: iso,
          amount: amounts[amounts.length - 1][1].replace(/,/g, ""),
        });
    }
  }

  // ── Policy kind ──
  const commercial =
    /\b(commercial\s+auto(mobile)?|business\s+auto|commercial\s+vehicle)\b/i.test(
      text,
    )
      ? true
      : /\bpersonal\s+auto(mobile)?\b/i.test(text)
        ? false
        : null;
  const nonOwner =
    /\b(named\s+)?non[\s-]?owners?'?s?\b(?!\s*(occupied|vehicle))/i.test(text)
      ? true
      : null;

  // ── For filling our EFT / recurring card forms ──
  // Nothing here is carrier-specific: labels first, then whatever name or
  // number the package repeats the most (every page footer repeats them).
  const mostCommon = (
    values: string[],
    key = (v: string) => v.toLowerCase(),
  ) => {
    const counts = new Map<string, { n: number; best: string }>();
    for (const v of values) {
      const k = key(v);
      const c = counts.get(k) || { n: 0, best: v };
      c.n++;
      // Prefer "Safeway Insurance Company" over "SAFEWAY INSURANCE COMPANY"
      if (/[a-z]/.test(v) && !/[a-z]/.test(c.best)) c.best = v;
      counts.set(k, c);
    }
    let top: { n: number; best: string } | null = null;
    for (const c of counts.values()) if (!top || c.n > top.n) top = c;
    return top?.best ?? null;
  };

  const NOT_CARRIER =
    /texas\s+premium|department\s+of\s+insurance|^(?:the|your|our|any|other|auto|automobile|personal|commercial)\s/i;
  const labelledCarrier = text.match(
    /(?:carrier|insurer|insurance\s+company|company\s+name|underwritten\s+by|issuing\s+company)\s*[:|]\s*([A-Z][A-Za-z&.,'\- ]{3,60}?)(?=\s*(?:\||\n|NAIC|$))/i,
  );
  const carrierNames = Array.from(
    text.matchAll(
      /\b([A-Z][A-Za-z&.'-]*(?:\s+[A-Z][A-Za-z&.'-]*){0,4}\s+(?:Insurance|Indemnity|Casualty|Mutual|Underwriters|Assurance|Lloyds)(?:\s+(?:Company|Co\.?|Group|Exchange))?)\b/g,
    ),
  )
    .map((m) => m[1].trim())
    .filter((n) => !NOT_CARRIER.test(n));
  const carrier =
    (labelledCarrier && !NOT_CARRIER.test(labelledCarrier[1])
      ? labelledCarrier[1].trim()
      : null) || mostCommon(carrierNames);

  const policyNumbers = Array.from(
    text.matchAll(
      /policy\s*(?:number|no\.?|#)\s*[:#|]?\s*([A-Z0-9][A-Z0-9-]{4,24})/gi,
    ),
  )
    .map((m) => m[1].replace(/-+$/, "").toUpperCase())
    .filter((v) => /\d{3}/.test(v));
  const policyNumber = mostCommon(policyNumbers);

  const masked = text.match(
    /(?:account|card)\s*(?:number|no\.?|#)[:\s|]*[*xX•]{4,}\s?(\d{4})\b/i,
  );
  const cardLast4 = masked ? masked[1] : null;
  const brand =
    text.match(
      /(?:card\s*(?:type|brand)|payment\s*method)\s*[:|]?\s*(visa|master\s*card|discover|amex|american\s+express)\b/i,
    ) ||
    text.match(
      /\b(visa|master\s*card|discover|amex|american\s+express)\b[^\n]{0,20}?(?:ending|[*xX•]{4,}|last\s*4)/i,
    );
  const cardType: AppScan["cardType"] = brand
    ? /visa/i.test(brand[1])
      ? "visa"
      : /master/i.test(brand[1])
        ? "mastercard"
        : /discover/i.test(brand[1])
          ? "discover"
          : "amex"
    : null;
  const exp = text.match(
    /expiration\s*(?:date)?\s*\(?\s*mm\s*\/?\s*yy\s*\)?\s*[:|]?\s*(\d{2})\s*\/?\s*(\d{2})\b/i,
  );
  const cardExp =
    exp && +exp[1] >= 1 && +exp[1] <= 12 ? `${exp[1]}/${exp[2]}` : null;
  let nameOnAccount: string | null = null;
  for (let i = 0; i < lines.length && !nameOnAccount; i++) {
    const m = lines[i].match(
      /name\s+on\s+(?:account|card)|account\s*holder(?:'?s)?(?:\s*name)?|cardholder\s*name/i,
    );
    if (m)
      nameOnAccount = pickName(lines[i].slice((m.index ?? 0) + m[0].length));
  }
  const zip = text.match(
    /(?:billing\s*zip(?:\s*code)?|cardholder\s*zip)[:\s|]*(\d{5})\b/i,
  );
  const billingZip = zip ? zip[1] : null;

  return {
    pip,
    um,
    payMethod,
    installments,
    commercial,
    nonOwner,
    carrier,
    policyNumber,
    nameOnAccount,
    billingZip,
    cardType,
    cardLast4,
    cardExp,
  };
}

function scanApplication(text: string): Omit<AppScan, "text"> {
  const lines = text.split("\n");
  let effectiveDate: string | null = null;
  let expirationDate: string | null = null;
  let expirationNote: string | null = null;

  // "Policy Period: 01/15/2027 12:01 AM to 07/15/2027 12:01 AM" — may wrap
  // onto the next line, so look a little past the label.
  const period = new RegExp(
    String.raw`(?:policy\s*(?:period|term)|term\s*of\s*policy|coverage\s*period|effective)[\s\S]{0,80}?` +
      DATE_RE +
      String.raw`[\s\S]{0,30}?(?:\bto\b|\bthru\b|\bthrough\b|\buntil\b|-|–)[\s\S]{0,30}?` +
      DATE_RE,
    "i",
  );
  const p = text.match(period);
  if (p) {
    effectiveDate = toIsoDate(p[1]);
    expirationDate = toIsoDate(p[2]);
  }

  const labelled = (label: string) => {
    const m = text.match(
      new RegExp(label + String.raw`[\s\S]{0,40}?` + DATE_RE, "i"),
    );
    return m ? toIsoDate(m[1]) : null;
  };
  if (!effectiveDate) {
    effectiveDate = labelled(
      String.raw`(?:effective\s*date|eff\.?\s*date|policy\s*effective(?:\s*date)?|inception\s*date|\beffective\b)`,
    );
  }
  if (!expirationDate) {
    expirationDate = labelled(
      String.raw`(?:expiration\s*date|exp\.?\s*date|expiry\s*date|policy\s*expiration(?:\s*date)?|expires(?:\s*on)?|\bexpiration\b)`,
    );
  }

  // A policy runs 1–13 months; anything else is a misread
  if (effectiveDate && expirationDate) {
    const span = monthsBetween(effectiveDate, expirationDate);
    if (span < 0.9 || span > 13) expirationDate = null;
  }

  // Only the start date and the term length are printed
  if (effectiveDate && !expirationDate) {
    const term = /\b(6|six)[\s-]*months?\b/i.test(text)
      ? 6
      : /\b(12|twelve)[\s-]*months?\b|\bannual\b/i.test(text)
        ? 12
        : null;
    if (term) {
      expirationDate = addMonths(effectiveDate, term);
      expirationNote = `worked out from the ${term}-month term`;
    }
  }

  let principalDriver: string | null = null;
  let driverSource: string | null = null;
  const LABELS: [RegExp, string][] = [
    [
      /(?:principal|primary|main)\s+(?:driver|operator)(?:\s*name)?/i,
      "Principal driver",
    ],
    [/(?:driver|operator)\s*(?:#\s*)?1\b(?:\s*name)?/i, "Driver 1"],
    [
      /named\s+insured(?:\s*\(s\))?(?:\s*name)?|\binsured\s*name/i,
      "Named insured",
    ],
  ];
  outer: for (const [re, source] of LABELS) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(re);
      if (!m) continue;
      const after = lines[i].slice((m.index ?? 0) + m[0].length);
      // The next line only counts when the label ends its own line
      // ("Named Insured" / "JUAN PEREZ"), not "Named Insured's license for…"
      const labelOnly = !after.replace(/[\s:|#.\-]/g, "");
      const name = labelOnly ? pickName(lines[i + 1] || "") : pickName(after);
      if (name) {
        principalDriver = name;
        driverSource = source;
        break outer;
      }
    }
  }

  return {
    effectiveDate,
    expirationDate,
    expirationNote,
    principalDriver,
    driverSource,
    ...scanPolicyDetails(text, lines),
  };
}

interface ReceiptInfo {
  customerName: string | null;
  policyNumber: string | null;
  companyName: string | null;
  paidAmount: string | null;
  notAReceipt?: boolean;
}

const OFFICE_RECEIPT_STAMPS = {
  paidAmount: { x: 90, y: 360 },
  dueDate: { x: 198, y: 335 },
  monthlyAmount: { x: 320, y: 338 },
};

// ─── Styled sub-components ────────────────────────────────────────────────────
function SectionCard({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`bg-white rounded-2xl border border-gray-100 shadow-sm p-6 ${className}`}
    >
      {children}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-[11px] font-semibold uppercase tracking-widest text-gray-400 mb-4">
      {children}
    </h2>
  );
}

function FieldLabel({
  children,
  required,
}: {
  children: React.ReactNode;
  required?: boolean;
}) {
  return (
    <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">
      {children}{" "}
      {required && <span className="text-rose-400 normal-case">*</span>}
    </label>
  );
}

function StyledInput({
  className = "",
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`w-full px-3.5 py-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition placeholder-gray-300 disabled:opacity-40 disabled:cursor-not-allowed ${className}`}
    />
  );
}

function UploadBox({
  onClick,
  onDrop,
  children,
}: {
  onClick: () => void;
  onDrop?: (files: FileList) => void;
  children: React.ReactNode;
}) {
  const [isDragging, setIsDragging] = useState(false);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (onDrop && e.dataTransfer.files.length > 0) {
      onDrop(e.dataTransfer.files);
    }
  };

  return (
    <button
      type="button"
      onClick={onClick}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`w-full flex flex-col items-center justify-center gap-2 py-8 border-2 border-dashed rounded-2xl transition-all group text-center ${
        isDragging
          ? "border-blue-400 bg-blue-50 scale-[1.01]"
          : "border-gray-200 hover:border-blue-300 hover:bg-blue-50/40"
      }`}
    >
      {children}
      {isDragging && (
        <p className="text-xs font-semibold text-blue-500 animate-pulse">
          Drop to upload
        </p>
      )}
    </button>
  );
}

function UploadedFile({
  name,
  size,
  label,
  onRemove,
}: {
  name: string;
  size: number;
  label?: string;
  onRemove: () => void;
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3 bg-emerald-50 border border-emerald-200 rounded-xl">
      <div className="w-8 h-8 rounded-lg bg-emerald-100 flex items-center justify-center flex-shrink-0">
        <FileText className="w-4 h-4 text-emerald-600" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-emerald-800 truncate">{name}</p>
        <p className="text-xs text-emerald-500">
          {(size / 1024).toFixed(0)} KB{label ? ` · ${label}` : ""}
        </p>
      </div>
      <button
        onClick={onRemove}
        className="w-6 h-6 rounded-full flex items-center justify-center text-emerald-400 hover:text-rose-500 hover:bg-rose-50 transition"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────
export default function PdfMergerPage() {
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);

  useEffect(() => {
    const savedSession = localStorage.getItem("admin_session");
    if (!savedSession) {
      window.location.href = "/admin";
      return;
    }
    try {
      const session = JSON.parse(savedSession);
      if (Date.now() >= session.expiresAt) {
        localStorage.removeItem("admin_session");
        window.location.href = "/admin";
        return;
      }
      setIsCheckingAuth(false);
    } catch {
      localStorage.removeItem("admin_session");
      window.location.href = "/admin";
    }
  }, []);

  const [policyType, setPolicyType] = useState("Auto");
  const [nonOwner, setNonOwner] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethodChoice>("");
  const [receiptType, setReceiptType] = useState<ReceiptType>("card");
  const [customerName, setCustomerName] = useState("");
  // Company app first, then any other PDFs — merged in exactly this order
  const [packageDocs, setPackageDocs] = useState<ExtraDoc[]>([]);
  const companyApp = packageDocs[0]?.file ?? null;
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  // Switching carriers: cancel the old policy with our cancellation form
  const [cancelOld, setCancelOld] = useState<"" | "yes" | "no">("");
  const [cancelPolicy, setCancelPolicy] = useState("");
  const [cancelEffective, setCancelEffective] = useState("");
  const [cancelAddress, setCancelAddress] = useState("");
  const [cancelReason, setCancelReason] = useState(
    "Switched to another insurance company",
  );
  const [mismatchOk, setMismatchOk] = useState(false);
  const [pipChoice, setPipChoice] = useState<PipChoice>("");
  const [umChoice, setUmChoice] = useState<UmChoice>("");
  // Fields the agent set by hand — the package never overwrites these
  const touched = useRef<Set<string>>(new Set());
  const touch = (k: string) => touched.current.add(k);
  const [showAppText, setShowAppText] = useState(false);
  const [officeReceipt, setOfficeReceipt] = useState<File | null>(null);
  const [ccReceipts, setCcReceipts] = useState<File[]>([]);
  const [merging, setMerging] = useState(false);
  const [mergeProgress, setMergeProgress] = useState<number | null>(null);
  const [status, setStatus] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);
  const [paidAmount, setPaidAmount] = useState("");
  const [nextDueDate, setNextDueDate] = useState("");
  const [expirationDate, setExpirationDate] = useState("");
  const [monthlyAmount, setMonthlyAmount] = useState("");
  // Price changes after the next payment (e.g. Jan stays, Feb onward differs)
  const [hasLaterPayment, setHasLaterPayment] = useState(false);
  const [laterDueDate, setLaterDueDate] = useState("");
  const [laterAmount, setLaterAmount] = useState("");
  const [noReceipt, setNoReceipt] = useState(false);
  // Policy # typed by the agent when there's no receipt to read it from
  const [manualPolicy, setManualPolicy] = useState("");
  const [paidInFull, setPaidInFull] = useState(false);
  const [receiptInfo, setReceiptInfo] = useState<ReceiptInfo | null>(null);
  const [extractingReceipt, setExtractingReceipt] = useState(false);
  const [extractionNote, setExtractionNote] = useState<string | null>(null);

  const companyAppRef = useRef<HTMLInputElement>(null);
  const officeReceiptRef = useRef<HTMLInputElement>(null);
  const ccReceiptRef = useRef<HTMLInputElement>(null);

  const templates = DOCUMENT_SETS[policyType] ?? [];
  const hasTemplates = templates.length > 0;

  // Matches TBD / tbd / Tbd anywhere in the value, including "TBD-000"
  const isPolicyTbd = /\btbd\b/i.test(receiptInfo?.policyNumber ?? "");

  // First document in the package that had each value
  const scanOf = <K extends keyof AppScan>(k: K) =>
    packageDocs.find((d) => d.scan?.[k])?.scan ?? null;
  const appInfo = {
    effectiveDate: scanOf("effectiveDate")?.effectiveDate ?? null,
    expirationDate: scanOf("expirationDate")?.expirationDate ?? null,
    expirationNote: scanOf("expirationDate")?.expirationNote ?? null,
    principalDriver: scanOf("principalDriver")?.principalDriver ?? null,
    driverSource: scanOf("principalDriver")?.driverSource ?? null,
  };
  const firstScan = <K extends keyof AppScan>(k: K) => {
    const v = packageDocs.find(
      (d) =>
        d.scan &&
        d.scan[k] !== null &&
        !(Array.isArray(d.scan[k]) && !(d.scan[k] as unknown[]).length),
    )?.scan?.[k];
    return (v ?? null) as AppScan[K] | null;
  };
  const todayIso = (() => {
    const t = new Date();
    return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}`;
  })();
  const upcoming = (firstScan("installments") || []).filter(
    (x) => x.date > todayIso,
  );
  // A few cents off on the last payment is rounding, not a new price
  const priceChange = upcoming.find(
    (x) =>
      upcoming[0] &&
      Math.abs(Number(x.amount) - Number(upcoming[0].amount)) >= 1,
  );
  const detected = {
    pip: firstScan("pip"),
    um: firstScan("um"),
    payMethod: firstScan("payMethod"),
    policyType:
      firstScan("commercial") === null
        ? null
        : firstScan("commercial")
          ? "CommercialAuto"
          : "Auto",
    nonOwner: firstScan("nonOwner"),
    nextDue: upcoming[0] || null,
    later: priceChange || null,
    carrier: firstScan("carrier"),
    policyNumber: firstScan("policyNumber"),
    nameOnAccount: firstScan("nameOnAccount"),
    billingZip: firstScan("billingZip"),
    cardType: firstScan("cardType"),
    cardLast4: firstScan("cardLast4"),
    cardExp: firstScan("cardExp"),
  };
  // "✨ from package" next to a field that still shows what was read
  const fromPkg = (show: boolean) =>
    show ? (
      <span className="ml-1.5 inline-flex items-center gap-0.5 text-[10px] font-semibold text-blue-500 normal-case tracking-normal">
        <Sparkles className="w-3 h-3" /> from package
      </span>
    ) : null;
  const appScanning = packageDocs.some((d) => d.scanning);
  const appScanned = packageDocs.some((d) => d.scan !== undefined);
  const appTextDoc = packageDocs.find((d) => d.scan?.text?.trim());

  const laterPaymentReady =
    !hasLaterPayment ||
    !!(
      laterAmount.trim() &&
      laterDueDate &&
      (!nextDueDate || laterDueDate > nextDueDate)
    );

  const receiptFieldsReady =
    !officeReceipt ||
    (paidInFull
      ? !!paidAmount.trim()
      : !!(paidAmount.trim() && nextDueDate.trim() && monthlyAmount.trim()) &&
        laterPaymentReady);

  // A receipt whose policy number couldn't be read is as unsafe as an explicit
  // TBD — extraction is position-based and fails silently on layout changes,
  // scans with no text layer, or a PDF.js load error.
  const isPolicyMissing =
    !noReceipt && !!officeReceipt && !receiptInfo?.policyNumber;

  // Goes into the file name, which becomes the SignWell document name, which
  // is how astral_api holds this policy's ID card until the customer signs.
  const policyForFile = (
    noReceipt ? manualPolicy : (receiptInfo?.policyNumber ?? "")
  )
    .replace(/[^A-Za-z0-9-]/g, "")
    .toUpperCase();

  const cancelProblem =
    cancelOld === ""
      ? "Answer whether to cancel an old policy (bottom of the page)"
      : cancelOld === "yes" &&
          cancelPolicy.replace(/[^A-Za-z0-9]/g, "").length < 4
        ? "Enter the old policy number to cancel"
        : cancelOld === "yes" && !cancelEffective
          ? "Enter the date the old policy should be cancelled"
          : null;

  const canMergeBase =
    customerName.trim() &&
    companyApp &&
    !!paymentMethod &&
    !isPolicyTbd &&
    !isPolicyMissing &&
    (!noReceipt || policyForFile.length >= 5) &&
    (noReceipt ||
      (officeReceipt && receiptFieldsReady && !receiptInfo?.notAReceipt)) &&
    (noReceipt || receiptType === "cash" || ccReceipts.length > 0);
  // Receipt and package for different policies = probably the wrong file
  const normPolicy = (s?: string | null) =>
    (s || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const receiptPolicy = normPolicy(
    noReceipt ? manualPolicy : receiptInfo?.policyNumber,
  );
  const packagePolicy = normPolicy(detected.policyNumber);
  const policyMismatch =
    !!receiptPolicy &&
    !!packagePolicy &&
    !receiptPolicy.includes(packagePolicy) &&
    !packagePolicy.includes(receiptPolicy);
  useEffect(() => {
    setMismatchOk(false);
  }, [receiptPolicy, packagePolicy]);

  const canMerge =
    canMergeBase && !cancelProblem && (!policyMismatch || mismatchOk);

  // ─── PDF.js loader ──────────────────────────────────────────────────────────
  const loadPdfJs = async () => {
    await new Promise<void>((resolve, reject) => {
      if ((window as any).pdfjsLib) {
        resolve();
        return;
      }
      const script = document.createElement("script");
      script.src =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
      script.onload = () => resolve();
      script.onerror = reject;
      document.head.appendChild(script);
    });
    const pdfjsLib = (window as any).pdfjsLib;
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    return pdfjsLib;
  };

  // Stitches a policy number back together after PDF.js fragmentation and
  // strips any spacing around dashes ("TXY - 1031267" → "TXY-1031267").
  const normalizePolicyNumber = (raw: string): string | null => {
    const cleaned = raw
      .replace(/\s*-\s*/g, "-")
      .replace(/\s+/g, "")
      .trim();
    if (!cleaned) return null;
    // TBD passes through unchanged so the merge block can catch it
    if (/\btbd\b/i.test(cleaned)) return cleaned.toUpperCase();
    // Real policy numbers: 5+ alphanumerics, dashes allowed
    if (!/^[A-Z0-9][A-Z0-9-]{4,}$/i.test(cleaned)) return null;
    return cleaned;
  };

  // ─── A PDF as plain text, line by line (no AI) ──────────────────────────────
  // PDF.js gives words with positions. Rebuild the lines top to bottom and
  // put " | " where there's a wide gap (a new column), so a label and the
  // value next to it stay apart.
  const readPdfText = async (file: File, maxPages = 4): Promise<string> => {
    const pdfjsLib = await loadPdfJs();
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() })
      .promise;
    const out: string[] = [];
    for (let p = 1; p <= Math.min(pdf.numPages, maxPages); p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      const words = (content.items as any[])
        .filter((it) => it.str?.trim())
        .map((it) => ({
          text: it.str.trim() as string,
          x: it.transform[4] as number,
          y: it.transform[5] as number,
          end: (it.transform[4] as number) + ((it.width as number) || 0),
        }))
        .sort((a, b) => b.y - a.y);

      const rows: (typeof words)[] = [];
      for (const w of words) {
        const row = rows[rows.length - 1];
        if (row && Math.abs(row[0].y - w.y) < 3) row.push(w);
        else rows.push([w]);
      }
      for (const row of rows) {
        row.sort((a, b) => a.x - b.x);
        let line = "";
        let prevEnd = -Infinity;
        for (const w of row) {
          if (line) line += w.x - prevEnd > 12 ? " | " : " ";
          line += w.text;
          prevEnd = w.end;
        }
        out.push(line);
      }
      out.push("");
    }
    return out.join("\n");
  };

  // ─── Scanned PDFs: read the page pictures with Tesseract (OCR) ────────────
  // Free and runs in the browser — no AI service, no cost. Slower (a few
  // seconds a page) and only as good as the scan.
  const loadTesseract = async () => {
    if (!(window as any).Tesseract) {
      await new Promise<void>((resolve, reject) => {
        const s = document.createElement("script");
        s.src =
          "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
        s.onload = () => resolve();
        s.onerror = reject;
        document.head.appendChild(s);
      });
    }
    return (window as any).Tesseract;
  };

  const ocrPdf = async (file: File, maxPages = 4): Promise<string> => {
    const pdfjsLib = await loadPdfJs();
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() })
      .promise;
    const Tesseract = await loadTesseract();
    const worker = await Tesseract.createWorker("eng");
    try {
      const out: string[] = [];
      for (let p = 1; p <= Math.min(pdf.numPages, maxPages); p++) {
        const page = await pdf.getPage(p);
        const viewport = page.getViewport({ scale: 2 }); // sharper = better OCR
        const canvas = document.createElement("canvas");
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext("2d")!, viewport })
          .promise;
        const { data } = await worker.recognize(canvas);
        out.push(data.text || "", "");
      }
      return out.join("\n");
    } finally {
      await worker.terminate();
    }
  };

  // ─── Extract all info from the Texas Premium receipt ────────────────────────
  // Coordinate-based: anchor on known fixed items (email, column headers).
  const extractFromReceipt = async (file: File): Promise<ReceiptInfo> => {
    const empty: ReceiptInfo = {
      customerName: null,
      policyNumber: null,
      companyName: null,
      paidAmount: null,
    };
    try {
      const pdfjsLib = await loadPdfJs();
      const arrayBuffer = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      const page = await pdf.getPage(1);
      const rawContent = await page.getTextContent();

      // Build positioned items — PDF y is bottom-up (higher = higher on page)
      const items: Array<{ text: string; x: number; y: number }> = [];
      for (const item of rawContent.items as any[]) {
        if (!item.str?.trim()) continue;
        const tx = item.transform;
        items.push({ text: item.str.trim(), x: tx[4], y: tx[5] });
      }

      // ── Customer name ─────────────────────────────────────────────────────
      // Strategy: find the "Description" table header (reliable table boundary),
      // then find items that are ABOVE it (higher y) and BELOW the email,
      // in the left half of the page only. The customer name is the topmost of those.
      let customerName: string | null = null;
      const emailItem = items.find((it) =>
        it.text.toLowerCase().includes("support@texaspremiumins"),
      );
      const descHeaderForName = items.find((it) => it.text === "Description");
      if (emailItem && descHeaderForName) {
        const candidates = items
          .filter(
            (it) =>
              it.y < emailItem.y - 1 && // below email
              it.y > descHeaderForName.y + 1 && // above the table
              it.x < 200 && // left half of page only
              /^[A-Za-z]/.test(it.text) && // starts with a letter
              !it.text.includes("@") &&
              !/^\d/.test(it.text) && // not a number/address line
              it.text.length > 2 &&
              // exclude known non-name strings
              !/^(Phone|Fax|Email|Texas Premium|Farmers|Dallas|Carrollton|Arlington)/i.test(
                it.text,
              ),
          )
          .sort((a, b) => b.y - a.y); // closest below email first
        customerName = candidates[0]?.text ?? null;
      }

      // ── Policy number ─────────────────────────────────────────────────────
      // PDF.js splits "TXY-1031267" into separate fragments ("TXY", "-",
      // "1031267"), so testing each fragment against a length rule throws the
      // real number away. Instead: grab every fragment in the Policy No
      // column, keep the ones on the first data row, and stitch them
      // left-to-right before validating.
      let policyNumber: string | null = null;
      const policyColHeader = items.find((it) => it.text === "Policy No");
      if (policyColHeader) {
        // Right edge = wherever the next column header starts, minus a hair.
        // A fixed +110 window was wide enough to swallow "INS" from the Type
        // column and stitch it onto the policy number.
        const nextHeaderX = Math.min(
          ...items
            .filter(
              (it) =>
                Math.abs(it.y - policyColHeader.y) < 3 &&
                it.x > policyColHeader.x + 20,
            )
            .map((it) => it.x),
          policyColHeader.x + 110, // fallback if no header found to the right
        );

        const colItems = items.filter(
          (it) =>
            it.y < policyColHeader.y - 2 &&
            it.x >= policyColHeader.x - 15 &&
            it.x < nextHeaderX - 5,
        );
        if (colItems.length > 0) {
          const topY = Math.max(...colItems.map((it) => it.y));
          const rowText = colItems
            .filter((it) => Math.abs(it.y - topY) < 2.5) // same visual row
            .sort((a, b) => a.x - b.x)
            .map((it) => it.text)
            .join("");
          policyNumber = normalizePolicyNumber(rowText);
        }
      }

      // ── Company name ──────────────────────────────────────────────────────
      // Anchor: "Description" column header (in the table, left-most column).
      // Company name is the first text item directly below it.
      let companyName: string | null = null;
      const descHeader = items.find((it) => it.text === "Description");
      if (descHeader) {
        const below = items
          .filter(
            (it) =>
              it.y < descHeader.y - 2 &&
              it.x >= descHeader.x - 10 && // same left-column x
              it.x <= descHeader.x + 120 &&
              /^[A-Za-z]/.test(it.text) &&
              it.text !== "Description",
          )
          .sort((a, b) => b.y - a.y); // closest below first
        companyName = below[0]?.text ?? null;
      }

      // ── Amount paid ───────────────────────────────────────────────────────
      // Anchor: "Paid" column header (right-most column in table).
      // First number below it in ##.## format = the amount for this transaction.
      let paidAmount: string | null = null;
      // There may be two "Paid" items (header + label) — pick the one in the table
      // (lower on page = lower y value)
      const paidHeaders = items
        .filter((it) => it.text === "Paid")
        .sort((a, b) => b.y - a.y); // topmost first = table header
      const paidHeader = paidHeaders[0] ?? null;
      if (paidHeader) {
        const below = items
          .filter(
            (it) =>
              it.y < paidHeader.y - 2 &&
              Math.abs(it.x - paidHeader.x) < 40 &&
              /^\d[\d,]*\.\d{2}$/.test(it.text),
          )
          .sort((a, b) => b.y - a.y); // first data row below header
        paidAmount = below[0]?.text?.replace(/,/g, "") ?? null;
      }

      // ── Validate this is a Texas Premium receipt ─────────────────────────
      // Only the Office Copy is accepted — Customer Copy is not allowed.
      const isOfficeCopy = items.some((it) => /^OFFICE COPY$/i.test(it.text));
      if (!isOfficeCopy) {
        return { ...empty, notAReceipt: true };
      }

      return { customerName, policyNumber, companyName, paidAmount };
    } catch {
      return empty;
    }
  };

  // ─── Handle office receipt upload ───────────────────────────────────────────
  const handleOfficeReceiptChange = async (file: File | null) => {
    setOfficeReceipt(file);
    setReceiptInfo(null);
    setExtractionNote(null);

    if (!file) {
      setPaidAmount("");
      return;
    }

    setExtractingReceipt(true);
    const info = await extractFromReceipt(file);
    setExtractingReceipt(false);
    setReceiptInfo(info);

    if (info.paidAmount) {
      setPaidAmount(info.paidAmount);
    }

    // Auto-fill customer name if not already set
    if (info.customerName && !customerName.trim()) {
      setCustomerName(info.customerName);
    }

    const extracted: string[] = [];
    if (info.paidAmount) extracted.push("amount");
    if (info.policyNumber) extracted.push("policy #");
    if (info.companyName) extracted.push("company");
    if (info.customerName) extracted.push("customer name");

    if (extracted.length > 0) {
      setExtractionNote(`Auto-filled from receipt: ${extracted.join(", ")}`);
    } else {
      setExtractionNote("Could not read receipt — enter details manually");
    }
  };

  // ─── Expiration date from the policy package ───────────────────────────────
  // Filled in for the agent; a date they typed themselves is left alone.
  const appExpiration = appInfo.expirationDate;
  const lastAutoExpiration = useRef<string | null>(null);
  useEffect(() => {
    if (!appExpiration) return;
    setExpirationDate((prev) =>
      !prev || prev === lastAutoExpiration.current ? appExpiration : prev,
    );
    lastAutoExpiration.current = appExpiration;
  }, [appExpiration]);

  // ─── Old policy is cancelled the day the new one starts ─────────────────────
  const appEffective = appInfo.effectiveDate;
  const lastAutoCancel = useRef<string | null>(null);
  useEffect(() => {
    if (!appEffective) return;
    setCancelEffective((prev) =>
      !prev || prev === lastAutoCancel.current ? appEffective : prev,
    );
    lastAutoCancel.current = appEffective;
  }, [appEffective]);

  // ─── Fill in what the package told us, unless the agent already chose ──────
  const detectedKey = JSON.stringify(detected);
  useEffect(() => {
    const t = touched.current;
    if (detected.policyType && !t.has("policyType"))
      setPolicyType(detected.policyType);
    if (detected.nonOwner && !t.has("nonOwner")) setNonOwner(true);
    if (detected.payMethod && !t.has("paymentMethod"))
      setPaymentMethod(detected.payMethod);
    if (detected.pip && !t.has("pip")) setPipChoice(detected.pip);
    if (detected.um && !t.has("um")) setUmChoice(detected.um);
    if (!paidInFull && detected.nextDue && !t.has("schedule")) {
      setNextDueDate(detected.nextDue.date);
      setMonthlyAmount(detected.nextDue.amount);
      if (detected.later) {
        setHasLaterPayment(true);
        setLaterDueDate(detected.later.date);
        setLaterAmount(detected.later.amount);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detectedKey, paidInFull]);

  // ─── Auto-recompute PIF due date when expiration date changes ─────────────
  useEffect(() => {
    if (paidInFull && expirationDate) {
      const computed = computePifDueDate(expirationDate);
      if (computed) setNextDueDate(computed);
    }
  }, [paidInFull, expirationDate]);

  // ─── Company app upload ──────────────────────────────────────────────────────
  // New PDFs go to the end of the list; drag or use the arrows to reorder.
  // Each one is read for the dates and the driver as it comes in.
  const handleCompanyAppFiles = async (files: FileList) => {
    const arr = Array.from(files).filter(
      (f) =>
        f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"),
    );
    if (arr.length === 0) return;

    const added: ExtraDoc[] = arr.map((f) => ({
      id: crypto.randomUUID(),
      file: f,
      label: f.name.replace(/\.pdf$/i, ""),
      scanning: true,
    }));
    setPackageDocs((prev) => [...prev, ...added]);
    if (companyAppRef.current) companyAppRef.current.value = "";

    for (const d of added) {
      let scan: AppScan | null = null;
      try {
        // Carrier packages run 20–30 pages and the autopay form can be deep
        // inside (Safeway's is page 11), so read them all — text is fast
        let text = await readPdfText(d.file, 40);
        let fromScan = false;
        // No text layer: it's a scan or a photo — fall back to OCR
        if (text.replace(/\s/g, "").length < 40) {
          try {
            text = await ocrPdf(d.file);
            fromScan = true;
          } catch {
            /* OCR unavailable: nothing filled, agent enters it */
          }
        }
        scan = { ...scanApplication(text), text, fromScan };
      } catch {
        scan = null; // unreadable PDF: nothing filled, agent enters it
      }
      setPackageDocs((prev) =>
        prev.map((x) => (x.id === d.id ? { ...x, scan, scanning: false } : x)),
      );
    }
  };

  const moveDoc = (from: number, to: number) =>
    setPackageDocs((prev) => {
      if (from === to || to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });

  // ─── Paid-in-full due date helper ───────────────────────────────────────────
  // Handles both HTML date input format (YYYY-MM-DD) and MM/DD/YYYY.
  const computePifDueDate = (expirationDateStr: string): string | null => {
    try {
      const parts = expirationDateStr.split(/[\/\-]/);
      if (parts.length !== 3) return null;

      let y: number, m: number, d: number;

      if (parts[0].length === 4) {
        // YYYY-MM-DD (from HTML date input)
        y = parseInt(parts[0]);
        m = parseInt(parts[1]);
        d = parseInt(parts[2]);
      } else {
        // MM/DD/YYYY or MM-DD-YYYY
        m = parseInt(parts[0]);
        d = parseInt(parts[1]);
        y = parseInt(parts[2]);
        if (y < 100) y += 2000;
      }

      const date = new Date(y, m - 1, d);
      if (isNaN(date.getTime())) return null;
      date.setDate(date.getDate() - 1);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    } catch {
      return null;
    }
  };

  // ─── Merge ──────────────────────────────────────────────────────────────────
  const handleMerge = async () => {
    if (!canMerge) return;
    setMerging(true);
    setMergeProgress(0);
    setStatus(null);
    try {
      const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
      const merged = await PDFDocument.create();
      const font = await merged.embedFont(StandardFonts.Helvetica);
      const today = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const dateStr = `${today.getMonth() + 1}/${today.getDate()}/${today.getFullYear()}`;

      const DATE_STAMPS: Record<string, { x: number; y: number }[]> = {
        "Acknowledgement form": [{ x: 440, y: 96 }],
        "Discount form": [{ x: 345, y: 143 }],
        "Non Business use": [{ x: 435, y: 318 }],
        "PIP Rejection form": [{ x: 130, y: 265 }],
        "Uninsured Rejection form": [{ x: 132, y: 102 }],
        "VEHICLE PHOTO INSPECTION": [{ x: 480, y: 102 }],
        "Verification letter": [{ x: 395, y: 137 }],
        "Recurring CC form": [{ x: 415, y: 128 }],
        "EFT form general": [{ x: 438, y: 102 }],
        "Non owner policy consent form": [{ x: 450, y: 95 }],
      };

      // ── Our EFT / recurring card forms, filled with what we know. Card and
      // bank numbers are never filled — the customer writes those.
      const writeOn = (
        page: any,
        text: string | null | undefined,
        x: number,
        y: number,
        maxWidth: number,
      ) => {
        const t = (text || "").trim();
        if (!t) return;
        let size = 10;
        while (size > 6.5 && font.widthOfTextAtSize(t, size) > maxWidth)
          size -= 0.5;
        page.drawText(t, { x, y, size, font, color: rgb(0, 0, 0) });
      };
      // The package has the full carrier name and policy number; the receipt's
      // company column is cut short ("Progressive Casualty I")
      const carrierName = detected.carrier || receiptInfo?.companyName || "";
      const policyNo = (
        detected.policyNumber ||
        (noReceipt ? manualPolicy : receiptInfo?.policyNumber) ||
        ""
      )
        .trim()
        .toUpperCase();
      const holder = detected.nameOnAccount || "";
      const dueDay = nextDueDate
        ? parseInt(nextDueDate.split("-")[2], 10)
        : NaN;
      const ordinal = (n: number) =>
        n +
        (n % 100 >= 11 && n % 100 <= 13
          ? "th"
          : ["th", "st", "nd", "rd"][n % 10] || "th");
      const laterText =
        !paidInFull && hasLaterPayment && laterDueDate && laterAmount.trim()
          ? ` (then $${laterAmount.trim()} from ${parseInt(laterDueDate.split("-")[1], 10)}/${parseInt(laterDueDate.split("-")[2], 10)}/${laterDueDate.split("-")[0]})`
          : "";
      const FORM_FILLS: Record<
        string,
        [string | null | undefined, number, number, number][]
      > = {
        "EFT form general": [
          [carrierName, 248, 586, 164], // I hereby authorize ____ (Company)
          [policyNo, 121, 223, 143], // POLICY
          [customerName, 362, 223, 171], // INSURED NAME
          [holder, 222, 198, 268], // Bank Account Holder Name
        ],
      };

      // Our recurring card form has real fill-in fields — fill those (text
      // drawn on the page would sit under the boxes and not show)
      const cardTypeOption: Record<string, string> = {
        mastercard: "Mastercard",
        visa: "VISA",
        discover: "Discover",
        amex: "AMEX",
      };
      const FIELD_FILLS: Record<
        string,
        {
          text: Record<string, string | null | undefined>;
          radio: Record<string, string | null>;
        }
      > = {
        "Recurring CC form": {
          text: {
            "Cardholder Name": holder, // I, ___ / Cardholder Name / Printed Name
            "Merchant Name": carrierName,
            "Charge Amount ($)": !paidInFull ? monthlyAmount.trim() : "",
            "Day of Charge":
              !paidInFull && !isNaN(dueDay) ? ordinal(dueDay) : "",
            "Charge Frequency": !paidInFull ? "month" : "",
            "Reason for Payments": policyNo
              ? `${policyType === "CommercialAuto" ? "Commercial auto" : "Auto"} insurance policy #${policyNo}${laterText}`
              : "",
            // Last 4 only — the package never has the full number, and full
            // card numbers / CVV don't belong on a document that gets emailed
            "Credit Card Number": detected.cardLast4
              ? `XXXX XXXX XXXX ${detected.cardLast4}`
              : "",
            "Credit Card Expiration": detected.cardExp,
            "Cardholder ZIP": detected.billingZip,
          },
          radio: {
            "Credit Card Type": detected.cardType
              ? cardTypeOption[detected.cardType]
              : null,
          },
        },
      };
      const fillFields = async (
        doc: any,
        fill: (typeof FIELD_FILLS)[string],
      ) => {
        const form = doc.getForm();
        for (const [name, value] of Object.entries(fill.text)) {
          if (!value?.trim()) continue;
          try {
            form.getTextField(name).setText(value.trim());
          } catch {
            /* field missing or too long — leave it for the customer */
          }
        }
        for (const [name, option] of Object.entries(fill.radio)) {
          if (!option) continue;
          try {
            form.getRadioGroup(name).select(option);
          } catch {
            /* option not on this form */
          }
        }
        try {
          form.updateFieldAppearances(
            await doc.embedFont(StandardFonts.Helvetica),
          );
        } catch {
          /* appearances are best effort */
        }
      };

      const addPdf = async (bytes: Uint8Array, templateKey?: string) => {
        const loadAndCopy = async (
          opts: { throwOnInvalidObject?: boolean } = {},
        ) => {
          const doc = await PDFDocument.load(bytes, {
            ignoreEncryption: true,
            ...opts,
          });
          if (templateKey && FIELD_FILLS[templateKey]) {
            await fillFields(doc, FIELD_FILLS[templateKey]);
          }
          const pages = await merged.copyPages(doc, doc.getPageIndices());
          pages.forEach((page, i) => {
            merged.addPage(page);
            // Tick the PIP / UM choice on our own forms
            const choice =
              templateKey === "PIP Rejection form"
                ? pipChoice
                : templateKey === "Uninsured Rejection form"
                  ? umChoice
                  : "";
            const box =
              i === 0 && choice ? CHECK_BOXES[templateKey!]?.[choice] : null;
            if (box) {
              const w = box.x1 - box.x0;
              const h = box.y1 - box.y0;
              const tick = { thickness: 1.6, color: rgb(0, 0, 0) };
              page.drawLine({
                start: { x: box.x0 + w * 0.18, y: box.y0 + h * 0.5 },
                end: { x: box.x0 + w * 0.42, y: box.y0 + h * 0.2 },
                ...tick,
              });
              page.drawLine({
                start: { x: box.x0 + w * 0.42, y: box.y0 + h * 0.2 },
                end: { x: box.x0 + w * 0.86, y: box.y0 + h * 0.88 },
                ...tick,
              });
            }
            if (i === 0 && templateKey && FORM_FILLS[templateKey]) {
              FORM_FILLS[templateKey].forEach(([text, x, y, w]) =>
                writeOn(page, text, x, y, w),
              );
            }
            if (i === 0 && templateKey && DATE_STAMPS[templateKey]) {
              DATE_STAMPS[templateKey].forEach(({ x, y }) => {
                page.drawText(dateStr, {
                  x,
                  y,
                  size: 10,
                  font,
                  color: rgb(0, 0, 0),
                });
              });
            }
          });
        };
        try {
          await loadAndCopy();
        } catch {
          const proceed = window.confirm(
            "One of the uploaded PDFs has a non-standard structure (e.g. digitally signed or encrypted).\n\nDo you want to try merging anyway? Some formatting may be affected.",
          );
          if (!proceed) throw new Error("Merge cancelled by user.");
          // Retry with lenient parsing
          try {
            await loadAndCopy({ throwOnInvalidObject: false });
          } catch {
            // Last resort: render each page via PDF.js → canvas → PNG image embedded in merged PDF
            // This is equivalent to "print to PDF" — always works, produces flat image pages
            try {
              const pdfjsLib = (window as any).pdfjsLib;
              const arrayBuffer = await new Promise<ArrayBuffer>(
                (resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = (e) =>
                    resolve(e.target!.result as ArrayBuffer);
                  reader.onerror = reject;
                  reader.readAsArrayBuffer(new Blob([new Uint8Array(bytes)]));
                },
              );
              const pdfDoc2 = await pdfjsLib.getDocument({ data: arrayBuffer })
                .promise;
              for (let p = 1; p <= pdfDoc2.numPages; p++) {
                const page2 = await pdfDoc2.getPage(p);
                const viewport = page2.getViewport({ scale: 2 });
                const canvas = document.createElement("canvas");
                canvas.width = viewport.width;
                canvas.height = viewport.height;
                const ctx = canvas.getContext("2d")!;
                await page2.render({ canvasContext: ctx, viewport }).promise;
                const pngBase64 = canvas.toDataURL("image/png").split(",")[1];
                const pngBytes = Uint8Array.from(atob(pngBase64), (c) =>
                  c.charCodeAt(0),
                );
                const pngImage = await merged.embedPng(pngBytes);
                const imgPage = merged.addPage([
                  viewport.width / 2,
                  viewport.height / 2,
                ]);
                imgPage.drawImage(pngImage, {
                  x: 0,
                  y: 0,
                  width: viewport.width / 2,
                  height: viewport.height / 2,
                });
              }
            } catch (renderErr) {
              throw new Error(
                "This PDF could not be merged. Please re-save it as a standard PDF and try again.",
              );
            }
          }
        }
      };

      const addOfficeReceipt = async (bytes: Uint8Array) => {
        const loadReceipt = async (
          opts: { throwOnInvalidObject?: boolean } = {},
        ) => {
          const doc = await PDFDocument.load(bytes, {
            ignoreEncryption: true,
            ...opts,
          });
          return doc;
        };
        let doc;
        try {
          doc = await loadReceipt();
        } catch {
          const proceed = window.confirm(
            "The office receipt PDF has a non-standard structure.\n\nDo you want to try merging anyway?",
          );
          if (!proceed) throw new Error("Merge cancelled by user.");
          doc = await loadReceipt({ throwOnInvalidObject: false });
        }

        // ── Dynamically locate stamp positions via PDF.js text extraction ──────
        // The receipt layout shifts when there are multiple policy rows,
        // so hardcoded coordinates break. Instead we find the actual y-position
        // of the "Paid $" and "YOUR NEXT PAYMENT IS DUE ON" lines.
        let paidAmountPos = OFFICE_RECEIPT_STAMPS.paidAmount;
        let dueDatePos = OFFICE_RECEIPT_STAMPS.dueDate;
        let monthlyPos = OFFICE_RECEIPT_STAMPS.monthlyAmount;

        try {
          const pdfjsLib = (window as any).pdfjsLib;
          const arrayBuf = new ArrayBuffer(bytes.byteLength);
          new Uint8Array(arrayBuf).set(bytes);
          const pjDoc = await pdfjsLib.getDocument({ data: arrayBuf }).promise;
          const pjPage = await pjDoc.getPage(1);
          const textContent = await pjPage.getTextContent();
          const textItems = textContent.items as any[];

          // X positions are fixed — the form blanks never shift left/right.
          // Only Y changes when there are multiple policy rows in the table.
          // Strategy: find anchor text items, grab their Y, keep X hardcoded.

          // "Paid $" line → Y of paidAmount
          const paidItem = textItems.find((it: any) =>
            /Paid\s+\$/.test(it.str),
          );
          if (paidItem) {
            paidAmountPos = {
              x: OFFICE_RECEIPT_STAMPS.paidAmount.x,
              y: paidItem.transform[5],
            };
          }

          // "YOUR NEXT PAYMENT IS DUE ON" line → Y of dueDate + monthlyAmount
          const dueItem = textItems.find((it: any) =>
            /YOUR NEXT PAYMENT IS DUE ON/i.test(it.str),
          );
          if (dueItem) {
            dueDatePos = {
              x: OFFICE_RECEIPT_STAMPS.dueDate.x,
              y: dueItem.transform[5],
            };
            monthlyPos = {
              x: OFFICE_RECEIPT_STAMPS.monthlyAmount.x,
              y: dueItem.transform[5],
            };
          }
        } catch {
          // If detection fails, fall back to hardcoded coordinates
        }

        const pages = await merged.copyPages(doc, doc.getPageIndices());
        pages.forEach((page, i) => {
          merged.addPage(page);
          if (i === 0) {
            // Paid amount
            page.drawText(`$${paidAmount.trim()}`, {
              x: paidAmountPos.x,
              y: paidAmountPos.y,
              size: 10,
              font,
              color: rgb(0, 0, 0),
            });
            // Due date
            const dueDateText = paidInFull
              ? "Paid In Full"
              : (() => {
                  const [y, m, d] = nextDueDate.split("-");
                  return `${parseInt(m, 10)}/${parseInt(d, 10)}/${y}`;
                })();
            page.drawText(dueDateText, {
              x: dueDatePos.x,
              y: dueDatePos.y,
              size: paidInFull ? 8 : 10,
              font,
              color: rgb(0, 0, 0),
            });
            // Monthly amount
            const monthlyText = paidInFull
              ? "To Be Determined"
              : `$${monthlyAmount.trim()}`;
            page.drawText(monthlyText, {
              x: monthlyPos.x,
              y: monthlyPos.y,
              size: paidInFull ? 8 : 10,
              font,
              color: rgb(0, 0, 0),
            });
            // Different price from a later payment on
            if (
              !paidInFull &&
              hasLaterPayment &&
              laterDueDate &&
              laterAmount.trim()
            ) {
              const [ly, lm, ld] = laterDueDate.split("-");
              page.drawText(
                `Then $${laterAmount.trim()} a month starting ${parseInt(lm, 10)}/${parseInt(ld, 10)}/${ly}`,
                {
                  x: dueDatePos.x,
                  y: dueDatePos.y - 13,
                  size: 9,
                  font,
                  color: rgb(0, 0, 0),
                },
              );
            }
          }
        });
      };

      const fetchTemplate = async (key: string): Promise<Uint8Array> => {
        const res = await fetch(`/templates/${encodeURIComponent(key)}.pdf`);
        if (!res.ok) throw new Error(`Could not load template: ${key}.pdf`);
        return new Uint8Array(await res.arrayBuffer());
      };

      const readFile = (file: File): Promise<Uint8Array> =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = (e) =>
            resolve(new Uint8Array(e.target!.result as ArrayBuffer));
          reader.onerror = reject;
          reader.readAsArrayBuffer(file);
        });

      // ── Progress: one step per document, then a spinner while saving ──
      const plannedTemplates: string[] = hasTemplates
        ? [
            ...templates.map((t) => t.key),
            ...(paymentMethod === "cc"
              ? ["Recurring CC form"]
              : paymentMethod === "eft"
                ? ["EFT form general"]
                : []),
            ...(nonOwner ? ["Non owner policy consent form"] : []),
          ]
        : [];
      if (cancelOld === "yes") plannedTemplates.push("Cancellation Request");
      const totalSteps =
        plannedTemplates.length +
        packageDocs.length +
        (!noReceipt ? 1 + (receiptType === "card" ? ccReceipts.length : 0) : 0);
      let doneSteps = 0;
      const step = () => {
        doneSteps++;
        setMergeProgress(
          Math.min(
            100,
            Math.round((doneSteps / Math.max(totalSteps, 1)) * 100),
          ),
        );
      };
      const add = async (bytes: Uint8Array, key?: string) => {
        await addPdf(bytes, key);
        step();
      };
      const addReceipt = async (bytes: Uint8Array) => {
        await addOfficeReceipt(bytes);
        step();
      };
      // Download every template at once instead of one after another
      const prefetched = new Map<string, Promise<Uint8Array>>();
      for (const k of plannedTemplates) {
        const p = fetchTemplate(k);
        p.catch(() => {}); // the real await below reports the error
        prefetched.set(k, p);
      }
      const getTemplate = (k: string) => prefetched.get(k) ?? fetchTemplate(k);

      if (!hasTemplates) {
        for (const d of packageDocs) await add(await readFile(d.file));
      } else {
        await add(await getTemplate(templates[0].key), templates[0].key);
        for (const d of packageDocs) await add(await readFile(d.file));
        for (const t of templates.slice(1))
          await add(await getTemplate(t.key), t.key);
        if (paymentMethod === "cc")
          await add(
            await getTemplate("Recurring CC form"),
            "Recurring CC form",
          );
        else if (paymentMethod === "eft")
          await add(await getTemplate("EFT form general"), "EFT form general");
        if (nonOwner)
          await add(
            await getTemplate("Non owner policy consent form"),
            "Non owner policy consent form",
          );
      }

      // Cancellation of the old policy, filled in, just before the receipts
      if (cancelOld === "yes") {
        const first = merged.getPageCount();
        await add(await getTemplate("Cancellation Request"));
        const page = merged.getPage(first);
        // Shrinks long text to fit its blank
        const write = (
          text: string,
          x: number,
          y: number,
          maxWidth: number,
        ) => {
          if (!text) return;
          let size = 11;
          while (size > 7 && font.widthOfTextAtSize(text, size) > maxWidth)
            size -= 0.5;
          page.drawText(text, { x, y, size, font, color: rgb(0, 0, 0) });
        };
        const [cy, cm, cd] = cancelEffective.split("-");
        write(dateStr, 320, 536, 96); // Today's date
        write(customerName.trim(), 88, 466, 156); // I, ____
        write(cancelPolicy.trim().toUpperCase(), 134, 433, 120); // policy #
        write(`${parseInt(cm, 10)}/${parseInt(cd, 10)}/${cy}`, 331, 433, 120); // effective
        write(cancelAddress.trim(), 142, 280, 334); // refund address
        write(cancelReason.trim(), 139, 225, 334);
      }

      if (!noReceipt) {
        await addReceipt(await readFile(officeReceipt!));
        if (receiptType === "card") {
          for (const receipt of ccReceipts) await add(await readFile(receipt));
        }
      }

      const datePart = `${pad(today.getMonth() + 1)}-${pad(today.getDate())}-${today.getFullYear()}`;
      const timePart = `${pad(today.getHours())}-${pad(today.getMinutes())}`;
      const safeName = customerName.trim().replace(/\s+/g, "_");
      const policyLabel = nonOwner
        ? `${policyType === "CommercialAuto" ? "CommercialAuto" : policyType}_NonOwner`
        : policyType;
      const receiptLabel = noReceipt
        ? "_NoReceipt"
        : receiptType === "cash"
          ? "_Cash"
          : "";
      const pifLabel = paidInFull ? "_PIF" : "";
      const filename = `${safeName}_${policyForFile}_${policyLabel}${receiptLabel}${pifLabel}_${datePart}_${timePart}.pdf`;

      // ── Save to MongoDB before generating the PDF (skip if no receipt) ──
      if (!noReceipt) {
        try {
          await fetch("/api/pdf-extracted", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              customerName: customerName.trim(),
              policyNumber: receiptInfo?.policyNumber || null,
              companyName: receiptInfo?.companyName || null,
              paidAmount: paidAmount.trim() || null,
              nextDueDate: paidInFull ? null : nextDueDate || null,
              monthlyAmount: paidInFull ? "0.00" : monthlyAmount.trim() || null,
              laterDueDate:
                !paidInFull && hasLaterPayment ? laterDueDate || null : null,
              laterAmount:
                !paidInFull && hasLaterPayment
                  ? laterAmount.trim() || null
                  : null,
              effectiveDate: appInfo.effectiveDate,
              expirationDate: expirationDate || appInfo.expirationDate,
              principalDriver: appInfo.principalDriver,
              cancelOldPolicy: cancelOld === "yes",
              cancelPolicyNumber:
                cancelOld === "yes" ? cancelPolicy.trim().toUpperCase() : null,
              cancelEffective: cancelOld === "yes" ? cancelEffective : null,
              pip: pipChoice || null,
              uninsured: umChoice || null,
              paidInFull,
              policyType,
              nonOwner,
              paymentMethod,
              receiptType,
              noReceipt,
              mergedFilename: filename,
            }),
          });
        } catch (saveErr) {
          console.error("Failed to save to pdf-extracted:", saveErr);
          // Non-fatal — continue with merge regardless
        }
      }

      const pdfBytes = await merged.save();
      const blob = new Blob([pdfBytes as Uint8Array<ArrayBuffer>], {
        type: "application/pdf",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);

      setStatus({ type: "success", message: `Downloaded: ${filename}` });
    } catch (err) {
      setStatus({
        type: "error",
        message: err instanceof Error ? err.message : "Merge failed.",
      });
    } finally {
      setMerging(false);
      setMergeProgress(null);
    }
  };

  // ─── Reset ──────────────────────────────────────────────────────────────────
  const handleReset = () => {
    setCustomerName("");
    setExpirationDate("");
    setPolicyType("Auto");
    setNonOwner(false);
    setPaymentMethod("");
    setReceiptType("card");
    setPackageDocs([]);
    setShowAppText(false);
    setPipChoice("");
    setUmChoice("");
    setCancelOld("");
    setCancelPolicy("");
    setCancelEffective("");
    setCancelAddress("");
    setCancelReason("Switched to another insurance company");
    lastAutoCancel.current = null;
    touched.current = new Set();
    lastAutoExpiration.current = null;
    setHasLaterPayment(false);
    setLaterDueDate("");
    setLaterAmount("");
    setOfficeReceipt(null);
    setCcReceipts([]);
    setPaidAmount("");
    setNextDueDate("");
    setMonthlyAmount("");
    setExtractionNote(null);
    setStatus(null);
    setNoReceipt(false);
    setPaidInFull(false);
    setReceiptInfo(null);
    setManualPolicy("");
    if (companyAppRef.current) companyAppRef.current.value = "";
    if (officeReceiptRef.current) officeReceiptRef.current.value = "";
    if (ccReceiptRef.current) ccReceiptRef.current.value = "";
  };

  const handleRemoveExtraDoc = (id: string) =>
    setPackageDocs((prev) => prev.filter((d) => d.id !== id));
  const handleUpdateExtraLabel = (id: string, label: string) =>
    setPackageDocs((prev) =>
      prev.map((d) => (d.id === id ? { ...d, label } : d)),
    );

  // ─── Merge order preview ─────────────────────────────────────────────────────
  const afterCompany = Math.max(packageDocs.length - 1, 0);
  const baseCount = hasTemplates ? templates.length : 0;
  const paymentOffset =
    paymentMethod === "cc" || paymentMethod === "eft" ? 1 : 0;
  const nonOwnerOffset = nonOwner ? 1 : 0;
  const cancelOffset = cancelOld === "yes" ? 1 : 0;

  const displayDocs = [
    ...(hasTemplates
      ? [{ num: 1, label: templates[0].label, type: "static" as const }]
      : []),
    ...(packageDocs.length > 0
      ? packageDocs.map((d, i) => ({
          num: 2 + i,
          label:
            i === 0
              ? `Company Application — ${d.label || d.file.name}`
              : d.label || `Document ${i + 1}`,
          type: i === 0 ? ("upload" as const) : ("extra" as const),
        }))
      : [
          {
            num: 2,
            label: "Company Application / Policy Package",
            type: "upload" as const,
          },
        ]),
    ...(hasTemplates
      ? templates.slice(1).map((t, i) => ({
          num: 2 + afterCompany + 1 + i,
          label: t.label,
          type: "static" as const,
        }))
      : []),
    ...(paymentMethod === "cc" || paymentMethod === "eft"
      ? [
          {
            num: baseCount + afterCompany + 2,
            label:
              paymentMethod === "cc"
                ? "Recurring CC Authorization"
                : "EFT Authorization (Bank on File)",
            type: "static" as const,
          },
        ]
      : []),
    ...(nonOwner
      ? [
          {
            num: baseCount + afterCompany + 2 + paymentOffset,
            label: "Non-Owner Policy Consent Form",
            type: "static" as const,
          },
        ]
      : []),
    ...(cancelOld === "yes"
      ? [
          {
            num: baseCount + afterCompany + 2 + paymentOffset + nonOwnerOffset,
            label: `Cancellation Request${cancelPolicy.trim() ? ` — ${cancelPolicy.trim().toUpperCase()}` : ""}`,
            type: "static" as const,
          },
        ]
      : []),
    ...(!noReceipt
      ? [
          {
            num:
              baseCount +
              afterCompany +
              2 +
              paymentOffset +
              nonOwnerOffset +
              cancelOffset,
            label: "Office Receipt",
            type: "upload" as const,
          },
        ]
      : []),
    ...(!noReceipt && receiptType === "card"
      ? ccReceipts.length > 0
        ? ccReceipts.map((f, i) => ({
            num:
              baseCount +
              afterCompany +
              3 +
              paymentOffset +
              nonOwnerOffset +
              cancelOffset +
              i,
            label: `CC Receipt${ccReceipts.length > 1 ? ` (Card ${i + 1})` : ""} — ${f.name}`,
            type: "upload" as const,
          }))
        : [
            {
              num:
                baseCount +
                afterCompany +
                3 +
                paymentOffset +
                nonOwnerOffset +
                cancelOffset,
              label: "Credit Card Receipt",
              type: "upload" as const,
            },
          ]
      : []),
  ].sort((a, b) => a.num - b.num);

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePreview = `${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${now.getFullYear()}`;

  if (isCheckingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-red-600 to-blue-700 flex items-center justify-center mx-auto mb-4 animate-pulse">
            <FileText className="w-7 h-7 text-white" />
          </div>
          <Loader2 className="w-5 h-5 animate-spin text-gray-400 mx-auto" />
        </div>
      </div>
    );
  }

  return (
    <AdminShell activePath="/admin/pdf-merger">
      <div className="min-h-screen bg-[#F5F4F1]">
        {/* Top nav bar */}
        <div className="bg-white border-b border-gray-100 sticky top-0 z-30">
          <div className="max-w-7xl mx-auto px-6 h-14 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button
                onClick={() => (window.location.href = "/admin")}
                className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-700 transition"
              >
                <ChevronLeft className="w-4 h-4" /> Admin
              </button>
              <span className="text-gray-200">/</span>
              <div className="flex items-center gap-2">
                <div className="w-6 h-6 rounded-lg bg-gradient-to-br from-red-600 to-blue-700 flex items-center justify-center">
                  <FileText className="w-3.5 h-3.5 text-white" />
                </div>
                <span className="text-sm font-semibold text-gray-800">
                  PDF Merger
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleReset}
                className="text-xs px-3 py-1.5 rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-gray-700 transition font-medium"
              >
                Reset
              </button>
              <button
                onClick={handleMerge}
                disabled={!canMerge || merging}
                className="flex items-center gap-2 text-sm px-4 py-1.5 rounded-lg bg-gradient-to-r from-red-600 to-blue-700 text-white font-semibold hover:opacity-90 transition disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {merging ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />{" "}
                    {mergeProgress !== null && mergeProgress < 100
                      ? `Merging… ${mergeProgress}%`
                      : "Finishing…"}
                  </>
                ) : (
                  <>
                    <Download className="w-4 h-4" /> Merge & Download
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {merging && (
          <div className="sticky top-14 z-30 h-1 bg-gray-100">
            <div
              className={`h-full bg-gradient-to-r from-red-600 to-blue-700 transition-all duration-300 ${mergeProgress === null || mergeProgress >= 100 ? "animate-pulse" : ""}`}
              style={{ width: `${mergeProgress ?? 0}%` }}
            />
          </div>
        )}
        <div className="max-w-7xl mx-auto px-6 py-8">
          {status && (
            <div
              className={`flex items-center gap-3 p-4 rounded-2xl mb-6 text-sm font-medium ${status.type === "success" ? "bg-emerald-50 border border-emerald-200 text-emerald-800" : "bg-rose-50 border border-rose-200 text-rose-800"}`}
            >
              {status.type === "success" ? (
                <CheckCircle className="w-4 h-4 flex-shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
              )}
              {status.message}
            </div>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-[1fr_320px] gap-6">
            <div className="space-y-5">
              {/* Policy Setup */}
              <SectionCard>
                <SectionTitle>Policy Setup</SectionTitle>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  <div className="md:col-span-2">
                    <FieldLabel required>Customer name</FieldLabel>
                    <StyledInput
                      type="text"
                      value={customerName}
                      onChange={(e) => setCustomerName(e.target.value)}
                      placeholder="Auto-filled from receipt, or enter manually"
                    />
                    {customerName && (
                      <p className="text-[11px] text-gray-400 mt-1.5 font-mono">
                        {customerName.trim().replace(/\s+/g, "_")}_
                        {policyForFile || "POLICY#"}_
                        {nonOwner ? `${policyType}_NonOwner` : policyType}
                        {noReceipt
                          ? "_NoReceipt"
                          : receiptType === "cash"
                            ? "_Cash"
                            : ""}
                        {paidInFull ? "_PIF" : ""}_{datePreview}_HH-MM.pdf
                      </p>
                    )}
                  </div>

                  <div>
                    <FieldLabel>
                      Policy type
                      {fromPkg(
                        !!detected.policyType &&
                          policyType === detected.policyType &&
                          !touched.current.has("policyType"),
                      )}
                    </FieldLabel>
                    <div className="flex flex-wrap gap-2">
                      {POLICY_TYPES.map((pt) => {
                        const configured =
                          (DOCUMENT_SETS[pt.value] ?? []).length > 0;
                        const selected = policyType === pt.value;
                        return (
                          <button
                            key={pt.value}
                            onClick={() => {
                              touch("policyType");
                              setPolicyType(pt.value);
                            }}
                            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold border transition ${selected ? "bg-blue-600 border-blue-600 text-white" : configured ? "bg-white border-gray-200 text-gray-600 hover:border-blue-300" : "bg-gray-50 border-dashed border-gray-200 text-gray-400"}`}
                          >
                            <span>{pt.emoji}</span>
                            {pt.label ?? pt.value}
                            {!configured && (
                              <span className="text-[10px] opacity-50">
                                (soon)
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <FieldLabel>
                      Subtype
                      {fromPkg(
                        !!detected.nonOwner &&
                          nonOwner &&
                          !touched.current.has("nonOwner"),
                      )}
                    </FieldLabel>
                    <div className="flex gap-2">
                      {[
                        { v: false, label: "Regular" },
                        { v: true, label: "Non-Owner" },
                      ].map(({ v, label }) => (
                        <button
                          key={String(v)}
                          onClick={() => {
                            touch("nonOwner");
                            setNonOwner(v);
                          }}
                          className={`flex-1 py-2 rounded-xl text-sm font-semibold border transition ${nonOwner === v ? (v ? "bg-violet-600 border-violet-600 text-white" : "bg-blue-600 border-blue-600 text-white") : "bg-white border-gray-200 text-gray-500 hover:border-gray-300"}`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="md:col-span-2">
                    <FieldLabel required>
                      Payment method on file
                      {fromPkg(
                        !!detected.payMethod &&
                          paymentMethod === detected.payMethod &&
                          !touched.current.has("paymentMethod"),
                      )}
                    </FieldLabel>
                    <div className="grid grid-cols-3 gap-2">
                      {[
                        {
                          v: "cc" as PaymentMethod,
                          icon: <CreditCard className="w-4 h-4" />,
                          label: "Credit Card",
                          sub: "Recurring CC Form",
                        },
                        {
                          v: "eft" as PaymentMethod,
                          icon: <Landmark className="w-4 h-4" />,
                          label: "Bank (EFT)",
                          sub: "EFT Form General",
                        },
                        {
                          v: "none" as PaymentMethod,
                          icon: <Ban className="w-4 h-4" />,
                          label: "None",
                          sub: "No payment form",
                        },
                      ].map(({ v, icon, label, sub }) => (
                        <button
                          key={v}
                          onClick={() => {
                            touch("paymentMethod");
                            setPaymentMethod(v);
                          }}
                          className={`flex items-center gap-3 px-4 py-3 rounded-xl border text-left transition ${paymentMethod === v ? "border-blue-500 bg-blue-50 text-blue-700" : "border-gray-200 bg-white text-gray-500 hover:border-gray-300"}`}
                        >
                          <span
                            className={
                              paymentMethod === v
                                ? "text-blue-600"
                                : "text-gray-400"
                            }
                          >
                            {icon}
                          </span>
                          <div>
                            <p className="text-sm font-semibold leading-none">
                              {label}
                            </p>
                            <p className="text-[11px] mt-0.5 opacity-70">
                              {sub}
                            </p>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* PIP / UM — ticked on our Texas forms */}
                  <div className="md:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-5">
                    <div>
                      <FieldLabel>
                        PIP ($2,500)
                        {fromPkg(
                          !!detected.pip &&
                            pipChoice === detected.pip &&
                            !touched.current.has("pip"),
                        )}
                      </FieldLabel>
                      <div className="flex gap-2">
                        {(
                          [
                            ["accept", "Accepted"],
                            ["reject", "Rejected"],
                          ] as const
                        ).map(([v, label]) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => {
                              touch("pip");
                              setPipChoice((c) => (c === v ? "" : v));
                            }}
                            className={`flex-1 py-2 rounded-xl text-sm font-semibold border transition ${pipChoice === v ? (v === "accept" ? "bg-emerald-600 border-emerald-600 text-white" : "bg-rose-600 border-rose-600 text-white") : "bg-white border-gray-200 text-gray-500 hover:border-gray-300"}`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <FieldLabel>
                        Uninsured / Underinsured
                        {fromPkg(
                          !!detected.um &&
                            umChoice === detected.um &&
                            !touched.current.has("um"),
                        )}
                      </FieldLabel>
                      <div className="grid grid-cols-4 gap-1.5">
                        {(
                          [
                            ["full", "Accepted", "BI + PD"],
                            ["bi", "BI only", "reject PD"],
                            ["pd", "PD only", "reject BI"],
                            ["reject", "Rejected", "all"],
                          ] as const
                        ).map(([v, label, sub]) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => {
                              touch("um");
                              setUmChoice((c) => (c === v ? "" : v));
                            }}
                            className={`py-1.5 rounded-xl border text-center transition ${umChoice === v ? (v === "reject" ? "bg-rose-600 border-rose-600 text-white" : "bg-emerald-600 border-emerald-600 text-white") : "bg-white border-gray-200 text-gray-500 hover:border-gray-300"}`}
                          >
                            <p className="text-xs font-semibold leading-tight">
                              {label}
                            </p>
                            <p className="text-[10px] opacity-70 leading-tight">
                              {sub}
                            </p>
                          </button>
                        ))}
                      </div>
                    </div>
                    <p className="md:col-span-2 text-[11px] text-gray-400 -mt-2">
                      The choice is ticked on the Texas PIP and UM/UIM forms.
                      Leave it blank and the customer ticks it when signing.
                    </p>
                  </div>
                </div>
              </SectionCard>

              {/* Documents */}
              <SectionCard>
                <SectionTitle>Documents</SectionTitle>
                <div className="space-y-4">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <FieldLabel required>
                        Company application / policy package
                      </FieldLabel>
                      <span className="text-[11px] text-gray-400 bg-gray-100 px-2 py-0.5 rounded-md font-medium">
                        Starts at #2 in merge order
                      </span>
                    </div>

                    {packageDocs.length > 0 ? (
                      <div className="space-y-2">
                        <p className="text-[11px] text-gray-400">
                          Merged top to bottom. Drag a file or use the arrows to
                          change the order.
                        </p>
                        {packageDocs.map((doc, i) => (
                          <div
                            key={doc.id}
                            draggable
                            onDragStart={() => setDragIndex(i)}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => {
                              e.preventDefault();
                              if (dragIndex !== null) moveDoc(dragIndex, i);
                              setDragIndex(null);
                            }}
                            onDragEnd={() => setDragIndex(null)}
                            className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border cursor-grab active:cursor-grabbing transition ${
                              i === 0
                                ? "bg-emerald-50 border-emerald-200"
                                : "bg-amber-50 border-amber-200"
                            } ${dragIndex === i ? "opacity-40" : ""}`}
                          >
                            <span
                              className={`w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center flex-shrink-0 ${
                                i === 0
                                  ? "bg-emerald-100 text-emerald-700"
                                  : "bg-amber-100 text-amber-700"
                              }`}
                            >
                              {i + 1}
                            </span>
                            <div className="flex-1 min-w-0">
                              <input
                                type="text"
                                value={doc.label}
                                onChange={(e) =>
                                  handleUpdateExtraLabel(doc.id, e.target.value)
                                }
                                placeholder="Label (optional)"
                                className="w-full text-sm bg-transparent border-none outline-none text-gray-700 font-medium placeholder-gray-400"
                              />
                              <p
                                className={`text-xs truncate ${i === 0 ? "text-emerald-600" : "text-amber-600"}`}
                              >
                                {i === 0 ? "Company app · " : ""}
                                {doc.file.name} ·{" "}
                                {(doc.file.size / 1024).toFixed(0)} KB
                                {doc.scanning
                                  ? " · reading…"
                                  : doc.scan?.fromScan
                                    ? " · scanned"
                                    : ""}
                              </p>
                            </div>
                            <div className="flex flex-col">
                              <button
                                type="button"
                                onClick={() => moveDoc(i, i - 1)}
                                disabled={i === 0}
                                className="text-gray-400 hover:text-gray-700 disabled:opacity-20 leading-none text-xs px-1"
                                title="Move up"
                              >
                                ▲
                              </button>
                              <button
                                type="button"
                                onClick={() => moveDoc(i, i + 1)}
                                disabled={i === packageDocs.length - 1}
                                className="text-gray-400 hover:text-gray-700 disabled:opacity-20 leading-none text-xs px-1"
                                title="Move down"
                              >
                                ▼
                              </button>
                            </div>
                            <button
                              onClick={() => handleRemoveExtraDoc(doc.id)}
                              className="text-gray-400 hover:text-rose-500 transition"
                              title="Remove"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>
                        ))}
                        <UploadBox
                          onClick={() => companyAppRef.current?.click()}
                          onDrop={(files) => handleCompanyAppFiles(files)}
                        >
                          <p className="text-sm font-medium text-blue-600 flex items-center gap-2">
                            <PlusCircle className="w-4 h-4" />
                            Add more PDFs to package
                          </p>
                        </UploadBox>
                      </div>
                    ) : (
                      <UploadBox
                        onClick={() => companyAppRef.current?.click()}
                        onDrop={(files) => handleCompanyAppFiles(files)}
                      >
                        <div className="w-10 h-10 rounded-2xl bg-gray-100 flex items-center justify-center group-hover:bg-blue-100 transition">
                          <Upload className="w-5 h-5 text-gray-400 group-hover:text-blue-500 transition" />
                        </div>
                        <div>
                          <p className="text-sm font-medium text-gray-500">
                            Upload PDF(s)
                          </p>
                          <p className="text-xs text-gray-400">
                            Drag & drop or click — multiple files supported
                          </p>
                        </div>
                      </UploadBox>
                    )}
                    <input
                      ref={companyAppRef}
                      type="file"
                      accept="application/pdf"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0)
                          handleCompanyAppFiles(e.target.files);
                      }}
                    />
                  </div>

                  {/* What was read from the package */}
                  {packageDocs.length > 0 && (
                    <div className="rounded-xl border border-gray-100 bg-gray-50 p-4">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">
                        <Sparkles className="w-3.5 h-3.5 text-blue-500" />
                        From policy package
                        {appScanning && (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500 ml-1" />
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-x-6 gap-y-1.5">
                        {(
                          [
                            ["Effective", appInfo.effectiveDate],
                            ["Expiration", appInfo.expirationDate],
                            [
                              "Driver",
                              appInfo.principalDriver
                                ? `${appInfo.principalDriver}${appInfo.driverSource && appInfo.driverSource !== "Principal driver" ? ` (${appInfo.driverSource.toLowerCase()})` : ""}`
                                : null,
                            ],
                          ] as const
                        ).map(([label, value]) => (
                          <div key={label} className="flex items-center gap-2">
                            <span className="text-[11px] text-gray-400 min-w-[58px]">
                              {label}
                            </span>
                            <span className="text-xs font-medium text-gray-700 flex-1 truncate">
                              {value ? (
                                label === "Driver" ? (
                                  value
                                ) : (
                                  new Date(
                                    value + "T00:00:00",
                                  ).toLocaleDateString("en-US")
                                )
                              ) : appScanning ? (
                                <em className="text-gray-400 font-normal">
                                  reading…
                                </em>
                              ) : (
                                <em className="text-amber-500 font-normal">
                                  not found
                                </em>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                      {appInfo.expirationNote && (
                        <p className="text-[11px] text-gray-400 mt-2">
                          Expiration {appInfo.expirationNote}
                        </p>
                      )}
                      {(detected.carrier || detected.policyNumber) && (
                        <p className="text-[11px] text-gray-500 mt-2">
                          {detected.carrier}
                          {detected.carrier && detected.policyNumber
                            ? " · "
                            : ""}
                          {detected.policyNumber
                            ? `Policy ${detected.policyNumber}`
                            : ""}
                        </p>
                      )}
                      {policyMismatch && (
                        <div className="mt-3 p-3 bg-rose-50 border border-rose-200 rounded-xl">
                          <p className="text-xs font-semibold text-rose-800">
                            Different policy numbers — wrong receipt or wrong
                            package?
                          </p>
                          <p className="text-[11px] text-rose-600 mt-0.5">
                            Receipt:{" "}
                            {noReceipt
                              ? manualPolicy
                              : receiptInfo?.policyNumber}
                            {receiptInfo?.companyName
                              ? ` (${receiptInfo.companyName})`
                              : ""}{" "}
                            · Package: {detected.policyNumber}
                            {detected.carrier ? ` (${detected.carrier})` : ""}
                          </p>
                          <label className="flex items-center gap-2 mt-2 text-[11px] text-rose-700 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={mismatchOk}
                              onChange={(e) => setMismatchOk(e.target.checked)}
                            />
                            They&apos;re for the same customer — merge anyway
                          </label>
                        </div>
                      )}
                      {!appScanning && appScanned && !appTextDoc && (
                        <p className="text-[11px] text-amber-600 mt-2">
                          Nothing could be read from these PDFs, even as a scan
                          — enter the details by hand.
                        </p>
                      )}
                      {packageDocs.some(
                        (d) => d.scan?.fromScan && d.scan.text.trim(),
                      ) && (
                        <p className="text-[11px] text-amber-600 mt-2">
                          Some of this was read from a scanned page —
                          double-check it.
                        </p>
                      )}
                      {appTextDoc && (
                        <>
                          <button
                            type="button"
                            onClick={() => setShowAppText((v) => !v)}
                            className="text-[11px] text-blue-500 hover:text-blue-700 mt-2"
                          >
                            {showAppText ? "Hide" : "See"} the text read from{" "}
                            {appTextDoc.file.name}
                          </button>
                          {showAppText && (
                            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-[10px] leading-snug bg-white border border-gray-200 rounded-lg p-2 text-gray-600">
                              {appTextDoc.scan!.text.slice(0, 6000)}
                            </pre>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </SectionCard>

              {/* Receipt & Payment */}
              <SectionCard>
                <div className="flex items-center justify-between mb-4">
                  <SectionTitle>Receipt & Payment</SectionTitle>
                  <button
                    onClick={() => {
                      setNoReceipt((v) => !v);
                      if (!noReceipt) {
                        handleOfficeReceiptChange(null);
                        setCcReceipts([]);
                        setPaidInFull(false);
                        if (officeReceiptRef.current)
                          officeReceiptRef.current.value = "";
                        if (ccReceiptRef.current)
                          ccReceiptRef.current.value = "";
                      }
                    }}
                    className={`text-xs px-3 py-1.5 rounded-lg font-semibold border transition ${noReceipt ? "bg-gray-800 text-white border-gray-800" : "bg-white text-gray-500 border-gray-200 hover:border-gray-300"}`}
                  >
                    {noReceipt ? "✓ No Receipt" : "No Receipt"}
                  </button>
                </div>

                {noReceipt ? (
                  <div className="space-y-4">
                    <div className="flex items-center gap-3 px-4 py-4 bg-gray-50 border border-gray-200 rounded-xl">
                      <Ban className="w-5 h-5 text-gray-400" />
                      <div>
                        <p className="text-sm font-semibold text-gray-600">
                          Receipt skipped
                        </p>
                        <p className="text-xs text-gray-400 mt-0.5">
                          No office or CC receipt will be included.
                        </p>
                      </div>
                    </div>
                    <div>
                      <FieldLabel required>Policy number</FieldLabel>
                      <StyledInput
                        type="text"
                        value={manualPolicy}
                        onChange={(e) => setManualPolicy(e.target.value)}
                        placeholder="e.g. TXA2612M000161"
                        className="font-mono uppercase"
                      />
                      <p className="text-[11px] text-gray-400 mt-1.5">
                        Goes in the file name so the customer&apos;s ID card
                        stays hidden until they sign in SignWell.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-5">
                    {/* Office receipt upload */}
                    <div>
                      <FieldLabel required>Office receipt</FieldLabel>
                      {officeReceipt ? (
                        <div className="space-y-2">
                          <UploadedFile
                            name={officeReceipt.name}
                            size={officeReceipt.size}
                            onRemove={() => {
                              handleOfficeReceiptChange(null);
                              if (officeReceiptRef.current)
                                officeReceiptRef.current.value = "";
                            }}
                          />

                          {/* Extracted receipt info */}
                          {extractingReceipt ? (
                            <div className="flex items-center gap-2 px-4 py-3 bg-blue-50 border border-blue-100 rounded-xl text-sm text-blue-600">
                              <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" />
                              Reading receipt…
                            </div>
                          ) : receiptInfo?.notAReceipt ? (
                            <div className="flex items-start gap-3 p-4 bg-rose-50 border border-rose-200 rounded-xl">
                              <AlertCircle className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
                              <div>
                                <p className="text-sm font-semibold text-rose-800">
                                  Office Copy required
                                </p>
                                <p className="text-xs text-rose-600 mt-1 leading-relaxed">
                                  Only the <strong>Office Copy</strong> of the
                                  receipt is accepted — not the Customer Copy or
                                  any other document.
                                </p>
                                <button
                                  onClick={() => {
                                    handleOfficeReceiptChange(null);
                                    if (officeReceiptRef.current)
                                      officeReceiptRef.current.value = "";
                                    setTimeout(
                                      () => officeReceiptRef.current?.click(),
                                      50,
                                    );
                                  }}
                                  className="mt-2 text-xs font-semibold text-rose-700 underline underline-offset-2 hover:text-rose-900 transition"
                                >
                                  Upload the correct receipt →
                                </button>
                              </div>
                            </div>
                          ) : receiptInfo ? (
                            <div className="rounded-xl border border-gray-100 bg-gray-50 p-4">
                              <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">
                                <Sparkles className="w-3.5 h-3.5 text-blue-500" />
                                From receipt
                              </div>

                              {/* TBD warning */}
                              {isPolicyTbd && (
                                <div className="flex items-start gap-3 p-3 mb-3 bg-rose-50 border border-rose-200 rounded-xl">
                                  <AlertCircle className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
                                  <div>
                                    <p className="text-sm font-semibold text-rose-800">
                                      Policy number is TBD — cannot merge
                                    </p>
                                    <p className="text-xs text-rose-600 mt-0.5">
                                      The receipt shows policy # as TBD. Wait
                                      for the carrier to assign a policy number
                                      before merging.
                                    </p>
                                  </div>
                                </div>
                              )}

                              <div className="grid grid-cols-2 gap-x-6 gap-y-1.5">
                                {(
                                  [
                                    [
                                      "Customer",
                                      receiptInfo.customerName,
                                      false,
                                    ],
                                    [
                                      "Policy #",
                                      receiptInfo.policyNumber,
                                      isPolicyTbd,
                                    ],
                                    ["Company", receiptInfo.companyName, false],
                                    [
                                      "Amount",
                                      receiptInfo.paidAmount
                                        ? `$${receiptInfo.paidAmount}`
                                        : null,
                                      false,
                                    ],
                                  ] as const
                                ).map(([label, value, isError]) => (
                                  <div
                                    key={label}
                                    className="flex items-center gap-2"
                                  >
                                    <span className="text-[11px] text-gray-400 min-w-[58px]">
                                      {label}
                                    </span>
                                    <span
                                      className={`text-xs font-medium flex-1 truncate ${isError ? "text-rose-600" : "text-gray-700"}`}
                                    >
                                      {value || (
                                        <em className="text-amber-500 font-normal">
                                          not found
                                        </em>
                                      )}
                                    </span>
                                  </div>
                                ))}
                              </div>

                              {extractionNote && (
                                <p className="text-[11px] text-emerald-600 mt-2 flex items-center gap-1">
                                  <Sparkles className="w-3 h-3" />
                                  {extractionNote}
                                </p>
                              )}
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <UploadBox
                          onClick={() => officeReceiptRef.current?.click()}
                          onDrop={(files) => {
                            const f = Array.from(files).find(
                              (f) =>
                                f.type === "application/pdf" ||
                                f.name.toLowerCase().endsWith(".pdf"),
                            );
                            if (f) handleOfficeReceiptChange(f);
                          }}
                        >
                          <div className="w-8 h-8 rounded-xl bg-gray-100 flex items-center justify-center group-hover:bg-blue-100 transition">
                            <Upload className="w-4 h-4 text-gray-400 group-hover:text-blue-500 transition" />
                          </div>
                          <p className="text-sm text-gray-400">
                            Upload office receipt PDF
                          </p>
                          <p className="text-xs text-gray-300">
                            Policy #, company, customer name & amount
                            auto-filled
                          </p>
                        </UploadBox>
                      )}
                      <input
                        ref={officeReceiptRef}
                        type="file"
                        accept="application/pdf"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleOfficeReceiptChange(f);
                        }}
                      />
                    </div>

                    {/* Payment details */}
                    <div
                      className={`rounded-2xl border overflow-hidden transition ${officeReceipt ? "border-gray-200" : "border-gray-100 opacity-50"}`}
                    >
                      <div className="grid grid-cols-[1fr_auto_1fr]">
                        <div className="p-5 space-y-4">
                          <p className="text-[11px] font-semibold uppercase tracking-widest text-gray-400">
                            Payment details
                          </p>
                          <div>
                            <FieldLabel required>Paid amount</FieldLabel>
                            <div className="relative">
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
                                $
                              </span>
                              <StyledInput
                                type="text"
                                inputMode="decimal"
                                value={paidAmount}
                                onChange={(e) =>
                                  setPaidAmount(
                                    e.target.value.replace(/[^\d.,]/g, ""),
                                  )
                                }
                                disabled={!officeReceipt}
                                placeholder="0.00"
                                className="pl-7"
                              />
                            </div>
                          </div>
                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <FieldLabel required>
                                Next due date
                                {fromPkg(
                                  !!detected.nextDue &&
                                    nextDueDate === detected.nextDue.date &&
                                    !touched.current.has("schedule"),
                                )}
                              </FieldLabel>
                              <StyledInput
                                type="date"
                                value={nextDueDate}
                                onChange={(e) => {
                                  touch("schedule");
                                  setNextDueDate(e.target.value);
                                }}
                                disabled={!officeReceipt || paidInFull}
                              />
                            </div>
                            <div>
                              <FieldLabel required>Monthly payment</FieldLabel>
                              <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
                                  $
                                </span>
                                <StyledInput
                                  type="text"
                                  inputMode="decimal"
                                  value={monthlyAmount}
                                  onChange={(e) => {
                                    touch("schedule");
                                    setMonthlyAmount(
                                      e.target.value.replace(/[^\d.,]/g, ""),
                                    );
                                  }}
                                  disabled={!officeReceipt || paidInFull}
                                  placeholder="0.00"
                                  className="pl-7"
                                />
                              </div>
                            </div>
                          </div>

                          {/* A different price from a later payment on */}
                          {!paidInFull &&
                            (hasLaterPayment ? (
                              <div className="rounded-xl border border-blue-100 bg-blue-50/50 p-3 space-y-2">
                                <div className="flex items-center justify-between">
                                  <p className="text-[11px] font-semibold text-blue-700">
                                    Then a different monthly payment
                                  </p>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      touch("schedule");
                                      setHasLaterPayment(false);
                                      setLaterDueDate("");
                                      setLaterAmount("");
                                    }}
                                    className="text-blue-400 hover:text-rose-500 transition"
                                    title="Remove"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                                <div className="grid grid-cols-2 gap-3">
                                  <div>
                                    <FieldLabel required>Starting</FieldLabel>
                                    <StyledInput
                                      type="date"
                                      value={laterDueDate}
                                      min={nextDueDate || undefined}
                                      onChange={(e) =>
                                        setLaterDueDate(e.target.value)
                                      }
                                      disabled={!officeReceipt}
                                    />
                                  </div>
                                  <div>
                                    <FieldLabel required>
                                      New monthly
                                    </FieldLabel>
                                    <div className="relative">
                                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
                                        $
                                      </span>
                                      <StyledInput
                                        type="text"
                                        inputMode="decimal"
                                        value={laterAmount}
                                        onChange={(e) =>
                                          setLaterAmount(
                                            e.target.value.replace(
                                              /[^\d.,]/g,
                                              "",
                                            ),
                                          )
                                        }
                                        disabled={!officeReceipt}
                                        placeholder="0.00"
                                        className="pl-7"
                                      />
                                    </div>
                                  </div>
                                </div>
                                {laterDueDate &&
                                  nextDueDate &&
                                  laterDueDate <= nextDueDate && (
                                    <p className="text-[11px] text-rose-600">
                                      Must start after the next due date
                                    </p>
                                  )}
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setHasLaterPayment(true)}
                                disabled={!officeReceipt}
                                className="flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-800 disabled:opacity-40 disabled:cursor-not-allowed"
                              >
                                <PlusCircle className="w-3.5 h-3.5" />
                                Price changes after this payment
                              </button>
                            ))}
                        </div>

                        <div className="flex flex-col items-center py-5">
                          <div className="w-px flex-1 bg-gray-100" />
                          <span className="text-[11px] font-semibold text-gray-300 tracking-widest py-3">
                            OR
                          </span>
                          <div className="w-px flex-1 bg-gray-100" />
                        </div>

                        {/* PIF panel — outer div, NOT a button, so date input never bubbles */}
                        <div
                          className={`flex flex-col justify-start transition ${paidInFull ? "bg-emerald-50" : ""} ${!officeReceipt ? "opacity-40 pointer-events-none" : ""}`}
                        >
                          {/* Clickable toggle row only */}
                          <button
                            type="button"
                            onClick={() => {
                              const next = !paidInFull;
                              setPaidInFull(next);
                              if (!next) {
                                setMonthlyAmount("");
                                setNextDueDate("");
                                setExpirationDate(appExpiration || "");
                              } else {
                                setMonthlyAmount("0.00");
                                setHasLaterPayment(false);
                                if (expirationDate) {
                                  const computed =
                                    computePifDueDate(expirationDate);
                                  if (computed) setNextDueDate(computed);
                                }
                              }
                            }}
                            disabled={!officeReceipt}
                            className={`p-5 pb-3 text-left w-full flex items-start gap-3 disabled:cursor-not-allowed ${paidInFull ? "" : "hover:bg-gray-50"}`}
                          >
                            <div
                              className={`w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 mt-0.5 transition ${paidInFull ? "border-emerald-500 bg-emerald-500" : "border-gray-300"}`}
                            >
                              {paidInFull && (
                                <svg
                                  className="w-2.5 h-2.5"
                                  viewBox="0 0 10 8"
                                  fill="none"
                                >
                                  <path
                                    d="M1 4l3 3 5-6"
                                    stroke="white"
                                    strokeWidth="1.8"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                              )}
                            </div>
                            <div>
                              <p
                                className={`text-sm font-semibold ${paidInFull ? "text-emerald-800" : "text-gray-700"}`}
                              >
                                Paid in full
                              </p>
                              <p
                                className={`text-xs mt-1 leading-relaxed ${paidInFull ? "text-emerald-600" : "text-gray-400"}`}
                              >
                                {paidInFull
                                  ? "Monthly → $0.00. Enter expiration date below."
                                  : "Toggle if customer paid the full premium upfront."}
                              </p>
                            </div>
                          </button>

                          {/* Expiration date — outside the toggle button, no bubbling possible */}
                          {paidInFull && (
                            <div className="px-5 pb-5">
                              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 mb-3 bg-emerald-100 text-emerald-700 rounded-lg text-[11px] font-semibold">
                                <Calendar className="w-3 h-3" />
                                PIF active
                              </div>
                              <p className="text-[11px] text-emerald-700 font-semibold mb-1">
                                Policy expiration date
                              </p>
                              <input
                                type="date"
                                value={expirationDate}
                                onChange={(e) =>
                                  setExpirationDate(e.target.value)
                                }
                                className="w-full px-3 py-2 text-sm bg-white border border-emerald-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:border-emerald-400 transition"
                              />
                              {appExpiration &&
                              expirationDate === appExpiration ? (
                                <p className="text-[11px] text-emerald-600 mt-1 flex items-center gap-1">
                                  <Sparkles className="w-3 h-3" />
                                  From the policy package
                                  {appInfo.expirationNote
                                    ? ` (${appInfo.expirationNote})`
                                    : ""}
                                </p>
                              ) : appScanned &&
                                !appExpiration &&
                                !appScanning ? (
                                <p className="text-[11px] text-amber-600 mt-1">
                                  Not found in the policy package — enter it
                                </p>
                              ) : null}
                              {nextDueDate && (
                                <p className="text-[11px] text-emerald-600 mt-1">
                                  Due date set to{" "}
                                  {new Date(
                                    nextDueDate + "T00:00:00",
                                  ).toLocaleDateString("en-US", {
                                    month: "numeric",
                                    day: "numeric",
                                    year: "numeric",
                                  })}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* CC receipt type */}
                    <div>
                      <FieldLabel>Sale receipt type</FieldLabel>
                      <div className="flex gap-2 mb-4">
                        {[
                          {
                            v: "card" as ReceiptType,
                            icon: <CreditCard className="w-4 h-4" />,
                            label: "Card / Square",
                          },
                          {
                            v: "cash" as ReceiptType,
                            icon: <DollarSign className="w-4 h-4" />,
                            label: "Cash / In-Office",
                          },
                        ].map(({ v, icon, label }) => (
                          <button
                            key={v}
                            onClick={() => {
                              setReceiptType(v);
                              if (v === "cash") {
                                setCcReceipts([]);
                                if (ccReceiptRef.current)
                                  ccReceiptRef.current.value = "";
                              }
                            }}
                            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold border transition ${receiptType === v ? (v === "card" ? "bg-blue-600 border-blue-600 text-white" : "bg-emerald-600 border-emerald-600 text-white") : "bg-white border-gray-200 text-gray-500 hover:border-gray-300"}`}
                          >
                            {icon}
                            {label}
                          </button>
                        ))}
                      </div>

                      {receiptType === "card" ? (
                        <div className="space-y-2">
                          {ccReceipts.map((f, i) => (
                            <div
                              key={i}
                              className="flex items-center gap-3 px-4 py-3 bg-emerald-50 border border-emerald-200 rounded-xl"
                            >
                              <CreditCard className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                              <div className="flex-1 min-w-0">
                                <p className="text-sm font-medium text-emerald-800 truncate">
                                  {f.name}
                                </p>
                                <p className="text-xs text-emerald-500">
                                  {(f.size / 1024).toFixed(0)} KB
                                  {ccReceipts.length > 1
                                    ? ` · Card ${i + 1}`
                                    : ""}
                                </p>
                              </div>
                              <button
                                onClick={() =>
                                  setCcReceipts((prev) =>
                                    prev.filter((_, idx) => idx !== i),
                                  )
                                }
                                className="text-emerald-400 hover:text-rose-500 transition"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            </div>
                          ))}
                          <UploadBox
                            onClick={() => ccReceiptRef.current?.click()}
                            onDrop={(files) => {
                              Array.from(files)
                                .filter(
                                  (f) =>
                                    f.type === "application/pdf" ||
                                    f.name.toLowerCase().endsWith(".pdf"),
                                )
                                .forEach((f) =>
                                  setCcReceipts((prev) => [...prev, f]),
                                );
                            }}
                          >
                            <div className="w-8 h-8 rounded-xl bg-gray-100 flex items-center justify-center group-hover:bg-blue-100 transition">
                              {ccReceipts.length > 0 ? (
                                <PlusCircle className="w-4 h-4 text-gray-400 group-hover:text-blue-500 transition" />
                              ) : (
                                <Upload className="w-4 h-4 text-gray-400 group-hover:text-blue-500 transition" />
                              )}
                            </div>
                            <div>
                              <p className="text-sm text-gray-400">
                                {ccReceipts.length > 0
                                  ? "Add another card receipt"
                                  : "Upload CC receipt"}
                              </p>
                              {ccReceipts.length === 0 && (
                                <p className="text-xs text-gray-300">
                                  One receipt per card if split payment
                                </p>
                              )}
                            </div>
                            {ccReceipts.length > 0 && (
                              <span className="text-xs font-semibold text-blue-600 bg-blue-100 px-2.5 py-1 rounded-full">
                                {ccReceipts.length} added
                              </span>
                            )}
                          </UploadBox>
                          <input
                            ref={ccReceiptRef}
                            type="file"
                            accept="application/pdf"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) {
                                setCcReceipts((prev) => [...prev, f]);
                                if (ccReceiptRef.current)
                                  ccReceiptRef.current.value = "";
                              }
                            }}
                          />
                        </div>
                      ) : (
                        <div className="flex items-center gap-3 px-4 py-3 bg-emerald-50 border border-emerald-200 rounded-xl">
                          <DollarSign className="w-5 h-5 text-emerald-600" />
                          <div>
                            <p className="text-sm font-semibold text-emerald-800">
                              Cash / In-office sale
                            </p>
                            <p className="text-xs text-emerald-600 mt-0.5">
                              No CC receipt needed — package ends after office
                              receipt
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </SectionCard>

              {/* Cancel the old policy? */}
              <SectionCard>
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <SectionTitle>Old policy</SectionTitle>
                    <p className="text-sm font-medium text-gray-800 -mt-2">
                      Cancel an old policy?{" "}
                      <span className="text-rose-400">*</span>
                    </p>
                    <p className="text-xs text-gray-400">
                      Switching carriers — adds our cancellation request, filled
                      in.
                    </p>
                    {cancelOld === "" && (
                      <p className="text-xs font-semibold text-orange-600 mt-0.5">
                        Pick Yes or No
                      </p>
                    )}
                  </div>
                  <div className="flex gap-1 p-1 bg-gray-100 rounded-lg flex-shrink-0">
                    {(["no", "yes"] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setCancelOld(v)}
                        className={`px-4 py-1.5 text-sm font-semibold rounded-md transition ${
                          cancelOld === v
                            ? "bg-white text-gray-900 shadow-sm"
                            : "text-gray-500 hover:text-gray-700"
                        }`}
                      >
                        {v === "yes" ? "Yes" : "No"}
                      </button>
                    ))}
                  </div>
                </div>

                {cancelOld === "yes" && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-5">
                    <div>
                      <FieldLabel required>Old policy number</FieldLabel>
                      <StyledInput
                        type="text"
                        value={cancelPolicy}
                        onChange={(e) => setCancelPolicy(e.target.value)}
                        placeholder="Policy # with the old carrier"
                        className="font-mono uppercase"
                      />
                    </div>
                    <div>
                      <FieldLabel required>
                        Cancel effective
                        {fromPkg(
                          !!appEffective && cancelEffective === appEffective,
                        )}
                      </FieldLabel>
                      <StyledInput
                        type="date"
                        value={cancelEffective}
                        onChange={(e) => setCancelEffective(e.target.value)}
                      />
                      <p className="text-[11px] text-gray-400 mt-1">
                        Usually the day the new policy starts.
                      </p>
                    </div>
                    <div className="md:col-span-2">
                      <FieldLabel>Refund address</FieldLabel>
                      <StyledInput
                        type="text"
                        value={cancelAddress}
                        onChange={(e) => setCancelAddress(e.target.value)}
                        placeholder="Leave blank to let the customer write it"
                      />
                    </div>
                    <div className="md:col-span-2">
                      <FieldLabel>Reason</FieldLabel>
                      <StyledInput
                        type="text"
                        value={cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                      />
                    </div>
                  </div>
                )}
              </SectionCard>

              {/* Validation hint */}
              {!canMerge && !merging && (
                <div className="flex items-center gap-2 text-xs text-gray-400 px-1">
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                  {canMergeBase && policyMismatch && !mismatchOk
                    ? "The receipt and the policy package are for different policy numbers — check the warning above"
                    : canMergeBase
                      ? cancelProblem
                      : isPolicyTbd
                        ? "Policy number is TBD — cannot merge until carrier assigns a policy number"
                        : isPolicyMissing
                          ? "Policy number could not be read from the receipt — check it's the Office Copy and not a scan"
                          : !customerName.trim()
                            ? "Enter customer name to get started"
                            : !companyApp
                              ? "Upload the company application to continue"
                              : !paymentMethod
                                ? "Select a payment method on file — Card, Bank (EFT), or None"
                                : noReceipt
                                  ? policyForFile.length < 5
                                    ? "Enter the policy number — it goes in the file name so SignWell can hold the ID card until signed"
                                    : "Ready to merge"
                                  : !officeReceipt
                                    ? "Upload the Office Copy of the receipt, or toggle No Receipt"
                                    : !receiptFieldsReady
                                      ? !laterPaymentReady && !paidInFull
                                        ? "Fill in the new monthly amount and the date it starts (after the next due date)"
                                        : "Fill in paid amount, next due date, and monthly payment"
                                      : "Upload a CC receipt or switch to Cash"}
                </div>
              )}
            </div>

            {/* Right column: Merge order */}
            <div className="xl:sticky xl:top-20 xl:self-start space-y-5">
              <SectionCard>
                <SectionTitle>Merge order preview</SectionTitle>
                <div className="space-y-1.5">
                  {displayDocs.map((item) => (
                    <div
                      key={`${item.num}-${item.label}`}
                      className="flex items-center gap-3 py-1.5"
                    >
                      <span className="w-6 h-6 rounded-lg bg-gray-100 text-gray-500 text-[11px] font-bold flex items-center justify-center flex-shrink-0">
                        {item.num}
                      </span>
                      <span className="text-xs text-gray-600 flex-1 leading-snug">
                        {item.label}
                      </span>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-md font-semibold flex-shrink-0 ${item.type === "static" ? "bg-emerald-100 text-emerald-700" : item.type === "extra" ? "bg-amber-100 text-amber-700" : "bg-blue-100 text-blue-700"}`}
                      >
                        {item.type === "static"
                          ? "Auto"
                          : item.type === "extra"
                            ? "Extra"
                            : "Upload"}
                      </span>
                    </div>
                  ))}
                </div>
              </SectionCard>

              {isPolicyMissing && !isPolicyTbd && (
                <div className="flex items-start gap-3 p-4 bg-amber-50 border border-amber-200 rounded-2xl">
                  <AlertCircle className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                  <p className="text-xs font-semibold text-amber-700">
                    Policy # couldn&apos;t be read from this receipt — merge
                    blocked
                  </p>
                </div>
              )}

              {/* TBD block in sidebar */}
              {isPolicyTbd && (
                <div className="flex items-start gap-3 p-4 bg-rose-50 border border-rose-200 rounded-2xl">
                  <AlertCircle className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
                  <p className="text-xs font-semibold text-rose-700">
                    Policy # is TBD — merge blocked until carrier assigns a
                    number
                  </p>
                </div>
              )}

              <button
                onClick={handleMerge}
                disabled={!canMerge || merging}
                className="w-full flex items-center justify-center gap-2 py-3 text-sm font-semibold text-white bg-gradient-to-r from-red-600 to-blue-700 rounded-2xl hover:opacity-90 transition disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {merging ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />{" "}
                    {mergeProgress !== null && mergeProgress < 100
                      ? `Merging… ${mergeProgress}%`
                      : "Finishing…"}
                  </>
                ) : (
                  <>
                    <Download className="w-4 h-4" /> Merge & Download PDF
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </AdminShell>
  );
}
