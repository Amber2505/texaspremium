// app/[locale]/admin/accounting/_components/CarrierCommissions.tsx
/* eslint-disable @typescript-eslint/no-explicit-any */
// Commission from each carrier (bank deposits → carrier), and a warning when a
// carrier we still pay premium to hasn't sent commission in 2–3 months.
// Deposits that don't say "commission" are shown in red until accounting marks them.
"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";

// Bank name → carrier. Covers the commission deposits and the premium drafts.
const CARRIERS: [string, RegExp][] = [
  ["Trexis", /TREXIS/i],
  ["United", /UAIS/i],
  ["Connect", /CONNECT MGA|RELIANT GENERAL/i],
  ["First Connect", /1ST CNNCT/i],
  ["Apollo", /APOLLO MANAGING/i],
  ["Excellent", /EXC?E?LL?ENT INSURA/i],
  ["Artesia", /ARTESIA/i],
  ["Quantum", /QUANTUM ALLIAN/i],
  ["Alinsco", /ALINSCO/i],
  ["Gainsco", /GAINSCO/i],
  ["Progressive", /PROGRESSIVE|PROG COUNTY/i],
  ["Kemper", /KEMPER/i],
  ["Falcon", /FALCON INSUR/i],
  ["Hallmark", /AMERICANHALLMARK|HCM INSURANCE|PHOENIXGENERALAG/i],
  ["National General", /NATIONAL GENERAL/i],
  ["Commonwealth", /COMMONWEAL/i],
  ["Noble", /NOBLE|NOBEL|OLD AMERICAN COU\s+ORIG ID:\w?883564050/i],
  ["Venture", /VENTURE GENERAL|OLD AMERICAN COU/i],
  ["Hillco", /HILLCO/i],
  ["Wellington", /WELLINGTON/i],
  ["THREE", /THREE INSURANCE/i],
  ["Southern General", /SOUTHERN GENERAL|SGA[- ]?AUTO/i],
  ["Trinity", /\bTRINITY\b/i],
  ["Entegra", /ENTEGRA/i],
  ["Acacia", /ACACIA/i],
  ["Next", /NEXT INSUR/i],
  ["Loop", /LOOP INSURANCE/i],
  ["Safeway", /SAFEWAY/i],
  ["BlueFire", /BLUEFIRE|Home State Count/i],
  ["AssuranceAmerica", /\bIMIC\b|AAMGA|ORIG CO NAME:\s*AAIC\b/i],
  ["Mexico", /ADVENTUREMEX|MEX INSURANCE/i],
  ["Patriot", /MAJOR GENER|PATRIOT/i],
  ["Propeller", /PROPELLER/i],
  ["Sycamore", /SYCAMORE/i],
  ["Root", /ORIG CO NAME:\s*Root\b/i],
];
// Carriers appointed through First Connect: their commission comes in First
// Connect's deposit, so they're checked through First Connect's
export const VIA_FIRST_CONNECT = ["Next", "THREE"];

const NOT_CARRIER = /square inc|intuit|acctverify|clearcover|texas finserv/i;
// Money taken back out of commission (chargebacks, reversed deposits)
const CHARGEBACK = /commis|reversal/i;
// Wording that says a deposit is commission. Anything else from a carrier (that
// isn't a refund of our premium) is shown in red until accounting marks it.
const SAYS_COMMISSION =
  /commis|comm\b|txcomm|agycomm|com ?sec|cons pay|desc date:comms|monthly eft|agteft|agent|payroll|upload sec|ach pmt|ORIG ID:D\d/i;

export type CommissionLine = {
  id: string; // bank transaction id
  date: string;
  amount: number; // + received, − charged back
  carrier: string;
  name: string;
  sure: boolean; // the bank line says it's commission
};

export type DepositNote = {
  _id: string;
  decision: "commission" | "not";
  note: string;
};

/** Counts toward commission: marked commission, or sure and not marked otherwise. */
export const countsAsCommission = (
  l: CommissionLine,
  notes: Map<string, DepositNote>,
) => {
  const n = notes.get(l.id);
  return n ? n.decision === "commission" : l.sure;
};

/** Accounting's decisions on unclear deposits (shared by the page and the card). */
export function useDepositNotes() {
  const [notes, setNotes] = useState<Map<string, DepositNote>>(new Map());
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/accounting/deposit-notes", {
        cache: "no-store",
      });
      if (r.ok)
        setNotes(
          new Map(
            ((await r.json()).notes || []).map((n: DepositNote) => [n._id, n]),
          ),
        );
    } catch {
      /* silent */
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const save = async (
    l: CommissionLine,
    decision: "commission" | "not",
    note: string,
  ) => {
    const r = await fetch("/api/accounting/deposit-notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: l.id,
        date: l.date,
        amount: l.amount,
        name: l.name,
        decision,
        note,
      }),
    });
    if (!r.ok)
      throw new Error(
        (await r.json().catch(() => ({}))).error || `Error ${r.status}`,
      );
    await load();
  };
  const remove = async (id: string) => {
    await fetch("/api/accounting/deposit-notes", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    await load();
  };
  return { notes, save, remove };
}

const origName = (name: string) => {
  const m = name.match(/ORIG CO NAME:\s*(.+?)(?:\s+ORIG ID|\s*$)/i);
  return (m ? m[1] : name).trim();
};
export const carrierOf = (name: string) =>
  CARRIERS.find(([, re]) => re.test(name))?.[0] || origName(name);
/** A carrier from the list above (null for anything else) */
export const knownCarrier = (name: string) =>
  NOT_CARRIER.test(name)
    ? null
    : CARRIERS.find(([, re]) => re.test(name))?.[0] || null;

const cents = (n: number) => Math.round(n * 100);
const dayMs = 86400000;
const daysBetween = (a: string, b: string) =>
  Math.round(
    (new Date(b + "T12:00:00").getTime() -
      new Date(a + "T12:00:00").getTime()) /
      dayMs,
  );

/** Carrier deposits that are commission (not a refund of a premium we paid). */
export function commissionLines(plaid: any[]): CommissionLine[] {
  const ach = plaid.filter(
    (t) =>
      typeof t.amount === "number" &&
      /^ORIG CO NAME:/i.test((t.name || "").trim()) &&
      !NOT_CARRIER.test(t.name || ""),
  );
  // Premium we paid each carrier (drafts), to tell a refund apart from commission
  const drafts = ach.filter((t) => t.amount > 0 && !CHARGEBACK.test(t.name));
  const out: CommissionLine[] = [];
  for (const t of ach) {
    const carrier = carrierOf(t.name);
    const id = String(t.transaction_id || `${t.date}|${t.name}|${t.amount}`);
    if (t.amount > 0) {
      // Commission charged back counts for sure; a bare "reversal" needs a look
      if (CHARGEBACK.test(t.name))
        out.push({
          id,
          date: t.date,
          amount: -t.amount,
          carrier,
          name: t.name,
          sure: /commis/i.test(t.name),
        });
      continue;
    }
    // A deposit equal to a draft from the same carrier within 5 days is a refund
    const refund = drafts.some(
      (d) =>
        carrierOf(d.name) === carrier &&
        cents(d.amount) === cents(-t.amount) &&
        Math.abs(daysBetween(d.date, t.date)) <= 5,
    );
    if (!refund)
      out.push({
        id,
        date: t.date,
        amount: -t.amount,
        carrier,
        name: t.name,
        sure: SAYS_COMMISSION.test(t.name),
      });
  }
  return out;
}

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(n);
}
// Like the bank: money in is green "+", money out is red "−"
const signed = (n: number) =>
  (n > 0 ? "+" : n < 0 ? "−" : "") + fmt(Math.abs(n));
const signColor = (n: number) =>
  n > 0 ? "text-green-700" : n < 0 ? "text-red-600" : "text-gray-400";
// The bank's "CO ENTRY DESCR" (PREMPAY1, CONS CP, INSURANCE…)
const entryDescr = (name: string) =>
  (name.match(/CO ENTRY DESCR:\s*([^\s]+(?:\s[^\s:]+)?)/i)?.[1] || "")
    .replace(/SEC$/i, "")
    .trim()
    .toUpperCase();
const monthOf = (d: string) => d.slice(0, 7);
const monthLabel = (m: string) =>
  new Date(m + "-01T12:00:00").toLocaleDateString("en-US", { month: "short" });
const shortDate = (d: string) =>
  new Date(d + "T12:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

const WARN_DAYS = 60; // no commission in 2 months
const ALERT_DAYS = 90; // 3 months

export default function CarrierCommissions({
  plaidTransactions,
  monthKey,
  onMonthSelect,
  deposits,
}: {
  plaidTransactions: any[];
  monthKey: string;
  onMonthSelect: (year: number, month: number) => void;
  deposits: ReturnType<typeof useDepositNotes>;
}) {
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [saveErr, setSaveErr] = useState("");
  const all = commissionLines(plaidTransactions);
  // Counted in totals: sure, or marked commission. Unclear ones are listed in red.
  const lines = all.filter((l) => countsAsCommission(l, deposits.notes));
  const unclear = all.filter((l) => !l.sure && !deposits.notes.has(l.id));
  const reviewed = all.filter((l) => !l.sure && deposits.notes.has(l.id));
  // A carrier deposit with the same description as that carrier's premium drafts
  // is most likely a premium refund (a cancellation), not commission
  const looksLikeRefund = (l: CommissionLine) => {
    const d = entryDescr(l.name);
    return (
      l.amount > 0 &&
      !!d &&
      plaidTransactions.some(
        (t) =>
          t.amount > 0 &&
          !CHARGEBACK.test(t.name || "") &&
          carrierOf(t.name || "") === l.carrier &&
          entryDescr(t.name || "") === d,
      )
    );
  };
  const dates = plaidTransactions
    .map((t) => t.date)
    .filter(Boolean)
    .sort();
  const bankStart = dates[0] || "";
  const bankEnd = dates[dates.length - 1] || "";
  const history = bankStart ? daysBetween(bankStart, bankEnd) : 0;

  // Last 6 months, ending with the month on screen
  const [y, m] = monthKey.split("-").map(Number);
  const months: string[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(y, m - 1 - i, 1);
    months.push(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
    );
  }
  const byMonth = new Map<string, number>();
  lines.forEach((l) =>
    byMonth.set(
      monthOf(l.date),
      (byMonth.get(monthOf(l.date)) || 0) + l.amount,
    ),
  );
  const chart = months.map((mo) => ({ mo, total: byMonth.get(mo) || 0 }));
  const maxChart = Math.max(1, ...chart.map((c) => c.total));
  const monthTotal = byMonth.get(monthKey) || 0;
  const withData = chart.filter((c) => c.total > 0);
  const avg =
    withData.reduce((s, c) => s + c.total, 0) / Math.max(1, withData.length);

  // Per carrier: commission by month, last deposit, premium we paid them lately
  const last3 = months.slice(-3);
  type Row = {
    carrier: string;
    perMonth: number[];
    last: string | null;
    premium90: number;
    days: number;
    status: "ok" | "warn" | "alert" | "unknown";
    via?: string;
  };
  const carriers = new Set<string>(lines.map((l) => l.carrier));
  const premium90 = new Map<string, number>();
  plaidTransactions.forEach((t) => {
    if (
      t.amount > 0 &&
      bankEnd &&
      daysBetween(t.date, bankEnd) <= 90 &&
      !CHARGEBACK.test(t.name || "") &&
      !NOT_CARRIER.test(t.name || "")
    ) {
      const c = CARRIERS.find(([, re]) => re.test(t.name || ""))?.[0];
      if (c) {
        premium90.set(c, (premium90.get(c) || 0) + t.amount);
        carriers.add(c);
      }
    }
  });
  const rows: Row[] = [...carriers].map((carrier) => {
    const mine = [...lines, ...unclear].filter(
      (l) => l.carrier === carrier && l.amount > 0,
    );
    const last =
      mine
        .map((l) => l.date)
        .sort()
        .pop() || null;
    const days = last ? daysBetween(last, bankEnd) : history;
    const status: Row["status"] =
      days < WARN_DAYS
        ? "ok"
        : !last && history < WARN_DAYS
          ? "unknown"
          : days >= ALERT_DAYS
            ? "alert"
            : "warn";
    return {
      carrier,
      perMonth: last3.map((mo) =>
        lines
          .filter((l) => l.carrier === carrier && monthOf(l.date) === mo)
          .reduce((s, l) => s + l.amount, 0),
      ),
      last,
      premium90: premium90.get(carrier) || 0,
      days,
      status,
    };
  });
  // First Connect pays for its carriers in one deposit: check them through it
  const fc = rows.find((r) => r.carrier === "First Connect");
  if (fc)
    rows.forEach((r) => {
      if (!VIA_FIRST_CONNECT.includes(r.carrier)) return;
      fc.premium90 += r.premium90;
      r.via = "First Connect";
    });
  rows.forEach((r) => {
    if (r.via && fc) {
      r.status = fc.status === "unknown" ? "unknown" : fc.status;
      r.days = fc.days;
      r.last = fc.last;
    }
  });
  // Only carriers we still do business with can be "late"
  rows.forEach((r) => {
    if (r.status !== "ok" && r.premium90 === 0) r.status = "ok";
  });
  const rank = { alert: 0, warn: 1, unknown: 2, ok: 3 };
  rows.sort(
    (a, b) =>
      rank[a.status] - rank[b.status] ||
      b.perMonth.reduce((s, n) => s + n, 0) -
        a.perMonth.reduce((s, n) => s + n, 0),
  );
  // A carrier paid through First Connect isn't listed late on its own
  const late = rows.filter(
    (r) => (r.status === "alert" || r.status === "warn") && !r.via,
  );

  if (!plaidTransactions.length) return null;

  return (
    <div className="bg-white rounded-xl shadow-sm p-5 mb-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">
            Carrier commissions
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Commission deposits by carrier (refunds of premium are left out)
          </p>
        </div>
        <div className="flex items-center gap-2">
          {unclear.length > 0 && (
            <button
              onClick={() => setOpen(true)}
              className="text-xs px-2 py-0.5 rounded bg-red-100 text-red-700 font-semibold hover:bg-red-200"
            >
              ? {unclear.length} deposit{unclear.length !== 1 ? "s" : ""} to
              check
            </button>
          )}
          {late.length > 0 && (
            <span
              onClick={() => setOpen(true)}
              className="text-xs px-2 py-0.5 rounded bg-red-100 text-red-700 font-semibold cursor-pointer"
              title={late.map((r) => `${r.carrier}: ${r.days} days`).join("\n")}
            >
              ⚠ {late.length} carrier{late.length !== 1 ? "s" : ""} not paying
              commission
            </span>
          )}
          <button
            onClick={() => setOpen(!open)}
            title={
              open
                ? "Hide the lists"
                : "Show deposits to check and all carriers"
            }
            className="p-1 hover:bg-gray-100 rounded"
          >
            <ChevronDown
              className={`w-4 h-4 text-gray-400 transition-transform ${open ? "" : "-rotate-90"}`}
            />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3 mb-4">
        <div className="rounded-lg bg-green-50 border border-green-100 p-3">
          <p className="text-xs text-green-700 mb-0.5">This month</p>
          <p className="text-lg font-bold text-green-700">{fmt(monthTotal)}</p>
          <p className="text-[10px] text-green-600">
            {
              new Set(
                lines
                  .filter((l) => monthOf(l.date) === monthKey)
                  .map((l) => l.carrier),
              ).size
            }{" "}
            carriers
          </p>
        </div>
        <div className="rounded-lg bg-emerald-50 border border-emerald-100 p-3">
          <p className="text-xs text-emerald-700 mb-0.5">Monthly average</p>
          <p className="text-lg font-bold text-emerald-700">{fmt(avg)}</p>
          <p className="text-[10px] text-emerald-600">
            Months with data: {withData.length}/6
          </p>
        </div>
        <div
          className={`rounded-lg border p-3 ${late.length ? "bg-red-50 border-red-100" : "bg-teal-50 border-teal-100"}`}
        >
          <p
            className={`text-xs mb-0.5 ${late.length ? "text-red-700" : "text-teal-700"}`}
          >
            Commission check
          </p>
          <p
            className={`text-base font-bold truncate ${late.length ? "text-red-700" : "text-teal-700"}`}
          >
            {late.length
              ? late.map((r) => r.carrier).join(", ")
              : "All carriers paying"}
          </p>
          <p
            className={`text-[10px] ${late.length ? "text-red-600" : "text-teal-600"}`}
          >
            {late.length
              ? "No commission in 2+ months, still getting our premium"
              : `Bank history: ${history} days`}
          </p>
        </div>
      </div>

      {/* Deposits that don't say commission: accounting decides */}
      {open && (unclear.length > 0 || reviewed.length > 0) && (
        <div className="mb-4 border border-red-200 rounded-lg overflow-hidden">
          <div className="bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700">
            Carrier money to check: the bank line doesn&apos;t say commission.
            Not counted until marked. Green + is money in, red − is money out.
          </div>
          <table className="w-full text-xs bg-white">
            <tbody className="divide-y divide-gray-100">
              {[...unclear, ...(open ? reviewed : [])].map((l) => {
                const n = deposits.notes.get(l.id);
                return (
                  <React.Fragment key={l.id}>
                    <tr className={n ? "text-gray-500" : "text-gray-800"}>
                      <td
                        className={`px-3 py-1.5 w-20 border-l-4 ${n ? "border-transparent" : "border-red-400"}`}
                      >
                        {shortDate(l.date)}
                      </td>
                      <td className="px-3 py-1.5 font-medium w-32">
                        {l.carrier}
                      </td>
                      <td
                        className={`px-3 py-1.5 text-right font-semibold w-24 whitespace-nowrap ${signColor(l.amount)}`}
                      >
                        {signed(l.amount)}
                      </td>
                      <td
                        className="px-3 py-1.5 text-gray-400 truncate max-w-[260px]"
                        title={l.name}
                      >
                        {n ? (
                          <span className="italic text-gray-600">
                            {n.decision === "commission"
                              ? "✓ Commission"
                              : "✗ Not commission"}
                            : {n.note}
                          </span>
                        ) : (
                          <>
                            {looksLikeRefund(l) && (
                              <span
                                className="mr-1.5 px-1.5 py-px rounded bg-amber-100 text-amber-800 font-semibold not-italic"
                                title="Same bank description as this carrier's premium drafts, so it's most likely premium coming back (a cancellation or overpayment)"
                              >
                                Likely premium refund
                              </span>
                            )}
                            {l.name.replace(/^ORIG CO NAME:\s*/i, "")}
                          </>
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right whitespace-nowrap">
                        {n ? (
                          <button
                            onClick={() =>
                              confirm(`Undo "${n.note}"?`) &&
                              deposits.remove(l.id)
                            }
                            className="text-[11px] text-gray-400 hover:text-red-600"
                          >
                            Undo
                          </button>
                        ) : (
                          <button
                            onClick={() => {
                              setReviewing(reviewing === l.id ? null : l.id);
                              setNote("");
                              setSaveErr("");
                            }}
                            className="text-[11px] px-2 py-0.5 rounded border border-gray-300 text-gray-600 hover:bg-gray-50"
                          >
                            Check
                          </button>
                        )}
                      </td>
                    </tr>
                    {reviewing === l.id && (
                      <tr className="bg-gray-50">
                        <td colSpan={5} className="px-3 py-2">
                          <div className="flex gap-2">
                            <input
                              autoFocus
                              value={note}
                              onChange={(e) => setNote(e.target.value)}
                              placeholder="Note, e.g. Nov commission statement / refund of #2410"
                              className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 bg-white"
                            />
                            {(["commission", "not"] as const).map((d) => (
                              <button
                                key={d}
                                disabled={!note.trim()}
                                onClick={async () => {
                                  try {
                                    await deposits.save(l, d, note.trim());
                                    setReviewing(null);
                                  } catch (e) {
                                    setSaveErr(
                                      e instanceof Error
                                        ? e.message
                                        : "Couldn't save",
                                    );
                                  }
                                }}
                                className={`text-xs px-3 py-1 rounded text-white font-semibold disabled:opacity-40 ${d === "commission" ? "bg-green-600" : "bg-gray-700"}`}
                              >
                                {d === "commission"
                                  ? "It's commission"
                                  : "Not commission"}
                              </button>
                            ))}
                          </div>
                          {saveErr && (
                            <p className="text-[11px] text-red-600 mt-1">
                              {saveErr}
                            </p>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Last 6 months */}
      <div className="mb-4 border border-gray-100 rounded-lg p-4 bg-gradient-to-b from-green-50/30 to-white">
        <div className="flex items-end justify-between gap-2 h-28">
          {chart.map((c) => (
            <div
              key={c.mo}
              className="flex-1 flex flex-col items-center gap-1 cursor-pointer group"
              title={`${monthLabel(c.mo)}: ${fmt(c.total)}, click to view`}
              onClick={() => {
                const [yy, mm] = c.mo.split("-").map(Number);
                onMonthSelect(yy, mm - 1);
              }}
            >
              <div className="text-[10px] font-semibold text-gray-700">
                {c.total > 0 ? fmt(c.total).replace(/\.\d+$/, "") : "—"}
              </div>
              <div className="w-full flex items-end" style={{ height: "70px" }}>
                <div
                  className={`w-full rounded-t ${c.mo === monthKey ? "bg-green-600" : "bg-green-300"}`}
                  style={{
                    height: `${(c.total / maxChart) * 100}%`,
                    minHeight: c.total > 0 ? 4 : 0,
                  }}
                />
              </div>
              <div
                className={`text-[10px] ${c.mo === monthKey ? "font-bold text-green-700" : "text-gray-500"}`}
              >
                {monthLabel(c.mo)}
              </div>
            </div>
          ))}
        </div>
      </div>

      {open && (
        <div className="border border-gray-100 rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 text-gray-500 border-b border-gray-100">
                <th className="px-3 py-2 text-left">Carrier</th>
                {last3.map((mo) => (
                  <th key={mo} className="px-3 py-2 text-right">
                    {monthLabel(mo)}
                  </th>
                ))}
                <th className="px-3 py-2 text-left">Last commission</th>
                <th
                  className="px-3 py-2 text-right"
                  title="Premium we sent them in the last 90 days"
                >
                  Our premium (90d)
                </th>
                <th className="px-3 py-2 text-left">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {(open ? rows : late).map((r) => (
                <tr
                  key={r.carrier}
                  className={
                    r.status === "alert"
                      ? "bg-red-50"
                      : r.status === "warn"
                        ? "bg-amber-50"
                        : "hover:bg-gray-50"
                  }
                >
                  <td className="px-3 py-2 font-medium text-gray-800">
                    {r.carrier}
                    {r.via && (
                      <span className="ml-1 text-[10px] font-normal text-gray-400">
                        via {r.via}
                      </span>
                    )}
                  </td>
                  {r.perMonth.map((n, i) => (
                    <td
                      key={i}
                      className={`px-3 py-2 text-right ${n > 0 ? "text-green-700 font-semibold" : n < 0 ? "text-red-600" : "text-gray-300"}`}
                    >
                      {n ? signed(n) : "—"}
                    </td>
                  ))}
                  <td className="px-3 py-2 text-gray-600">
                    {r.last
                      ? `${shortDate(r.last)} (${r.days}d ago)`
                      : "none in bank data"}
                  </td>
                  <td className="px-3 py-2 text-right text-red-600">
                    {r.premium90 ? signed(-r.premium90) : "—"}
                  </td>
                  <td className="px-3 py-2">
                    {r.status === "alert" ? (
                      <span className="text-red-700 font-semibold">
                        ✗ No commission in {r.days} days
                      </span>
                    ) : r.status === "warn" ? (
                      <span className="text-amber-700 font-semibold">
                        ⚠ No commission in {r.days} days
                      </span>
                    ) : r.status === "unknown" ? (
                      <span className="text-gray-400">
                        Need more bank history
                      </span>
                    ) : r.via ? (
                      <span className="text-green-700">
                        ✓ In {r.via}&apos;s deposit
                      </span>
                    ) : (
                      <span className="text-green-700">✓ Paying</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
