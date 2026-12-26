// app/[locale]/admin/accounting/page.tsx
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unused-vars */
"use client";

import React, { useState, useCallback, useEffect } from "react";
import AdminShell from "../_components/AdminShell";
import CodeGate from "../_components/CodeGate";
import AgencyFeeChart from "./_components/AgencyFeeChart";
import CashPayrollCard, {
  type CashPayrollEntry,
} from "./_components/CashPayrollCard";
import CarrierCommissionsCard, {
  commissionLines,
  countsAsCommission,
  useDepositNotes,
} from "./_components/CarrierCommissions";
import BookOfBusiness from "./_components/BookOfBusiness";
import BankLedger, { classify, ledgerEntries } from "./_components/BankLedger";
import {
  Upload,
  ChevronDown,
  ChevronRight,
  Edit,
  Check,
  X,
  RefreshCw,
  CheckCircle,
  AlertTriangle,
  Clock,
} from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────

type RawRow = Record<string, string>;

type ReceiptRow = {
  policyNo: string;
  policyType: string;
  company: string;
  method: string;
  premium: number;
  fees: number;
  total: number;
  txType?: string; // Matrix "Type": NEW, RWR, INS, END…
};

type Receipt = {
  _id?: string;
  receiptNo: string;
  custId: string;
  customer: string;
  dateTime: string;
  dateKey: string;
  referenceNo: string;
  isVoided: boolean;
  rows: ReceiptRow[];
  totalPremium: number;
  totalFees: number;
  totalAmount: number;
  methods: string[];
  notes?: string;
  csr?: string; // Matrix "CSR": who wrote the receipt
  office?: string; // Matrix "Office"
};

type DaySummary = {
  dateKey: string;
  dateLabel: string;
  receipts: Receipt[];
  grandTotal: number;
  totalPremium: number;
  totalFees: number;
  byMethod: Record<string, number>;
};

type SquareDayData = {
  count: number;
  grossAmount: number;
  refundAmount: number;
  payments: {
    id: string;
    amount: number;
    createdAt: string;
    authCode: string;
    referenceId: string;
    receiptNumber: string;
  }[];
};

type PayoutEntry = {
  id: string;
  type: string;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  paymentId: string | null;
  effectiveAt: string;
  feePercent: number;
};

type PayoutWithEntries = {
  id: string;
  arrivalDate: string;
  netAmount: number;
  grossAmount: number;
  totalFees: number;
  entries: PayoutEntry[];
};

type MatchedReceipt = {
  receiptNo: string;
  customer: string;
  dateKey: string;
  referenceNo: string;
  amount: number;
  squarePaymentId: string | null;
  matched: boolean;
  matchedBy: "reference" | "amount" | "manual" | null;
  note?: string;
  wrongAuth?: { typed: string; correct: string };
};

type UnmatchedSquarePayment = { id: string; amount: number; createdAt: string };

type ManualMatch = {
  _id: string;
  receiptNo: string;
  dateKey: string;
  customer: string;
  amount: number;
  squarePaymentIds: string[];
};

type IgnoredPayment = {
  _id: string; // Square payment id
  dateKey: string;
  amount: number;
  note: string;
};

type GlobalReconciliation = {
  ignoredTotal: number;
  totalCSVCC: number;
  totalSquareGross: number;
  totalRefunds: number;
  matched: MatchedReceipt[];
  unmatchedCSV: MatchedReceipt[];
  unmatchedSquare: UnmatchedSquarePayment[];
  isBalanced: boolean;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const FEE_TYPES = [
  "agency fee",
  "installment fee",
  "ren fees",
  "rwr fees",
  "endorsement fee",
  "othr",
  "fees",
];

function isFeeRow(row: RawRow) {
  return FEE_TYPES.some((f) =>
    (row["Policy Type"] || "").toLowerCase().includes(f),
  );
}
function parseAmount(v: string) {
  return parseFloat((v || "").replace(/[$,\s"]/g, "")) || 0;
}
function parseDateKey(str: string) {
  const m = str.match(/^(\d{2})-(\d{2})-(\d{2,4})/);
  if (!m) return "unknown";
  const year = m[3].length === 2 ? "20" + m[3] : m[3];
  return `${year}-${m[1]}-${m[2]}`;
}
function formatDateLabel(key: string) {
  if (key === "unknown") return "Unknown Date";
  return new Date(key + "T12:00:00").toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}
function toCST(utcStr: string) {
  return new Date(utcStr).toLocaleDateString("en-CA", {
    timeZone: "America/Chicago",
  });
}
function fmt(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(n);
}
function normalizeAuth(c: string) {
  return c.replace(/^0+/, "").toLowerCase();
}
// Several auth codes on one receipt: "123456/654321", "123456 654321", "123456-654321"…
const AUTH_SPLIT = /[\s\/,+;&|.\-]+/;
function normalizeMethod(m: string) {
  const l = (m || "").toLowerCase();
  if (l.includes("credit card")) return "Credit Card";
  if (l === "cash") return "Cash";
  if (l.includes("check")) return "Check";
  if (l.includes("forward")) return "Forward";
  if (l.includes("wire")) return "Wire";
  if (l.includes("zelle")) return "Zelle";
  if (l.includes("e-payment")) return "E-Payment";
  return m || "Unknown";
}

const METHOD_COLOR: Record<string, string> = {
  "Credit Card": "bg-blue-100 text-blue-800",
  Cash: "bg-green-100 text-green-800",
  Check: "bg-yellow-100 text-yellow-800",
  Forward: "bg-orange-100 text-orange-800",
  Wire: "bg-purple-100 text-purple-800",
  Zelle: "bg-indigo-100 text-indigo-800",
  "E-Payment": "bg-teal-100 text-teal-800",
};
const METHOD_SHORT: Record<string, string> = {
  "Credit Card": "CC",
  Cash: "Cash",
  Check: "Check",
  Forward: "Fwd",
  Wire: "Wire",
  Zelle: "Zelle",
  "E-Payment": "E-Pay",
};
const METHODS = [
  "Credit Card",
  "Cash",
  "Check",
  "Forward",
  "Wire",
  "Zelle",
  "E-Payment",
];

function splitLine(line: string): string[] {
  const out: string[] = [];
  let cur = "",
    inQ = false;
  for (const ch of line) {
    if (ch === '"') inQ = !inQ;
    else if (ch === "," && !inQ) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function parseCSV(text: string): RawRow[] {
  const lines = text.split("\n").filter((l) => l.trim());
  const headers = splitLine(lines[0]).map((h) => h.replace(/"/g, "").trim());
  return lines.slice(1).map((line) => {
    const vals = splitLine(line);
    const row: RawRow = {};
    headers.forEach(
      (h, i) => (row[h] = (vals[i] || "").replace(/"/g, "").trim()),
    );
    if (vals.length > headers.length) {
      row["_extra"] = vals
        .slice(headers.length)
        .map((v) => v.replace(/"/g, "").trim())
        .join(",");
    }
    return row;
  });
}

function processCSVToReceipts(rawRows: RawRow[]): Receipt[] {
  const map = new Map<string, RawRow[]>();
  rawRows.forEach((row) => {
    const key = `${row["Receipt"] || ""}_${row["Cust ID"] || ""}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(row);
  });
  const receipts: Receipt[] = [];
  map.forEach((rows, key) => {
    const [receiptNo] = key.split("_");
    const first = rows[0];
    const isVoided = rows.some((r) =>
      Object.values(r).some(
        (v) => (v || "").toString().trim().toUpperCase() === "VOIDED",
      ),
    );
    const parsed: ReceiptRow[] = rows
      .map((r) => ({
        policyNo: r["Policy #"] || "",
        policyType: r["Policy Type"] || "",
        company: r["Company"] || "",
        method: normalizeMethod(r["Method"] || ""),
        premium: parseAmount(r["Premium"]),
        fees: parseAmount(r["Fees"]),
        total: parseAmount(r["Total"]),
        isFeeRow: isFeeRow(r),
        txType: (r["Type"] || "").trim(),
      }))
      .filter((r) => r.premium > 0 || r.fees > 0);
    if (!parsed.length) return;
    const totalPremium = parsed.reduce((s, r) => s + r.premium, 0);
    const totalFees = parsed.reduce((s, r) => s + r.fees, 0);
    receipts.push({
      receiptNo,
      custId: first["Cust ID"] || "",
      customer: first["Customer"] || "",
      dateTime: first["Date/Time"] || "",
      dateKey: parseDateKey(first["Date/Time"] || ""),
      referenceNo:
        rows
          .map((r) => (r["Reference"] || "").trim())
          .find((r) => r.length > 0) || "",
      isVoided,
      rows: parsed,
      totalPremium,
      totalFees,
      totalAmount: totalPremium + totalFees,
      methods: [...new Set(parsed.map((r) => r.method))],
      csr: (
        rows.map((r) => (r["CSR"] || "").trim()).find(Boolean) || ""
      ).replace(/\s+/g, " "),
      office: rows.map((r) => (r["Office"] || "").trim()).find(Boolean) || "",
    });
  });
  return receipts;
}

function groupIntoDays(receipts: Receipt[]): DaySummary[] {
  const dayMap = new Map<string, Receipt[]>();
  receipts.forEach((r) => {
    if (!dayMap.has(r.dateKey)) dayMap.set(r.dateKey, []);
    dayMap.get(r.dateKey)!.push(r);
  });
  return [...dayMap.keys()]
    .sort((a, b) => (a === "unknown" ? 1 : a.localeCompare(b)))
    .map((dateKey) => {
      const recs = dayMap
        .get(dateKey)!
        .sort((a, b) => parseInt(a.receiptNo) - parseInt(b.receiptNo));
      // Voided receipts were entered by mistake: list them, count nothing
      const active = recs.filter((r) => !r.isVoided);
      const byMethod: Record<string, number> = {};
      active.forEach((r) =>
        r.rows.forEach((row) => {
          byMethod[row.method] = (byMethod[row.method] || 0) + row.total;
        }),
      );
      return {
        dateKey,
        dateLabel: formatDateLabel(dateKey),
        receipts: recs,
        grandTotal: active.reduce((s, r) => s + r.totalAmount, 0),
        totalPremium: active.reduce((s, r) => s + r.totalPremium, 0),
        totalFees: active.reduce((s, r) => s + r.totalFees, 0),
        byMethod,
      };
    });
}

function buildGlobalReconciliation(
  days: DaySummary[],
  squareByDate: Record<string, SquareDayData>,
  manualMatches: ManualMatch[] = [],
  ignored: IgnoredPayment[] = [],
): GlobalReconciliation {
  const allCSVReceipts = days.flatMap((d) =>
    d.receipts
      .filter(
        (r) =>
          r.methods.includes("Credit Card") &&
          !r.isVoided &&
          !r.isVoided &&
          r.totalAmount > 0 &&
          !r.isVoided,
      )
      .map((r) => ({
        receiptNo: r.receiptNo,
        customer: r.customer,
        dateKey: r.dateKey,
        referenceNo: r.referenceNo || "",
        amount: r.rows
          .filter((row) => row.method === "Credit Card")
          .reduce((s, row) => s + row.total, 0),
      }))
      .filter((r) => r.amount > 0),
  );

  const allSquarePayments = Object.values(squareByDate).flatMap(
    (d) => d.payments || [],
  );
  const totalCSVCC = allCSVReceipts.reduce((s, r) => s + r.amount, 0);
  const totalSquareGross = allSquarePayments.reduce((s, p) => s + p.amount, 0);
  const usedSquare = new Set<string>();
  const matched: MatchedReceipt[] = [];
  const unmatchedCSV: MatchedReceipt[] = [];

  // Staff-confirmed multi-card links win before any automatic matching
  const manuallyMatchedKeys = new Set<string>();
  manualMatches.forEach((mm) => {
    const csv = allCSVReceipts.find(
      (r) => r.receiptNo === mm.receiptNo && r.dateKey === mm.dateKey,
    );
    if (!csv) return;
    const pays = mm.squarePaymentIds
      .map((id) => allSquarePayments.find((sp) => sp.id === id))
      .filter(Boolean) as typeof allSquarePayments;
    if (!pays.length || pays.some((p) => usedSquare.has(p.id))) return;
    pays.forEach((p) => usedSquare.add(p.id));
    manuallyMatchedKeys.add(`${csv.receiptNo}_${csv.dateKey}`);
    const sum = pays.reduce((s, p) => s + p.amount, 0);
    matched.push({
      ...csv,
      squarePaymentId: pays.map((p) => p.id).join(", "),
      matched: true,
      matchedBy: "manual",
      note:
        Math.abs(sum - csv.amount) < 0.02
          ? `Linked ${pays.length} cards`
          : `Linked ${pays.length} cards — ${fmt(sum)} vs ${fmt(csv.amount)}`,
    });
  });

  const sorted = [...allCSVReceipts]
    .filter((r) => !manuallyMatchedKeys.has(`${r.receiptNo}_${r.dateKey}`))
    .sort(
      (a, b) =>
        (a.referenceNo.trim().length > 0 ? 0 : 1) -
        (b.referenceNo.trim().length > 0 ? 0 : 1),
    );
  const afterPass1A: typeof allCSVReceipts = [];
  // Some of the cards were found by auth code, the rest is still missing
  const partials: {
    csv: (typeof allCSVReceipts)[number];
    pays: typeof allSquarePayments;
  }[] = [];
  // Auth code found, but the amount disagrees: decided after all exact matches
  const refMismatch: { csv: (typeof allCSVReceipts)[number]; ids: string[] }[] =
    [];

  // Same amount, prefer the same CST day, then the closest day
  const pickByAmount = (csv: { amount: number; dateKey: string }) => {
    const pool = allSquarePayments.filter(
      (sp) => !usedSquare.has(sp.id) && Math.abs(sp.amount - csv.amount) < 0.02,
    );
    if (!pool.length) return undefined;
    const t = new Date(csv.dateKey + "T12:00:00").getTime();
    return pool.sort(
      (a, b) =>
        Math.abs(new Date(toCST(a.createdAt) + "T12:00:00").getTime() - t) -
        Math.abs(new Date(toCST(b.createdAt) + "T12:00:00").getTime() - t),
    )[0];
  };

  // Receipt's typed auth code(s) don't match the Square payment it belongs to
  const authCheck = (
    csv: { referenceNo: string },
    sp: { authCode: string },
  ) => {
    const codes = (csv.referenceNo || "")
      .split(AUTH_SPLIT)
      .map((c) => c.trim())
      .filter(Boolean);
    if (!codes.length || !sp.authCode) return undefined;
    if (codes.some((c) => normalizeAuth(c) === normalizeAuth(sp.authCode)))
      return undefined;
    return { typed: csv.referenceNo, correct: sp.authCode };
  };

  // Split card: unused Square payments within a day of the receipt that add
  // up exactly to the amount (same day tried first, up to `max` payments)
  const dayGap = (a: string, b: string) =>
    Math.round(
      Math.abs(
        new Date(a + "T12:00:00").getTime() -
          new Date(b + "T12:00:00").getTime(),
      ) / 86400000,
    );
  const findSplit = (
    dateKey: string,
    amount: number,
    min: number,
    max: number,
  ) => {
    const goal = Math.round(amount * 100);
    for (const gap of [0, 1]) {
      const pool = allSquarePayments
        .filter(
          (sp) =>
            !usedSquare.has(sp.id) &&
            dayGap(toCST(sp.createdAt), dateKey) <= gap &&
            sp.amount > 0 &&
            Math.round(sp.amount * 100) <= goal + 1,
        )
        .slice(0, 30);
      const picked: typeof allSquarePayments = [];
      let found: typeof allSquarePayments | null = null;
      const dfs = (i: number, sum: number) => {
        if (found) return;
        if (picked.length >= min && Math.abs(sum - goal) <= 1) {
          found = [...picked];
          return;
        }
        if (i >= pool.length || picked.length >= max || sum > goal + 1) return;
        picked.push(pool[i]);
        dfs(i + 1, sum + Math.round(pool[i].amount * 100));
        picked.pop();
        dfs(i + 1, sum);
      };
      dfs(0, 0);
      if (found) return found as typeof allSquarePayments;
    }
    return null;
  };

  sorted.forEach((csv) => {
    const refCodes = csv.referenceNo
      ? csv.referenceNo
          .split(/[\/,+;&]+/)
          .map((r) => r.trim())
          .filter(Boolean)
      : [];
    if (!refCodes.length) {
      afterPass1A.push(csv);
      return;
    }
    const tempUsed = new Set<string>();
    const foundMatches: typeof allSquarePayments = [];
    refCodes.forEach((code) => {
      const m = allSquarePayments.find(
        (sp) =>
          !usedSquare.has(sp.id) &&
          !tempUsed.has(sp.id) &&
          normalizeAuth(sp.authCode) === normalizeAuth(code),
      );
      if (m) {
        foundMatches.push(m);
        tempUsed.add(m.id);
      } else {
        const m2 = allSquarePayments.find(
          (sp) =>
            !usedSquare.has(sp.id) &&
            !tempUsed.has(sp.id) &&
            (normalizeAuth(sp.referenceId) === normalizeAuth(code) ||
              normalizeAuth(sp.receiptNumber) === normalizeAuth(code)),
        );
        if (m2) {
          foundMatches.push(m2);
          tempUsed.add(m2.id);
        }
      }
    });
    const found = foundMatches.reduce((s, m) => s + m.amount, 0);
    if (foundMatches.length > 0 && Math.abs(found - csv.amount) < 0.02) {
      foundMatches.forEach((m) => usedSquare.add(m.id));
      matched.push({
        ...csv,
        squarePaymentId: foundMatches.map((m) => m.id).join(", "),
        matched: true,
        matchedBy: "reference",
      });
    } else if (foundMatches.length > 0) {
      // Don't take it yet: the code may be another customer's (typo/copy)
      refMismatch.push({ csv, ids: foundMatches.map((m) => m.id) });
    } else afterPass1A.push(csv);
  });

  refMismatch.forEach(({ csv, ids }) => {
    const exact = pickByAmount(csv);
    if (exact) {
      usedSquare.add(exact.id);
      matched.push({
        ...csv,
        squarePaymentId: exact.id,
        matched: true,
        matchedBy: "amount",
        note: "Wrong auth # on the receipt",
        wrongAuth: authCheck(csv, exact),
      });
      return;
    }
    const pays = ids
      .map((id) => allSquarePayments.find((sp) => sp.id === id))
      .filter(
        (p): p is (typeof allSquarePayments)[number] =>
          !!p && !usedSquare.has(p.id),
      );
    if (!pays.length) {
      afterPass1A.push(csv);
      return;
    }
    pays.forEach((p) => usedSquare.add(p.id));
    const sum = pays.reduce((s, p) => s + p.amount, 0);
    if (sum < csv.amount - 0.01) {
      // Less than the receipt: probably more cards, look for them at the end
      partials.push({ csv, pays });
      return;
    }
    matched.push({
      ...csv,
      squarePaymentId: pays.map((p) => p.id).join(", "),
      matched: true,
      matchedBy: "reference",
      note: `Amount differs: Square ${fmt(sum)} vs Matrix ${fmt(csv.amount)}`,
    });
  });

  afterPass1A.forEach((csv) => {
    const m = csv.referenceNo ? pickByAmount(csv) : undefined;
    if (m) {
      usedSquare.add(m.id);
      matched.push({
        ...csv,
        squarePaymentId: m.id,
        matched: true,
        matchedBy: "amount",
        wrongAuth: authCheck(csv, m),
      });
    } else
      unmatchedCSV.push({
        ...csv,
        squarePaymentId: null,
        matched: false,
        matchedBy: null,
      });
  });

  // Second pass — cross-day auth first, then amount
  const afterAuth2: MatchedReceipt[] = [];
  unmatchedCSV.forEach((csv) => {
    const codes = csv.referenceNo
      ? csv.referenceNo
          .split(/[\/,+;&]+/)
          .map((r) => r.trim())
          .filter(Boolean)
      : [];
    const m =
      codes.length > 0
        ? allSquarePayments.find(
            (sp) =>
              !usedSquare.has(sp.id) &&
              codes.some(
                (c) => normalizeAuth(sp.authCode) === normalizeAuth(c),
              ),
          )
        : undefined;
    if (m) {
      usedSquare.add(m.id);
      matched.push({
        ...csv,
        squarePaymentId: m.id,
        matched: true,
        matchedBy: "reference",
        note: "Timezone shift",
      });
    } else afterAuth2.push(csv);
  });
  const stillUnmatched: MatchedReceipt[] = [];
  afterAuth2.forEach((csv) => {
    const m = allSquarePayments.find(
      (sp) => !usedSquare.has(sp.id) && Math.abs(sp.amount - csv.amount) < 0.02,
    );
    if (m) {
      usedSquare.add(m.id);
      matched.push({
        ...csv,
        squarePaymentId: m.id,
        matched: true,
        matchedBy: "amount",
        note: "Timezone shift",
        wrongAuth: authCheck(csv, m),
      });
    } else stillUnmatched.push(csv);
  });
  // Partly found by auth code: find the rest of the cards
  partials.forEach(({ csv, pays }) => {
    const sum = pays.reduce((s, p) => s + p.amount, 0);
    const rest = findSplit(csv.dateKey, csv.amount - sum, 1, 4);
    const all = rest ? [...pays, ...rest] : pays;
    (rest || []).forEach((p) => usedSquare.add(p.id));
    const total = all.reduce((s, p) => s + p.amount, 0);
    matched.push({
      ...csv,
      squarePaymentId: all.map((p) => p.id).join(", "),
      matched: true,
      matchedBy: "reference",
      note: rest
        ? `Split card: ${all.length} payments (only ${pays.length} auth # on the receipt)`
        : `Amount differs: Square ${fmt(total)} vs Matrix ${fmt(csv.amount)}`,
    });
  });

  // Nothing found at all: maybe paid with several cards
  unmatchedCSV.length = 0;
  stillUnmatched.forEach((r) => {
    const split = findSplit(r.dateKey, r.amount, 2, 4);
    if (!split) {
      unmatchedCSV.push(r);
      return;
    }
    split.forEach((p) => usedSquare.add(p.id));
    matched.push({
      ...r,
      squarePaymentId: split.map((p) => p.id).join(", "),
      matched: true,
      matchedBy: "amount",
      note: `Split card: ${split.length} payments add up exactly`,
    });
  });

  // Payments staff ignored (no Matrix receipt, with a note) aren't unmatched
  const ignoredIds = new Set(ignored.map((i) => i._id));
  const ignoredTotal = allSquarePayments
    .filter((sp) => !usedSquare.has(sp.id) && ignoredIds.has(sp.id))
    .reduce((s, sp) => s + sp.amount, 0);
  const unmatchedSquare = allSquarePayments
    .filter((sp) => !usedSquare.has(sp.id) && !ignoredIds.has(sp.id))
    .map((sp) => ({ id: sp.id, amount: sp.amount, createdAt: sp.createdAt }));
  const totalRefunds = Object.values(squareByDate).reduce(
    (s, d) => s + (d.refundAmount || 0),
    0,
  );

  return {
    ignoredTotal,
    totalCSVCC,
    totalSquareGross,
    totalRefunds,
    matched,
    unmatchedCSV,
    unmatchedSquare,
    isBalanced:
      Math.abs(totalCSVCC - (totalSquareGross - totalRefunds - ignoredTotal)) <
      0.5,
  };
}

// ─── Badge ────────────────────────────────────────────────────────────────────

// ─── Carrier check: did the company draft (or charge) the premium we collected? ──────────
// Bank name → the Matrix company it pays for. One draft can cover several receipts and days
// (Fri + Sat + Sun together); amounts are the full premium, to the cent.
type CarrierRule = {
  name: string;
  bank: RegExp;
  co: RegExp;
  byName?: boolean;
  byPolicy?: boolean;
  wait?: number;
  strict?: boolean; // only the bank pattern, never the name match (another account shares the name)
};
const CARRIER_RULES: CarrierRule[] = [
  { name: "Trexis", bank: /TREXIS INS/i, co: /trexis/i, byName: true },
  { name: "United", bank: /UAIS TX/i, co: /united auto/i },
  {
    name: "Connect",
    bank: /Connect MGA|Reliant Gener/i,
    co: /connect mga/i,
  },
  { name: "Apollo", bank: /Apollo Managing/i, co: /apollo/i },
  {
    name: "Excellent",
    bank: /EXC?E?LL?ENT INS/i,
    co: /excellent|ignition/i,
  },
  { name: "Artesia", bank: /Artesia Under/i, co: /artesia/i },
  { name: "Quantum", bank: /Quantum Allian/i, co: /quantum/i },
  { name: "Alinsco", bank: /ALINSCO/i, co: /alinsco/i },
  { name: "Gainsco", bank: /GAINSCO/i, co: /gainsco/i },
  {
    name: "Progressive",
    bank: /PROG COUNTY MUT|PROGRESSIVE INS (OH|\d)|POS DEBIT PROGRESSIVE/i,
    co: /progressive/i,
    wait: 3,
    strict: true,
  },
  { name: "Kemper", bank: /Kemper Auto/i, co: /kemper/i, byName: true },
  { name: "Falcon", bank: /FALCON INSUR CO\b/i, co: /falcon/i },
  {
    name: "Hallmark",
    bank: /AMERICANHALLM|HCM INSUR/i,
    co: /hallmark/i,
  },
  {
    name: "National General",
    bank: /NATIONAL GENER/i,
    co: /national general/i,
  },
  { name: "Commonwealth", bank: /COMMONWEAL/i, co: /commonwealth/i },
  {
    name: "Venture",
    bank: /VENTURE GENERAL|OLD AMERICAN C\w*\s+ORIG ID:\w?750728676/i,
    co: /\bventure/i,
  },
  { name: "Hillco", bank: /HILLCO/i, co: /hillco/i },
  { name: "Wellington", bank: /WELLINGTON/i, co: /wellington/i },
  { name: "THREE", bank: /THREE INSURANCE/i, co: /three by/i, wait: 3 },
  { name: "Southern General", bank: /SGA[- ]?AUTO/i, co: /southern general/i },
  { name: "Trinity", bank: /\bTRINITY\b/i, co: /trinity/i },
  { name: "Propeller", bank: /PROPELLER SUR/i, co: /propeller/i, wait: 3 },
  { name: "Sycamore", bank: /SYCAMORE SPEC/i, co: /sycamore/i, wait: 3 },
  {
    name: "Mexico",
    bank: /MEX INSURANCE/i,
    co: /adventure mexican|mexic/i,
    wait: 3,
  },
  { name: "Entegra", bank: /Entegra General/i, co: /entegra/i, byName: true },
  { name: "Acacia", bank: /ACACIA/i, co: /acacia/i },
  {
    name: "Next",
    bank: /NEXT INSUR/i,
    co: /next insurance|ergo next/i,
    wait: 3,
  },
  {
    name: "Loop",
    bank: /LOOP INSURANCE(?! S)/i,
    co: /loop/i,
    wait: 3,
    strict: true,
  },
  { name: "Safeway", bank: /safeway/i, co: /safeway/i, wait: 3 },
  {
    name: "BlueFire",
    bank: /Home State Cou/i,
    co: /bluefire/i,
    byPolicy: true,
  },
  {
    name: "AssuranceAmerica",
    bank: /\bIMIC\b|ORIG CO NAME:\s*AAIC\b/i,
    co: /assuranceamerica/i,
  },
  {
    name: "Noble",
    bank: /NOBLE|NOBEL|OLD AMERICAN C\w*\s+ORIG ID:\w?883564050/i,
    co: /nob(le|el)/i,
  },
];
// Money the carrier sends us (commission, payroll), never a premium draft
const NOT_PREMIUM =
  /commis|comm\b|txcomm|agycomm|com ?sec|payroll|monthly eft|acctverify|cons pay|desc date:comms|ach pmt|upload sec|reversal/i;

// Name match for drafts the list above doesn't catch. The bank cuts names to 16 letters and
// shortens words ("QUANTUM ALLIANC", "AMER ACCESS CAS"), so each bank word must be the start
// of the next word of the company name. Score = share of the bank's letters that line up.
// 80%+ makes the draft a candidate; it still has to match the amount to count as charged.
const NAME_MATCH = 0.8;
const GENERIC_CO =
  /^(insurance|insur|ins|company|co|casualty|cas|mutual|county|group|agency|services|general|national|american|amer|texas|tx|lloyds|exchange|managing|underwriters?|underwriting|specialty|personal|lines|auto|automobile|corp|corporation|the|and|of|mga|inc|llc)$/i;
const bankCoName = (t: any) => {
  const m = /ORIG CO NAME:\s*(.*?)\s+ORIG ID:/i.exec(t.name || "");
  return (m ? m[1] : t.name || "").toUpperCase().trim();
};
const coWords = (s: string) =>
  (s || "").toUpperCase().match(/[A-Z0-9]+/g) || [];
function nameScore(bank: string, company: string) {
  const b = coWords(bank).filter((w) => /[A-Z]/.test(w)); // numbers don't count
  const c = coWords(company);
  const total = b.reduce((s, w) => s + w.length, 0);
  if (!total) return 0;
  let j = 0;
  let got = 0;
  let hits = 0;
  let real = false; // at least one word that says who it is, not just "INSURANCE"
  for (const w of b) {
    let k = j;
    while (k < c.length && !c[k].startsWith(w)) k++;
    if (k >= c.length) continue;
    got += w.length;
    hits++;
    if (!GENERIC_CO.test(c[k])) real = true;
    j = k + 1;
  }
  return real || hits >= 2 ? got / total : 0;
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type CarrierMatch = {
  carrier: string;
  status:
    | "charged"
    | "waiting"
    | "missing"
    | "differs"
    | "unknown"
    | "fee"
    | "verified";
  expected?: number; // differs: the premium on the receipt
  nameMatch?: number; // matched by name, not by the list: score in %
  bankName?: string; // the bank's company name on that draft
  date?: string; // bank date of the draft
  amount?: number; // the whole draft
  count?: number; // receipts in that draft
  days?: string[]; // receipt days the draft covers
  waitedDays?: number;
  wait?: number;
  returned?: string; // date of a draft that came back unpaid
  pending?: boolean; // the bank still shows the charge as pending
  note?: string; // staff note when marked verified
  verifiedId?: string;
};

function bizDaysBetween(a: string, b: string) {
  // Mon–Fri days after a, up to and including b
  let n = 0;
  const d = new Date(a + "T12:00:00");
  const end = new Date(b + "T12:00:00");
  while (d < end) {
    d.setDate(d.getDate() + 1);
    const w = d.getDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

function buildCarrierChecks(
  days: DaySummary[],
  plaid: any[],
  draftsUsed?: Set<any>, // filled with the drafts matched to receipts or returned
): Map<string, CarrierMatch[]> {
  const out = new Map<string, CarrierMatch[]>();
  if (!plaid.length) return out; // bank not loaded yet: show nothing rather than "not charged"
  const cents = (n: number) => Math.round(n * 100);
  const lastBank = plaid.reduce(
    (m: string, t: any) => (t.date > m ? t.date : m),
    "",
  );
  const ref = lastBank || new Date().toISOString().slice(0, 10);
  const listed = (t: any) =>
    CARRIER_RULES.some((x) => x.bank.test(t.name || ""));
  const unlisted = plaid.filter(
    (t: any) => !listed(t) && !NOT_PREMIUM.test(t.name || ""),
  );

  // Companies with no rule: they get one once a bank draft matches their name 80%+
  const unknownCos = new Set<string>();
  days.forEach((d) =>
    d.receipts.forEach((r) =>
      r.rows.forEach((row) => {
        const co = (row.company || "").trim();
        if (co && !CARRIER_RULES.some((x) => x.co.test(co))) unknownCos.add(co);
      }),
    ),
  );
  const rules: CarrierRule[] = [
    ...CARRIER_RULES,
    ...[...unknownCos]
      .filter((co) =>
        unlisted.some((t: any) => nameScore(bankCoName(t), co) >= NAME_MATCH),
      )
      .map((co) => ({
        name: co,
        bank: /$^/,
        co: new RegExp(`^\\s*${escapeRe(co)}\\s*$`, "i"),
      })),
  ];
  // Names to compare for each carrier: its short name and every Matrix company name it covers
  const namesOf = new Map<CarrierRule, Set<string>>();
  rules.forEach((rule) => namesOf.set(rule, new Set([rule.name])));
  days.forEach((d) =>
    d.receipts.forEach((r) =>
      r.rows.forEach((row) => {
        const rule = rules.find((x) => x.co.test(row.company || ""));
        if (rule && row.company) namesOf.get(rule)!.add(row.company.trim());
      }),
    ),
  );
  // Each draft the list doesn't know goes to the one carrier whose name it matches best
  const byNameOwner = new Map<any, { rule: CarrierRule; score: number }>();
  unlisted.forEach((t: any) => {
    const bank = bankCoName(t);
    let best: { rule: CarrierRule; score: number } | null = null;
    rules.forEach((rule) => {
      if (rule.strict) return;
      namesOf.get(rule)!.forEach((n) => {
        const score = nameScore(bank, n);
        if (score >= NAME_MATCH && (!best || score > best.score))
          best = { rule, score };
      });
    });
    if (best) byNameOwner.set(t, best);
  });

  for (const rule of rules) {
    // What we collected for this carrier: one item per policy line (premium only, not our
    // fees). Two lines on one receipt can be drafted separately (Next: GL and Tools)
    type Item = {
      key: string;
      dateKey: string;
      amount: number;
      customer: string;
      policy: string;
      done?: CarrierMatch;
    };
    const items: Item[] = [];
    days.forEach((d) =>
      d.receipts.forEach((r) => {
        if (r.isVoided) return;
        r.rows.forEach((row) => {
          if (!rule.co.test(row.company)) return;
          // Forwarded: the customer paid the carrier directly, so no draft in our bank
          if (row.method === "Forward") return;
          const amt = cents(row.premium);
          if (amt < 100) return; // $0.01 account checks and refunds aren't drafted
          items.push({
            key: `${r.receiptNo}_${r.dateKey}`,
            dateKey: r.dateKey,
            amount: amt,
            customer: r.customer || "",
            policy: row.policyNo || "",
          });
        });
      }),
    );
    if (!items.length) continue;
    items.sort((a, b) => a.dateKey.localeCompare(b.dateKey));

    // The carrier's drafts in the bank (Plaid: positive = money out), and its refunds
    const matching = plaid.filter(
      (t: any) =>
        (rule.bank.test(t.name || "") || byNameOwner.get(t)?.rule === rule) &&
        !NOT_PREMIUM.test(t.name || ""),
    );
    // Pending charges count too (debit card charges stay pending a day or two),
    // unless the settled copy is already there (same amount within 5 days)
    const txs = matching.filter(
      (t: any) =>
        !t.pending ||
        !matching.some(
          (s: any) =>
            !s.pending &&
            Math.round(s.amount * 100) === Math.round(t.amount * 100) &&
            Math.abs(
              new Date(s.date + "T12:00:00").getTime() -
                new Date(t.date + "T12:00:00").getTime(),
            ) <=
              5 * 86400000,
        ),
    );
    const allDrafts = txs
      .filter((t: any) => t.amount > 0)
      .sort((a: any, b: any) => a.date.localeCompare(b.date));
    const allCredits = txs.filter((t: any) => t.amount < 0);
    // A draft that came back (same amount returned within 5 days) did NOT pay the policy
    const dayDiff = (a: string, b: string) =>
      Math.abs(
        new Date(a + "T12:00:00").getTime() -
          new Date(b + "T12:00:00").getTime(),
      ) / 86400000;
    const usedCredit = new Set<any>();
    const returned: any[] = [];
    allDrafts.forEach((d: any) => {
      const c = allCredits.find(
        (c: any) =>
          !usedCredit.has(c) &&
          cents(-c.amount) === cents(d.amount) &&
          dayDiff(c.date, d.date) <= 5,
      );
      if (c) {
        usedCredit.add(c);
        returned.push(d);
        draftsUsed?.add(d);
      }
    });
    const drafts = allDrafts.filter((d: any) => !returned.includes(d));
    const credits = allCredits.filter((c: any) => !usedCredit.has(c));

    const usedDrafts = new Set<any>();
    const take = (picked: Item[], t: any) => {
      usedDrafts.add(t);
      draftsUsed?.add(t);
      const ds = [...new Set(picked.map((p) => p.dateKey))].sort();
      const m: CarrierMatch = {
        carrier: rule.name,
        status: "charged",
        date: t.date,
        amount: t.amount,
        count: picked.length,
        days: ds,
        pending: !!t.pending,
      };
      const fz = byNameOwner.get(t);
      if (fz) {
        m.nameMatch = Math.round(fz.score * 100);
        m.bankName = bankCoName(t);
      }
      picked.forEach((p) => (p.done = m));
    };

    for (const t of drafts) {
      const name = String(t.name || "").toUpperCase();
      const lo = new Date(t.date + "T12:00:00");
      lo.setDate(lo.getDate() - 21);
      const from = lo.toISOString().slice(0, 10);
      const pool = items.filter(
        (i) => !i.done && i.dateKey <= t.date && i.dateKey >= from,
      );
      // A draft that names the customer can come before the receipt was entered in Matrix
      const late = new Date(t.date + "T12:00:00");
      late.setDate(late.getDate() + 4);
      const lateTo = late.toISOString().slice(0, 10);
      const near = items.filter(
        (i) => !i.done && i.dateKey <= lateTo && i.dateKey >= from,
      );
      if (!near.length) continue;
      // The draft, or the draft less a refund the same day (Safeway: charge, then refund part)
      const targets = [
        cents(t.amount),
        ...credits
          .filter((c: any) => c.date === t.date)
          .map((c: any) => cents(t.amount + c.amount)),
      ];
      const hit = (sum: number) => targets.some((x) => Math.abs(x - sum) <= 1);

      // 1) Drafts that name the customer (Trexis, Kemper, Entegra) or the policy (BlueFire)
      const named = near.filter(
        (i) =>
          (rule.byPolicy &&
            i.policy &&
            i.policy
              .split(" ")
              .some(
                (p) => p && name.includes(p.replace(/-0+$/, "").toUpperCase()),
              )) ||
          (rule.byName &&
            i.customer
              .toUpperCase()
              .split(/\s+/)
              .filter((w) => w.length >= 4)
              .some((w) => name.includes(w))),
      );
      if (named.length) {
        const one = named.find((i) => hit(i.amount));
        if (one) {
          take([one], t);
          continue;
        }
        if (hit(named.reduce((s, i) => s + i.amount, 0))) {
          take(named, t);
          continue;
        }
      }
      if (!pool.length) continue;
      // 2) One receipt for exactly that amount (the oldest)
      const one = pool.find((i) => hit(i.amount));
      if (one) {
        take([one], t);
        continue;
      }
      // 3) Whole days in a row (Fri + Sat + Sun together)
      const dayKeys = [...new Set(pool.map((i) => i.dateKey))];
      let done = false;
      for (let a = 0; a < dayKeys.length && !done; a++) {
        let sum = 0;
        for (let b = a; b < dayKeys.length && b < a + 7; b++) {
          sum += pool
            .filter((i) => i.dateKey === dayKeys[b])
            .reduce((s, i) => s + i.amount, 0);
          if (hit(sum)) {
            take(
              pool.filter(
                (i) => i.dateKey >= dayKeys[a] && i.dateKey <= dayKeys[b],
              ),
              t,
            );
            done = true;
            break;
          }
        }
      }
      if (done) continue;
      // 4) Any few receipts that add up exactly (oldest first)
      const cand = pool.slice(-24);
      const picked: Item[] = [];
      let found: Item[] | null = null;
      const dfs = (k: number, sum: number) => {
        if (found) return;
        if (picked.length >= 2 && hit(sum)) {
          found = [...picked];
          return;
        }
        if (
          k >= cand.length ||
          picked.length >= 6 ||
          sum > Math.max(...targets) + 1
        )
          return;
        picked.push(cand[k]);
        dfs(k + 1, sum + cand[k].amount);
        picked.pop();
        dfs(k + 1, sum);
      };
      dfs(0, 0);
      if (found) take(found, t);
    }

    // Second look at drafts still unmatched: they can pay receipts from up to 3 business
    // days before OR after them (2–3 days charged together, or the carrier was paid
    // before the receipt was entered). Any mix of those receipts that adds up exactly.
    const bizGap = (a: string, b: string) =>
      a <= b ? bizDaysBetween(a, b) : bizDaysBetween(b, a);
    for (const t of drafts) {
      if (usedDrafts.has(t)) continue;
      const near = items
        .filter((i) => !i.done && bizGap(i.dateKey, t.date) <= 3)
        .sort((a, b) => bizGap(a.dateKey, t.date) - bizGap(b.dateKey, t.date))
        .slice(0, 20);
      if (!near.length) continue;
      const targets = [
        cents(t.amount),
        ...credits
          .filter((c: any) => c.date === t.date)
          .map((c: any) => cents(t.amount + c.amount)),
      ];
      const top = Math.max(...targets) + 1;
      const hit = (sum: number) => targets.some((x) => Math.abs(x - sum) <= 1);
      const picked: Item[] = [];
      let found: Item[] | null = null;
      const dfs = (k: number, sum: number) => {
        if (found) return;
        if (picked.length >= 1 && hit(sum)) {
          found = [...picked];
          return;
        }
        if (k >= near.length || picked.length >= 6 || sum > top) return;
        picked.push(near[k]);
        dfs(k + 1, sum + near[k].amount);
        picked.pop();
        dfs(k + 1, sum);
      };
      dfs(0, 0);
      if (found) take(found, t);
    }

    // Drafts from this carrier that matched nothing: point each at the open receipt closest in
    // amount (receipt up to 21 days before, or 4 after), if within 20% or $25 of it
    const hints = new Map<string, any>();
    for (const t of drafts) {
      if (usedDrafts.has(t)) continue;
      const lo = new Date(t.date + "T12:00:00");
      lo.setDate(lo.getDate() - 21);
      const hi = new Date(t.date + "T12:00:00");
      hi.setDate(hi.getDate() + 4);
      const from = lo.toISOString().slice(0, 10);
      const to = hi.toISOString().slice(0, 10);
      const best = items
        .filter(
          (i) =>
            !i.done &&
            !hints.has(i.key) &&
            i.dateKey >= from &&
            i.dateKey <= to,
        )
        .map((i) => ({ i, diff: Math.abs(i.amount - cents(t.amount)) }))
        .filter((x) => x.diff <= Math.max(2500, x.i.amount * 0.2))
        .sort((a, b) => a.diff - b.diff)[0];
      if (best) hints.set(best.i.key, t);
    }

    // One answer per receipt and carrier: charged only when every line was charged
    const byKey = new Map<string, Item[]>();
    items.forEach((i) => byKey.set(i.key, [...(byKey.get(i.key) || []), i]));
    byKey.forEach((list, key) => {
      const wait = rule.wait ?? 5;
      const waited = bizDaysBetween(list[0].dateKey, ref);
      const open = list.filter((i) => !i.done);
      let m: CarrierMatch;
      if (!open.length) {
        const ms = list.map((i) => i.done!);
        m =
          ms.length === 1
            ? ms[0]
            : {
                carrier: rule.name,
                status: "charged",
                date: ms
                  .map((x) => x.date!)
                  .sort()
                  .slice(-1)[0],
                amount: ms.reduce((s, x) => s + (x.amount || 0), 0),
                count: ms.reduce((s, x) => s + (x.count || 0), 0),
                days: [...new Set(ms.flatMap((x) => x.days || []))].sort(),
              };
      } else {
        const openSum = open.reduce((s, i) => s + i.amount, 0);
        const back = returned.find(
          (d: any) =>
            d.date >= list[0].dateKey &&
            open.some(
              (i) =>
                i.amount === cents(d.amount) || openSum === cents(d.amount),
            ),
        );
        const hint = hints.get(key);
        const fz = hint && byNameOwner.get(hint);
        m = back
          ? {
              carrier: rule.name,
              status: "missing",
              returned: back.date,
              amount: back.amount,
              waitedDays: waited,
              wait,
            }
          : hint
            ? {
                carrier: rule.name,
                status: "differs",
                date: hint.date,
                amount: hint.amount,
                expected: openSum / 100,
                pending: !!hint.pending,
                nameMatch: fz ? Math.round(fz.score * 100) : undefined,
                bankName: fz ? bankCoName(hint) : undefined,
              }
            : {
                carrier: rule.name,
                status: waited <= wait ? "waiting" : "missing",
                waitedDays: waited,
                wait,
              };
      }
      out.set(key, [...(out.get(key) || []), m]);
    });
  }

  // Nothing is skipped silently: a premium for a company we have no bank rule for is flagged,
  // and a receipt with no premium at all (our fee only) says so
  days.forEach((d) =>
    d.receipts.forEach((r) => {
      if (r.isVoided) return;
      const key = `${r.receiptNo}_${r.dateKey}`;
      const premAll = r.rows.filter((row) => cents(row.premium) >= 100);
      const prem = premAll.filter((row) => row.method !== "Forward");
      const unknown = [
        ...new Set(
          prem
            .filter((row) => !rules.some((x) => x.co.test(row.company)))
            .map((row) => row.company.trim() || "No company"),
        ),
      ];
      const extra: CarrierMatch[] = unknown.map((c) => ({
        carrier: c,
        status: "unknown",
      }));
      if (!premAll.length) extra.push({ carrier: "Fee only", status: "fee" });
      if (extra.length) out.set(key, [...(out.get(key) || []), ...extra]);
    }),
  );
  return out;
}

const shortDay = (k: string) =>
  new Date(k + "T12:00:00")
    .toLocaleDateString("en-US", {
      weekday: "short",
      month: "numeric",
      day: "numeric",
    })
    .replace(",", "");
const weekday = (k: string) =>
  new Date(k + "T12:00:00").toLocaleDateString("en-US", { weekday: "short" });

function CarrierPill({ m }: { m: CarrierMatch }) {
  if (m.status === "verified")
    return (
      <span
        title={`Checked by staff: ${m.note}`}
        className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-blue-50 text-blue-700 max-w-[220px] truncate"
      >
        ✓ {m.carrier} verified
      </span>
    );
  if (m.status === "fee")
    return (
      <span
        title="No premium on this receipt (agency fee only), so no carrier draft is expected"
        className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-gray-100 text-gray-500"
      >
        Fee only · no carrier
      </span>
    );
  if (m.status === "unknown")
    return (
      <span
        title={`"${m.carrier}" isn't in the carrier list, so its bank draft can't be checked. Check it in the company's system, and send its bank line so it can be added.`}
        className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-amber-100 text-amber-800 font-semibold max-w-[220px] truncate"
      >
        ? {m.carrier} · can&apos;t check
      </span>
    );
  if (m.status === "charged") {
    const grouped = (m.days?.length || 0) > 1;
    const span = grouped
      ? `${weekday(m.days![0])}–${weekday(m.days![m.days!.length - 1])}`
      : "";
    return (
      <span
        title={
          `${m.carrier} drafted ${fmt(m.amount || 0)} on ${shortDay(m.date!)} for ${m.count} receipt${m.count === 1 ? "" : "s"}` +
          (grouped ? ` from ${m.days!.map(shortDay).join(", ")}` : "") +
          (m.nameMatch
            ? `\nMatched by name, not by the carrier list: the bank says "${m.bankName}" (${m.nameMatch}%). If this is the wrong carrier, send the bank line so it can be added to the list.`
            : "")
        }
        className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-green-50 text-green-700"
      >
        ✓ {m.carrier} {shortDay(m.date!)}
        {m.pending ? " · pending" : ""}
        {grouped ? ` · ${span}` : ""}
      </span>
    );
  }
  if (m.status === "differs")
    return (
      <span
        title={
          `${m.carrier} drafted ${fmt(m.amount || 0)} on ${shortDay(m.date!)}${m.pending ? " (pending)" : ""}, but the premium on this receipt is ${fmt(m.expected || 0)}. Check the amount in the company's system.` +
          (m.nameMatch
            ? `\nMatched by name: the bank says "${m.bankName}" (${m.nameMatch}%).`
            : "")
        }
        className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-orange-100 text-orange-800 font-semibold"
      >
        ≠ {m.carrier} drew {fmt(m.amount || 0)} {shortDay(m.date!)} · check
      </span>
    );
  if (m.status === "waiting")
    return (
      <span
        title={`Not drafted yet. ${m.carrier} usually drafts within ${m.wait} business days.`}
        className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-gray-100 text-gray-600"
      >
        ⏳ {m.carrier} · day {m.waitedDays} of {m.wait}
      </span>
    );
  return (
    <span
      title={
        m.returned
          ? `${m.carrier} drafted ${fmt(m.amount || 0)} on ${shortDay(m.returned)} but it came back (returned). The policy may not be paid. Check it in the company's system.`
          : `No draft from ${m.carrier} after ${m.waitedDays} business days. Was it paid in the company's system?`
      }
      className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-red-100 text-red-700 font-semibold"
    >
      ⚠ {m.carrier}{" "}
      {m.returned ? `draft returned ${shortDay(m.returned)}` : "not charged"}
    </span>
  );
}

function Badge({ method }: { method: string }) {
  return (
    <span
      className={`px-2 py-0.5 rounded text-xs font-medium ${METHOD_COLOR[method] || "bg-gray-100 text-gray-600"}`}
    >
      {method}
    </span>
  );
}

// ─── Receipt Card ─────────────────────────────────────────────────────────────

function ReceiptCard({
  receipt,
  onSave,
  match,
  onLink,
  carrier,
  onCarrierVerify,
  onCarrierUndo,
  squareNote,
}: {
  receipt: Receipt;
  onSave: (id: string, rows: ReceiptRow[], notes: string) => Promise<void>;
  match?: {
    ok: boolean;
    square: number;
    cards: number;
    off: boolean;
    how: string;
    wrongAuth?: { typed: string; correct: string };
  };
  onLink?: () => void;
  carrier?: CarrierMatch[];
  onCarrierVerify?: (carrier: string, note: string) => Promise<void>;
  squareNote?: { _id: string; note: string };
  onCarrierUndo?: (id: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [verifyFor, setVerifyFor] = useState<string | null>(null);
  const [verifyNote, setVerifyNote] = useState("");
  const saveVerify = async () => {
    if (!verifyFor || !verifyNote.trim() || !onCarrierVerify) return;
    await onCarrierVerify(verifyFor, verifyNote.trim());
    setVerifyFor(null);
  };
  const [editing, setEditing] = useState(false);
  const [editRows, setEditRows] = useState<ReceiptRow[]>([]);
  const [editNotes, setEditNotes] = useState(receipt.notes || "");
  const [saving, setSaving] = useState(false);
  const time = receipt.dateTime.split(" ").slice(1, 3).join(" ");

  const startEdit = () => {
    setEditRows(receipt.rows.map((r) => ({ ...r })));
    setEditNotes(receipt.notes || "");
    setEditing(true);
    setOpen(true);
  };
  const cancelEdit = () => setEditing(false);
  const saveEdit = async () => {
    if (!receipt._id) return;
    setSaving(true);
    await onSave(receipt._id, editRows, editNotes);
    setSaving(false);
    setEditing(false);
  };
  const updateRow = (
    i: number,
    field: keyof ReceiptRow,
    value: string | number,
  ) => {
    setEditRows((prev) => {
      const next = [...prev];
      const row = { ...next[i] };
      if (field === "premium" || field === "fees") {
        const num = parseFloat(String(value)) || 0;
        (row[field] as number) = num;
        row.total = row.premium + row.fees;
      } else (row[field] as string) = String(value);
      next[i] = row;
      return next;
    });
  };
  const displayRows = editing ? editRows : receipt.rows;
  const displayTotal = editing
    ? editRows.reduce((s, r) => s + r.total, 0)
    : receipt.totalAmount;

  return (
    <div
      className={`border rounded-lg overflow-hidden ${
        match && !match.ok && !receipt.isVoided
          ? "border-red-300 bg-red-50"
          : "border-gray-200 bg-white"
      }`}
    >
      <div className="px-4 py-2.5 flex items-center gap-3 text-sm">
        <button
          onClick={() => !editing && setOpen(!open)}
          className="flex-shrink-0 text-gray-400"
        >
          {open ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </button>
        <span className="text-xs text-gray-400 font-mono w-12 flex-shrink-0">
          #{receipt.receiptNo}
        </span>
        <span className="font-medium text-gray-900 flex-1 min-w-0 truncate">
          {receipt.customer || "—"}
        </span>
        {receipt.isVoided && (
          <span className="text-xs px-2 py-0.5 bg-gray-100 text-gray-500 rounded flex-shrink-0 line-through">
            Voided
          </span>
        )}
        {receipt.methods.length > 1 && !receipt.isVoided && (
          <span className="text-xs px-2 py-0.5 bg-amber-100 text-amber-800 rounded flex-shrink-0">
            Split
          </span>
        )}
        {match &&
          !receipt.isVoided &&
          (match.ok ? (
            <span
              title={match.how}
              className={`text-xs px-2 py-0.5 rounded flex-shrink-0 ${
                match.off
                  ? "bg-amber-100 text-amber-800"
                  : "bg-green-50 text-green-700"
              }`}
            >
              {match.off ? "⚠" : "✓"} Square {fmt(match.square)}
              {match.cards > 1 ? ` (${match.cards} cards)` : ""}
            </span>
          ) : (
            <button
              onClick={onLink}
              title="Receipt in Matrix, but no payment in Square. Was the card charged? Click if it was paid with several cards."
              className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-red-100 text-red-700 font-semibold hover:bg-red-200"
            >
              ✗ Not in Square
            </button>
          ))}
        {match && !match.ok && !receipt.isVoided && onCarrierVerify && (
          <button
            onClick={() => {
              setVerifyFor(verifyFor === "Square" ? null : "Square");
              setVerifyNote("");
            }}
            title="Checked it? Mark it verified with a note (e.g. paid by another card, refunded)"
            className="text-xs px-2 py-0.5 rounded flex-shrink-0 border border-gray-300 text-gray-600 bg-white hover:bg-gray-50"
          >
            Verify
          </button>
        )}
        {!match && squareNote && !receipt.isVoided && (
          <button
            onClick={() =>
              confirm(
                `Undo "verified" for Square?\nNote: ${squareNote.note}`,
              ) && onCarrierUndo?.(squareNote._id)
            }
            title={`Checked by staff: ${squareNote.note}`}
            className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-blue-50 text-blue-700 max-w-[220px] truncate"
          >
            ✓ Square verified
          </button>
        )}
        {match?.wrongAuth && !receipt.isVoided && (
          <span
            title={`The receipt has auth # ${match.wrongAuth.typed}, but the Square payment for this customer has ${match.wrongAuth.correct}. Fix the reference # in Matrix.`}
            className="text-xs px-2 py-0.5 rounded flex-shrink-0 bg-red-100 text-red-700 font-semibold"
          >
            ⚠ Wrong auth # {match.wrongAuth.typed} → {match.wrongAuth.correct}
          </span>
        )}
        {!receipt.isVoided &&
          (carrier || []).map((m) => (
            <React.Fragment key={m.carrier}>
              {m.status === "verified" ? (
                <button
                  onClick={() =>
                    m.verifiedId &&
                    confirm(
                      `Undo "verified" for ${m.carrier}?\nNote: ${m.note}`,
                    ) &&
                    onCarrierUndo?.(m.verifiedId)
                  }
                  className="flex-shrink-0"
                >
                  <CarrierPill m={m} />
                </button>
              ) : (
                <CarrierPill m={m} />
              )}
              {(m.status === "missing" ||
                m.status === "unknown" ||
                m.status === "differs") &&
                onCarrierVerify && (
                  <button
                    onClick={() => {
                      setVerifyFor(verifyFor === m.carrier ? null : m.carrier);
                      setVerifyNote("");
                    }}
                    title="Checked it in the company's system? Mark it verified with a note"
                    className="text-xs px-2 py-0.5 rounded flex-shrink-0 border border-gray-300 text-gray-600 bg-white hover:bg-gray-50"
                  >
                    Verify
                  </button>
                )}
            </React.Fragment>
          ))}
        <div className="flex gap-1 flex-shrink-0">
          {receipt.methods.map((m) => (
            <Badge key={m} method={m} />
          ))}
        </div>
        <span className="text-xs text-gray-400 w-16 text-right flex-shrink-0">
          {time}
        </span>
        <span
          className={`font-semibold w-24 text-right flex-shrink-0 ${
            receipt.isVoided ? "text-gray-400 line-through" : "text-gray-900"
          }`}
          title={
            receipt.isVoided ? "Voided — not counted in totals" : undefined
          }
        >
          {fmt(displayTotal)}
        </span>
        {receipt._id && !editing && (
          <button
            onClick={startEdit}
            className="p-1 hover:bg-gray-100 rounded flex-shrink-0"
          >
            <Edit className="w-3.5 h-3.5 text-gray-400" />
          </button>
        )}
        {editing && (
          <div className="flex gap-1 flex-shrink-0">
            <button
              onClick={saveEdit}
              disabled={saving}
              className="p-1 hover:bg-green-100 rounded"
            >
              <Check className="w-3.5 h-3.5 text-green-600" />
            </button>
            <button
              onClick={cancelEdit}
              className="p-1 hover:bg-red-100 rounded"
            >
              <X className="w-3.5 h-3.5 text-red-500" />
            </button>
          </div>
        )}
      </div>
      {verifyFor && (
        <div className="px-4 pb-2.5 flex gap-2">
          <input
            autoFocus
            value={verifyNote}
            onChange={(e) => setVerifyNote(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && saveVerify()}
            placeholder={`${verifyFor}: what did you check? e.g. paid in portal 12/10, conf #…`}
            className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 bg-white"
          />
          <button
            disabled={!verifyNote.trim()}
            onClick={saveVerify}
            className="text-xs px-3 py-1 rounded bg-gray-800 text-white disabled:opacity-40"
          >
            Save
          </button>
          <button
            onClick={() => setVerifyFor(null)}
            className="text-xs px-2 py-1 rounded border border-gray-200 text-gray-500"
          >
            Cancel
          </button>
        </div>
      )}
      {open && (
        <div className="border-t border-gray-100 overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 text-gray-500">
                <th className="px-4 py-1.5 text-left">Policy #</th>
                <th className="px-4 py-1.5 text-left">Description</th>
                <th className="px-4 py-1.5 text-left">Company</th>
                <th className="px-4 py-1.5 text-center">Method</th>
                <th className="px-4 py-1.5 text-right">Premium</th>
                <th className="px-4 py-1.5 text-right">Fees</th>
                <th className="px-4 py-1.5 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {displayRows.map((row, i) => (
                <tr key={i} className="border-t border-gray-100">
                  <td className="px-4 py-1.5 font-mono text-gray-600">
                    {row.policyNo || "—"}
                  </td>
                  <td className="px-4 py-1.5 text-gray-600">
                    {row.policyType}
                  </td>
                  <td className="px-4 py-1.5 text-gray-500 max-w-[140px] truncate">
                    {row.company || "—"}
                  </td>
                  <td className="px-4 py-1.5 text-center">
                    {editing ? (
                      <select
                        value={row.method}
                        onChange={(e) => updateRow(i, "method", e.target.value)}
                        className="text-xs border border-gray-300 rounded px-1 py-0.5 bg-white"
                      >
                        {METHODS.map((m) => (
                          <option key={m}>{m}</option>
                        ))}
                      </select>
                    ) : (
                      <Badge method={row.method} />
                    )}
                  </td>
                  <td className="px-4 py-1.5 text-right">
                    {editing ? (
                      <input
                        type="number"
                        step="0.01"
                        value={row.premium}
                        onChange={(e) =>
                          updateRow(i, "premium", e.target.value)
                        }
                        className="w-20 text-xs border border-gray-300 rounded px-1 py-0.5 text-right"
                      />
                    ) : row.premium > 0 ? (
                      fmt(row.premium)
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="px-4 py-1.5 text-right text-orange-600">
                    {editing ? (
                      <input
                        type="number"
                        step="0.01"
                        value={row.fees}
                        onChange={(e) => updateRow(i, "fees", e.target.value)}
                        className="w-20 text-xs border border-gray-300 rounded px-1 py-0.5 text-right"
                      />
                    ) : row.fees > 0 ? (
                      fmt(row.fees)
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="px-4 py-1.5 text-right font-medium">
                    {fmt(row.total)}
                  </td>
                </tr>
              ))}
              {displayRows.length > 1 && (
                <tr className="border-t-2 border-gray-200 bg-gray-50 font-medium">
                  <td colSpan={4} className="px-4 py-1.5 text-gray-500">
                    Receipt total
                  </td>
                  <td className="px-4 py-1.5 text-right">
                    {fmt(displayRows.reduce((s, r) => s + r.premium, 0))}
                  </td>
                  <td className="px-4 py-1.5 text-right text-orange-600">
                    {fmt(displayRows.reduce((s, r) => s + r.fees, 0))}
                  </td>
                  <td className="px-4 py-1.5 text-right font-bold">
                    {fmt(displayRows.reduce((s, r) => s + r.total, 0))}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="px-4 py-2 border-t border-gray-100 bg-gray-50">
            {editing ? (
              <input
                type="text"
                placeholder="Add a note…"
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                className="w-full text-xs border border-gray-300 rounded px-2 py-1 bg-white"
              />
            ) : receipt.notes ? (
              <p className="text-xs text-gray-500 italic">📝 {receipt.notes}</p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Square Panel ─────────────────────────────────────────────────────────────

function SquarePanel({
  dateKey,
  csvCCTotal,
  squareDay,
  payouts,
  csvReceipts,
  allCsvReceipts,
  squareByDate,
}: {
  dateKey: string;
  csvCCTotal: number;
  squareDay?: SquareDayData;
  payouts: PayoutWithEntries[];
  csvReceipts: Receipt[];
  allCsvReceipts: Receipt[];
  squareByDate: Record<string, SquareDayData>;
}) {
  const [showEntries, setShowEntries] = useState(false);
  const [showUnmatched, setShowUnmatched] = useState(false);

  const csvReceiptTotals = csvReceipts
    .map((r) => {
      const ccRows = r.rows.filter((row) => row.method === "Credit Card");
      return {
        amount: ccRows.reduce((s, row) => s + row.total, 0),
        customer: r.customer,
        receiptNo: r.receiptNo,
        referenceNo: r.referenceNo || "",
        ccRows,
      };
    })
    .filter((r) => r.amount > 0);

  const squarePayments = squareDay?.payments || [];
  const usedSquare = new Set<string>();
  const usedCSV = new Set<number>();

  csvReceiptTotals.forEach((csv, i) => {
    const m = squarePayments.find(
      (sp) => !usedSquare.has(sp.id) && Math.abs(sp.amount - csv.amount) < 0.02,
    );
    if (m) {
      usedSquare.add(m.id);
      usedCSV.add(i);
    }
  });
  csvReceiptTotals.forEach((csv, i) => {
    if (usedCSV.has(i)) return;
    let found = true;
    csv.ccRows.forEach((row) => {
      const m = squarePayments.find(
        (sp) =>
          !usedSquare.has(sp.id) && Math.abs(sp.amount - row.total) < 0.02,
      );
      if (m) usedSquare.add(m.id);
      else found = false;
    });
    if (found && csv.ccRows.length > 0) usedCSV.add(i);
  });

  const timezoneShifted: {
    sp: (typeof squarePayments)[0];
    fromDate: string;
    customer: string;
  }[] = [];
  const stillUnmatchedSquare: typeof squarePayments = [];
  squarePayments
    .filter((sp) => !usedSquare.has(sp.id))
    .forEach((sp) => {
      const otherTotals = allCsvReceipts
        .filter(
          (r) =>
            r.dateKey !== dateKey &&
            r.methods.includes("Credit Card") &&
            !r.isVoided &&
            !r.isVoided,
        )
        .map((r) => ({
          amount: r.rows
            .filter((row) => row.method === "Credit Card")
            .reduce((s, row) => s + row.total, 0),
          customer: r.customer,
          dateKey: r.dateKey,
          authCodes: (r.referenceNo || "")
            .split(/[\/,+;&]+/)
            .map((c) => c.trim())
            .filter(Boolean),
        }));
      const authMatch = sp.authCode
        ? otherTotals.find((c) =>
            c.authCodes.some(
              (code) => normalizeAuth(sp.authCode) === normalizeAuth(code),
            ),
          )
        : undefined;
      const amountMatch = !authMatch
        ? otherTotals.find((c) => Math.abs(c.amount - sp.amount) < 0.02)
        : undefined;
      const crossMatch = authMatch || amountMatch;
      if (crossMatch)
        timezoneShifted.push({
          sp,
          fromDate: crossMatch.dateKey,
          customer: crossMatch.customer,
        });
      else stillUnmatchedSquare.push(sp);
    });

  const allSquarePaymentsGlobal = Object.values(squareByDate).flatMap(
    (d) => d.payments || [],
  );
  const unmatchedCSV = csvReceiptTotals.filter((csv, i) => {
    if (usedCSV.has(i)) return false;
    const authCodes = (csv.referenceNo || "")
      .split(/[\/,+;&]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (authCodes.length > 0) {
      const crossDayMatch = allSquarePaymentsGlobal.find((sp) =>
        authCodes.some(
          (code) => normalizeAuth(sp.authCode) === normalizeAuth(code),
        ),
      );
      if (crossDayMatch) return false;
    }
    return true;
  });

  const squareGross = squareDay?.grossAmount || 0;
  const grossDiff = squareGross - csvCCTotal;
  const timezoneShiftedTotal = timezoneShifted.reduce(
    (s, t) => s + t.sp.amount,
    0,
  );

  // Also account for: CSV receipts on THIS day whose Square payments
  // landed on DIFFERENT days (e.g. Praveen's receipt May 16, payments May 14-15)
  const csvClaimedByOtherDays = csvReceiptTotals.reduce((total, csv, i) => {
    if (usedCSV.has(i)) return total; // already matched locally
    const authCodes = (csv.referenceNo || "")
      .split(/[\/,+;&]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (authCodes.length > 0) {
      const crossDayMatch = allSquarePaymentsGlobal.find((sp) => {
        const spDate = toCST(sp.createdAt);
        if (spDate === dateKey) return false; // same day, already handled
        return authCodes.some(
          (code) => normalizeAuth(sp.authCode) === normalizeAuth(code),
        );
      });
      if (crossDayMatch) return total + csv.amount;
    }
    return total;
  }, 0);

  const trueGrossDiff =
    grossDiff +
    csvClaimedByOtherDays -
    (grossDiff > 0 ? timezoneShiftedTotal : -timezoneShiftedTotal);
  const trueMatch = Math.abs(trueGrossDiff) < 0.5;

  const dateEntries = payouts.flatMap((p) =>
    p.entries.filter(
      (e) => toCST(e.effectiveAt) === dateKey && e.type === "CHARGE",
    ),
  );
  const totalGross = dateEntries.reduce((s, e) => s + e.grossAmount, 0);
  const totalFees = dateEntries.reduce((s, e) => s + Math.abs(e.feeAmount), 0);
  const totalNet = dateEntries.reduce((s, e) => s + e.netAmount, 0);
  const blendedRate = totalGross > 0 ? (totalFees / totalGross) * 100 : 0;
  const depositPayouts = payouts.filter((p) =>
    p.entries.some((e) => e.effectiveAt.startsWith(dateKey)),
  );

  return (
    <div className="rounded-xl border border-purple-200 bg-purple-50 px-4 py-3 mt-2">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-semibold text-purple-700">
          Square Reconciliation
        </p>
        {dateEntries.length > 0 && (
          <button
            onClick={() => setShowEntries(!showEntries)}
            className="text-xs text-purple-600 hover:text-purple-800 flex items-center gap-1"
          >
            {showEntries ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
            {dateEntries.length} transaction
            {dateEntries.length !== 1 ? "s" : ""}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-6 text-sm mb-2">
        <div>
          <p className="text-xs text-purple-600">CSV credit card</p>
          <p className="font-semibold text-gray-900">{fmt(csvCCTotal)}</p>
        </div>
        <div>
          <p className="text-xs text-purple-600">Square gross</p>
          <p className="font-semibold text-gray-900">
            {squareGross > 0 ? fmt(squareGross) : "—"}
          </p>
        </div>
        {squareGross > 0 && (
          <div className="flex items-center gap-1.5 self-center">
            {trueMatch ? (
              <>
                <CheckCircle className="w-4 h-4 text-green-600" />
                <span className="text-xs font-medium text-green-700">
                  Match
                </span>
                {timezoneShifted.length > 0 && (
                  <span className="text-[10px] text-amber-600">
                    ({timezoneShifted.length} timezone-shifted)
                  </span>
                )}
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-red-500" />
                <div>
                  <span className="text-xs font-medium text-red-600 block">
                    Off by {fmt(Math.abs(trueGrossDiff))}
                  </span>
                  <span className="text-[10px] text-gray-500">
                    {trueGrossDiff > 0
                      ? "Square higher"
                      : "CSV higher — check for cash errors"}
                  </span>
                </div>
              </>
            )}
          </div>
        )}
        {totalGross > 0 && (
          <>
            <div className="h-8 w-px bg-purple-200 self-center" />
            <div>
              <p className="text-xs text-purple-600">Square fees</p>
              <p className="font-semibold text-red-600">
                {fmt(totalFees)}{" "}
                <span className="text-xs text-gray-500">
                  ({blendedRate.toFixed(2)}%)
                </span>
              </p>
            </div>
            <div>
              <p className="text-xs text-purple-600">Net to bank</p>
              <p className="font-semibold text-green-700">{fmt(totalNet)}</p>
            </div>
            {depositPayouts.map((p) => (
              <div key={p.id}>
                <p className="text-xs text-purple-600">Bank deposit</p>
                <p className="font-semibold text-gray-900 text-xs">
                  {p.arrivalDate} · {fmt(p.netAmount)}
                </p>
              </div>
            ))}
          </>
        )}
        {squareGross === 0 && (
          <div className="flex items-center gap-1.5 text-xs text-amber-600 self-center">
            <Clock className="w-4 h-4" />
            Click Square Reconcile to load
          </div>
        )}
        {(stillUnmatchedSquare.length > 0 ||
          timezoneShifted.length > 0 ||
          unmatchedCSV.length > 0) && (
          <button
            onClick={() => setShowUnmatched(!showUnmatched)}
            className="text-xs text-red-600 hover:text-red-800 flex items-center gap-1 self-center ml-auto"
          >
            {showUnmatched ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
            {stillUnmatchedSquare.length > 0
              ? `${stillUnmatchedSquare.length} unmatched`
              : timezoneShifted.length > 0
                ? `${timezoneShifted.length} timezone shifted`
                : `${unmatchedCSV.length} CSV unmatched`}
          </button>
        )}
      </div>

      {showUnmatched && (
        <div className="mb-2 border border-red-200 rounded-lg overflow-hidden">
          <div className="bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700">
            Square payments with no matching CSV receipt
          </div>
          {timezoneShifted.length > 0 && (
            <>
              <div className="bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-700 border-t border-amber-200">
                Timezone shifted — matches receipt from adjacent day
              </div>
              <table className="w-full text-xs">
                <tbody>
                  {timezoneShifted.map((t) => (
                    <tr key={t.sp.id} className="text-amber-700 bg-amber-50/50">
                      <td className="px-3 py-1.5 font-mono">
                        {new Date(t.sp.createdAt).toLocaleTimeString("en-US", {
                          timeZone: "America/Chicago",
                          hour: "2-digit",
                          minute: "2-digit",
                          hour12: true,
                        })}
                      </td>
                      <td className="px-3 py-1.5 text-right font-semibold">
                        {fmt(t.sp.amount)}
                      </td>
                      <td className="px-3 py-1.5 text-amber-500 text-[10px]">
                        matches {t.customer} on {t.fromDate}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <table className="w-full text-xs bg-white">
            <thead>
              <tr className="bg-gray-50 text-gray-500">
                <th className="px-3 py-1.5 text-left">Time (CST)</th>
                <th className="px-3 py-1.5 text-right">Amount</th>
                <th className="px-3 py-1.5 text-left">Square ID</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {stillUnmatchedSquare.map((sp) => (
                <tr key={sp.id} className="text-red-700">
                  <td className="px-3 py-1.5 font-mono">
                    {new Date(sp.createdAt).toLocaleTimeString("en-US", {
                      timeZone: "America/Chicago",
                      hour: "2-digit",
                      minute: "2-digit",
                      hour12: true,
                    })}
                  </td>
                  <td className="px-3 py-1.5 text-right font-semibold">
                    {fmt(sp.amount)}
                  </td>
                  <td className="px-3 py-1.5 text-gray-400 font-mono text-[10px]">
                    {sp.id}
                  </td>
                </tr>
              ))}
              {unmatchedCSV.length > 0 && (
                <>
                  <tr className="bg-orange-50">
                    <td
                      colSpan={3}
                      className="px-3 py-1.5 text-xs font-medium text-orange-700"
                    >
                      CSV receipts with no matching Square payment
                    </td>
                  </tr>
                  {unmatchedCSV.map((c, i) => (
                    <tr key={i} className="text-orange-700">
                      <td className="px-3 py-1.5">
                        #{c.receiptNo} · {c.customer}
                      </td>
                      <td className="px-3 py-1.5 text-right font-semibold">
                        {fmt(c.amount)}
                      </td>
                      <td className="px-3 py-1.5 text-gray-400 text-[10px]">
                        {c.ccRows.length > 1
                          ? `${c.ccRows.length} rows — may be split card`
                          : "not found in Square"}
                      </td>
                    </tr>
                  ))}
                </>
              )}
            </tbody>
          </table>
        </div>
      )}

      {showEntries && dateEntries.length > 0 && (
        <div className="mt-2 border border-purple-200 rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-purple-100 text-purple-700">
                <th className="px-3 py-1.5 text-left">Time (CST)</th>
                <th className="px-3 py-1.5 text-right">Gross</th>
                <th className="px-3 py-1.5 text-right">Fee</th>
                <th className="px-3 py-1.5 text-right">Net</th>
                <th className="px-3 py-1.5 text-right">Rate</th>
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-purple-100">
              {dateEntries
                .sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt))
                .map((e) => (
                  <tr key={e.id}>
                    <td className="px-3 py-1.5 font-mono text-gray-500">
                      {new Date(e.effectiveAt).toLocaleTimeString("en-US", {
                        timeZone: "America/Chicago",
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: true,
                      })}
                    </td>
                    <td className="px-3 py-1.5 text-right font-medium">
                      {fmt(e.grossAmount)}
                    </td>
                    <td className="px-3 py-1.5 text-right text-red-600">
                      {fmt(Math.abs(e.feeAmount))}
                    </td>
                    <td className="px-3 py-1.5 text-right text-green-700 font-medium">
                      {fmt(e.netAmount)}
                    </td>
                    <td className="px-3 py-1.5 text-right text-gray-500">
                      {e.feePercent.toFixed(2)}%
                    </td>
                  </tr>
                ))}
              <tr className="bg-purple-50 font-semibold border-t-2 border-purple-200">
                <td className="px-3 py-1.5 text-purple-700">
                  {dateEntries.length} total
                </td>
                <td className="px-3 py-1.5 text-right">{fmt(totalGross)}</td>
                <td className="px-3 py-1.5 text-right text-red-600">
                  {fmt(totalFees)}
                </td>
                <td className="px-3 py-1.5 text-right text-green-700">
                  {fmt(totalNet)}
                </td>
                <td className="px-3 py-1.5 text-right text-gray-500">
                  {blendedRate.toFixed(2)}%
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Global Recon Panel ───────────────────────────────────────────────────────

// Finds Square payments within ±3 days that add up to the receipt exactly
function suggestCombo(
  target: number,
  pool: UnmatchedSquarePayment[],
  dateKey: string,
): string[] | null {
  const day = new Date(dateKey + "T12:00:00").getTime();
  const near = pool
    .filter(
      (p) =>
        Math.abs(new Date(toCST(p.createdAt) + "T12:00:00").getTime() - day) <=
        3 * 86400000,
    )
    .slice(0, 20);
  const goal = Math.round(target * 100);
  const found: { ids: string[] | null } = { ids: null };
  const picked: string[] = [];
  const dfs = (i: number, sum: number) => {
    if (found.ids) return;
    if (picked.length >= 2 && Math.abs(sum - goal) <= 1) {
      found.ids = [...picked];
      return;
    }
    if (i >= near.length || picked.length >= 6 || sum > goal + 1) return;
    picked.push(near[i].id);
    dfs(i + 1, sum + Math.round(near[i].amount * 100));
    picked.pop();
    dfs(i + 1, sum);
  };
  dfs(0, 0);
  return found.ids;
}

function LinkPicker({
  receipt,
  pool,
  onCancel,
  onSave,
}: {
  receipt: MatchedReceipt;
  pool: UnmatchedSquarePayment[];
  onCancel: () => void;
  onSave: (ids: string[]) => Promise<void>;
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [hint, setHint] = useState("");
  const sum = pool
    .filter((p) => picked.has(p.id))
    .reduce((s, p) => s + p.amount, 0);
  const exact = picked.size > 0 && Math.abs(sum - receipt.amount) < 0.02;

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const suggest = () => {
    const ids = suggestCombo(receipt.amount, pool, receipt.dateKey);
    if (ids) {
      setPicked(new Set(ids));
      setHint("");
    } else {
      setHint(
        "No combination of nearby payments adds up exactly. Pick them manually.",
      );
    }
  };

  const save = async () => {
    if (
      !exact &&
      !confirm(
        `Selected ${fmt(sum)} doesn't equal ${fmt(receipt.amount)}. Link anyway?`,
      )
    )
      return;
    setSaving(true);
    await onSave([...picked]);
    setSaving(false);
  };

  return (
    <div className="bg-blue-50 border-t border-blue-200 px-3 py-3">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-semibold text-blue-800">
          Which Square payments make up #{receipt.receiptNo} (
          {fmt(receipt.amount)})?
        </p>
        <button
          onClick={suggest}
          className="text-xs px-2 py-1 rounded bg-white border border-blue-300 text-blue-700 hover:bg-blue-100"
        >
          ✨ Suggest
        </button>
      </div>
      {hint && <p className="text-[11px] text-amber-700 mb-2">{hint}</p>}
      <div className="max-h-48 overflow-y-auto bg-white rounded border border-blue-100 divide-y divide-gray-100">
        {pool.length === 0 && (
          <p className="text-xs text-gray-400 p-3">
            No unmatched Square payments.
          </p>
        )}
        {[...pool]
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map((p) => (
            <label
              key={p.id}
              className={`flex items-center gap-3 px-3 py-1.5 text-xs cursor-pointer hover:bg-gray-50 ${picked.has(p.id) ? "bg-blue-50" : ""}`}
            >
              <input
                type="checkbox"
                checked={picked.has(p.id)}
                onChange={() => toggle(p.id)}
              />
              <span className="font-mono text-gray-500 w-36">
                {new Date(p.createdAt).toLocaleString("en-US", {
                  timeZone: "America/Chicago",
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                  hour12: true,
                })}
              </span>
              <span className="font-semibold text-gray-900">
                {fmt(p.amount)}
              </span>
              <span className="text-gray-300 font-mono text-[10px] truncate">
                {p.id}
              </span>
            </label>
          ))}
      </div>
      <div className="flex items-center justify-between mt-2">
        <p
          className={`text-xs font-semibold ${exact ? "text-green-700" : "text-gray-600"}`}
        >
          Selected {picked.size} · {fmt(sum)} of {fmt(receipt.amount)}
          {exact && " ✓"}
        </p>
        <div className="flex gap-2">
          <button
            onClick={onCancel}
            className="text-xs px-3 py-1 rounded border border-gray-200 text-gray-600 hover:bg-gray-50"
          >
            Cancel
          </button>
          <button
            onClick={save}
            disabled={!picked.size || saving}
            className="text-xs px-3 py-1 rounded bg-blue-600 text-white font-semibold hover:bg-blue-700 disabled:opacity-40"
          >
            {saving ? "Saving…" : "Link"}
          </button>
        </div>
      </div>
    </div>
  );
}

function GlobalReconPanel({
  recon,
  manualMatches,
  onLink,
  onUnlink,
  ignored,
  onIgnore,
  onUnignore,
}: {
  recon: GlobalReconciliation;
  manualMatches: ManualMatch[];
  onLink: (r: MatchedReceipt, ids: string[]) => Promise<void>;
  onUnlink: (id: string) => Promise<void>;
  ignored: IgnoredPayment[];
  onIgnore: (sp: UnmatchedSquarePayment, note: string) => Promise<void>;
  onUnignore: (id: string) => Promise<void>;
}) {
  const [showUnmatched, setShowUnmatched] = useState(false);
  const [linkingKey, setLinkingKey] = useState<string | null>(null);
  const [ignoringId, setIgnoringId] = useState<string | null>(null);
  const [ignoreNote, setIgnoreNote] = useState("");
  const diff = recon.totalSquareGross - recon.ignoredTotal - recon.totalCSVCC;
  return (
    <div
      className={`rounded-xl border px-5 py-4 mb-6 ${recon.isBalanced ? "border-green-200 bg-green-50" : "border-red-200 bg-red-50"}`}
    >
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm font-semibold text-gray-800">
          Square Reconciliation — this month
        </p>
        {recon.isBalanced ? (
          <span className="flex items-center gap-1.5 text-green-700 text-sm font-medium">
            <CheckCircle className="w-4 h-4" /> Fully balanced
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-red-600 text-sm font-medium">
            <AlertTriangle className="w-4 h-4" />
            Off by {fmt(Math.abs(diff))} —{" "}
            {diff > 0 ? "Square higher" : "CSV higher"}
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-6 text-sm mb-3">
        {[
          { label: "CSV credit card", value: fmt(recon.totalCSVCC) },
          { label: "Square gross", value: fmt(recon.totalSquareGross) },
          ...(recon.totalRefunds > 0
            ? [
                {
                  label: "Refunds",
                  value: `−${fmt(recon.totalRefunds)}`,
                  red: true,
                },
                {
                  label: "Square net",
                  value: fmt(recon.totalSquareGross - recon.totalRefunds),
                },
              ]
            : []),
          {
            label: "Matched",
            value: String(recon.matched.length),
            green: true,
          },
          ...(recon.unmatchedCSV.length > 0
            ? [
                {
                  label: "CSV unmatched",
                  value: String(recon.unmatchedCSV.length),
                  red: true,
                },
              ]
            : []),
          ...(recon.ignoredTotal > 0
            ? [{ label: "Ignored", value: fmt(recon.ignoredTotal) }]
            : []),
          ...(recon.unmatchedSquare.length > 0
            ? [
                {
                  label: "Square unmatched",
                  value: String(recon.unmatchedSquare.length),
                  red: true,
                },
              ]
            : []),
        ].map((s) => (
          <div key={s.label}>
            <p className="text-xs text-gray-500">{s.label}</p>
            <p
              className={`text-lg font-bold ${"red" in s && s.red ? "text-red-600" : "green" in s && s.green ? "text-green-700" : "text-gray-900"}`}
            >
              {s.value}
            </p>
          </div>
        ))}
      </div>

      {(recon.unmatchedCSV.length > 0 ||
        recon.unmatchedSquare.length > 0 ||
        manualMatches.length > 0 ||
        ignored.length > 0) && (
        <button
          onClick={() => setShowUnmatched(!showUnmatched)}
          className="text-xs text-red-600 hover:text-red-800 flex items-center gap-1 mb-2"
        >
          {showUnmatched ? (
            <ChevronDown className="w-3 h-3" />
          ) : (
            <ChevronRight className="w-3 h-3" />
          )}
          {showUnmatched ? "Hide" : "Show"} unmatched details
        </button>
      )}

      {showUnmatched && (
        <div className="border border-red-200 rounded-lg overflow-hidden text-xs">
          {recon.unmatchedCSV.length > 0 && (
            <>
              <div className="bg-red-100 px-3 py-1.5 font-medium text-red-700">
                CSV with no Square match. Paid with several cards? Use Link
                cards.
              </div>
              <table className="w-full bg-white">
                <thead>
                  <tr className="bg-gray-50 text-gray-500">
                    <th className="px-3 py-1.5 text-left">Date</th>
                    <th className="px-3 py-1.5 text-left">Receipt</th>
                    <th className="px-3 py-1.5 text-left">Customer</th>
                    <th className="px-3 py-1.5 text-left">Ref / Auth</th>
                    <th className="px-3 py-1.5 text-right">Amount</th>
                    <th className="px-3 py-1.5" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {recon.unmatchedCSV.map((r) => {
                    const key = `${r.receiptNo}_${r.dateKey}`;
                    return (
                      <React.Fragment key={key}>
                        <tr className="text-red-700">
                          <td className="px-3 py-1.5 text-gray-500">
                            {r.dateKey}
                          </td>
                          <td className="px-3 py-1.5 font-mono">
                            #{r.receiptNo}
                          </td>
                          <td className="px-3 py-1.5">{r.customer}</td>
                          <td className="px-3 py-1.5 font-mono text-gray-500">
                            {r.referenceNo || "—"}
                          </td>
                          <td className="px-3 py-1.5 text-right font-semibold">
                            {fmt(r.amount)}
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <button
                              onClick={() =>
                                setLinkingKey(linkingKey === key ? null : key)
                              }
                              className="text-[11px] px-2 py-0.5 rounded bg-blue-600 text-white hover:bg-blue-700"
                            >
                              Link cards
                            </button>
                          </td>
                        </tr>
                        {linkingKey === key && (
                          <tr>
                            <td colSpan={6} className="p-0">
                              <LinkPicker
                                receipt={r}
                                pool={recon.unmatchedSquare}
                                onCancel={() => setLinkingKey(null)}
                                onSave={async (ids) => {
                                  await onLink(r, ids);
                                  setLinkingKey(null);
                                }}
                              />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}

          {recon.unmatchedSquare.length > 0 && (
            <>
              <div className="bg-orange-100 px-3 py-1.5 font-medium text-orange-700 border-t border-orange-200">
                Square payments not in your system
              </div>
              <table className="w-full bg-white">
                <thead>
                  <tr className="bg-gray-50 text-gray-500">
                    <th className="px-3 py-1.5 text-left">Time (CST)</th>
                    <th className="px-3 py-1.5 text-right">Amount</th>
                    <th className="px-3 py-1.5 text-left">Square ID</th>
                    <th className="px-3 py-1.5" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {recon.unmatchedSquare.map((sp) => (
                    <React.Fragment key={sp.id}>
                      <tr className="text-orange-700">
                        <td className="px-3 py-1.5 font-mono">
                          {new Date(sp.createdAt).toLocaleString("en-US", {
                            timeZone: "America/Chicago",
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                            hour12: true,
                          })}
                        </td>
                        <td className="px-3 py-1.5 text-right font-semibold">
                          {fmt(sp.amount)}
                        </td>
                        <td className="px-3 py-1.5 text-gray-400 font-mono text-[10px]">
                          {sp.id}
                        </td>
                        <td className="px-3 py-1.5 text-right">
                          <button
                            onClick={() => {
                              setIgnoringId(
                                ignoringId === sp.id ? null : sp.id,
                              );
                              setIgnoreNote("");
                            }}
                            className="text-[11px] px-2 py-0.5 rounded border border-gray-300 text-gray-600 hover:bg-gray-50"
                          >
                            Ignore
                          </button>
                        </td>
                      </tr>
                      {ignoringId === sp.id && (
                        <tr className="bg-gray-50">
                          <td colSpan={4} className="px-3 py-2">
                            <div className="flex gap-2">
                              <input
                                autoFocus
                                value={ignoreNote}
                                onChange={(e) => setIgnoreNote(e.target.value)}
                                onKeyDown={async (e) => {
                                  if (e.key === "Enter" && ignoreNote.trim()) {
                                    await onIgnore(sp, ignoreNote.trim());
                                    setIgnoringId(null);
                                  }
                                }}
                                placeholder="Why? e.g. No Matrix receipt, refunded in Square"
                                className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 bg-white"
                              />
                              <button
                                disabled={!ignoreNote.trim()}
                                onClick={async () => {
                                  await onIgnore(sp, ignoreNote.trim());
                                  setIgnoringId(null);
                                }}
                                className="text-xs px-3 py-1 rounded bg-gray-900 text-white font-semibold disabled:opacity-40"
                              >
                                Save
                              </button>
                              <button
                                onClick={() => setIgnoringId(null)}
                                className="text-xs px-2 py-1 rounded border border-gray-200 text-gray-500"
                              >
                                Cancel
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </>
          )}

          {ignored.length > 0 && (
            <>
              <div className="bg-gray-100 px-3 py-1.5 font-medium text-gray-700 border-t border-gray-200">
                Ignored Square payments ({fmt(recon.ignoredTotal)}), not counted
                against the balance
              </div>
              <table className="w-full bg-white">
                <tbody className="divide-y divide-gray-100">
                  {ignored.map((ig) => (
                    <tr key={ig._id} className="text-gray-600">
                      <td className="px-3 py-1.5 text-gray-500 w-24">
                        {ig.dateKey}
                      </td>
                      <td className="px-3 py-1.5 font-semibold w-24 text-right">
                        {fmt(ig.amount)}
                      </td>
                      <td className="px-3 py-1.5 italic">{ig.note}</td>
                      <td className="px-3 py-1.5 text-right">
                        <button
                          onClick={() => onUnignore(ig._id)}
                          className="text-[11px] text-gray-400 hover:text-red-600"
                        >
                          Undo
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}

          {manualMatches.length > 0 && (
            <>
              <div className="bg-blue-100 px-3 py-1.5 font-medium text-blue-800 border-t border-blue-200">
                Manually linked (split-card payments)
              </div>
              <table className="w-full bg-white">
                <tbody className="divide-y divide-gray-100">
                  {manualMatches.map((mm) => (
                    <tr key={mm._id} className="text-blue-800">
                      <td className="px-3 py-1.5 text-gray-500">
                        {mm.dateKey}
                      </td>
                      <td className="px-3 py-1.5 font-mono">#{mm.receiptNo}</td>
                      <td className="px-3 py-1.5">{mm.customer}</td>
                      <td className="px-3 py-1.5 text-gray-500">
                        {mm.squarePaymentIds.length} card
                        {mm.squarePaymentIds.length !== 1 ? "s" : ""}
                      </td>
                      <td className="px-3 py-1.5 text-right font-semibold">
                        {fmt(mm.amount)}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        <button
                          onClick={() =>
                            confirm(`Unlink receipt #${mm.receiptNo}?`) &&
                            onUnlink(mm._id)
                          }
                          className="text-[11px] text-gray-400 hover:text-red-600"
                        >
                          Unlink
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Calendar ─────────────────────────────────────────────────────────────────

function MonthCalendar({
  days,
  squareByDate,
  selectedDate,
  onSelectDay,
  recon,
}: {
  days: DaySummary[];
  squareByDate: Record<string, SquareDayData>;
  selectedDate: string;
  onSelectDay: (dateKey: string) => void;
  recon: GlobalReconciliation | null;
}) {
  const dayMap = new Map(days.map((d) => [d.dateKey, d]));
  const squareLoaded = Object.keys(squareByDate).length > 0;
  const year =
    days.length > 0
      ? parseInt(days[0].dateKey.split("-")[0])
      : new Date().getFullYear();
  const month =
    days.length > 0
      ? parseInt(days[0].dateKey.split("-")[1]) - 1
      : new Date().getMonth();
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  // Same per-transaction check as the day list below
  const payAmt = new Map<string, number>();
  Object.values(squareByDate).forEach((d) =>
    (d.payments || []).forEach((p) => payAmt.set(p.id, p.amount)),
  );

  const getStatus = (dateKey: string) => {
    const day = dayMap.get(dateKey);
    if (!day || !squareLoaded) return "no-data";
    if (recon) {
      const dayMatched = recon.matched.filter((m) => m.dateKey === dateKey);
      const notInSquare = recon.unmatchedCSV.some((r) => r.dateKey === dateKey);
      const noReceipt = recon.unmatchedSquare.some(
        (sp) => toCST(sp.createdAt) === dateKey,
      );
      if (!dayMatched.length && !notInSquare && !noReceipt) return "no-data";
      const wrong = dayMatched.some((m) => {
        if (m.wrongAuth) return true;
        const sq = (m.squarePaymentId || "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
          .reduce((s, id) => s + (payAmt.get(id) || 0), 0);
        return Math.abs(sq - m.amount) >= 0.02;
      });
      return notInSquare || noReceipt || wrong ? "mismatch" : "match";
    }
    const csvCC = day.byMethod["Credit Card"] || 0;
    if (!squareByDate[dateKey] || csvCC === 0) return "no-data";
    const squareGross = squareByDate[dateKey]?.grossAmount || 0;
    const grossDiff = squareGross - csvCC;
    const squarePayments = squareByDate[dateKey]?.payments || [];
    const allCsvReceipts = days.flatMap((d) =>
      d.receipts.filter(
        (r) => r.methods.includes("Credit Card") && !r.isVoided,
      ),
    );
    const shifted = squarePayments.reduce((s, sp) => {
      const m = allCsvReceipts.find((r) => {
        if (r.dateKey === dateKey) return false;
        return (r.referenceNo || "")
          .split(/[\/,+;&]+/)
          .map((c) => c.trim())
          .filter(Boolean)
          .some((code) => normalizeAuth(sp.authCode) === normalizeAuth(code));
      });
      return m ? s + sp.amount : s;
    }, 0);
    // CSV receipts on this day whose Square payments landed on other days
    const allSquarePayments = days.flatMap(
      (d) => squareByDate[d.dateKey]?.payments || [],
    );
    const csvClaimedElsewhere =
      days
        .find((d) => d.dateKey === dateKey)
        ?.receipts.filter(
          (r) => r.methods.includes("Credit Card") && !r.isVoided,
        )
        .reduce((total, r) => {
          const codes = (r.referenceNo || "")
            .split(/[\/,+;&]+/)
            .map((c) => c.trim())
            .filter(Boolean);
          if (!codes.length) return total;
          const crossDay = allSquarePayments.find((sp) => {
            const spDate = toCST(sp.createdAt);
            if (spDate === dateKey) return false;
            return codes.some(
              (code) => normalizeAuth(sp.authCode) === normalizeAuth(code),
            );
          });
          return crossDay
            ? total +
                r.rows
                  .filter((row) => row.method === "Credit Card")
                  .reduce((s, row) => s + row.total, 0)
            : total;
        }, 0) || 0;

    const trueGrossDiff =
      grossDiff + csvClaimedElsewhere - (grossDiff > 0 ? shifted : -shifted);
    return Math.abs(trueGrossDiff) < 0.5 ? "match" : "mismatch";
  };

  return (
    <div className="bg-white rounded-xl shadow-sm p-4 mb-4">
      <div className="grid grid-cols-7 gap-0.5 mb-0.5">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
          <div key={d} className="text-center text-xs text-gray-400 py-1">
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-0.5">
        {Array.from({ length: firstDay }).map((_, i) => (
          <div key={`e-${i}`} className="h-16 rounded bg-gray-50" />
        ))}
        {Array.from({ length: daysInMonth }).map((_, i) => {
          const d = i + 1;
          const dateKey = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
          const day = dayMap.get(dateKey);
          const status = getStatus(dateKey);
          const isSelected = selectedDate === dateKey;
          return (
            <button
              key={dateKey}
              onClick={() =>
                day && onSelectDay(selectedDate === dateKey ? "all" : dateKey)
              }
              className={`h-16 rounded p-1.5 text-left transition text-xs border-l-2 ${
                isSelected ? "ring-2 ring-blue-400" : ""
              } ${
                !day
                  ? "bg-gray-50 cursor-default border-transparent"
                  : status === "match"
                    ? "bg-green-50 border-green-500 hover:bg-green-100 cursor-pointer"
                    : status === "mismatch"
                      ? "bg-red-50 border-red-400 hover:bg-red-100 cursor-pointer"
                      : "bg-white border-gray-200 hover:bg-gray-50 cursor-pointer"
              }`}
            >
              <div
                className={`font-medium mb-0.5 ${!day ? "text-gray-300" : "text-gray-600"}`}
              >
                {d}
              </div>
              {day && (
                <>
                  <div
                    className="font-semibold text-gray-900 truncate"
                    style={{ fontSize: "10px" }}
                  >
                    {fmt(day.grandTotal)}
                  </div>
                  <div className="text-gray-400" style={{ fontSize: "10px" }}>
                    {day.receipts.length}r
                  </div>
                </>
              )}
            </button>
          );
        })}
      </div>
      <div className="flex gap-4 mt-3 text-xs text-gray-500">
        <span className="flex items-center gap-1">
          <span className="w-2.5 h-2.5 rounded-sm bg-green-200 inline-block" />
          Match
        </span>
        <span className="flex items-center gap-1">
          <span className="w-2.5 h-2.5 rounded-sm bg-red-100 inline-block" />
          Mismatch
        </span>
        <span className="flex items-center gap-1">
          <span className="w-2.5 h-2.5 rounded-sm bg-gray-100 inline-block" />
          No Square data
        </span>
        <span className="text-gray-400 ml-auto">
          Click a day to filter · click again to clear
        </span>
      </div>
    </div>
  );
}

// ─── Day Block ────────────────────────────────────────────────────────────────

function DayBlock({
  day,
  onSaveReceipt,
  squareByDate,
  squarePayouts,
  allDays,
  recon,
  onLink,
  onIgnore,
  carrier,
  onCarrierVerify,
  onCarrierUndo,
  squareVerified,
}: {
  day: DaySummary;
  onSaveReceipt: (
    id: string,
    rows: ReceiptRow[],
    notes: string,
  ) => Promise<void>;
  squareByDate: Record<string, SquareDayData>;
  squarePayouts: PayoutWithEntries[];
  allDays: DaySummary[];
  recon: GlobalReconciliation | null;
  onLink: (r: MatchedReceipt, ids: string[]) => Promise<void>;
  onIgnore: (sp: UnmatchedSquarePayment, note: string) => Promise<void>;
  carrier?: Map<string, CarrierMatch[]>;
  onCarrierVerify?: (
    r: Receipt,
    carrier: string,
    note: string,
  ) => Promise<void>;
  onCarrierUndo?: (id: string) => Promise<void>;
  squareVerified?: Map<string, { _id: string; note: string }>;
}) {
  const [collapsed, setCollapsed] = useState(true);
  const [linking, setLinking] = useState<string | null>(null);
  const [noting, setNoting] = useState<string | null>(null);
  const [note, setNote] = useState("");

  // Per-receipt Square match (card receipts only)
  const payAmt = new Map<string, number>();
  Object.values(squareByDate).forEach((d) =>
    (d.payments || []).forEach((p) => payAmt.set(p.id, p.amount)),
  );
  const matchOf = new Map<
    string,
    {
      ok: boolean;
      square: number;
      cards: number;
      off: boolean;
      how: string;
      wrongAuth?: { typed: string; correct: string };
      r: MatchedReceipt;
    }
  >();
  if (recon) {
    recon.matched
      .filter((m) => m.dateKey === day.dateKey)
      .forEach((m) => {
        const ids = (m.squarePaymentId || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const sq = ids.reduce((s, id) => s + (payAmt.get(id) || 0), 0);
        matchOf.set(m.receiptNo, {
          ok: true,
          square: sq,
          cards: ids.length,
          off: Math.abs(sq - m.amount) >= 0.02,
          how:
            (m.matchedBy === "reference"
              ? "Matched by auth code"
              : m.matchedBy === "amount"
                ? "Matched by amount"
                : "Linked by staff") + (m.note ? ` · ${m.note}` : ""),
          wrongAuth: m.wrongAuth,
          r: m,
        });
      });
    recon.unmatchedCSV
      .filter((m) => m.dateKey === day.dateKey)
      .forEach((m) =>
        matchOf.set(m.receiptNo, {
          ok: false,
          square: 0,
          cards: 0,
          off: false,
          how: "",
          r: m,
        }),
      );
  }
  const notInSquare = [...matchOf.values()].filter((m) => !m.ok).length;
  const amountOff = [...matchOf.values()].filter((m) => m.ok && m.off).length;
  const wrongAuth = [...matchOf.values()].filter((m) => m.wrongAuth).length;
  const extraSquare = recon
    ? recon.unmatchedSquare.filter((sp) => toCST(sp.createdAt) === day.dateKey)
    : [];
  const reconPill = recon ? (
    notInSquare || extraSquare.length || amountOff || wrongAuth ? (
      <span className="text-xs px-1.5 py-0.5 bg-red-100 text-red-700 rounded font-semibold">
        ⚠{" "}
        {[
          notInSquare ? `${notInSquare} not in Square` : "",
          extraSquare.length
            ? `${extraSquare.length} in Square, no receipt`
            : "",
          amountOff ? `${amountOff} amount differs` : "",
          wrongAuth ? `${wrongAuth} wrong auth #` : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    ) : matchOf.size > 0 ? (
      <span className="text-xs px-1.5 py-0.5 bg-green-100 text-green-700 rounded">
        ✓ all {matchOf.size} cards in Square
      </span>
    ) : null
  ) : null;
  // Did each carrier draft what we collected for it?
  const carrierAll = day.receipts
    .filter((r) => !r.isVoided)
    .flatMap((r) => carrier?.get(`${r.receiptNo}_${r.dateKey}`) || []);
  const cMissing = carrierAll.filter((m) => m.status === "missing").length;
  const cWaiting = carrierAll.filter((m) => m.status === "waiting").length;
  const cCharged = carrierAll.filter(
    (m) => m.status === "charged" || m.status === "verified",
  ).length;
  const cUnknown = carrierAll.filter((m) => m.status === "unknown").length;
  const cDiffers = carrierAll.filter((m) => m.status === "differs").length;
  const carrierPill = !carrierAll.length ? null : cMissing ? (
    <span className="text-xs px-1.5 py-0.5 bg-red-100 text-red-700 rounded font-semibold">
      ⚠ {cMissing} not charged by carrier
    </span>
  ) : cDiffers ? (
    <span className="text-xs px-1.5 py-0.5 bg-orange-100 text-orange-800 rounded font-semibold">
      ≠ {cDiffers} carrier amount different
    </span>
  ) : cUnknown ? (
    <span className="text-xs px-1.5 py-0.5 bg-amber-100 text-amber-800 rounded font-semibold">
      ? {cUnknown} carrier can&apos;t be checked
    </span>
  ) : cWaiting ? (
    <span className="text-xs px-1.5 py-0.5 bg-gray-100 text-gray-600 rounded">
      ⏳ {cWaiting} carrier waiting{cCharged ? ` · ${cCharged} charged` : ""}
    </span>
  ) : (
    <span className="text-xs px-1.5 py-0.5 bg-green-100 text-green-700 rounded">
      ✓ carriers charged {cCharged}
    </span>
  );
  const csvCCTotal = day.byMethod["Credit Card"] || 0;
  const allCsvReceipts = allDays.flatMap((d) =>
    d.receipts.filter((r) => r.methods.includes("Credit Card") && !r.isVoided),
  );

  const statusPill =
    squareByDate[day.dateKey] && csvCCTotal > 0
      ? (() => {
          const squareGross = squareByDate[day.dateKey]?.grossAmount || 0;
          const grossDiff = squareGross - csvCCTotal;
          const squarePayments = squareByDate[day.dateKey]?.payments || [];
          const shifted = squarePayments.reduce((s, sp) => {
            const m = allCsvReceipts.find((r) => {
              if (r.dateKey === day.dateKey) return false;
              return (r.referenceNo || "")
                .split(/[\/,+;&]+/)
                .map((c) => c.trim())
                .filter(Boolean)
                .some(
                  (code) => normalizeAuth(sp.authCode) === normalizeAuth(code),
                );
            });
            return m ? s + sp.amount : s;
          }, 0);
          const csvClaimedElsewhere = allCsvReceipts
            .filter((r) => r.dateKey === day.dateKey)
            .reduce((total, r) => {
              const codes = (r.referenceNo || "")
                .split(/[\/,+;&]+/)
                .map((c) => c.trim())
                .filter(Boolean);
              if (!codes.length) return total;
              const crossDay = Object.values(squareByDate)
                .flatMap((d) => d.payments || [])
                .find((sp) => {
                  const spDate = toCST(sp.createdAt);
                  if (spDate === day.dateKey) return false;
                  return codes.some(
                    (code) =>
                      normalizeAuth(sp.authCode) === normalizeAuth(code),
                  );
                });
              return crossDay
                ? total +
                    r.rows
                      .filter((row) => row.method === "Credit Card")
                      .reduce((s, row) => s + row.total, 0)
                : total;
            }, 0);
          const trueGrossDiff =
            grossDiff +
            csvClaimedElsewhere -
            (grossDiff > 0 ? shifted : -shifted);
          return Math.abs(trueGrossDiff) < 0.5 ? (
            <span className="text-xs px-1.5 py-0.5 bg-green-100 text-green-700 rounded">
              ✓ match
            </span>
          ) : (
            <span className="text-xs px-1.5 py-0.5 bg-red-100 text-red-700 rounded">
              ⚠ mismatch
            </span>
          );
        })()
      : null;

  return (
    <div className="mb-3">
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="w-full flex items-center justify-between mb-2"
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <h2 className="text-base font-semibold text-gray-900">
            {day.dateLabel}
          </h2>
          <span className="text-sm text-gray-400">
            {day.receipts.length} receipt{day.receipts.length !== 1 ? "s" : ""}
          </span>
          {reconPill ?? statusPill}
          {carrierPill}
          <div className="flex flex-wrap gap-1 ml-1">
            {Object.entries(day.byMethod)
              .filter(([, v]) => v > 0)
              .sort((a, b) => b[1] - a[1])
              .map(([method]) => (
                <span
                  key={method}
                  className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${METHOD_COLOR[method] || "bg-gray-100 text-gray-600"}`}
                  title={`${method}: ${fmt(day.byMethod[method])}`}
                >
                  {METHOD_SHORT[method] || method}
                </span>
              ))}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-base font-bold text-gray-900">
            {fmt(day.grandTotal)}
          </span>
          <ChevronDown
            className={`w-4 h-4 text-gray-400 transition-transform ${collapsed ? "-rotate-90" : ""}`}
          />
        </div>
      </button>
      {!collapsed && (
        <>
          <div className="space-y-2 mb-3">
            {day.receipts.map((r) => {
              const m = matchOf.get(r.receiptNo);
              return (
                <div key={r._id ?? `${r.receiptNo}_${r.custId}`}>
                  <ReceiptCard
                    receipt={r}
                    onSave={onSaveReceipt}
                    match={m}
                    carrier={carrier?.get(`${r.receiptNo}_${r.dateKey}`)}
                    onCarrierVerify={
                      onCarrierVerify && ((c, n) => onCarrierVerify(r, c, n))
                    }
                    onCarrierUndo={onCarrierUndo}
                    squareNote={squareVerified?.get(
                      `${r.receiptNo}_${r.dateKey}`,
                    )}
                    onLink={() =>
                      setLinking(linking === r.receiptNo ? null : r.receiptNo)
                    }
                  />
                  {m && !m.ok && linking === r.receiptNo && recon && (
                    <div className="mt-1">
                      <LinkPicker
                        receipt={m.r}
                        pool={recon.unmatchedSquare}
                        onCancel={() => setLinking(null)}
                        onSave={async (ids) => {
                          await onLink(m.r, ids);
                          setLinking(null);
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {/* Paid in Square, but no Matrix receipt */}
            {extraSquare.map((sp) => (
              <div
                key={sp.id}
                className="border border-orange-300 bg-orange-50 rounded-lg px-4 py-2.5 text-sm"
              >
                <div className="flex items-center gap-3">
                  <span className="text-xs text-orange-500 font-mono w-12 flex-shrink-0">
                    —
                  </span>
                  <span className="flex-1 min-w-0 text-orange-800">
                    <b>Paid in Square, no Matrix receipt</b>
                    <span className="block text-xs text-orange-700">
                      Was the bill paid in the company and Matrix?
                    </span>
                  </span>
                  <button
                    onClick={() => {
                      setNoting(noting === sp.id ? null : sp.id);
                      setNote("");
                    }}
                    className="text-xs px-2 py-0.5 rounded border border-orange-300 text-orange-700 bg-white hover:bg-orange-100 flex-shrink-0"
                  >
                    Not an issue
                  </button>
                  <span className="text-xs text-gray-400 w-16 text-right flex-shrink-0">
                    {new Date(sp.createdAt).toLocaleTimeString("en-US", {
                      timeZone: "America/Chicago",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    })}
                  </span>
                  <span className="font-semibold w-24 text-right flex-shrink-0 text-orange-800">
                    {fmt(sp.amount)}
                  </span>
                  <span className="w-[22px] flex-shrink-0" />
                </div>
                {noting === sp.id && (
                  <div className="mt-2 flex gap-2">
                    <input
                      autoFocus
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onKeyDown={async (e) => {
                        if (e.key === "Enter" && note.trim()) {
                          await onIgnore(sp, note.trim());
                          setNoting(null);
                        }
                      }}
                      placeholder="Why? e.g. refunded, receipt made next day #…"
                      className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 bg-white"
                    />
                    <button
                      disabled={!note.trim()}
                      onClick={async () => {
                        await onIgnore(sp, note.trim());
                        setNoting(null);
                      }}
                      className="text-xs px-3 py-1 rounded bg-gray-800 text-white disabled:opacity-40"
                    >
                      Save
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 flex flex-wrap items-center gap-4 text-sm mb-2">
            <div>
              <span className="text-blue-600 text-xs">Premium</span>
              <p className="font-semibold text-blue-900">
                {fmt(day.totalPremium)}
              </p>
            </div>
            <div>
              <span className="text-blue-600 text-xs">Agency fees</span>
              <p className="font-semibold text-blue-900">
                {fmt(day.totalFees)}
              </p>
            </div>
            <div className="h-8 w-px bg-blue-200" />
            {Object.entries(day.byMethod)
              .sort((a, b) => b[1] - a[1])
              .map(([method, total]) => (
                <div key={method} className="flex items-center gap-1.5">
                  <Badge method={method} />
                  <span className="font-semibold text-gray-800">
                    {fmt(total)}
                  </span>
                </div>
              ))}
          </div>
        </>
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

function getMonthKey(year: number, month: number) {
  return `${year}-${String(month + 1).padStart(2, "0")}`;
}

function getMonthLabel(year: number, month: number) {
  return new Date(year, month, 1).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
}

// ─── Daily Settlement Table ───────────────────────────────────────────────────

function DailySettlementTable({
  days,
  squareByDate,
  squarePayouts,
  sentPayouts,
  plaidTransactions,
  monthKey,
}: {
  days: DaySummary[];
  squareByDate: Record<string, SquareDayData>;
  squarePayouts: PayoutWithEntries[];
  sentPayouts: {
    id: string;
    status: string;
    amount: number;
    updatedAt: string;
  }[];
  plaidTransactions: any[];
  monthKey: string;
}) {
  const [open, setOpen] = useState(false);

  // Build map: effectiveAt date → payout info
  // Build map: payment date → payout (using actual entry effectiveAt)
  // Multiple days can share one payout (weekends get bundled)
  const payoutByArrival = new Map<
    string,
    {
      arrivalDate: string;
      netAmount: number;
      payoutId: string;
      status: string;
      paymentDates: string[];
    }
  >();

  squarePayouts.forEach((p) => {
    const paymentDates = [
      ...new Set(
        p.entries
          .filter((e) => e.type === "CHARGE")
          .map((e) => toCST(e.effectiveAt)),
      ),
    ];
    const key = p.id;
    payoutByArrival.set(key, {
      arrivalDate: p.arrivalDate,
      netAmount: p.netAmount,
      payoutId: p.id,
      status: "PAID",
      paymentDates,
    });
  });

  // Map each payment date → its payout
  const entryDateToPayoutMap = new Map<
    string,
    { arrivalDate: string; netAmount: number; payoutId: string; status: string }
  >();
  payoutByArrival.forEach((payout) => {
    payout.paymentDates.forEach((d) => {
      entryDateToPayoutMap.set(d, {
        arrivalDate: payout.arrivalDate,
        netAmount: payout.netAmount,
        payoutId: payout.payoutId,
        status: payout.status,
      });
    });
  });

  // SENT payouts
  sentPayouts.forEach((p) => {
    const d = p.updatedAt.split("T")[0];
    if (!entryDateToPayoutMap.has(d)) {
      entryDateToPayoutMap.set(d, {
        arrivalDate: d,
        netAmount: p.amount,
        payoutId: p.id,
        status: "SENT",
      });
    }
  });

  // Square deposits from Plaid — negative = money coming IN
  const squarePlaidDeposits = plaidTransactions.filter((tx) => {
    const name = (tx.name || "").toLowerCase();
    return (name.includes("square") || name.includes("sq *")) && tx.amount < 0;
  });

  // Track used Plaid txs AND verified payouts to prevent double-matching
  const verifiedPayoutIds = new Set<string>();
  const usedPlaidTxIds = new Set<string>();

  function findPlaidMatch(
    arrivalDate: string,
    netAmount: number,
    payoutId: string,
  ) {
    // Already verified this specific payout
    if (verifiedPayoutIds.has(payoutId)) return "already_verified";
    const match = squarePlaidDeposits.find(
      (tx) =>
        !usedPlaidTxIds.has(tx.transaction_id || tx.name + tx.date) &&
        tx.date === arrivalDate &&
        Math.abs(Math.abs(tx.amount) - netAmount) < 2.0,
    );
    if (match) {
      verifiedPayoutIds.add(payoutId);
      usedPlaidTxIds.add(match.transaction_id || match.name + match.date);
      return match;
    }
    return null;
  }

  // Get all days that have CC activity
  const ccDays = days
    .filter(
      (d) =>
        d.dateKey.startsWith(monthKey) && (d.byMethod["Credit Card"] || 0) > 0,
    )
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey));

  // Build actual gross/fee per payment date from payout entries
  const actualByPaymentDate = new Map<
    string,
    { gross: number; fees: number; net: number }
  >();
  squarePayouts.forEach((p) => {
    p.entries
      .filter((e) => e.type === "CHARGE")
      .forEach((e) => {
        const d = toCST(e.effectiveAt);
        const existing = actualByPaymentDate.get(d) || {
          gross: 0,
          fees: 0,
          net: 0,
        };
        actualByPaymentDate.set(d, {
          gross: existing.gross + e.grossAmount,
          fees: existing.fees + Math.abs(e.feeAmount),
          net: existing.net + e.netAmount,
        });
      });
  });

  let totalCC = 0,
    totalFees = 0,
    totalNet = 0,
    totalVerified = 0,
    totalInTransit = 0;
  const countedSentPayoutIds = new Set<string>();

  const rows = ccDays.map((day) => {
    const ccAmount = day.byMethod["Credit Card"] || 0;
    const actual = actualByPaymentDate.get(day.dateKey);
    // Fee rate from actual payout entries if available, else blended estimate
    const feeRate =
      actual && actual.gross > 0 ? actual.fees / actual.gross : 0.0302;
    // Always base fee and net on ccAmount so the row is consistent
    const estimatedFee = ccAmount * feeRate;
    const estimatedNet = ccAmount - estimatedFee;

    const payoutInfo = entryDateToPayoutMap.get(day.dateKey);
    const plaidResult = payoutInfo
      ? findPlaidMatch(
          payoutInfo.arrivalDate,
          payoutInfo.netAmount,
          payoutInfo.payoutId,
        )
      : null;
    const plaidMatch =
      plaidResult === "already_verified" ? "already_verified" : plaidResult;

    totalCC += ccAmount;
    totalFees += estimatedFee;
    totalNet += estimatedNet;

    if (plaidMatch && plaidMatch !== "already_verified") {
      totalVerified += Math.abs((plaidMatch as any).amount);
    } else if (plaidMatch !== "already_verified") {
      if (payoutInfo?.status === "SENT") {
        if (!countedSentPayoutIds.has(payoutInfo.payoutId)) {
          totalInTransit += payoutInfo.netAmount;
          countedSentPayoutIds.add(payoutInfo.payoutId);
        }
      } else if (!payoutInfo) {
        totalInTransit += estimatedNet;
      }
    }

    return {
      day,
      ccAmount,
      estimatedFee,
      estimatedNet,
      payoutInfo,
      plaidMatch,
    };
  });

  return (
    <div className="bg-white rounded-xl shadow-sm p-5 mb-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">
            Daily Settlement Ledger
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            CC collected → Square fees → net sent to Chase
          </p>
        </div>
        <button
          onClick={() => setOpen(!open)}
          className="p-1 hover:bg-gray-100 rounded"
        >
          <ChevronDown
            className={`w-4 h-4 text-gray-400 transition-transform ${open ? "" : "-rotate-90"}`}
          />
        </button>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-4 gap-3 mb-4">
        <div className="rounded-lg bg-blue-50 border border-blue-100 p-3">
          <p className="text-xs text-blue-600 mb-0.5">Total CC collected</p>
          <p className="text-lg font-bold text-gray-900">{fmt(totalCC)}</p>
        </div>
        <div className="rounded-lg bg-red-50 border border-red-100 p-3">
          <p className="text-xs text-red-600 mb-0.5">Square fees (actual)</p>
          <p className="text-lg font-bold text-red-600">−{fmt(totalFees)}</p>
          <p className="text-[10px] text-red-400">From payout entries</p>
        </div>
        <div className="rounded-lg bg-green-50 border border-green-100 p-3">
          <p className="text-xs text-green-600 mb-0.5">Verified in Chase</p>
          <p className="text-lg font-bold text-green-700">
            {fmt(totalVerified)}
          </p>
          <p className="text-[10px] text-green-500">Matched via Plaid</p>
        </div>
        <div className="rounded-lg bg-amber-50 border border-amber-100 p-3">
          <p className="text-xs text-amber-600 mb-0.5">In transit / pending</p>
          <p className="text-lg font-bold text-amber-600">
            {fmt(totalInTransit)}
          </p>
          <p className="text-[10px] text-amber-400">
            {countedSentPayoutIds.size > 0
              ? `${countedSentPayoutIds.size} payouts sent to Chase`
              : "Unbatched at Square"}
          </p>
        </div>
      </div>

      {open && (
        <div className="border border-gray-100 rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 text-gray-500 border-b border-gray-100">
                <th className="px-3 py-2 text-left">Date</th>
                <th className="px-3 py-2 text-right">CC collected</th>
                <th className="px-3 py-2 text-right">Square fee (actual)</th>
                <th className="px-3 py-2 text-right">Net to bank</th>
                <th className="px-3 py-2 text-center">Deposit date</th>
                <th className="px-3 py-2 text-center">Bank status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rows.map(
                ({
                  day,
                  ccAmount,
                  estimatedFee,
                  estimatedNet,
                  payoutInfo,
                  plaidMatch,
                }) => (
                  <tr key={day.dateKey} className="hover:bg-gray-50">
                    <td className="px-3 py-2 text-gray-700 font-medium">
                      {new Date(day.dateKey + "T12:00:00").toLocaleDateString(
                        "en-US",
                        {
                          month: "short",
                          day: "numeric",
                          weekday: "short",
                        },
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-medium text-gray-900">
                      {fmt(ccAmount)}
                    </td>
                    <td className="px-3 py-2 text-right text-red-600">
                      −{fmt(estimatedFee)}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold text-gray-800">
                      {fmt(estimatedNet)}
                    </td>
                    <td className="px-3 py-2 text-center text-gray-500">
                      {payoutInfo ? payoutInfo.arrivalDate : "—"}
                    </td>
                    <td className="px-3 py-2 text-center">
                      {plaidMatch === "already_verified" ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-green-100 text-green-700 rounded text-[10px] font-medium">
                          <CheckCircle className="w-2.5 h-2.5" /> Bundled ✓
                        </span>
                      ) : plaidMatch ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-green-100 text-green-700 rounded text-[10px] font-medium">
                          <CheckCircle className="w-2.5 h-2.5" /> Verified
                        </span>
                      ) : payoutInfo?.status === "SENT" ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded text-[10px] font-medium">
                          <Clock className="w-2.5 h-2.5" /> Sent
                        </span>
                      ) : payoutInfo?.status === "PAID" ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded text-[10px] font-medium">
                          <AlertTriangle className="w-2.5 h-2.5" /> No Plaid
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 bg-gray-100 text-gray-500 rounded text-[10px]">
                          Pending
                        </span>
                      )}
                    </td>
                  </tr>
                ),
              )}
              {/* Totals */}
              <tr className="border-t-2 border-gray-200 bg-gray-50 font-semibold">
                <td className="px-3 py-2 text-gray-700">Total</td>
                <td className="px-3 py-2 text-right">{fmt(totalCC)}</td>
                <td className="px-3 py-2 text-right text-red-600">
                  −{fmt(totalFees)}
                </td>
                <td className="px-3 py-2 text-right">{fmt(totalNet)}</td>
                <td className="px-3 py-2" />
                <td className="px-3 py-2 text-center text-green-700">
                  {fmt(totalVerified)} verified
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PayoutBreakdownTable({
  squarePayouts,
  totalGross,
  totalFees,
  totalNet,
  blendedRate,
}: {
  squarePayouts: PayoutWithEntries[];
  totalGross: number;
  totalFees: number;
  totalNet: number;
  blendedRate: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border border-gray-100 rounded-lg overflow-hidden">
      <div className="bg-gray-50 px-3 py-2 text-xs font-medium text-gray-600 flex items-center justify-between">
        <span>Payout breakdown — each deposit to your Chase account</span>
        <div className="flex items-center gap-2">
          <span className="text-green-600 font-medium">✓ All settled</span>
          <button
            onClick={() => setOpen(!open)}
            className="p-0.5 hover:bg-gray-200 rounded"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 text-gray-500 transition-transform ${open ? "" : "-rotate-90"}`}
            />
          </button>
        </div>
      </div>
      {open && (
        <table className="w-full text-xs">
          <thead>
            <tr className="text-gray-500 border-b border-gray-100">
              <th className="px-3 py-2 text-left">Arrival date</th>
              <th className="px-3 py-2 text-right">Gross collected</th>
              <th className="px-3 py-2 text-right">Square fees</th>
              <th className="px-3 py-2 text-right">Rate</th>
              <th className="px-3 py-2 text-right">Net deposited</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {squarePayouts
              .sort((a, b) => b.arrivalDate.localeCompare(a.arrivalDate))
              .map((p) => {
                const pGross = p.entries
                  .filter((e) => e.type === "CHARGE")
                  .reduce((s, e) => s + (e.grossAmount || 0), 0);
                const pFees = p.entries
                  .filter((e) => e.type === "CHARGE")
                  .reduce((s, e) => s + Math.abs(e.feeAmount || 0), 0);
                const pNet = p.netAmount || 0;
                const pRate = pGross > 0 ? (pFees / pGross) * 100 : 0;
                return (
                  <tr key={p.id} className="hover:bg-gray-50">
                    <td className="px-3 py-2 text-gray-700 font-medium">
                      {p.arrivalDate}
                    </td>
                    <td className="px-3 py-2 text-right text-gray-900">
                      {fmt(pGross)}
                    </td>
                    <td className="px-3 py-2 text-right text-red-600">
                      −{fmt(pFees)}
                    </td>
                    <td className="px-3 py-2 text-right text-gray-400">
                      {pRate.toFixed(2)}%
                    </td>
                    <td className="px-3 py-2 text-right font-semibold text-green-700">
                      {fmt(pNet)}
                    </td>
                  </tr>
                );
              })}
            <tr className="border-t-2 border-gray-200 bg-gray-50 font-semibold">
              <td className="px-3 py-2 text-gray-700">Total</td>
              <td className="px-3 py-2 text-right">{fmt(totalGross)}</td>
              <td className="px-3 py-2 text-right text-red-600">
                −{fmt(totalFees)}
              </td>
              <td className="px-3 py-2 text-right text-gray-500">
                {blendedRate.toFixed(2)}%
              </td>
              <td className="px-3 py-2 text-right text-green-700">
                {fmt(totalNet)}
              </td>
            </tr>
          </tbody>
        </table>
      )}
    </div>
  );
}

function MonthEndEstimate({
  days,
  monthKey,
  totalRevenue,
  totalPremium,
  totalFees,
  monthCommission,
}: {
  days: DaySummary[];
  monthKey: string;
  totalRevenue: number;
  totalPremium: number;
  totalFees: number;
  monthCommission: number;
}) {
  const now = new Date();
  if (monthKey !== getMonthKey(now.getFullYear(), now.getMonth())) return null;

  const [y, m] = monthKey.split("-").map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const dataDays = days
    .filter((d) => d.dateKey.startsWith(monthKey))
    .map((d) => parseInt(d.dateKey.slice(8), 10));
  if (!dataDays.length) return null;
  const lastDataDay = Math.max(...dataDays);

  // Office is open Mon–Sat
  const openDays = (from: number, to: number) => {
    let n = 0;
    for (let d = from; d <= to; d++)
      if (new Date(y, m - 1, d).getDay() !== 0) n++;
    return n;
  };
  const elapsed = openDays(1, lastDataDay);
  const total = openDays(1, daysInMonth);
  if (!elapsed) return null;
  const f = total / elapsed;

  const cards = [
    { label: "Collected", value: totalRevenue * f, color: "text-gray-900" },
    { label: "Premium", value: totalPremium * f, color: "text-blue-700" },
    { label: "Agency fees", value: totalFees * f, color: "text-green-700" },
    {
      label: "Gross revenue",
      value: totalFees * f + monthCommission,
      color: "text-gray-900",
    },
  ];

  return (
    <div className="mb-4 pb-4 border-b border-gray-100">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-semibold text-gray-700">
          📈 Month-end estimate
        </p>
        <p className="text-[10px] text-gray-400">
          {elapsed} of {total} business days (Mon–Sat) · data through{" "}
          {new Date(y, m - 1, lastDataDay).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
          })}
        </p>
      </div>
      <div className="grid grid-cols-4 gap-3">
        {cards.map((c) => (
          <div
            key={c.label}
            className="rounded-lg bg-gray-50 border border-dashed border-gray-200 p-3"
          >
            <p className="text-xs text-gray-500 mb-0.5">{c.label}</p>
            <p className={`text-lg font-bold ${c.color}`}>~{fmt(c.value)}</p>
          </div>
        ))}
      </div>
      <p className="text-[10px] text-gray-400 mt-1.5">
        Projected from the pace so far. Commission is included as received to
        date, not projected.
      </p>
    </div>
  );
}

export default function AccountingPage() {
  const now = new Date();
  const [viewYear, setViewYear] = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth());

  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [days, setDays] = useState<DaySummary[]>([]);
  // Last month's receipts: early-month drafts pay for them (only used by the carrier check)
  const [prevDays, setPrevDays] = useState<DaySummary[]>([]);
  // Carrier checks staff marked verified (with a note)
  const [carrierVerified, setCarrierVerified] = useState<
    { _id: string; note: string }[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState("");
  const [selectedDate, setSelectedDate] = useState("all");

  const [squareByDate, setSquareByDate] = useState<
    Record<string, SquareDayData>
  >({});
  const [squarePayouts, setSquarePayouts] = useState<PayoutWithEntries[]>([]);
  const [squarePendingPayouts, setSquarePendingPayouts] = useState<
    {
      id: string;
      status: string;
      amount: number;
      updatedAt: string;
    }[]
  >([]);
  const [squareTotalInTransit, setSquareTotalInTransit] = useState(0);
  const [plaidTransactions, setPlaidTransactions] = useState<any[]>([]);
  const [squareLoading, setSquareLoading] = useState(false);
  const [squareError, setSquareError] = useState("");

  const [globalRecon, setGlobalRecon] = useState<GlobalReconciliation | null>(
    null,
  );
  const [manualMatches, setManualMatches] = useState<ManualMatch[]>([]);
  const [ignored, setIgnored] = useState<IgnoredPayment[]>([]);
  const [cashPayroll, setCashPayroll] = useState<CashPayrollEntry[]>([]);
  // Accounting's decisions on carrier deposits that aren't clearly commission
  const deposits = useDepositNotes();
  const [referrals, setReferrals] = useState<CashPayrollEntry[]>([]);
  const [loans, setLoans] = useState<CashPayrollEntry[]>([]);

  const monthKey = getMonthKey(viewYear, viewMonth);
  // Carrier drafts in the bank (Plaid) matched to what we collected for each carrier
  const [carrierChecks, carrierDraftsUsed] = React.useMemo(() => {
    const used = new Set<any>();
    return [
      buildCarrierChecks([...prevDays, ...days], plaidTransactions, used),
      used,
    ] as const;
  }, [prevDays, days, plaidTransactions]);
  // Receipts of this month and last (a Zelle can come in a day or two later)
  const allReceipts = React.useMemo(
    () => [...prevDays, ...days].flatMap((d) => d.receipts),
    [prevDays, days],
  );
  // Referral paid / loans that staff picked in the bank check (shown in the cards)
  const bankEntries = React.useMemo(
    () =>
      ledgerEntries(
        classify(
          plaidTransactions,
          monthKey,
          carrierDraftsUsed,
          deposits.notes,
          allReceipts,
        ),
      ),
    [
      plaidTransactions,
      monthKey,
      carrierDraftsUsed,
      deposits.notes,
      allReceipts,
    ],
  );
  // Apply staff verifications: a verified check stays verified unless the carrier is charged
  const carrierShown = React.useMemo(() => {
    const byId = new Map<string, { _id: string; note: string }>();
    carrierVerified.forEach((v) => byId.set(v._id, v));
    const out = new Map<string, CarrierMatch[]>();
    carrierChecks.forEach((list, key) =>
      out.set(
        key,
        list.map((m) => {
          const v = byId.get(`${key}_${m.carrier}`);
          return v && m.status !== "charged"
            ? {
                ...m,
                status: "verified" as const,
                note: v.note,
                verifiedId: v._id,
              }
            : m;
        }),
      ),
    );
    return out;
  }, [carrierChecks, carrierVerified]);
  // "Not in Square" receipts staff checked and noted (saved like a carrier, as "Square")
  const squareVerified = React.useMemo(() => {
    const m = new Map<string, { _id: string; note: string }>();
    carrierVerified.forEach((v) => {
      if (v._id.endsWith("_Square"))
        m.set(v._id.slice(0, -"_Square".length), v);
    });
    return m;
  }, [carrierVerified]);
  const reconShown = React.useMemo(
    () =>
      globalRecon && {
        ...globalRecon,
        unmatchedCSV: globalRecon.unmatchedCSV.filter(
          (r) => !squareVerified.has(`${r.receiptNo}_${r.dateKey}`),
        ),
      },
    [globalRecon, squareVerified],
  );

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
      } else {
        setIsCheckingAuth(false);
      }
    } catch {
      localStorage.removeItem("admin_session");
      window.location.href = "/admin";
    }
  }, []);

  useEffect(() => {
    if (isCheckingAuth) return;
    loadFromDB();
    loadPlaidTransactions();
    loadManualMatches();
    loadIgnored();
    loadCashPayroll();
    loadCarrierVerified();
    loadReferrals();
    loadLoans();
    setSquareByDate({});
    setSquarePayouts([]);
    setGlobalRecon(null);
    setSelectedDate("all");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthKey, isCheckingAuth]);

  const loadManualMatches = async () => {
    try {
      const r = await fetch(
        `/api/accounting/manual-matches?month=${monthKey}`,
        {
          cache: "no-store",
        },
      );
      if (r.ok) setManualMatches((await r.json()).matches || []);
      else console.error("Couldn't load card links", r.status);
    } catch {
      /* silent */
    }
  };

  const loadCashPayroll = async () => {
    try {
      const r = await fetch(`/api/accounting/cash-payroll?month=${monthKey}`, {
        cache: "no-store",
      });
      if (r.ok) setCashPayroll((await r.json()).entries || []);
      else console.error("Couldn't load cash payroll", r.status);
    } catch {
      /* silent */
    }
  };

  // Load cash payroll on open and on every month change
  useEffect(() => {
    if (isCheckingAuth) return;
    loadCashPayroll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthKey, isCheckingAuth]);

  const addCashPayroll = async (e: {
    date: string;
    name: string;
    amount: number;
  }) => {
    const r = await fetch("/api/accounting/cash-payroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(e),
    });
    if (!r.ok)
      throw new Error(
        (await r.json().catch(() => ({}))).error || "Couldn't save",
      );
    await loadCashPayroll();
  };

  const loadReferrals = async () => {
    try {
      const r = await fetch(
        `/api/accounting/cash-payroll?month=${monthKey}&kind=referral`,
        { cache: "no-store" },
      );
      if (r.ok) setReferrals((await r.json()).entries || []);
      else console.error("Couldn't load referrals", r.status);
    } catch {
      /* silent */
    }
  };

  const addReferral = async (e: {
    date: string;
    name: string;
    amount: number;
  }) => {
    const r = await fetch("/api/accounting/cash-payroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...e, kind: "referral" }),
    });
    if (!r.ok)
      throw new Error(
        (await r.json().catch(() => ({}))).error || "Couldn't save",
      );
    await loadReferrals();
  };

  const deleteReferral = async (id: string) => {
    await fetch("/api/accounting/cash-payroll", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await loadReferrals();
  };

  // Loans given / paid back in cash (bank ones come from the Bank check)
  const loadLoans = async () => {
    try {
      const r = await fetch(
        `/api/accounting/cash-payroll?month=${monthKey}&kind=loan`,
        { cache: "no-store" },
      );
      if (r.ok) setLoans((await r.json()).entries || []);
      else console.error("Couldn't load loans", r.status);
    } catch {
      /* silent */
    }
  };

  const addLoan = async (e: {
    date: string;
    name: string;
    amount: number;
    kind?: string;
  }) => {
    const r = await fetch("/api/accounting/cash-payroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...e, kind: e.kind || "loan" }),
    });
    if (!r.ok)
      throw new Error(
        (await r.json().catch(() => ({}))).error || "Couldn't save",
      );
    await loadLoans();
  };

  const deleteLoan = async (id: string) => {
    await fetch("/api/accounting/cash-payroll", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await loadLoans();
  };

  const deleteCashPayroll = async (id: string) => {
    await fetch("/api/accounting/cash-payroll", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await loadCashPayroll();
  };

  const linkPayments = async (r: MatchedReceipt, ids: string[]) => {
    const res = await fetch("/api/accounting/manual-matches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        receiptNo: r.receiptNo,
        dateKey: r.dateKey,
        customer: r.customer,
        amount: r.amount,
        squarePaymentIds: ids,
      }),
    });
    if (!res.ok) {
      alert(`The link wasn't saved (error ${res.status}). Please tell Amber.`);
      return;
    }
    await loadManualMatches();
  };

  const loadCarrierVerified = async () => {
    try {
      const r = await fetch(
        `/api/accounting/carrier-verified?month=${monthKey}`,
        { cache: "no-store" },
      );
      if (r.ok) setCarrierVerified((await r.json()).verified || []);
    } catch {
      /* silent */
    }
  };

  const verifyCarrier = async (r: Receipt, carrier: string, note: string) => {
    const res = await fetch("/api/accounting/carrier-verified", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        receiptNo: r.receiptNo,
        dateKey: r.dateKey,
        customer: r.customer,
        carrier,
        note,
      }),
    });
    if (!res.ok) {
      alert(`Couldn't save (error ${res.status}).`);
      return;
    }
    await loadCarrierVerified();
  };

  const unverifyCarrier = async (id: string) => {
    await fetch("/api/accounting/carrier-verified", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await loadCarrierVerified();
  };

  const loadIgnored = async () => {
    try {
      const r = await fetch(`/api/accounting/ignored?month=${monthKey}`, {
        cache: "no-store",
      });
      if (r.ok) setIgnored((await r.json()).ignored || []);
    } catch {
      /* silent */
    }
  };

  const ignorePayment = async (sp: UnmatchedSquarePayment, note: string) => {
    const res = await fetch("/api/accounting/ignored", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: sp.id,
        dateKey: toCST(sp.createdAt),
        amount: sp.amount,
        note,
      }),
    });
    if (!res.ok) {
      alert(`Couldn't save (error ${res.status}).`);
      return;
    }
    await loadIgnored();
  };

  const unignorePayment = async (id: string) => {
    await fetch("/api/accounting/ignored", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await loadIgnored();
  };

  const unlinkPayments = async (id: string) => {
    await fetch("/api/accounting/manual-matches", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await loadManualMatches();
  };

  // Recompute whenever links change, so a new link shows immediately
  useEffect(() => {
    if (!days.length || !Object.keys(squareByDate).length) return;
    setGlobalRecon(
      buildGlobalReconciliation(days, squareByDate, manualMatches, ignored),
    );
  }, [manualMatches, ignored, squareByDate, days]);

  // Reconcile with Square on its own once this month's receipts are loaded
  const autoSquareFor = React.useRef("");
  useEffect(() => {
    if (!days.length || !days[0].dateKey.startsWith(monthKey)) return;
    if (squareLoading || autoSquareFor.current === monthKey) return;
    autoSquareFor.current = monthKey;
    fetchSquareData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, monthKey]);

  const loadPlaidTransactions = async () => {
    try {
      const plaidRes = await fetch("/api/plaid/transactions");
      if (plaidRes.ok) {
        const plaidData = await plaidRes.json();
        setPlaidTransactions(plaidData.transactions || []);
      }
    } catch {
      /* silent — Plaid data is optional */
    }
  };

  const loadFromDB = async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/accounting/receipts?month=${monthKey}`);
      const receipts: Receipt[] = await res.json();
      setDays(groupIntoDays(receipts));
      const [py, pm] = monthKey.split("-").map(Number);
      const prevKey = getMonthKey(
        pm === 1 ? py - 1 : py,
        pm === 1 ? 11 : pm - 2,
      );
      fetch(`/api/accounting/receipts?month=${prevKey}`)
        .then((r) => (r.ok ? r.json() : []))
        .then((rs) => setPrevDays(groupIntoDays(Array.isArray(rs) ? rs : [])))
        .catch(() => setPrevDays([]));
    } catch {
      /* silent */
    } finally {
      setLoading(false);
    }
  };

  // Square data is saved per month in this browser: shown instantly, then refreshed.
  // A month that ended 10+ days ago doesn't change, so it isn't fetched again
  // unless you press Square Reconcile.
  const squareCacheKey = (m: string) => `acct_square_v1_${m}`;

  const applySquare = (d: {
    byDate: Record<string, SquareDayData>;
    payouts: PayoutWithEntries[];
    sentPayouts: typeof squarePendingPayouts;
    totalSent: number;
  }) => {
    setSquareByDate(d.byDate);
    setSquarePayouts(d.payouts);
    setSquarePendingPayouts(d.sentPayouts);
    setSquareTotalInTransit(d.totalSent);
  };

  const fetchSquareData = async (force = false) => {
    if (!days.length) return;
    const key = squareCacheKey(monthKey);
    let cached: any = null;
    try {
      cached = JSON.parse(localStorage.getItem(key) || "null");
    } catch {}
    if (cached?.data) applySquare(cached.data); // show the saved copy right away

    const monthEnd = new Date(viewYear, viewMonth + 1, 1).getTime();
    const settled = Date.now() - monthEnd > 10 * 86400000;
    if (cached?.data && settled && !force) return; // closed month: nothing new at Square

    setSquareLoading(true);
    setSquareError("");
    try {
      const begin = `${monthKey}-01`;
      const end = new Date(viewYear, viewMonth + 1, 1)
        .toISOString()
        .split("T")[0];
      const [paymentsRes, payoutsRes] = await Promise.all([
        fetch(`/api/accounting/square-payments?begin=${begin}&end=${end}`),
        fetch(
          `/api/accounting/square-payout-entries?begin=${begin}&end=${end}`,
        ),
      ]);
      if (!paymentsRes.ok || !payoutsRes.ok) {
        setSquareError(
          cached
            ? "Couldn't refresh Square, showing the last saved data"
            : "Square API error — check your access token",
        );
        return;
      }
      const paymentsData = await paymentsRes.json();
      const payoutsData = await payoutsRes.json();
      // Only CST dates in this month (late-night payments from the day before get filtered out)
      const byDate: Record<string, SquareDayData> = Object.fromEntries(
        Object.entries(
          (paymentsData.byDate || {}) as Record<string, SquareDayData>,
        ).filter(([dateKey]) => dateKey.startsWith(monthKey)),
      );
      const data = {
        byDate,
        payouts: payoutsData.payouts || [],
        sentPayouts: payoutsData.sentPayouts || [],
        totalSent: payoutsData.totalSent || 0,
      };
      applySquare(data); // the reconciliation recalculates on its own when this changes
      try {
        localStorage.setItem(key, JSON.stringify({ at: Date.now(), data }));
      } catch {
        /* browser storage full: works, just not saved */
      }
    } catch {
      setSquareError(
        cached
          ? "Couldn't refresh Square, showing the last saved data"
          : "Failed to fetch Square data",
      );
    } finally {
      setSquareLoading(false);
    }
  };

  const handleFile = useCallback(
    async (file: File) => {
      setImporting(true);
      setImportResult("");
      const reader = new FileReader();
      reader.onload = async (e) => {
        const rawRows = parseCSV(e.target?.result as string);
        const receipts = processCSVToReceipts(rawRows);
        try {
          const res = await fetch("/api/accounting/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ receipts, rows: rawRows }),
          });
          const data = await res.json();
          setImportResult(
            `✓ ${data.inserted} imported, ${data.deleted} replaced` +
              (Object.values(data.sheet || {}).some((s: any) => s?.ok)
                ? " · Google Sheet updated"
                : " · Google Sheet NOT updated"),
          );
          await loadFromDB();
        } catch {
          setImportResult("Import failed");
        } finally {
          setImporting(false);
        }
      };
      reader.readAsText(file);
    },
    [monthKey],
  );

  const [sheetSyncing, setSheetSyncing] = useState(false);
  const syncSheet = async () => {
    setSheetSyncing(true);
    setImportResult("");
    try {
      const res = await fetch("/api/accounting/sheet-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ month: monthKey }),
      });
      const data = await res.json().catch(() => ({}));
      setImportResult(
        res.ok
          ? `✓ Google Sheet "${data.tab}" updated (${data.rows} lines)`
          : `Google Sheet: ${data.error || data.skipped || "sync failed"}`,
      );
    } finally {
      setSheetSyncing(false);
    }
  };

  const handleSaveReceipt = async (
    id: string,
    rows: ReceiptRow[],
    notes: string,
  ) => {
    await fetch(`/api/accounting/receipts/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rows, notes }),
    });
    await loadFromDB();
  };

  const totalRevenue = days.reduce((s, d) => s + d.grandTotal, 0);
  const totalPremium = days.reduce((s, d) => s + d.totalPremium, 0);
  const totalFees = days.reduce((s, d) => s + d.totalFees, 0);
  const totalCC = days.reduce(
    (s, d) => s + (d.byMethod["Credit Card"] || 0),
    0,
  );
  const squareGrossTotal: number = Object.values(squareByDate).reduce(
    (s, d) => s + d.grossAmount,
    0 as number,
  );
  const shown =
    selectedDate === "all"
      ? days
      : days.filter((d) => d.dateKey === selectedDate);

  const changeMonth = (dir: number) => {
    const d = new Date(viewYear, viewMonth + dir, 1);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth());
  };

  if (isCheckingAuth) {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <AdminShell activePath="/admin/accounting">
      <CodeGate
        title="Accounting Access"
        subtitle="Enter your access code to view accounting data"
        storageKey="accounting_unlocked_at"
      >
        <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-indigo-50 p-6">
          <div className="max-w-5xl mx-auto">
            {/* Header */}
            <div className="bg-white rounded-xl shadow-sm p-5 mb-6">
              <div className="flex items-center justify-between">
                <div>
                  <button
                    onClick={() => (window.location.href = "/admin")}
                    className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-800 mb-1.5 transition-colors"
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M15 19l-7-7 7-7"
                      />
                    </svg>
                    Back to Admin
                  </button>
                  <h1 className="text-2xl font-bold text-gray-900">
                    Accounting
                  </h1>
                  {importResult && (
                    <p
                      className={`text-sm mt-0.5 ${importResult.startsWith("✓") ? "text-green-600" : "text-red-500"}`}
                    >
                      {importResult}
                    </p>
                  )}
                  {squareError && (
                    <p className="text-sm mt-0.5 text-red-500">{squareError}</p>
                  )}
                </div>
                <div className="flex gap-2 items-center">
                  {/* Month navigator */}
                  <div className="flex items-center gap-1 border border-gray-200 rounded-lg overflow-hidden">
                    <button
                      onClick={() => changeMonth(-1)}
                      className="px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 transition"
                    >
                      ←
                    </button>
                    <span className="px-3 py-2 text-sm font-medium text-gray-900 min-w-[130px] text-center">
                      {getMonthLabel(viewYear, viewMonth)}
                    </span>
                    <button
                      onClick={() => changeMonth(1)}
                      className="px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 transition"
                    >
                      →
                    </button>
                  </div>
                  <button
                    onClick={loadFromDB}
                    className="px-3 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition flex items-center gap-1.5 text-sm"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                  {days.length > 0 && (
                    <button
                      onClick={() => fetchSquareData(true)}
                      disabled={squareLoading}
                      className={`px-3 py-2 rounded-lg transition flex items-center gap-1.5 text-sm font-medium ${squareLoading ? "bg-purple-300 text-white cursor-not-allowed" : "bg-purple-600 text-white hover:bg-purple-700"}`}
                    >
                      {squareLoading ? (
                        <>
                          <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                          Fetching…
                        </>
                      ) : (
                        <>
                          <CheckCircle className="w-4 h-4" />
                          Square Reconcile
                        </>
                      )}
                    </button>
                  )}

                  <button
                    onClick={syncSheet}
                    disabled={sheetSyncing}
                    title="Rebuild this month's tab in the Accounting Google Sheet"
                    className="px-3 py-2 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 transition flex items-center gap-1.5 text-sm font-medium"
                  >
                    <RefreshCw
                      className={`w-4 h-4 ${sheetSyncing ? "animate-spin" : ""}`}
                    />
                    {sheetSyncing ? "Syncing…" : "Sync to Sheet"}
                  </button>

                  <label
                    className={`px-3 py-2 rounded-lg transition flex items-center gap-1.5 cursor-pointer text-sm font-medium ${importing ? "bg-blue-400 text-white cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`}
                  >
                    <Upload className="w-4 h-4" />
                    {importing ? "Importing…" : "Import CSV"}
                    <input
                      type="file"
                      accept=".csv,.CSV"
                      className="hidden"
                      disabled={importing}
                      onClick={(e) => {
                        (e.target as HTMLInputElement).value = "";
                      }}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleFile(f);
                      }}
                    />
                  </label>
                </div>
              </div>
            </div>

            {/* Empty */}
            {!days.length && !loading && (
              <label className="block border-2 border-dashed border-gray-300 rounded-xl p-16 text-center bg-white cursor-pointer hover:border-blue-400 transition">
                <Upload className="w-10 h-10 text-gray-400 mx-auto mb-3" />
                <p className="font-medium text-gray-700 mb-1">
                  Import Transaction Detail CSV for{" "}
                  {getMonthLabel(viewYear, viewMonth)}
                </p>
                <p className="text-sm text-gray-500">
                  Data saved to MongoDB — switch months anytime
                </p>
                <input
                  type="file"
                  accept=".csv,.CSV"
                  className="hidden"
                  onClick={(e) => {
                    (e.target as HTMLInputElement).value = "";
                  }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleFile(f);
                  }}
                />
              </label>
            )}

            {loading && (
              <div className="bg-white rounded-xl p-16 text-center shadow-sm">
                <div className="w-8 h-8 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin mx-auto mb-3" />
                <p className="text-gray-500 text-sm">
                  Loading {getMonthLabel(viewYear, viewMonth)}…
                </p>
              </div>
            )}

            {days.length > 0 && !loading && (
              <>
                {/* Summary cards */}
                {(() => {
                  const totalCash = days.reduce(
                    (s, d) => s + (d.byMethod["Cash"] || 0),
                    0,
                  );
                  const totalZelle = days.reduce((s, d) => {
                    // Zelle can appear as E-Payment with ref "Zelle" or as its own method
                    // const ePayment = d.byMethod["E-Payment"] || 0;
                    const zelle = d.byMethod["Zelle"] || 0;
                    // Check receipts for Zelle ref to separate from other E-Payments
                    const zelleFromEPayment = d.receipts.reduce((rs, r) => {
                      const isZelle =
                        (r.referenceNo || "").toLowerCase() === "zelle";
                      if (!isZelle) return rs;
                      return (
                        rs +
                        r.rows
                          .filter((row) => row.method === "E-Payment")
                          .reduce((s, row) => s + row.total, 0)
                      );
                    }, 0);
                    return s + zelle + zelleFromEPayment;
                  }, 0);

                  return (
                    <div className="bg-white rounded-xl shadow-sm p-4 mb-6">
                      {/* Row 1 — totals (revenue) + Row 1b — payroll outflows */}
                      {(() => {
                        // Carrier commission this month, same as the Carrier commissions
                        // card: unclear deposits count once accounting marks them
                        const monthCommission = commissionLines(
                          plaidTransactions,
                        )
                          .filter(
                            (l) =>
                              l.date.startsWith(monthKey) &&
                              countsAsCommission(l, deposits.notes),
                          )
                          .reduce((s, l) => s + l.amount, 0);

                        // Payroll outflows — Intuit ACH debits this month
                        // amount > 0 means money OUT in Plaid convention
                        // Threshold: $20 separates Intuit fees (small) from payroll (large)
                        const INTUIT_FEE_THRESHOLD = 20;
                        const intuitTxs = plaidTransactions.filter(
                          (tx: any) => {
                            if (typeof tx.amount !== "number" || tx.amount <= 0)
                              return false;
                            const name = (tx.name || "").trim();
                            if (!name.startsWith("ORIG CO NAME:")) return false;
                            const after = name
                              .replace(/^ORIG CO NAME:\s*/i, "")
                              .trim()
                              .toLowerCase();
                            if (!after.startsWith("intuit")) return false;
                            return (tx.date || "").startsWith(monthKey);
                          },
                        );
                        const monthPayroll = intuitTxs
                          .filter(
                            (tx: any) =>
                              Math.abs(tx.amount) >= INTUIT_FEE_THRESHOLD,
                          )
                          .reduce(
                            (s: number, tx: any) => s + Math.abs(tx.amount),
                            0,
                          );
                        const monthPayrollFees = intuitTxs
                          .filter(
                            (tx: any) =>
                              Math.abs(tx.amount) < INTUIT_FEE_THRESHOLD,
                          )
                          .reduce(
                            (s: number, tx: any) => s + Math.abs(tx.amount),
                            0,
                          );

                        const grossRevenue = totalFees + monthCommission;
                        // Cash payroll: entered on the card + checks/Zelle picked as Payroll in the Bank check
                        const monthCashPayroll = [
                          ...cashPayroll,
                          ...bankEntries.payroll,
                        ].reduce((s, e) => s + e.amount, 0);
                        // Referral paid: entered on the card + picked in the Bank check
                        const monthReferrals = [
                          ...referrals,
                          ...bankEntries.referral,
                        ].reduce((s, e) => s + e.amount, 0);
                        // Loans given less loans paid back (card + Bank check)
                        const monthLoans = [
                          ...loans,
                          ...bankEntries.loan,
                        ].reduce(
                          (s, e) =>
                            s + (e.kind === "loan_back" ? -e.amount : e.amount),
                          0,
                        );
                        const netRevenue =
                          grossRevenue -
                          monthPayroll -
                          monthPayrollFees -
                          monthCashPayroll -
                          monthReferrals -
                          monthLoans;

                        return (
                          <>
                            {/* Row 1a — revenue inflows */}
                            <div className="grid grid-cols-5 gap-3 mb-3">
                              <div>
                                <p className="text-xs text-gray-500 mb-0.5">
                                  Total collected
                                </p>
                                <p className="text-xl font-bold text-gray-900">
                                  {fmt(totalRevenue)}
                                </p>
                              </div>
                              <div>
                                <p className="text-xs text-gray-500 mb-0.5">
                                  Premium
                                </p>
                                <p className="text-xl font-bold text-blue-700">
                                  {fmt(totalPremium)}
                                </p>
                              </div>
                              <div>
                                <p className="text-xs text-gray-500 mb-0.5">
                                  Agency fees
                                </p>
                                <p
                                  className={`text-xl font-bold ${totalFees >= 0 ? "text-green-700" : "text-red-600"}`}
                                >
                                  {fmt(totalFees)}
                                </p>
                              </div>
                              <div className="flex items-center">
                                <span className="text-xl text-gray-300 font-light mr-2">
                                  +
                                </span>
                                <div>
                                  <p className="text-xs text-gray-500 mb-0.5">
                                    Commission
                                  </p>
                                  <p className="text-xl font-bold text-emerald-700">
                                    {fmt(monthCommission)}
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center">
                                <span className="text-xl text-gray-300 font-light mr-2">
                                  =
                                </span>
                                <div>
                                  <p className="text-xs text-gray-500 mb-0.5">
                                    Gross revenue
                                  </p>
                                  <p className="text-xl font-bold text-gray-900">
                                    {fmt(grossRevenue)}
                                  </p>
                                </div>
                              </div>
                            </div>

                            {/* Row 1b — outflows + net */}
                            <div className="grid grid-cols-7 gap-3 mb-4 pb-4 border-b border-gray-100">
                              <div>
                                <p className="text-xs text-gray-500 mb-0.5">
                                  Gross revenue
                                </p>
                                <p className="text-xl font-bold text-gray-400">
                                  {fmt(grossRevenue)}
                                </p>
                              </div>
                              <div className="flex items-center">
                                <span className="text-xl text-gray-300 font-light mr-2">
                                  −
                                </span>
                                <div>
                                  <p className="text-xs text-gray-500 mb-0.5">
                                    Payroll
                                  </p>
                                  <p
                                    className="text-xl font-bold text-red-600"
                                    title={`${
                                      intuitTxs.filter(
                                        (t: any) =>
                                          Math.abs(t.amount) >=
                                          INTUIT_FEE_THRESHOLD,
                                      ).length
                                    } Intuit payroll runs`}
                                  >
                                    {fmt(monthPayroll)}
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center">
                                <span className="text-xl text-gray-300 font-light mr-2">
                                  −
                                </span>
                                <div>
                                  <p className="text-xs text-gray-500 mb-0.5">
                                    Payroll fees
                                  </p>
                                  <p
                                    className="text-xl font-bold text-red-500"
                                    title={`${
                                      intuitTxs.filter(
                                        (t: any) =>
                                          Math.abs(t.amount) >=
                                          INTUIT_FEE_THRESHOLD,
                                      ).length
                                    } Intuit fees (< $${INTUIT_FEE_THRESHOLD})`}
                                  >
                                    {fmt(monthPayrollFees)}
                                  </p>
                                </div>
                              </div>
                              <CashPayrollCard
                                monthKey={monthKey}
                                entries={cashPayroll}
                                bankEntries={bankEntries.payroll}
                                onAdd={addCashPayroll}
                                onDelete={deleteCashPayroll}
                              />
                              <CashPayrollCard
                                kind="referral"
                                monthKey={monthKey}
                                entries={referrals}
                                bankEntries={bankEntries.referral}
                                onAdd={addReferral}
                                onDelete={deleteReferral}
                              />
                              <CashPayrollCard
                                kind="loan"
                                monthKey={monthKey}
                                entries={loans}
                                bankEntries={bankEntries.loan}
                                onAdd={addLoan}
                                onDelete={deleteLoan}
                              />
                              <div className="flex items-center">
                                <span className="text-xl text-gray-300 font-light mr-2">
                                  =
                                </span>
                                <div>
                                  <p className="text-xs text-gray-500 mb-0.5">
                                    Net revenue
                                  </p>
                                  <p
                                    className={`text-xl font-bold ${netRevenue >= 0 ? "text-gray-900" : "text-red-600"}`}
                                  >
                                    {fmt(netRevenue)}
                                  </p>
                                </div>
                              </div>
                            </div>

                            <MonthEndEstimate
                              days={days}
                              monthKey={monthKey}
                              totalRevenue={totalRevenue}
                              totalPremium={totalPremium}
                              totalFees={totalFees}
                              monthCommission={monthCommission}
                            />
                          </>
                        );
                      })()}

                      {/* Row 2 — payment methods */}
                      <div className="grid grid-cols-4 gap-4">
                        {/* Credit card */}
                        <div className="rounded-lg bg-blue-50 border border-blue-100 p-3">
                          <div className="flex items-center gap-1.5 mb-1">
                            <span className="w-2 h-2 rounded-full bg-blue-500 inline-block" />
                            <p className="text-xs text-blue-700 font-medium">
                              Credit card
                            </p>
                          </div>
                          <p className="text-base font-bold text-gray-900">
                            {fmt(totalCC)}
                          </p>
                          {squareGrossTotal > 0 && (
                            <div className="mt-1.5 pt-1.5 border-t border-blue-100">
                              <p className="text-[10px] text-blue-600">
                                Square gross
                              </p>
                              <p
                                className={`text-sm font-semibold ${Math.abs(squareGrossTotal - totalCC) > 0.5 ? "text-red-600" : "text-green-700"}`}
                              >
                                {fmt(squareGrossTotal)}
                                {Math.abs(squareGrossTotal - totalCC) > 0.5 && (
                                  <span className="text-[10px] ml-1 font-normal">
                                    off by{" "}
                                    {fmt(Math.abs(squareGrossTotal - totalCC))}
                                  </span>
                                )}
                              </p>
                            </div>
                          )}
                        </div>

                        {/* Cash */}
                        {(() => {
                          // ATM cash deposits from Plaid — negative = money IN
                          const atmDeposits = plaidTransactions.filter(
                            (tx: any) => {
                              if (
                                typeof tx.amount !== "number" ||
                                tx.amount >= 0
                              )
                                return false;
                              const name = (tx.name || "").toUpperCase();
                              return (
                                name.includes("ATM") &&
                                (name.includes("CASH DEPOSIT") ||
                                  name.includes("DEPOSIT")) &&
                                (tx.date || "").startsWith(monthKey)
                              );
                            },
                          );
                          const totalAtmDeposited = atmDeposits.reduce(
                            (s: number, tx: any) => s + Math.abs(tx.amount),
                            0,
                          );
                          const cashDiff = totalCash - totalAtmDeposited;
                          const hasAtmData = atmDeposits.length > 0;

                          return (
                            <div className="rounded-lg bg-green-50 border border-green-100 p-3">
                              <div className="flex items-center gap-1.5 mb-1">
                                <span className="w-2 h-2 rounded-full bg-green-500 inline-block" />
                                <p className="text-xs text-green-700 font-medium">
                                  Cash
                                </p>
                              </div>
                              <p className="text-base font-bold text-gray-900">
                                {fmt(totalCash)}
                              </p>
                              <p className="text-[10px] text-green-600 mt-1">
                                In-office collected
                              </p>
                              {hasAtmData && (
                                <div className="mt-1.5 pt-1.5 border-t border-green-200">
                                  <p className="text-[10px] text-green-600">
                                    ATM deposited
                                  </p>
                                  <p className="text-sm font-semibold text-gray-900">
                                    {fmt(totalAtmDeposited)}
                                  </p>
                                  {Math.abs(cashDiff) > 0.5 ? (
                                    <p
                                      className="text-[10px] font-medium text-red-600 mt-0.5"
                                      title={`Collected ${fmt(totalCash)} but only deposited ${fmt(totalAtmDeposited)}`}
                                    >
                                      ⚠ {fmt(Math.abs(cashDiff))}{" "}
                                      {cashDiff > 0 ? "undeposited" : "over"}
                                    </p>
                                  ) : (
                                    <p className="text-[10px] text-green-600 mt-0.5">
                                      ✓ fully deposited
                                    </p>
                                  )}
                                </div>
                              )}
                              {!hasAtmData && (
                                <p className="text-[10px] text-green-400 mt-1">
                                  No ATM deposits found this month
                                </p>
                              )}
                            </div>
                          );
                        })()}

                        {/* Zelle */}
                        <div className="rounded-lg bg-indigo-50 border border-indigo-100 p-3">
                          <div className="flex items-center gap-1.5 mb-1">
                            <span className="w-2 h-2 rounded-full bg-indigo-500 inline-block" />
                            <p className="text-xs text-indigo-700 font-medium">
                              Zelle
                            </p>
                          </div>
                          <p className="text-base font-bold text-gray-900">
                            {fmt(totalZelle)}
                          </p>
                          <p className="text-[10px] text-indigo-600 mt-1.5">
                            E-Payment / Zelle ref
                          </p>
                        </div>

                        {/* Other */}
                        {(() => {
                          const knownMethods = [
                            "Credit Card",
                            "Cash",
                            "E-Payment",
                            "Zelle",
                          ];
                          const other = days.reduce((s, d) => {
                            return (
                              s +
                              Object.entries(d.byMethod)
                                .filter(([m]) => !knownMethods.includes(m))
                                .reduce((ms, [, v]) => ms + v, 0)
                            );
                          }, 0);
                          // Non-zelle E-Payment
                          const nonZelleEPayment = days.reduce((s, d) => {
                            return (
                              s +
                              d.receipts.reduce((rs, r) => {
                                const isZelle =
                                  (r.referenceNo || "").toLowerCase() ===
                                  "zelle";
                                if (isZelle) return rs;
                                return (
                                  rs +
                                  r.rows
                                    .filter((row) => row.method === "E-Payment")
                                    .reduce((ss, row) => ss + row.total, 0)
                                );
                              }, 0)
                            );
                          }, 0);
                          return (
                            <div className="rounded-lg bg-gray-50 border border-gray-100 p-3">
                              <div className="flex items-center gap-1.5 mb-1">
                                <span className="w-2 h-2 rounded-full bg-gray-400 inline-block" />
                                <p className="text-xs text-gray-600 font-medium">
                                  Other
                                </p>
                              </div>
                              <p className="text-base font-bold text-gray-900">
                                {fmt(other + nonZelleEPayment)}
                              </p>
                              <p className="text-[10px] text-gray-500 mt-1.5">
                                Check, Forward, Wire, etc.
                              </p>
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                  );
                })()}

                <AgencyFeeChart
                  activeMonth={monthKey}
                  onMonthSelect={(key) => {
                    const [y, m] = key.split("-").map(Number);
                    setViewYear(y);
                    setViewMonth(m - 1);
                  }}
                />

                {/* Carrier Commissions (from Plaid) */}
                {plaidTransactions.length > 0 && (
                  <CarrierCommissionsCard
                    deposits={deposits}
                    plaidTransactions={plaidTransactions}
                    monthKey={monthKey}
                    onMonthSelect={(y, m) => {
                      setViewYear(y);
                      setViewMonth(m);
                    }}
                  />
                )}

                {/* Every bank transaction needs a reason */}
                {plaidTransactions.length > 0 && (
                  <BankLedger
                    plaidTransactions={plaidTransactions}
                    monthKey={monthKey}
                    draftsUsed={carrierDraftsUsed}
                    deposits={deposits}
                    receipts={allReceipts}
                  />
                )}

                {/* Calendar */}
                <MonthCalendar
                  days={days}
                  squareByDate={squareByDate}
                  selectedDate={selectedDate}
                  onSelectDay={setSelectedDate}
                  recon={reconShown}
                />

                {/* Day filter indicator */}
                {selectedDate !== "all" && (
                  <div className="flex items-center justify-between mb-3">
                    <p className="text-sm text-gray-600">
                      Showing {formatDateLabel(selectedDate)}
                    </p>
                    <button
                      onClick={() => setSelectedDate("all")}
                      className="text-sm text-blue-600 hover:text-blue-800"
                    >
                      Show all days
                    </button>
                  </div>
                )}

                {/* Day list */}
                {shown.map((day) => (
                  <DayBlock
                    key={day.dateKey}
                    day={day}
                    onSaveReceipt={handleSaveReceipt}
                    squareByDate={squareByDate}
                    squarePayouts={squarePayouts}
                    allDays={days}
                    recon={reconShown}
                    squareVerified={squareVerified}
                    onLink={linkPayments}
                    onIgnore={ignorePayment}
                    carrier={carrierShown}
                    onCarrierVerify={verifyCarrier}
                    onCarrierUndo={unverifyCarrier}
                  />
                ))}

                {/* Book of business */}
                <BookOfBusiness monthKey={monthKey} />
              </>
            )}
          </div>
        </div>
      </CodeGate>
    </AdminShell>
  );
}
