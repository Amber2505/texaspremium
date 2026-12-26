// app/[locale]/admin/accounting/_components/BankLedger.tsx
/* eslint-disable @typescript-eslint/no-explicit-any */
// Every bank transaction of the month gets a reason: Square payout, carrier draft
// matched to receipts, commission, payroll, cash deposit… or a staff note.
// Nothing counts as checked without one. Colors like the bank: green + in, red − out.
"use client";

import React, { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  carrierOf,
  knownCarrier,
  commissionLines,
  countsAsCommission,
  type CommissionLine,
  type DepositNote,
  type useDepositNotes,
} from "./CarrierCommissions";

type Kind = "ok" | "note" | "check";

// What staff can pick on Check. The note is saved as "Category: detail".
export const CATEGORIES = [
  "Customer payment",
  "Payroll",
  "Referral paid",
  "Loan given",
  "Loan paid back to us",
  "Transfer between our accounts",
  "Credit card payment",
  "Business expense",
  "Owner draw / owner money in",
  "Refund to customer",
  "Refund received",
  "Other",
] as const;
export const categoryOf = (note: string) =>
  CATEGORIES.find((c) => c !== "Other" && note.startsWith(c)) || "Other";
// Best first guess for the dropdown, from the bank text
const guessCategory = (name: string, amount: number) =>
  /\bref\b|referral/i.test(name)
    ? "Referral paid"
    : /^CHECK\s*#/i.test(name) && amount < 0
      ? "Payroll"
      : /\bloan\b/i.test(name)
        ? amount < 0
          ? "Loan given"
          : "Loan paid back to us"
        : /zelle payment from/i.test(name) && amount > 0
          ? "Customer payment"
          : amount < 0
            ? "Business expense"
            : "Other";
export type LedgerRow = {
  id: string;
  date: string;
  name: string;
  amount: number; // like the bank: + money in, − money out
  pending: boolean;
  account: string;
  label: string;
  kind: Kind; // ok = explained by a match, note = explained by staff, check = needs a reason
  why?: string; // what's wrong when kind = check
  category?: string; // staff's pick, when kind = note
  guess?: string; // first pick for the dropdown
};

// Zelle: "Zelle payment from JUAN RICO BACf1fv2y9uo" → JUAN RICO
const zellePayer = (name: string) =>
  (name.match(/zelle payment from\s+(.+)$/i)?.[1] || "")
    .replace(/\s+\S*\d\S*$/, "")
    .trim()
    .toUpperCase();
const nameWords = (s: string): string[] =>
  (s || "").toUpperCase().match(/[A-Z]{3,}/g) || [];
const dayGap = (a: string, b: string) =>
  Math.abs(
    new Date(a + "T12:00:00").getTime() - new Date(b + "T12:00:00").getTime(),
  ) / 86400000;

/**
 * Zelle money in → the Matrix receipt it paid (method Zelle or E-Payment, same amount
 * to the cent, within 3 days; the customer's name in the Zelle breaks ties).
 */
export function matchZelle(plaid: any[], receipts: any[]) {
  const items = receipts
    .filter((r) => !r.isVoided)
    .map((r) => ({
      r,
      cents: cents(
        (r.rows || [])
          .filter(
            (row: any) => row.method === "Zelle" || row.method === "E-Payment",
          )
          .reduce((s: number, row: any) => s + (row.total || 0), 0),
      ),
      words: nameWords(r.customer),
      used: false,
    }))
    .filter((i) => i.cents > 0);
  const out = new Map<string, any>(); // tx id → receipt
  const near = new Map<string, any>(); // tx id → same-name receipt, different amount
  plaid
    .filter((t) => t.amount < 0 && /zelle payment from/i.test(t.name || ""))
    .sort((a, b) => a.date.localeCompare(b.date))
    .forEach((t) => {
      const payer = nameWords(zellePayer(t.name));
      const named = (i: (typeof items)[number]) =>
        i.words.filter((w) => payer.includes(w)).length;
      const pick = items
        .filter(
          (i) =>
            !i.used &&
            i.cents === cents(-t.amount) &&
            dayGap(i.r.dateKey, t.date) <= 3,
        )
        .sort(
          (a, b) =>
            named(b) - named(a) ||
            dayGap(a.r.dateKey, t.date) - dayGap(b.r.dateKey, t.date),
        )[0];
      if (pick) {
        pick.used = true;
        out.set(txId(t), pick.r);
        return;
      }
      const same = items.find(
        (i) => !i.used && named(i) >= 2 && dayGap(i.r.dateKey, t.date) <= 7,
      );
      if (same) near.set(txId(t), same.r);
    });
  return { out, near };
}

/**
 * Bank lines picked as Referral paid / Loan given / Loan paid back, shaped like the
 * Cash payroll card's entries so they show in the same list.
 */
export function ledgerEntries(rows: LedgerRow[]) {
  const entry = (r: LedgerRow, amount: number, kind?: string) => ({
    _id: `bank|${r.id}`,
    date: r.date,
    // The detail typed after the category, or who the bank says it was
    name: r.label.includes(":")
      ? r.label.slice(r.label.indexOf(":") + 1).trim()
      : counterparty(r.name),
    amount,
    kind,
    bank: true,
  });
  const picked = (c: string) =>
    rows.filter((r) => r.kind === "note" && r.category === c);
  return {
    // Paid to employees outside Intuit (a check or Zelle ahead of payday)
    payroll: picked("Payroll").map((r) => entry(r, -r.amount)),
    // Money out = referral paid (money in, if any, lowers it)
    referral: picked("Referral paid").map((r) => entry(r, -r.amount)),
    loan: [
      ...picked("Loan given").map((r) =>
        entry(r, Math.abs(r.amount), r.amount < 0 ? "loan" : "loan_back"),
      ),
      ...picked("Loan paid back to us").map((r) =>
        entry(r, Math.abs(r.amount), r.amount > 0 ? "loan_back" : "loan"),
      ),
    ],
  };
}

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(n);
}
const txId = (t: any) =>
  String(t.transaction_id || `${t.date}|${t.name}|${t.amount}`);
const cents = (n: number) => Math.round(n * 100);
// The company on an ACH line, for "use this for every transaction from …"
export const counterparty = (name: string) => {
  const m = (name || "").match(
    /ORIG CO NAME:\s*(.+?)(?:\s+ORIG ID|\s+CO ENTRY|\s*$)/i,
  );
  return (m ? m[1] : name || "")
    .replace(/\s+\d{2}\/\d{2}.*$/, "")
    .replace(/[#*]?\d{4,}.*$/, "")
    .trim()
    .replace(/[\s.#*-]+$/, "")
    .toUpperCase()
    .slice(0, 40);
};
export const ruleId = (name: string) => `rule|${counterparty(name)}`;

/**
 * One reason per transaction. `draftsUsed` = premium drafts the carrier check
 * matched to receipts (or found returned).
 */
export function classify(
  plaid: any[],
  monthKey: string,
  draftsUsed: Set<any>,
  notes: Map<string, DepositNote>,
  receipts: any[] = [],
): LedgerRow[] {
  const zelle = matchZelle(plaid, receipts);
  const lines = new Map<string, CommissionLine>();
  commissionLines(plaid).forEach((l) => lines.set(l.id, l));
  const inMonth = plaid.filter(
    (t) => typeof t.amount === "number" && (t.date || "").startsWith(monthKey),
  );
  return inMonth
    .filter(
      // A pending copy of a charge that already settled isn't a second charge
      (t) =>
        !t.pending ||
        !plaid.some(
          (s) =>
            s !== t &&
            !s.pending &&
            cents(s.amount) === cents(t.amount) &&
            Math.abs(
              new Date(s.date + "T12:00:00").getTime() -
                new Date(t.date + "T12:00:00").getTime(),
            ) <=
              5 * 86400000,
        ),
    )
    .map((t) => {
      const name = String(t.name || "");
      const id = txId(t);
      const amount = -t.amount; // Plaid: + is money out
      const base = {
        id,
        date: t.date,
        name,
        amount,
        pending: !!t.pending,
        account: String(t.account_name || t.account_id || ""),
      };
      const ok = (label: string): LedgerRow => ({ ...base, label, kind: "ok" });
      const noted = (label: string): LedgerRow => ({
        ...base,
        label,
        kind: "note",
        category: categoryOf(n?.note || ""),
      });
      const check = (label: string, why: string): LedgerRow => ({
        ...base,
        label,
        kind: "check",
        why,
        guess: guessCategory(name, amount),
      });
      // A staff note on this transaction, or on everything from this company
      const n = notes.get(id) || notes.get(ruleId(name));
      const line = lines.get(id);
      const isCarrier = !!knownCarrier(name) || !!line;

      if (/square inc|sq \*|\bsquare\b/i.test(name) && amount > 0)
        return ok("Square payout");
      if (/ATM/i.test(name) && /DEPOSIT/i.test(name) && amount > 0)
        return ok("Cash deposit (ATM)");
      // Our own money moving: between our accounts, or paying our card
      if (/online transfer (from|to)\b/i.test(name))
        return ok("Transfer between our accounts");
      if (/payment to chase card/i.test(name)) return ok("Chase card payment");
      const zr = zelle.out.get(id);
      if (zr)
        return ok(
          `Zelle · receipt #${zr.receiptNo} ${zr.customer}` +
            (nameWords(zr.customer).some((w) =>
              nameWords(zellePayer(name)).includes(w),
            )
              ? ""
              : ` (paid by ${zellePayer(name)})`),
        );
      if (/ORIG CO NAME:\s*intuit/i.test(name) && amount < 0)
        return ok(
          Math.abs(amount) >= 20 ? "Payroll (Intuit)" : "Payroll fee (Intuit)",
        );

      if (line) {
        // Carrier money in, or a commission chargeback
        if (countsAsCommission(line, notes))
          return ok(
            line.amount < 0
              ? `Commission taken back · ${line.carrier}`
              : `Commission · ${line.carrier}`,
          );
        if (n) return noted(`${line.carrier} · ${n.note}`);
        return check(
          line.carrier,
          line.amount < 0
            ? "Carrier took money back: check what it was"
            : "Carrier deposit that doesn't say commission",
        );
      }
      if (amount > 0 && isCarrier)
        // Carrier deposit left out of commission = same as one of our drafts (refund)
        return ok(`Premium refund · ${carrierOf(name)}`);
      if (amount < 0 && draftsUsed.has(t))
        return ok(`Premium draft · ${carrierOf(name)} (matched to receipts)`);

      if (n) return noted(n.note);
      if (amount > 0 && /zelle payment from/i.test(name)) {
        const nr = zelle.near.get(id);
        return check(
          `Zelle from ${zellePayer(name)}`,
          nr
            ? `Receipt #${nr.receiptNo} ${nr.customer} is ${fmt(
                cents(
                  (nr.rows || [])
                    .filter(
                      (row: any) =>
                        row.method === "Zelle" || row.method === "E-Payment",
                    )
                    .reduce((s: number, row: any) => s + (row.total || 0), 0),
                ) / 100,
              )}: amount doesn't match`
            : "No Zelle receipt in Matrix for this amount (±3 days)",
        );
      }
      if (amount < 0 && isCarrier)
        return check(
          carrierOf(name),
          "Premium draft that matches no receipt: wrong amount on the receipt, or a receipt missing?",
        );
      return check(
        counterparty(name) || "Bank transaction",
        amount > 0
          ? "Money in with no reason yet"
          : "Money out with no reason yet",
      );
    })
    .sort(
      (a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name),
    );
}

const signed = (n: number) =>
  (n > 0 ? "+" : n < 0 ? "−" : "") + fmt(Math.abs(n));
const shortDate = (d: string) =>
  new Date(d + "T12:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

export default function BankLedger({
  plaidTransactions,
  monthKey,
  draftsUsed,
  deposits,
  receipts = [],
}: {
  plaidTransactions: any[];
  monthKey: string;
  draftsUsed: Set<any>;
  deposits: ReturnType<typeof useDepositNotes>;
  receipts?: any[]; // Matrix receipts (this month and last), for Zelle
}) {
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState<"check" | "all">("check");
  const [account, setAccount] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [category, setCategory] = useState<string>("Other");
  const [forAll, setForAll] = useState(false);
  const [err, setErr] = useState("");

  const rows = useMemo(
    () =>
      classify(
        plaidTransactions,
        monthKey,
        draftsUsed,
        deposits.notes,
        receipts,
      ),
    [plaidTransactions, monthKey, draftsUsed, deposits.notes, receipts],
  );
  const accounts = [...new Set(rows.map((r) => r.account).filter(Boolean))];
  const mine = rows.filter((r) => !account || r.account === account);
  const toCheck = mine.filter((r) => r.kind === "check");
  const shown = show === "check" ? toCheck : mine;
  const moneyIn = mine
    .filter((r) => r.amount > 0)
    .reduce((s, r) => s + r.amount, 0);
  const moneyOut = mine
    .filter((r) => r.amount < 0)
    .reduce((s, r) => s + r.amount, 0);

  const save = async (r: LedgerRow) => {
    setErr("");
    try {
      const target = forAll
        ? {
            id: ruleId(r.name),
            date: r.date,
            amount: 0,
            name: counterparty(r.name),
          }
        : { id: r.id, date: r.date, amount: r.amount, name: r.name };
      // Stored with the deposit notes ("not" = not commission, explained by the note)
      const text = note.trim() ? `${category}: ${note.trim()}` : category;
      await deposits.save(
        { ...target, carrier: "", sure: false } as CommissionLine,
        "not",
        text,
      );
      setEditing(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn't save");
    }
  };

  if (!plaidTransactions.length) return null;

  return (
    <div className="bg-white rounded-xl shadow-sm p-5 mb-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">Bank check</h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Every bank transaction this month needs a reason: a match or a note
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-gray-500">
            {mine.length} transactions ·{" "}
            <span className="text-green-700">{signed(moneyIn)}</span> ·{" "}
            <span className="text-red-600">{signed(moneyOut)}</span>
          </span>
          {toCheck.length ? (
            <button
              onClick={() => {
                setOpen(true);
                setShow("check");
              }}
              className="text-xs px-2 py-0.5 rounded bg-red-100 text-red-700 font-semibold hover:bg-red-200"
            >
              ? {toCheck.length} need{toCheck.length === 1 ? "s" : ""} a reason
            </button>
          ) : (
            <span className="text-xs px-2 py-0.5 rounded bg-green-100 text-green-700 font-semibold">
              ✓ all {mine.length} explained
            </span>
          )}
          <button
            onClick={() => setOpen(!open)}
            className="p-1 hover:bg-gray-100 rounded"
          >
            <ChevronDown
              className={`w-4 h-4 text-gray-400 transition-transform ${open ? "" : "-rotate-90"}`}
            />
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-4">
          <div className="flex items-center gap-2 mb-2">
            {(["check", "all"] as const).map((s) => (
              <button
                key={s}
                onClick={() => setShow(s)}
                className={`text-xs px-3 py-1 rounded-full border ${show === s ? "bg-gray-800 text-white border-gray-800" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
              >
                {s === "check"
                  ? `Needs a reason (${toCheck.length})`
                  : `All (${mine.length})`}
              </button>
            ))}
            {accounts.length > 1 && (
              <select
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                className="ml-auto text-xs border border-gray-300 rounded px-2 py-1"
              >
                <option value="">All accounts</option>
                {accounts.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            )}
          </div>
          {!shown.length ? (
            <p className="text-xs text-green-700 py-3 text-center">
              ✓ Every transaction this month has a reason
            </p>
          ) : (
            <div className="border border-gray-100 rounded-lg overflow-hidden">
              <table className="w-full text-xs">
                <tbody className="divide-y divide-gray-100">
                  {shown.map((r) => (
                    <React.Fragment key={r.id}>
                      <tr className={r.kind === "check" ? "bg-red-50/40" : ""}>
                        <td
                          className={`px-3 py-1.5 w-20 whitespace-nowrap border-l-4 ${r.kind === "check" ? "border-red-400" : r.kind === "note" ? "border-blue-300" : "border-green-300"}`}
                        >
                          {shortDate(r.date)}
                          {r.pending && (
                            <span className="ml-1 text-[10px] text-gray-400">
                              pending
                            </span>
                          )}
                        </td>
                        <td
                          className="px-3 py-1.5 text-gray-500 truncate max-w-[320px]"
                          title={r.name}
                        >
                          {r.name.replace(/^ORIG CO NAME:\s*/i, "")}
                        </td>
                        <td
                          className={`px-3 py-1.5 text-right font-semibold w-24 whitespace-nowrap ${r.amount > 0 ? "text-green-700" : "text-red-600"}`}
                        >
                          {signed(r.amount)}
                        </td>
                        <td className="px-3 py-1.5 w-64">
                          {r.kind === "check" ? (
                            <span className="text-red-700" title={r.why}>
                              <b>{r.label}</b> · {r.why}
                            </span>
                          ) : (
                            <span
                              className={
                                r.kind === "note"
                                  ? "text-blue-700 italic"
                                  : "text-gray-600"
                              }
                            >
                              {r.kind === "note" ? "✎ " : "✓ "}
                              {r.label}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-1.5 text-right w-16">
                          {r.kind === "check" ? (
                            <button
                              onClick={() => {
                                setEditing(editing === r.id ? null : r.id);
                                setNote("");
                                setCategory(r.guess || "Other");
                                setForAll(false);
                                setErr("");
                              }}
                              className="text-[11px] px-2 py-0.5 rounded border border-gray-300 text-gray-600 hover:bg-gray-50"
                            >
                              Check
                            </button>
                          ) : r.kind === "note" ? (
                            <button
                              onClick={() => {
                                const id = deposits.notes.has(r.id)
                                  ? r.id
                                  : ruleId(r.name);
                                if (
                                  confirm(
                                    id === r.id
                                      ? `Undo the note "${r.label}"?`
                                      : `Undo the note for every transaction from ${counterparty(r.name)}?`,
                                  )
                                )
                                  deposits.remove(id);
                              }}
                              className="text-[11px] text-gray-400 hover:text-red-600"
                            >
                              Undo
                            </button>
                          ) : null}
                        </td>
                      </tr>
                      {editing === r.id && (
                        <tr className="bg-gray-50">
                          <td colSpan={5} className="px-3 py-2">
                            <div className="flex items-center gap-2">
                              <select
                                value={category}
                                onChange={(e) => setCategory(e.target.value)}
                                className="text-xs border border-gray-300 rounded px-2 py-1 bg-white font-semibold"
                              >
                                {CATEGORIES.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                              <input
                                autoFocus
                                value={note}
                                onChange={(e) => setNote(e.target.value)}
                                onKeyDown={(e) =>
                                  e.key === "Enter" &&
                                  (category !== "Other" || note.trim()) &&
                                  save(r)
                                }
                                placeholder={
                                  category === "Referral paid"
                                    ? "Who it was for, e.g. Paola, ref by Janette"
                                    : category === "Customer payment"
                                      ? "Customer / receipt #, e.g. Juan Rico #2614"
                                      : category === "Other"
                                        ? "Reason (required)"
                                        : "Detail (optional)"
                                }
                                className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 bg-white"
                              />
                              <label className="flex items-center gap-1 text-[11px] text-gray-600 whitespace-nowrap">
                                <input
                                  type="checkbox"
                                  checked={forAll}
                                  onChange={(e) => setForAll(e.target.checked)}
                                />
                                Every transaction from{" "}
                                {counterparty(r.name) || "this company"}
                              </label>
                              <button
                                disabled={category === "Other" && !note.trim()}
                                onClick={() => save(r)}
                                className="text-xs px-3 py-1 rounded bg-gray-800 text-white font-semibold disabled:opacity-40"
                              >
                                Save reason
                              </button>
                            </div>
                            {err && (
                              <p className="text-[11px] text-red-600 mt-1">
                                {err}
                              </p>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
