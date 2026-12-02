// app/[locale]/admin/accounting/_components/CarrierSweeps.tsx
// Carrier sweeps: each carrier pulls (ACH debit) the premium we entered on its site,
// usually one debit for a day's receipts, sometimes 3–5 days together. This matches
// every carrier debit in the bank (Plaid) to a run of consecutive receipt days for that
// carrier, so a wrong receipt shows up as a debit that's off by some amount.
"use client";

import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle,
  ChevronDown,
  Clock,
  Link2,
} from "lucide-react";

type Row = { policyNo: string; company: string; premium: number };
type Receipt = {
  receiptNo: string;
  customer: string;
  dateKey: string;
  isVoided: boolean;
  rows: Row[];
};
type Day = { dateKey: string; receipts: Receipt[] };
type BankTx = {
  transaction_id?: string;
  name?: string;
  amount: number;
  date: string;
};

type DayLine = {
  receiptNo: string;
  customer: string;
  policyNo: string;
  premium: number;
};
type DayTotal = { date: string; sum: number; lines: DayLine[] };
type Match = {
  tx: BankTx;
  amount: number;
  days: DayTotal[];
  receiptsTotal: number;
  status: "match" | "off" | "nomatch" | "prior";
};
type Group = {
  key: string;
  label: string;
  bankNames: Set<string>;
  days: DayTotal[];
  matches: Match[];
  notCharged: DayTotal[]; // older than this carrier's last debit, never charged
  waiting: DayTotal[]; // after the last debit: not charged yet
};

const LINKS_KEY = "acct_sweep_links_v1";
const TOL = 0.02;
// Words that never identify a carrier
const GENERIC = new Set([
  "insurance",
  "insuranc",
  "insur",
  "company",
  "casualty",
  "mutual",
  "inc",
  "llc",
  "corp",
  "the",
  "pmt",
  "payment",
  "payments",
  "ach",
  "debit",
  "ins",
  "premium",
  "premiums",
  "services",
  "group",
  "agency",
  "lloyds",
  "and",
  "for",
  "web",
  "ppd",
  "ccd",
  "sweep",
  "eft",
]);
// Words that only count together with another word ("Southern General" ≠ "National General")
const WEAK = new Set([
  "general",
  "national",
  "american",
  "texas",
  "county",
  "auto",
  "automobile",
  "specialty",
  "exchange",
  "mga",
  "underwriters",
  "managing",
  "first",
  "united",
  "home",
  "state",
]);

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(n);
}
const md = (d: string) =>
  new Date(d + "T12:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
const words = (s: string) =>
  (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !GENERIC.has(w));
function groupKey(company: string) {
  const w = words(company);
  return w.find((x) => !WEAK.has(x)) || w.join(" ") || company.toLowerCase();
}
// "ORIG CO NAME:Kemper PMT ORIG ID:..." -> "Kemper PMT"
function bankCarrier(name: string) {
  const m = (name || "").match(
    /ORIG CO NAME:\s*(.+?)(?:\s+ORIG ID|\s+CO ENTRY|\s+DESC DATE|\s+SEC:|\s+TRACE|\s*$)/i,
  );
  return (m ? m[1] : name || "").trim();
}
const addDays = (d: string, n: number) => {
  const x = new Date(d + "T12:00:00");
  x.setDate(x.getDate() + n);
  return x.toISOString().slice(0, 10);
};

function loadLinks(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LINKS_KEY) || "{}");
  } catch {
    return {};
  }
}

export default function CarrierSweeps({
  days,
  plaidTransactions,
  monthKey,
}: {
  days: Day[];
  plaidTransactions: BankTx[];
  monthKey: string;
}) {
  const [open, setOpen] = useState(false);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [openMatch, setOpenMatch] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<string, string>>(() =>
    typeof window === "undefined" ? {} : loadLinks(),
  );
  const saveLink = (bank: string, key: string) => {
    const next = { ...links, [bank.toLowerCase()]: key };
    setLinks(next);
    try {
      localStorage.setItem(LINKS_KEY, JSON.stringify(next));
    } catch {}
  };

  const result = useMemo(() => {
    // 1) Premium per carrier per receipt day (voided receipts and fee lines left out)
    const groups = new Map<
      string,
      Group & { names: Map<string, number>; byDay: Map<string, DayTotal> }
    >();
    for (const d of days) {
      for (const r of d.receipts) {
        if (r.isVoided) continue;
        for (const row of r.rows) {
          if (!(row.premium > 0) || !row.company) continue;
          const key = groupKey(row.company);
          let g = groups.get(key);
          if (!g) {
            g = {
              key,
              label: row.company,
              bankNames: new Set(),
              days: [],
              matches: [],
              notCharged: [],
              waiting: [],
              names: new Map(),
              byDay: new Map(),
            };
            groups.set(key, g);
          }
          g.names.set(row.company, (g.names.get(row.company) || 0) + 1);
          const day = g.byDay.get(r.dateKey) || {
            date: r.dateKey,
            sum: 0,
            lines: [],
          };
          day.sum = Math.round((day.sum + row.premium) * 100) / 100;
          day.lines.push({
            receiptNo: r.receiptNo,
            customer: r.customer,
            policyNo: row.policyNo,
            premium: row.premium,
          });
          g.byDay.set(r.dateKey, day);
        }
      }
    }
    for (const g of groups.values()) {
      g.label = [...g.names.entries()].sort((a, b) => b[1] - a[1])[0][0];
      g.days = [...g.byDay.values()].sort((a, b) =>
        a.date.localeCompare(b.date),
      );
    }

    // 2) Carrier debits in the bank: this month, plus 10 days after (late-month sweeps)
    const monthStart = `${monthKey}-01`;
    const [y, m] = monthKey.split("-").map(Number);
    const monthEnd = new Date(y, m, 0).toISOString().slice(0, 10);
    const until = addDays(monthEnd, 10);
    const unlinked = new Map<string, { total: number; count: number }>();
    const debitsByGroup = new Map<string, BankTx[]>();
    for (const tx of plaidTransactions) {
      if (typeof tx.amount !== "number" || tx.amount <= 0) continue; // money out only
      if (!tx.date || tx.date < monthStart || tx.date > until) continue;
      const bank = bankCarrier(tx.name || "");
      const isAch = /^ORIG CO NAME:/i.test((tx.name || "").trim());
      if (
        /^(intuit|square|chase|amex|american express|irs|adp|paypal|zelle)/i.test(
          bank,
        )
      )
        continue;
      const link = links[bank.toLowerCase()];
      if (link === "__ignore") continue;
      let key: string | null = link && groups.has(link) ? link : null;
      if (!key) {
        const bw = new Set(words(bank));
        let best = 0;
        for (const g of groups.values()) {
          const gw = words(g.label);
          const shared = gw.filter((w) => bw.has(w));
          const strong = shared.some((w) => !WEAK.has(w));
          const score = strong
            ? shared.length + 1
            : shared.length >= 2
              ? shared.length
              : 0;
          if (score > best) {
            best = score;
            key = g.key;
          }
        }
      }
      if (!key) {
        if (isAch) {
          const u = unlinked.get(bank) || { total: 0, count: 0 };
          unlinked.set(bank, {
            total: u.total + tx.amount,
            count: u.count + 1,
          });
        }
        continue;
      }
      groups.get(key)!.bankNames.add(bank);
      const list = debitsByGroup.get(key) || [];
      list.push(tx);
      debitsByGroup.set(key, list);
    }

    // 3) Match each debit to the oldest run of consecutive, not-yet-charged receipt days
    for (const [key, debits] of debitsByGroup) {
      const g = groups.get(key)!;
      const used = new Set<string>();
      for (const tx of debits.sort((a, b) => a.date.localeCompare(b.date))) {
        const amt = Math.round(tx.amount * 100) / 100;
        const cands = g.days.filter(
          (d) =>
            !used.has(d.date) &&
            d.date <= tx.date &&
            d.date >= addDays(tx.date, -14),
        );
        let run: DayTotal[] | null = null;
        for (let s = 0; s < cands.length && !run; s++) {
          let sum = 0;
          for (let e = s; e < cands.length; e++) {
            sum = Math.round((sum + cands[e].sum) * 100) / 100;
            if (Math.abs(sum - amt) <= TOL) {
              run = cands.slice(s, e + 1);
              break;
            }
            if (sum > amt + TOL) break;
          }
        }
        let status: Match["status"] = "match";
        if (!run && cands.length) {
          // Closest run starting from the oldest open day: likely the days it covers
          let bestE = -1;
          let bestDiff = Infinity;
          let sum = 0;
          for (let e = 0; e < cands.length; e++) {
            sum += cands[e].sum;
            const diff = Math.abs(sum - amt);
            if (diff < bestDiff) {
              bestDiff = diff;
              bestE = e;
            }
          }
          if (bestE >= 0 && bestDiff <= Math.max(5, amt * 0.05)) {
            run = cands.slice(0, bestE + 1);
            status = "off";
          }
        }
        if (!run)
          status = tx.date <= addDays(monthStart, 7) ? "prior" : "nomatch";
        run?.forEach((d) => used.add(d.date));
        g.matches.push({
          tx,
          amount: amt,
          days: run || [],
          receiptsTotal:
            Math.round((run || []).reduce((s, d) => s + d.sum, 0) * 100) / 100,
          status,
        });
      }
      const lastDebit = debits[debits.length - 1]?.date || "";
      for (const d of g.days) {
        if (used.has(d.date)) continue;
        // A debit came after this day but didn't include it (give the carrier 2 days)
        if (lastDebit && d.date < addDays(lastDebit, -2)) g.notCharged.push(d);
        else g.waiting.push(d);
      }
    }

    const swept = [...groups.values()]
      .filter((g) => g.matches.length)
      .sort((a, b) => a.label.localeCompare(b.label));
    const noDebits = [...groups.values()].filter((g) => !g.matches.length);
    return {
      swept,
      noDebits,
      unlinked: [...unlinked.entries()].sort((a, b) => b[1].total - a[1].total),
    };
  }, [days, plaidTransactions, monthKey, links]);

  const all = result.swept.flatMap((g) => g.matches);
  const nMatch = all.filter((m) => m.status === "match").length;
  const nOff = all.filter(
    (m) => m.status === "off" || m.status === "nomatch",
  ).length;
  const notChargedTotal = result.swept.reduce(
    (s, g) => s + g.notCharged.reduce((t, d) => t + d.sum, 0),
    0,
  );
  const groupStatus = (g: Group) =>
    g.matches.some((m) => m.status === "off" || m.status === "nomatch") ||
    g.notCharged.length
      ? "bad"
      : "good";

  return (
    <div className="bg-white rounded-xl shadow-sm p-5 mb-6">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">
            Carrier Sweeps
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Each carrier debit in the bank vs the premium on our receipts for
            the days it covers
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

      <div className="grid grid-cols-4 gap-3 mb-1">
        <div className="rounded-lg bg-green-50 border border-green-100 p-3">
          <p className="text-xs text-green-700 mb-0.5">Debits that match</p>
          <p className="text-lg font-bold text-green-700">{nMatch}</p>
        </div>
        <div
          className={`rounded-lg p-3 border ${nOff ? "bg-red-50 border-red-100" : "bg-gray-50 border-gray-100"}`}
        >
          <p
            className={`text-xs mb-0.5 ${nOff ? "text-red-700" : "text-gray-500"}`}
          >
            Debits that don&apos;t
          </p>
          <p
            className={`text-lg font-bold ${nOff ? "text-red-600" : "text-gray-400"}`}
          >
            {nOff}
          </p>
        </div>
        <div
          className={`rounded-lg p-3 border ${notChargedTotal ? "bg-amber-50 border-amber-100" : "bg-gray-50 border-gray-100"}`}
        >
          <p
            className={`text-xs mb-0.5 ${notChargedTotal ? "text-amber-700" : "text-gray-500"}`}
          >
            Receipts never charged
          </p>
          <p
            className={`text-lg font-bold ${notChargedTotal ? "text-amber-600" : "text-gray-400"}`}
          >
            {fmt(notChargedTotal)}
          </p>
        </div>
        <div className="rounded-lg bg-gray-50 border border-gray-100 p-3">
          <p className="text-xs text-gray-500 mb-0.5">Carriers checked</p>
          <p className="text-lg font-bold text-gray-900">
            {result.swept.length}
          </p>
          <p className="text-[10px] text-gray-400">
            {result.noDebits.length} with no bank debits
          </p>
        </div>
      </div>

      {open && (
        <div className="mt-3 space-y-2">
          {result.swept.map((g) => {
            const bad = groupStatus(g) === "bad";
            const isOpen = openGroup === g.key;
            return (
              <div
                key={g.key}
                className={`border rounded-lg overflow-hidden ${bad ? "border-red-200" : "border-gray-100"}`}
              >
                <button
                  onClick={() => setOpenGroup(isOpen ? null : g.key)}
                  className={`w-full flex items-center gap-3 px-3 py-2 text-left text-sm ${bad ? "bg-red-50" : "bg-gray-50"}`}
                >
                  {bad ? (
                    <AlertTriangle className="w-4 h-4 text-red-500" />
                  ) : (
                    <CheckCircle className="w-4 h-4 text-green-600" />
                  )}
                  <span className="font-semibold text-gray-900 flex-1 truncate">
                    {g.label}
                  </span>
                  <span className="text-[11px] text-gray-400 truncate max-w-[30%]">
                    bank: {[...g.bankNames].join(", ")}
                  </span>
                  <span className="text-xs text-gray-600">
                    {g.matches.filter((m) => m.status === "match").length}/
                    {g.matches.length} debits match
                  </span>
                  <ChevronDown
                    className={`w-4 h-4 text-gray-400 transition-transform ${isOpen ? "" : "-rotate-90"}`}
                  />
                </button>
                {isOpen && (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-gray-500 border-b border-gray-100">
                        <th className="px-3 py-1.5 text-left">Bank debit</th>
                        <th className="px-3 py-1.5 text-right">Amount</th>
                        <th className="px-3 py-1.5 text-left">Receipt days</th>
                        <th className="px-3 py-1.5 text-right">Our premium</th>
                        <th className="px-3 py-1.5 text-right">Difference</th>
                        <th className="px-3 py-1.5 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {g.matches.map((m, i) => {
                        const id = `${g.key}-${i}`;
                        const diff =
                          Math.round((m.amount - m.receiptsTotal) * 100) / 100;
                        return (
                          <React.Fragment key={id}>
                            <tr
                              className={`cursor-pointer hover:bg-gray-50 ${m.status === "off" || m.status === "nomatch" ? "text-red-700" : ""}`}
                              onClick={() =>
                                setOpenMatch(openMatch === id ? null : id)
                              }
                            >
                              <td className="px-3 py-1.5">{md(m.tx.date)}</td>
                              <td className="px-3 py-1.5 text-right font-semibold">
                                {fmt(m.amount)}
                              </td>
                              <td className="px-3 py-1.5">
                                {m.days.length
                                  ? m.days.length === 1
                                    ? md(m.days[0].date)
                                    : `${md(m.days[0].date)} – ${md(m.days[m.days.length - 1].date)} (${m.days.length} days)`
                                  : "—"}
                              </td>
                              <td className="px-3 py-1.5 text-right">
                                {m.days.length ? fmt(m.receiptsTotal) : "—"}
                              </td>
                              <td className="px-3 py-1.5 text-right font-semibold">
                                {m.days.length && Math.abs(diff) > TOL
                                  ? `${diff > 0 ? "+" : "−"}${fmt(Math.abs(diff))}`
                                  : m.days.length
                                    ? "—"
                                    : ""}
                              </td>
                              <td className="px-3 py-1.5 text-center">
                                {m.status === "match" && (
                                  <span className="px-1.5 py-0.5 rounded bg-green-100 text-green-700 text-[10px] font-semibold">
                                    ✓ Match
                                  </span>
                                )}
                                {m.status === "off" && (
                                  <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-semibold">
                                    Off
                                  </span>
                                )}
                                {m.status === "nomatch" && (
                                  <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-semibold">
                                    No receipts match
                                  </span>
                                )}
                                {m.status === "prior" && (
                                  <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-500 text-[10px]">
                                    Last month&apos;s receipts
                                  </span>
                                )}
                              </td>
                            </tr>
                            {openMatch === id && m.days.length > 0 && (
                              <tr>
                                <td
                                  colSpan={6}
                                  className="bg-gray-50 px-3 py-2"
                                >
                                  {m.status !== "match" && (
                                    <p className="text-[11px] text-red-700 mb-1.5">
                                      The carrier charged {fmt(m.amount)} but
                                      our receipts for these days add up to{" "}
                                      {fmt(m.receiptsTotal)}. Check these
                                      receipts against what was entered on the
                                      carrier&apos;s site.
                                    </p>
                                  )}
                                  {m.days.map((d) => (
                                    <div key={d.date} className="mb-1.5">
                                      <p className="text-[11px] font-semibold text-gray-600">
                                        {md(d.date)} · {fmt(d.sum)}
                                      </p>
                                      {d.lines.map((l, k) => (
                                        <p
                                          key={k}
                                          className="text-[11px] text-gray-600 pl-3 flex gap-3"
                                        >
                                          <span className="font-mono text-gray-400 w-12">
                                            #{l.receiptNo}
                                          </span>
                                          <span className="flex-1 truncate">
                                            {l.customer}
                                          </span>
                                          <span className="font-mono text-gray-400">
                                            {l.policyNo}
                                          </span>
                                          <span className="w-20 text-right">
                                            {fmt(l.premium)}
                                          </span>
                                        </p>
                                      ))}
                                    </div>
                                  ))}
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                      {g.notCharged.length > 0 && (
                        <tr className="bg-amber-50">
                          <td
                            colSpan={6}
                            className="px-3 py-2 text-[11px] text-amber-800"
                          >
                            <b>Never charged:</b>{" "}
                            {g.notCharged
                              .map((d) => `${md(d.date)} ${fmt(d.sum)}`)
                              .join(" · ")}
                            . A later debit skipped these days: the receipt may
                            be wrong, or it wasn&apos;t entered on the
                            carrier&apos;s site.
                          </td>
                        </tr>
                      )}
                      {g.waiting.length > 0 && (
                        <tr>
                          <td
                            colSpan={6}
                            className="px-3 py-2 text-[11px] text-gray-500"
                          >
                            <Clock className="w-3 h-3 inline mr-1" />
                            Not charged yet:{" "}
                            {g.waiting
                              .map((d) => `${md(d.date)} ${fmt(d.sum)}`)
                              .join(" · ")}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}

          {result.unlinked.length > 0 && (
            <div className="border border-dashed border-gray-200 rounded-lg p-3">
              <p className="text-xs font-semibold text-gray-700 mb-2 flex items-center gap-1">
                <Link2 className="w-3.5 h-3.5" /> Bank debits not tied to a
                carrier
              </p>
              {result.unlinked.map(([bank, u]) => (
                <div
                  key={bank}
                  className="flex items-center gap-2 text-xs py-1"
                >
                  <span className="flex-1 truncate text-gray-700">{bank}</span>
                  <span className="text-gray-500">
                    {u.count} · {fmt(u.total)}
                  </span>
                  <select
                    defaultValue=""
                    onChange={(e) =>
                      e.target.value && saveLink(bank, e.target.value)
                    }
                    className="text-xs border border-gray-300 rounded px-1 py-0.5 bg-white max-w-[220px]"
                  >
                    <option value="">Which carrier is this?</option>
                    {[...result.swept, ...result.noDebits]
                      .sort((a, b) => a.label.localeCompare(b.label))
                      .map((g) => (
                        <option key={g.key} value={g.key}>
                          {g.label}
                        </option>
                      ))}
                    <option value="__ignore">Not a carrier (hide)</option>
                  </select>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
