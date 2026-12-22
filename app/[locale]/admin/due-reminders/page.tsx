// app/[locale]/admin/due-reminders/page.tsx
"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  ExternalLink,
  Send,
  Play,
  Upload,
} from "lucide-react";
import AdminShell from "../_components/AdminShell";
import CodeGate from "../_components/CodeGate";
import CarrierTraining from "./CarrierTraining";
import CloudHelp from "./CloudHelp";
import BookOfBusiness, { bobRowsFromFile } from "./BookOfBusiness";

type Status = "pending" | "sent" | "would_send" | "skipped" | "review";

interface Check {
  _id: string;
  target: string;
  policy: string;
  customer: string;
  phone: string;
  carrier: string;
  agent?: string;
  kind?: string; // "renewal" for renewal reminders
  status: Status;
  reason?: string;
  carrier_due?: string | null;
  message?: string;
  page_url?: string;
  language?: string;
  facts?: {
    amount_due?: number | null;
    autopay?: boolean | null;
    status?: string;
    cancel_date?: string | null;
  };
  am_update?: {
    status: "proposed" | "queued" | "running" | "done" | "failed" | "undone";
    due_day?: number;
    matrix_due_day?: number;
    eff?: string | null;
    exp?: string | null;
    error?: string | null;
    note?: string | null;
    undo?: boolean;
    before?: { due_day?: string; eff?: string; exp?: string };
  };
}

interface Run {
  status: string;
  computer: string;
  started_at?: string;
  finished_at?: string;
  error?: string | null;
}

// Cancelled / expired on the carrier site (never texted)
const isCancelled = (c: Check) =>
  c.facts?.status === "cancelled" ||
  c.facts?.status === "expired" ||
  /\b(cancel+ed|expired)\b/i.test(c.reason || "");
const isRenewal = (c: Check) => c.kind === "renewal";

// Renewals have their own tab; cancelled policies have their own tab
const TABS: { key: string; label: string; match: (c: Check) => boolean }[] = [
  { key: "review", label: "Needs review", match: (c) => c.status === "review" },
  {
    key: "sent",
    label: "Texted",
    match: (c) =>
      !isRenewal(c) && (c.status === "sent" || c.status === "would_send"),
  },
  {
    key: "skipped",
    label: "Skipped",
    match: (c) => !isRenewal(c) && c.status === "skipped" && !isCancelled(c),
  },
  {
    key: "cancel",
    label: "Pending cancel",
    match: (c) => c.facts?.status === "pending_cancel",
  },
  { key: "cancelled", label: "Cancelled", match: isCancelled },
  { key: "renewal", label: "Renewal", match: isRenewal },
  {
    key: "pending",
    label: "Not checked yet",
    match: (c) => !isRenewal(c) && c.status === "pending",
  },
];

function chicagoToday() {
  return new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Chicago",
  });
}
function shiftDate(d: string, days: number) {
  const x = new Date(d + "T12:00:00");
  x.setDate(x.getDate() + days);
  return x.toISOString().slice(0, 10);
}
function fmtPhone(p: string) {
  const d = (p || "").replace(/\D/g, "");
  return d.length === 10
    ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`
    : p || "—";
}
function md(iso?: string | null) {
  if (!iso) return "—";
  const [, m, d] = iso.split("-");
  return `${m}/${d}`;
}

export default function DueRemindersPage() {
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [date, setDate] = useState(chicagoToday());
  const [checks, setChecks] = useState<Check[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [dryRun, setDryRun] = useState(true);
  const [tab, setTab] = useState("review");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [codeRequests, setCodeRequests] = useState<
    { host: string; carrier: string; asked_at: string }[]
  >([]);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [bobView, setBobView] = useState<{ upload: string } | null>(null);

  // Keep the Book of Business view open across a refresh (?bob=1&upload=… in the address)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("bob")) setBobView({ upload: q.get("upload") || "" });
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (bobView) {
      url.searchParams.set("bob", "1");
      if (bobView.upload) url.searchParams.set("upload", bobView.upload);
      else url.searchParams.delete("upload");
    } else {
      url.searchParams.delete("bob");
      url.searchParams.delete("upload");
    }
    window.history.replaceState(null, "", url.toString());
  }, [bobView]);

  useEffect(() => {
    const saved = localStorage.getItem("admin_session");
    if (!saved) {
      window.location.href = "/admin";
      return;
    }
    try {
      const session = JSON.parse(saved);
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

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/due-reminders?date=${date}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't load");
      setChecks(data.checks || []);
      setRun(data.run || null);
      setDryRun(data.dryRun !== false);
      setCodeRequests(data.codeRequests || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isCheckingAuth) return;
    load();
    if (date !== chicagoToday()) return;
    const id = setInterval(load, 60000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCheckingAuth, date]);

  const resolve = async (c: Check, action: "send" | "skip") => {
    if (
      action === "send" &&
      !confirm(`Text ${c.customer} at ${fmtPhone(c.phone)}?`)
    )
      return;
    let by = "";
    try {
      by =
        JSON.parse(localStorage.getItem("admin_session") || "{}").username ||
        "";
    } catch {}
    setBusyId(c._id);
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: c._id, action, by }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't save");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save");
    } finally {
      setBusyId(null);
    }
  };

  // Run: pull today's AgencyMatrix due-date report now, then check the policies
  const runNow = async () => {
    if (
      !confirm(
        "Pull today's due-date report from AgencyMatrix and check the policies now?",
      )
    )
      return;
    let by = "";
    try {
      by =
        JSON.parse(localStorage.getItem("admin_session") || "{}").username ||
        "";
    } catch {}
    setBusyId("run");
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run", by }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't start");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start");
    } finally {
      setBusyId(null);
    }
  };

  // Book of Business: upload AgencyMatrix's report, then show the clean-up cards
  const uploadBob = async (f?: File | null) => {
    if (!f) return;
    setBusyId("bob");
    setError("");
    try {
      const rows = await bobRowsFromFile(f);
      if (
        !confirm(
          `Go through ${rows.length} Book of Business rows? Duplicates are listed for you, ` +
            "the cloud browser checks each policy on the carrier site after the due-date " +
            "reminders, and nothing changes in AgencyMatrix until you approve it.",
        )
      )
        return;
      let by = "";
      try {
        by =
          JSON.parse(localStorage.getItem("admin_session") || "{}").username ||
          "";
      } catch {}
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "bob_upload", rows, file: f.name, by }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't upload");
      setBobView({ upload: data.upload });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't upload");
    } finally {
      setBusyId(null);
    }
  };

  // Test mode: really send the text this card would have sent
  const sendNow = async (c: Check) => {
    if (
      !confirm(`Send this text to ${c.customer} at ${fmtPhone(c.phone)} now?`)
    )
      return;
    let by = "";
    try {
      by =
        JSON.parse(localStorage.getItem("admin_session") || "{}").username ||
        "";
    } catch {}
    setBusyId(c._id);
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: c._id, action: "send_now", by }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't send");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't send");
    } finally {
      setBusyId(null);
    }
  };

  // Send checks back to the cloud browser (one card, or every open card today)
  const recheck = async (c?: Check) => {
    if (!c && !confirm("Send every open card back to the cloud browser?"))
      return;
    setBusyId(c?._id || "all");
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "recheck", id: c?._id, date }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't re-check");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't re-check");
    } finally {
      setBusyId(null);
    }
  };

  // You approved updating AgencyMatrix (or putting the old values back)
  const amUpdate = async (c: Check, undo = false) => {
    const a = c.am_update;
    if (!a) return;
    const what = undo
      ? `Put ${c.customer}'s policy back to due day ${a.before?.due_day || "?"}, ${a.before?.eff || "?"} – ${a.before?.exp || "?"} in AgencyMatrix?`
      : `Update ${c.customer}'s policy ${c.policy} in AgencyMatrix to due day ${a.due_day}` +
        (a.eff ? `, Eff ${a.eff}` : "") +
        (a.exp ? `, Exp ${a.exp}` : "") +
        "?";
    if (!confirm(what)) return;
    let by = "";
    try {
      by =
        JSON.parse(localStorage.getItem("admin_session") || "{}").username ||
        "";
    } catch {}
    setBusyId(c._id);
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "am_update", id: c._id, by, undo }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't queue it");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't queue it");
    } finally {
      setBusyId(null);
    }
  };

  // A carrier asked the cloud worker for an authenticator code (e.g. Progressive)
  const sendCode = async (host: string) => {
    const code = (codes[host] || "").replace(/\D/g, "");
    if (code.length < 4) return;
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "code", host, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't send the code");
      setCodes((x) => ({ ...x, [host]: "" }));
      setCodeRequests((r) => r.filter((x) => x.host !== host));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't send the code");
    }
  };

  const counts = useMemo(
    () =>
      Object.fromEntries(
        TABS.map((t) => [t.key, checks.filter((c) => t.match(c)).length]),
      ),
    [checks],
  );
  const shown = checks.filter((c) => TABS.find((t) => t.key === tab)!.match(c));
  const isToday = date === chicagoToday();

  if (isCheckingAuth) {
    return (
      <div className="h-screen flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    );
  }

  return (
    <AdminShell activePath="/admin/due-reminders">
      <CodeGate
        title="Due-date Reminders"
        subtitle="Enter the super admin password"
        storageKey="due_reminders_unlocked_at"
      >
        <div className="min-h-screen bg-slate-50 p-6">
          <div className="max-w-5xl mx-auto">
            <button
              onClick={() => (window.location.href = "/admin/super-admin")}
              className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-800 mb-3 transition-colors"
            >
              <ChevronLeft className="w-4 h-4" />
              Back to Super Admin
            </button>

            <div className="flex flex-wrap items-start justify-between gap-4 mb-4">
              <div>
                <h1 className="text-xl font-semibold text-gray-900">
                  Due-date Reminders
                </h1>
                <p className="text-sm text-gray-500">
                  Checked on each carrier&apos;s site before texting. Runs all
                  day, every day.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setDate(shiftDate(date, -1))}
                  className="p-2 rounded-lg bg-white border border-gray-200 text-gray-500 hover:text-gray-800"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <input
                  type="date"
                  value={date}
                  max={chicagoToday()}
                  onChange={(e) => e.target.value && setDate(e.target.value)}
                  className="px-3 py-1.5 text-sm border border-gray-200 rounded-lg bg-white"
                />
                <button
                  onClick={() => setDate(shiftDate(date, 1))}
                  disabled={isToday}
                  className="p-2 rounded-lg bg-white border border-gray-200 text-gray-500 hover:text-gray-800 disabled:opacity-40"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <button
                  onClick={load}
                  disabled={loading}
                  className="p-2 rounded-lg bg-white border border-gray-200 text-gray-500 hover:text-gray-800 ml-1"
                  title="Refresh"
                >
                  <RefreshCw
                    className={`w-4 h-4 ${loading ? "animate-spin" : ""}`}
                  />
                </button>
              </div>
            </div>

            {codeRequests.map((r) => (
              <div
                key={r.host}
                className="flex flex-wrap items-center gap-2 text-sm text-indigo-900 bg-indigo-50 border border-indigo-200 px-3 py-2 rounded-lg mb-3"
              >
                <span className="flex-1 min-w-[220px]">
                  🔐 <b>{r.carrier}</b> is asking for its authenticator code.
                  Enter the current code from the authenticator app.
                </span>
                <input
                  value={codes[r.host] || ""}
                  onChange={(e) =>
                    setCodes((x) => ({
                      ...x,
                      [r.host]: e.target.value.replace(/\D/g, "").slice(0, 8),
                    }))
                  }
                  onKeyDown={(e) => e.key === "Enter" && sendCode(r.host)}
                  inputMode="numeric"
                  placeholder="Code"
                  className="w-28 px-3 py-1.5 border border-indigo-200 rounded-lg bg-white"
                />
                <button
                  onClick={() => sendCode(r.host)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700"
                >
                  Send code
                </button>
              </div>
            ))}

            {dryRun && (
              <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 px-3 py-2 rounded-lg mb-3">
                Test mode — nothing is texted. &quot;Texted&quot; shows what
                would have gone out.
              </p>
            )}

            <div className="bg-white border border-gray-100 rounded-2xl p-4 mb-4 text-sm text-gray-600 flex items-center gap-3">
              <div className="flex-1">
                {run ? (
                  <>
                    Run by <b className="text-gray-900">{run.computer}</b> ·{" "}
                    <span
                      className={
                        run.status === "done"
                          ? "text-green-700"
                          : run.status === "failed"
                            ? "text-red-600"
                            : "text-amber-700"
                      }
                    >
                      {run.status === "done"
                        ? "finished"
                        : run.status === "failed"
                          ? "stopped — will retry"
                          : "running"}
                    </span>
                    {run.error && (
                      <span className="text-red-600"> · {run.error}</span>
                    )}
                  </>
                ) : (
                  "Hasn't run for this day."
                )}
              </div>
              {isToday && (
                <button
                  onClick={runNow}
                  disabled={busyId === "run"}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1"
                >
                  {busyId === "run" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Play className="w-3.5 h-3.5" />
                  )}
                  Run
                </button>
              )}
              <label
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 flex items-center gap-1 cursor-pointer ${busyId === "bob" ? "opacity-50 pointer-events-none" : ""}`}
                title="Upload AgencyMatrix's Book of Business report (CSV)"
              >
                {busyId === "bob" ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Upload className="w-3.5 h-3.5" />
                )}
                Book of Business
                <input
                  type="file"
                  accept=".csv,text/csv"
                  className="hidden"
                  onChange={(e) => {
                    uploadBob(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </label>
              <button
                onClick={() => setBobView(bobView ? null : { upload: "" })}
                className="px-2 py-1.5 text-xs text-gray-500 hover:text-gray-800"
              >
                {bobView ? "Hide clean-up" : "Clean-up list"}
              </button>
            </div>

            <CloudHelp />

            <CarrierTraining checks={checks} />

            {bobView ? (
              <>
                {error && (
                  <p className="text-sm text-red-600 bg-red-50 border border-red-100 px-3 py-2 rounded-lg mb-4">
                    {error}
                  </p>
                )}
                <BookOfBusiness
                  key={bobView.upload}
                  uploadId={bobView.upload}
                  onClose={() => setBobView(null)}
                />
              </>
            ) : (
              <>
                <div className="flex gap-1 p-1 bg-gray-100 rounded-lg mb-4">
                  {TABS.map((t) => (
                    <button
                      key={t.key}
                      onClick={() => setTab(t.key)}
                      className={`flex-1 py-2 text-xs sm:text-sm font-semibold rounded-md transition ${
                        tab === t.key
                          ? "bg-white text-gray-900 shadow-sm"
                          : "text-gray-500 hover:text-gray-700"
                      }`}
                    >
                      {t.label}{" "}
                      <span className="text-gray-400 font-normal">
                        {counts[t.key] || 0}
                      </span>
                    </button>
                  ))}
                  <button
                    onClick={() => setBobView({ upload: "" })}
                    className="flex-1 py-2 text-xs sm:text-sm font-semibold rounded-md transition text-blue-700 hover:text-blue-900"
                  >
                    Book of Business
                  </button>
                </div>

                {(counts.review || 0) + (counts.pending || 0) > 0 && (
                  <div className="flex items-center justify-between gap-3 bg-white border border-gray-100 rounded-xl px-4 py-2.5 mb-4 text-sm text-gray-600">
                    <span>
                      {(counts.review || 0) + (counts.pending || 0)} open{" "}
                      {isToday ? "today" : `on ${md(date)}`}. Send them back to
                      the cloud browser to check again.
                    </span>
                    <button
                      onClick={() => recheck()}
                      disabled={busyId === "all"}
                      className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50 flex items-center gap-1"
                    >
                      {busyId === "all" ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      Re-check all
                    </button>
                  </div>
                )}

                {error && (
                  <p className="text-sm text-red-600 bg-red-50 border border-red-100 px-3 py-2 rounded-lg mb-4">
                    {error}
                  </p>
                )}

                {loading && !checks.length ? (
                  <div className="flex justify-center py-16">
                    <Loader2 className="w-8 h-8 animate-spin text-gray-300" />
                  </div>
                ) : shown.length === 0 ? (
                  <div className="bg-white border border-gray-100 rounded-2xl py-14 text-center text-sm text-gray-500">
                    Nothing here.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {shown.map((c) => (
                      <div
                        key={c._id}
                        className="bg-white border border-gray-100 rounded-xl p-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="font-semibold text-gray-900">
                              {c.customer}{" "}
                              <span className="text-sm font-normal text-gray-500">
                                · {fmtPhone(c.phone)}
                              </span>
                            </p>
                            <p className="text-xs text-gray-500 mt-0.5">
                              {c.kind === "renewal" && (
                                <b className="text-purple-700">Renewal · </b>
                              )}
                              {c.carrier} · {c.policy} ·{" "}
                              {c.kind === "renewal" ? "expires" : "report due"}{" "}
                              {md(c.target)}
                              {c.carrier_due && c.carrier_due !== c.target && (
                                <span className="text-amber-700">
                                  {" "}
                                  · carrier due {md(c.carrier_due)}
                                </span>
                              )}
                              {c.facts?.amount_due != null &&
                                ` · $${Number(c.facts.amount_due).toFixed(2)}`}
                              {c.facts?.autopay === true && " · autopay"}
                              {c.facts?.autopay === false && " · direct bill"}
                              {c.agent && ` · ${c.agent}`}
                            </p>
                            {c.facts?.status === "pending_cancel" && (
                              <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-100 rounded-lg px-3 py-1.5 mt-1.5 inline-block">
                                Pending cancellation
                                {c.facts.cancel_date
                                  ? ` · cancels ${md(c.facts.cancel_date)}`
                                  : ""}
                                {c.facts.amount_due != null
                                  ? ` · $${Number(c.facts.amount_due).toFixed(2)} to keep it active`
                                  : ""}
                              </p>
                            )}
                            {c.reason && (
                              <p className="text-sm text-gray-700 mt-1.5">
                                {c.reason}
                              </p>
                            )}
                            {c.am_update && (
                              <div className="mt-1.5 text-xs bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 flex flex-wrap items-center gap-2">
                                <span className="text-blue-900">
                                  <b>AgencyMatrix</b> due day{" "}
                                  {c.am_update.matrix_due_day ?? "?"} → carrier{" "}
                                  <b>{c.am_update.due_day}</b>
                                  {c.am_update.eff &&
                                    ` · Eff ${c.am_update.eff}`}
                                  {c.am_update.exp &&
                                    ` · Exp ${c.am_update.exp}`}
                                </span>
                                {(c.am_update.status === "proposed" ||
                                  c.am_update.status === "failed") && (
                                  <button
                                    onClick={() => amUpdate(c)}
                                    disabled={busyId === c._id}
                                    className="px-2.5 py-1 font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                                  >
                                    {c.am_update.status === "failed"
                                      ? "Try again"
                                      : "Update Matrix"}
                                  </button>
                                )}
                                {(c.am_update.status === "queued" ||
                                  c.am_update.status === "running") && (
                                  <span className="flex items-center gap-1 text-blue-700 font-semibold">
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                    {c.am_update.undo
                                      ? "Putting back…"
                                      : "Updating Matrix…"}
                                  </span>
                                )}
                                {c.am_update.status === "done" && (
                                  <>
                                    <span className="text-green-700 font-semibold">
                                      ✓ Updated in Matrix
                                      {c.am_update.note
                                        ? ` (${c.am_update.note})`
                                        : ""}
                                    </span>
                                    {c.am_update.before && (
                                      <button
                                        onClick={() => amUpdate(c, true)}
                                        disabled={busyId === c._id}
                                        title={`Was due day ${c.am_update.before.due_day}, ${c.am_update.before.eff} – ${c.am_update.before.exp}`}
                                        className="px-2 py-1 rounded-md text-gray-500 hover:bg-white"
                                      >
                                        Put back
                                      </button>
                                    )}
                                  </>
                                )}
                                {c.am_update.status === "undone" && (
                                  <span className="text-gray-600">
                                    Put back to the old values
                                  </span>
                                )}
                                {c.am_update.status === "failed" &&
                                  c.am_update.error && (
                                    <span className="w-full text-red-600">
                                      {c.am_update.error}
                                    </span>
                                  )}
                              </div>
                            )}
                            {c.message && (
                              <p className="text-xs text-gray-500 mt-1.5 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2">
                                {c.language === "es" && (
                                  <b className="text-gray-600">ES · </b>
                                )}
                                {c.message}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            {c.page_url && (
                              <a
                                href={c.page_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="px-2.5 py-1.5 text-xs font-semibold rounded-lg text-gray-600 hover:bg-gray-100 flex items-center gap-1"
                              >
                                Carrier page{" "}
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                            {c.status === "would_send" && (
                              <button
                                onClick={() => sendNow(c)}
                                disabled={busyId === c._id}
                                className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:opacity-50 flex items-center gap-1"
                              >
                                {busyId === c._id ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Send className="w-3.5 h-3.5" />
                                )}
                                Send text
                              </button>
                            )}
                            {c.status === "sent" && (
                              <span className="px-2 text-xs font-semibold text-green-700">
                                ✓ Sent
                              </span>
                            )}
                            {c.status === "review" && (
                              <>
                                {busyId === c._id && (
                                  <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
                                )}
                                {c.facts?.amount_due != null && (
                                  <button
                                    onClick={() => resolve(c, "send")}
                                    disabled={busyId === c._id}
                                    className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-green-50 text-green-700 hover:bg-green-100"
                                  >
                                    Send text
                                  </button>
                                )}
                                <button
                                  onClick={() => recheck(c)}
                                  disabled={busyId === c._id}
                                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200"
                                >
                                  Re-check
                                </button>
                                <button
                                  onClick={() => resolve(c, "skip")}
                                  disabled={busyId === c._id}
                                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-gray-100 text-gray-600 hover:bg-gray-200"
                                >
                                  Skip
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </CodeGate>
    </AdminShell>
  );
}
