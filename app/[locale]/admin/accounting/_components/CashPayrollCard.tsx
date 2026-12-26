// app/[locale]/admin/accounting/_components/CashPayrollCard.tsx
// "− Cash payroll", "− Referral paid" and "− Loan given" in the revenue row: cash paid
// to employees, referral fees paid out, and money lent (less what came back). Entered
// by hand, plus the bank lines picked in the Bank check. Same card, `kind` picks which.
"use client";

import React, { useEffect, useRef, useState } from "react";

// Size you dragged the box to, remembered in this browser
const SIZE_KEY = "cash_payroll_box_size";
function savedSize(key: string): { w: number; h: number } | null {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}
import { Plus, Trash2, X } from "lucide-react";

export type CashPayrollEntry = {
  _id: string;
  date: string;
  name: string;
  amount: number;
  note?: string;
  kind?: string; // "loan" = given, "loan_back" = paid back to us
  bank?: boolean; // from the Bank check: undone there, not here
};
// A loan paid back counts against the loans given
const signedAmount = (e: CashPayrollEntry) =>
  e.kind === "loan_back" ? -e.amount : e.amount;

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(n);
}

const TEXT = {
  payroll: {
    label: "Cash payroll",
    heading: "Paid to employees outside Intuit (cash, checks)",
    who: "Employee",
    sizeKey: SIZE_KEY,
  },
  referral: {
    label: "Referral paid",
    heading: "Referral fees paid",
    who: "Paid to (who referred)",
    sizeKey: "referral_paid_box_size",
  },
  loan: {
    label: "Loan given",
    heading: "Loans given and paid back",
    who: "Who",
    sizeKey: "loan_given_box_size",
  },
};

export default function CashPayrollCard({
  kind = "payroll",
  monthKey,
  entries: own,
  bankEntries = [],
  onAdd,
  onDelete,
}: {
  kind?: "payroll" | "referral" | "loan";
  monthKey: string;
  entries: CashPayrollEntry[];
  bankEntries?: CashPayrollEntry[]; // lines picked in the Bank check
  onAdd: (e: {
    date: string;
    name: string;
    amount: number;
    kind?: string;
  }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const entries = [...own, ...bankEntries].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const [back, setBack] = useState(false); // loan: adding money paid back
  const today = new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Chicago",
  });
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(
    today.startsWith(monthKey) ? today : `${monthKey}-01`,
  );
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const total = entries.reduce((s, e) => s + signedAmount(e), 0);
  const t = TEXT[kind];
  const boxRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Click anywhere outside the card (or press Esc) to close it
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node))
        setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const saveSize = () => {
    const el = boxRef.current;
    if (!el) return;
    try {
      localStorage.setItem(
        t.sizeKey,
        JSON.stringify({ w: el.offsetWidth, h: el.offsetHeight }),
      );
    } catch {}
  };

  const add = async () => {
    const n = Number(amount);
    if (!date.startsWith(monthKey))
      return setError("Pick a date in this month");
    if (!(n > 0)) return setError("Enter an amount");
    setBusy(true);
    setError("");
    try {
      await onAdd({
        date,
        name: name.trim(),
        amount: n,
        ...(kind === "loan" ? { kind: back ? "loan_back" : "loan" } : {}),
      });
      setName("");
      setAmount("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={wrapRef} className="relative flex items-center">
      <span className="text-xl text-gray-300 font-light mr-2">−</span>
      <div>
        <p className="text-xs text-gray-500 mb-0.5 flex items-center gap-1">
          {t.label}
          <button
            onClick={() => setOpen(!open)}
            className="p-0.5 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-700"
            title={`Add or view ${t.label.toLowerCase()}`}
          >
            {open ? <X className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
          </button>
        </p>
        <button
          onClick={() => setOpen(!open)}
          className="text-xl font-bold text-red-600 hover:underline"
          title={`${entries.length} payment${entries.length !== 1 ? "s" : ""}`}
        >
          {fmt(total)}
        </button>
      </div>

      {open && (
        <div
          ref={boxRef}
          onMouseUp={saveSize}
          style={
            savedSize(t.sizeKey)
              ? {
                  width: savedSize(t.sizeKey)!.w,
                  height: savedSize(t.sizeKey)!.h,
                }
              : { width: 384 }
          }
          className={`absolute top-full ${kind === "payroll" ? "left-0" : "right-0"} mt-1 z-20 bg-white border border-gray-200 rounded-lg shadow-lg p-3 flex flex-col resize overflow-hidden min-w-[20rem] min-h-[16rem] max-w-[90vw] max-h-[80vh]`}
        >
          <p className="text-xs font-semibold text-gray-700 mb-2 flex justify-between">
            {t.heading}
            <span className="font-normal text-[10px] text-gray-400">
              drag corner ↘ to resize
            </span>
          </p>
          {kind === "loan" && (
            <div className="flex gap-1 mb-1.5 text-xs">
              {[false, true].map((b) => (
                <button
                  key={String(b)}
                  onClick={() => setBack(b)}
                  className={`flex-1 py-1 rounded border font-semibold ${back === b ? (b ? "bg-green-600 border-green-600 text-white" : "bg-red-600 border-red-600 text-white") : "border-gray-300 text-gray-600"}`}
                >
                  {b ? "+ Paid back to us" : "− Loan given"}
                </button>
              ))}
            </div>
          )}
          <div className="flex gap-1.5 mb-1.5">
            <input
              type="date"
              value={date}
              min={`${monthKey}-01`}
              max={`${monthKey}-31`}
              onChange={(e) => setDate(e.target.value)}
              className="w-32 text-xs border border-gray-300 rounded px-1.5 py-1"
            />
            <input
              type="number"
              step="0.01"
              min="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Amount"
              className="flex-1 text-xs border border-gray-300 rounded px-1.5 py-1 text-right"
            />
          </div>
          <div className="flex gap-1.5">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && add()}
              placeholder={t.who}
              className="flex-1 text-xs border border-gray-300 rounded px-1.5 py-1"
            />
            <button
              onClick={add}
              disabled={busy}
              className="text-xs px-3 py-1 rounded bg-gray-900 text-white font-semibold disabled:opacity-50"
            >
              {busy ? "Saving…" : "Add"}
            </button>
          </div>
          {error && <p className="text-[11px] text-red-600 mt-1">{error}</p>}

          <div className="mt-2 flex-1 min-h-0 overflow-y-auto divide-y divide-gray-100 border-t border-gray-100">
            {entries.length === 0 && (
              <p className="text-[11px] text-gray-400 py-2">
                Nothing entered this month.
              </p>
            )}
            {entries.map((e) => (
              <div
                key={e._id}
                className="flex items-center gap-2 py-1.5 text-xs"
              >
                <span className="text-gray-500 w-12">
                  {new Date(e.date + "T12:00:00").toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                  })}
                </span>
                <span
                  className="flex-1 truncate text-gray-800"
                  title={e.name || ""}
                >
                  {e.name || "—"}
                  {e.bank && (
                    <span className="ml-1 text-[10px] text-blue-500">bank</span>
                  )}
                </span>
                <span
                  className={`font-semibold ${signedAmount(e) < 0 ? "text-green-600" : "text-red-600"}`}
                >
                  {signedAmount(e) < 0 ? "+" : "−"}
                  {fmt(Math.abs(e.amount))}
                </span>
                {e.bank ? (
                  <span
                    className="w-4"
                    title="From the Bank check: undo it there"
                  />
                ) : (
                  <button
                    onClick={() =>
                      confirm(
                        `Delete ${fmt(e.amount)}${e.name ? ` for ${e.name}` : ""}?`,
                      ) && onDelete(e._id)
                    }
                    className="p-0.5 text-gray-300 hover:text-red-600"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
