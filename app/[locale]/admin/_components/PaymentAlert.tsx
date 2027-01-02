// app/[locale]/admin/_components/PaymentAlert.tsx
// Floating panel on every admin page: paid links to process with the carrier, and
// document requests where the customer uploaded everything (replaces the 45-min SMS).
"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp } from "lucide-react";

const OVERDUE_MIN = 45;
const PAGE = "/admin/create-payment-link";
const DOCS_PAGE = "/admin/documents";
// Chat pages: the bottom-right is the message box and Send, so the alert sits at the
// bottom of the sidebar as a small pill instead
const CHAT_PAGES = ["/admin/message-stored", "/admin/live-chat"];

interface Waiting {
  _id: string;
  customerPhone: string;
  amount?: number | null;
  description?: string | null;
  createdAtTimestamp: number;
  timestamps?: { payment?: string };
  processingAlerts?: { firstSeenOpenAt?: string };
  paymentMethod?: string;
  linkType?: string;
  completedStages?: { consent?: boolean; autopaySetup?: boolean };
}

// Paid on a card/bank autopay link but the customer stopped before the autopay form
const autopayMissing = (l: Waiting) =>
  (l.paymentMethod === "card" || l.paymentMethod === "bank") &&
  l.linkType !== "autopay-only" &&
  l.completedStages?.autopaySetup !== true;

interface DocsWaiting {
  id: string;
  customerName: string;
  customerPhone: string;
  allReceivedAt: string;
  itemCount: number;
}

function fmtPhone(p: string) {
  const d = (p || "").replace(/\D/g, "");
  return d.length === 10
    ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`
    : p;
}

function minsWaiting(l: Waiting) {
  const paid = l.timestamps?.payment
    ? new Date(l.timestamps.payment).getTime()
    : l.createdAtTimestamp;
  const opened = l.processingAlerts?.firstSeenOpenAt
    ? new Date(l.processingAlerts.firstSeenOpenAt).getTime()
    : 0;
  const at = Math.max(paid, opened);
  return Math.max(0, Math.floor((Date.now() - at) / 60000));
}

function docMins(d: DocsWaiting) {
  return Math.max(
    0,
    Math.floor((Date.now() - new Date(d.allReceivedAt).getTime()) / 60000),
  );
}

function waited(mins: number) {
  return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

// Opens that request on the Documents page (Uploaded list, viewer open)
function docUrl(d: DocsWaiting) {
  const q = new URLSearchParams({
    open: d.id,
    list: "uploaded",
    phone: (d.customerPhone || "").replace(/\D/g, "").slice(-10),
  });
  return `${DOCS_PAGE}?${q}`;
}

export default function PaymentAlert({ activePath }: { activePath: string }) {
  const [links, setLinks] = useState<Waiting[]>([]);
  const [docs, setDocs] = useState<DocsWaiting[]>([]);
  const onChat = CHAT_PAGES.includes(activePath);
  const [open, setOpen] = useState(!onChat);
  const [, tick] = useState(0);
  const overdueSeen = useRef<Set<string>>(new Set());
  // Each page already has its own list of its kind
  const showPay = activePath !== PAGE;
  const showDocs = activePath !== DOCS_PAGE;

  useEffect(() => {
    const get = async <T,>(url: string, key: string): Promise<T[] | null> => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        const data = await res.json();
        return data.success ? (data[key] as T[]) : null;
      } catch {
        return null;
      }
    };
    const load = async () => {
      const [nextPay, nextDocs] = await Promise.all([
        showPay
          ? get<Waiting>("/api/payments-to-process", "links")
          : Promise.resolve([] as Waiting[]),
        showDocs
          ? get<DocsWaiting>("/api/documents-to-review", "requests")
          : Promise.resolve([] as DocsWaiting[]),
      ]);
      if (nextPay) setLinks(nextPay);
      if (nextDocs) setDocs(nextDocs);
      // Something just crossed 45 min: chime once and pop the panel open
      const late = [
        ...(nextPay || [])
          .filter((l) => minsWaiting(l) >= OVERDUE_MIN)
          .map((l) => `pay-${l._id}`),
        ...(nextDocs || [])
          .filter((d) => docMins(d) >= OVERDUE_MIN)
          .map((d) => `doc-${d.id}`),
      ].filter((k) => !overdueSeen.current.has(k));
      late.forEach((k) => overdueSeen.current.add(k));
      if (late.length) {
        // Don't pop the list open over a chat someone is typing in
        if (!CHAT_PAGES.includes(activePath)) setOpen(true);
        new Audio("/message_sound.mp3").play().catch(() => {});
      }
    };
    load();
    const poll = setInterval(load, 30000);
    const clock = setInterval(() => tick((n) => n + 1), 60000); // keep "waited" fresh
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [activePath, showPay, showDocs]);

  const pay = showPay ? links : [];
  const upl = showDocs ? docs : [];
  if (pay.length === 0 && upl.length === 0) return null;

  const overdue =
    pay.filter((l) => minsWaiting(l) >= OVERDUE_MIN).length +
    upl.filter((d) => docMins(d) >= OVERDUE_MIN).length;

  const title = [
    pay.length ? `${pay.length} paid` : "",
    upl.length ? `${upl.length} docs uploaded` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const pill = [
    pay.length ? `💳 ${pay.length}` : "",
    upl.length ? `📄 ${upl.length}` : "",
  ]
    .filter(Boolean)
    .join("  ");

  return (
    <div
      className={
        onChat
          ? `fixed bottom-16 left-2 z-50 ${open ? "w-80" : "w-44"}`
          : "fixed bottom-14 right-4 z-50 w-80"
      }
    >
      <div
        className={`bg-white rounded-xl shadow-lg border-2 ${overdue ? "border-red-500" : "border-amber-400"}`}
      >
        <button
          onClick={() => setOpen(!open)}
          className="w-full flex items-center gap-2 px-4 py-3 text-left"
        >
          <span className="relative flex h-3 w-3 flex-shrink-0">
            {overdue > 0 && (
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
            )}
            <span
              className={`relative inline-flex rounded-full h-3 w-3 ${overdue ? "bg-red-600" : "bg-amber-500"}`}
            />
          </span>
          <span
            className={`text-sm font-bold ${overdue ? "text-red-700" : "text-amber-800"}`}
          >
            {onChat && !open
              ? pill
              : upl.length === 0
                ? `${pay.length} paid — process with carrier`
                : pay.length === 0
                  ? `${upl.length} docs uploaded — review now`
                  : title}
          </span>
          <span className="ml-auto text-gray-400">
            {open ? (
              <ChevronDown className="w-4 h-4" />
            ) : (
              <ChevronUp className="w-4 h-4" />
            )}
          </span>
        </button>

        {open && (
          <div className="px-3 pb-3 max-h-[70vh] overflow-y-auto">
            {pay.length > 0 && (
              <>
                {upl.length > 0 && (
                  <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 mb-1">
                    💳 Paid — process with carrier
                  </p>
                )}
                <div className="space-y-1.5 max-h-64 overflow-y-auto">
                  {pay.map((l) => {
                    const m = minsWaiting(l);
                    const late = m >= OVERDUE_MIN;
                    return (
                      <div
                        key={l._id}
                        className={`rounded-lg border px-3 py-2 ${late ? "bg-red-50 border-red-200" : "bg-amber-50 border-amber-200"}`}
                      >
                        <div className="flex justify-between gap-2">
                          <p className="text-xs font-semibold text-gray-900">
                            {fmtPhone(l.customerPhone)}
                            {l.amount
                              ? ` · $${(l.amount / 100).toFixed(2)}`
                              : ""}
                          </p>
                          <span
                            className={`text-[10px] font-bold flex items-center gap-0.5 flex-shrink-0 ${late ? "text-red-600" : "text-amber-700"}`}
                          >
                            {late && <AlertTriangle className="w-3 h-3" />}
                            {waited(m)}
                          </span>
                        </div>
                        {l.description && (
                          <p className="text-[11px] text-gray-600 truncate">
                            {l.description}
                          </p>
                        )}
                        {autopayMissing(l) && (
                          <p className="mt-0.5 text-[10px] font-bold text-red-700">
                            {l.completedStages?.consent
                              ? "⚠ Autopay not finished. Call the customer"
                              : "⚠ Consent and autopay not finished"}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
                <button
                  onClick={() => (window.location.href = PAGE)}
                  className="mt-2 w-full py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-black"
                >
                  Open Payment Links to mark processed
                </button>
              </>
            )}

            {upl.length > 0 && (
              <div className={pay.length > 0 ? "mt-3" : ""}>
                {pay.length > 0 && (
                  <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 mb-1">
                    📄 Documents uploaded — review
                  </p>
                )}
                <div className="space-y-1.5 max-h-64 overflow-y-auto">
                  {upl.map((d) => {
                    const m = docMins(d);
                    const late = m >= OVERDUE_MIN;
                    return (
                      <button
                        key={d.id}
                        onClick={() => (window.location.href = docUrl(d))}
                        title="Open these documents"
                        className={`w-full text-left rounded-lg border px-3 py-2 transition ${late ? "bg-red-50 border-red-200 hover:border-red-400" : "bg-blue-50 border-blue-200 hover:border-blue-400"}`}
                      >
                        <div className="flex justify-between gap-2">
                          <p className="text-xs font-semibold text-gray-900 truncate">
                            {d.customerName || fmtPhone(d.customerPhone)}
                          </p>
                          <span
                            className={`text-[10px] font-bold flex items-center gap-0.5 flex-shrink-0 ${late ? "text-red-600" : "text-blue-700"}`}
                          >
                            {late && <AlertTriangle className="w-3 h-3" />}
                            {waited(m)}
                          </span>
                        </div>
                        <p className="text-[11px] text-gray-600 truncate">
                          {fmtPhone(d.customerPhone)} · all {d.itemCount}{" "}
                          uploaded
                        </p>
                      </button>
                    );
                  })}
                </div>
                <button
                  onClick={() =>
                    (window.location.href =
                      upl.length === 1
                        ? docUrl(upl[0])
                        : `${DOCS_PAGE}?list=uploaded`)
                  }
                  className="mt-2 w-full py-2 text-xs font-semibold rounded-lg bg-blue-800 text-white hover:bg-blue-900"
                >
                  Open Documents to review and mark completed
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
