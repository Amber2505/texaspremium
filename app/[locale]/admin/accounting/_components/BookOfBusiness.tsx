// app/[locale]/admin/accounting/_components/BookOfBusiness.tsx
// Policies by line (auto, home, commercial, bond, Mexico…) from Matrix receipts:
// every policy paid or written in the period, counted once.
"use client";

import React, { useEffect, useState } from "react";

type Line = {
  line: string;
  count: number;
  newCount: number;
  premium: number;
  types: string[];
};
type Book = {
  lines: Line[];
  total: number;
  newTotal: number;
  premium: number;
  hasTxType: boolean;
  since: string | null;
};
type Period = "month" | "ytd" | "all";

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(n);
}

export default function BookOfBusiness({ monthKey }: { monthKey: string }) {
  const [period, setPeriod] = useState<Period>("month");
  const [book, setBook] = useState<Book | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const year = monthKey.slice(0, 4);
  const range =
    period === "month"
      ? { from: `${monthKey}-01`, to: `${monthKey}-31` }
      : period === "ytd"
        ? { from: `${year}-01-01`, to: `${monthKey}-31` }
        : { from: "", to: "" };

  useEffect(() => {
    let stop = false;
    setLoading(true);
    setError("");
    const q = new URLSearchParams(range).toString();
    fetch(`/api/accounting/book?${q}`, { cache: "no-store" })
      .then(async (r) => {
        if (r.status === 401) throw new Error("Log in again to see this");
        if (!r.ok) throw new Error(`Couldn't load (error ${r.status})`);
        return r.json();
      })
      .then((d) => !stop && setBook(d))
      .catch((e) => !stop && setError(e.message))
      .finally(() => !stop && setLoading(false));
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period, monthKey]);

  const max = Math.max(1, ...(book?.lines || []).map((l) => l.count));
  const monthLabel = new Date(`${monthKey}-01T12:00:00`).toLocaleDateString(
    "en-US",
    { month: "long", year: "numeric" },
  );
  const sinceLabel = book?.since
    ? new Date(book.since + "T12:00:00").toLocaleDateString("en-US", {
        month: "short",
        year: "numeric",
      })
    : "";

  return (
    <div className="bg-white rounded-xl shadow-sm p-5 mb-6">
      <div className="flex items-start justify-between mb-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">
            Book of business
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Policies paid or written in the period (Matrix receipts), each
            counted once
          </p>
        </div>
        <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs">
          {(
            [
              ["month", monthLabel],
              ["ytd", `${year} to date`],
              ["all", "All time"],
            ] as [Period, string][]
          ).map(([p, label]) => (
            <button
              key={p}
              onClick={() => setPeriod(p)}
              className={`px-3 py-1.5 ${
                period === p
                  ? "bg-blue-600 text-white font-semibold"
                  : "bg-white text-gray-600 hover:bg-gray-50"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {error && <p className="text-xs text-red-600">{error}</p>}
      {loading && !book && <p className="text-xs text-gray-400">Loading…</p>}

      {book && (
        <div className={loading ? "opacity-50" : ""}>
          <div className="flex items-end gap-6 mb-4">
            <div>
              <p className="text-3xl font-bold text-gray-900">{book.total}</p>
              <p className="text-xs text-gray-500">
                policies
                {period === "all" && sinceLabel ? ` since ${sinceLabel}` : ""}
              </p>
            </div>
            {book.hasTxType && (
              <div>
                <p className="text-xl font-bold text-blue-700">
                  {book.newTotal}
                </p>
                <p className="text-xs text-gray-500">new business</p>
              </div>
            )}
            <div>
              <p className="text-xl font-bold text-gray-700">
                {fmt(book.premium)}
              </p>
              <p className="text-xs text-gray-500">premium collected</p>
            </div>
          </div>

          {book.lines.length === 0 && (
            <p className="text-xs text-gray-400">No policies in this period.</p>
          )}
          <div className="space-y-2">
            {book.lines.map((l) => {
              const pct = book.total ? (l.count / book.total) * 100 : 0;
              return (
                <div
                  key={l.line}
                  className="flex items-center gap-3 text-sm"
                  title={`${l.line}: ${l.count} policies · ${fmt(l.premium)} premium${
                    book.hasTxType ? ` · ${l.newCount} new` : ""
                  }\n${l.types.join(", ")}`}
                >
                  <span className="w-28 text-gray-700 flex-shrink-0">
                    {l.line}
                  </span>
                  <div className="flex-1 h-6 bg-gray-100 rounded overflow-hidden">
                    <div
                      className="h-full bg-blue-200 flex"
                      style={{ width: `${(l.count / max) * 100}%` }}
                    >
                      {book.hasTxType && l.newCount > 0 && (
                        <div
                          className="h-full bg-blue-600"
                          style={{ width: `${(l.newCount / l.count) * 100}%` }}
                        />
                      )}
                    </div>
                  </div>
                  <span className="w-12 text-right font-semibold text-gray-900 flex-shrink-0">
                    {l.count}
                  </span>
                  <span className="w-12 text-right text-xs text-gray-400 flex-shrink-0">
                    {pct.toFixed(0)}%
                  </span>
                </div>
              );
            })}
          </div>

          <div className="flex items-center gap-4 mt-3 text-[11px] text-gray-500">
            {book.hasTxType ? (
              <>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-sm bg-blue-600 inline-block" />
                  New business
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-sm bg-blue-200 inline-block" />
                  Renewals, installments and other payments
                </span>
              </>
            ) : (
              <span>
                New vs renewal shows once these months are re-imported (older
                imports didn&apos;t keep the transaction type)
              </span>
            )}
            <span className="ml-auto text-gray-400">
              Hover a line for premium and policy types
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
