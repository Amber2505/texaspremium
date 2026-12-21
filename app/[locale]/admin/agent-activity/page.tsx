// app/[locale]/admin/agent-activity/page.tsx
"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  Cell,
} from "recharts";
import AdminShell from "../_components/AdminShell";
import CodeGate from "../_components/CodeGate";

type State = "active" | "idle" | "locked";

interface Sample {
  t: string; // ISO minute (UTC)
  s: State;
  d?: string; // domain in front, active minutes only
  a?: string; // TurboRater agent signed in
}

interface ComputerDay {
  computer: string;
  samples: Sample[];
}

// Office hours shown on the timeline (Central time)
const DAY_START = 8; // 8 AM
const DAY_END = 20; // 8 PM
const SPAN = (DAY_END - DAY_START) * 60;
const IDLE_FLAG_MIN = 30; // gaps this long get called out

const COLORS: Record<State | "off", string> = {
  active: "bg-emerald-500",
  idle: "bg-amber-300",
  locked: "bg-slate-300",
  off: "bg-transparent",
};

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

// Minutes since midnight, Central time
function minuteOfDay(iso: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const h = Number(parts.find((p) => p.type === "hour")?.value || 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value || 0);
  return h * 60 + m;
}

function clock(min: number) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const ampm = h >= 12 ? "PM" : "AM";
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${ampm}`;
}

function hrs(min: number) {
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;
}

interface Segment {
  start: number; // minute of day
  end: number; // exclusive
  state: State | "off";
}

function analyze(allSamples: Sample[]) {
  // Only office hours count: 8 AM–8 PM Central
  const samples = allSamples.filter((s) => {
    const m = minuteOfDay(s.t);
    return m >= DAY_START * 60 && m < DAY_END * 60;
  });
  const byMin = new Map<number, Sample>();
  samples.forEach((s) => byMin.set(minuteOfDay(s.t), s));
  const mins = [...byMin.keys()].sort((a, b) => a - b);

  // Build contiguous segments; minutes with no sample = computer off / Chrome closed
  const segments: Segment[] = [];
  for (let m = DAY_START * 60; m < DAY_END * 60; m++) {
    const st: State | "off" = byMin.get(m)?.s ?? "off";
    const last = segments[segments.length - 1];
    if (last && last.state === st && last.end === m) last.end = m + 1;
    else segments.push({ start: m, end: m + 1, state: st });
  }

  const active = samples.filter((s) => s.s === "active").length;
  const idle = samples.filter((s) => s.s === "idle").length;
  const locked = samples.filter((s) => s.s === "locked").length;

  // Long breaks between first and last activity (idle, locked or off)
  const actMins = mins.filter((m) => byMin.get(m)!.s === "active");
  const first = actMins[0];
  const last = actMins[actMins.length - 1];
  const gaps: { start: number; end: number }[] = [];
  for (let i = 1; i < actMins.length; i++) {
    if (actMins[i] - actMins[i - 1] > IDLE_FLAG_MIN) {
      gaps.push({ start: actMins[i - 1] + 1, end: actMins[i] });
    }
  }

  const domains = new Map<string, number>();
  samples.forEach((s) => {
    if (s.s === "active" && s.d) domains.set(s.d, (domains.get(s.d) || 0) + 1);
  });
  const topDomains = [...domains.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  const agents = [
    ...new Set(samples.map((s) => s.a).filter(Boolean)),
  ] as string[];
  const span = first !== undefined ? last - first + 1 : 0;

  return {
    segments,
    active,
    idle,
    locked,
    first,
    last,
    gaps,
    topDomains,
    agents,
    span,
  };
}

// ── Production (from Accounting receipts, Matrix "CSR" column) ──
interface ProdReceipt {
  dateKey: string;
  csr?: string;
  office?: string;
  isVoided: boolean;
  totalFees: number;
  totalPremium: number;
  rows: { policyNo: string; txType?: string }[];
}
interface Prod {
  csr: string;
  offices: string[];
  newPol: number;
  rewrites: number;
  renewals: number;
  payments: number;
  endorsements: number;
  fees: number;
  premium: number;
  receipts: number;
}

const titleCase = (s: string) =>
  s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

const money = (n: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(n);

function production(receipts: ProdReceipt[]): Prod[] {
  const by = new Map<string, Prod>();
  for (const r of receipts) {
    if (r.isVoided) continue;
    const csr =
      titleCase((r.csr || "").replace(/\s+/g, " ").trim()) || "Not recorded";
    const p = by.get(csr) || {
      csr,
      offices: [],
      newPol: 0,
      rewrites: 0,
      renewals: 0,
      payments: 0,
      endorsements: 0,
      fees: 0,
      premium: 0,
      receipts: 0,
    };
    p.receipts++;
    p.fees += r.totalFees || 0;
    p.premium += r.totalPremium || 0;
    if (r.office && !p.offices.includes(r.office)) p.offices.push(r.office);
    const seen = new Set<string>(); // one count per policy per type on a receipt
    for (const row of r.rows || []) {
      const t = (row.txType || "").toUpperCase();
      if (!t || seen.has(`${t}_${row.policyNo}`)) continue;
      seen.add(`${t}_${row.policyNo}`);
      if (t === "NEW") p.newPol++;
      else if (t === "RWR") p.rewrites++;
      else if (t === "REN") p.renewals++;
      else if (t === "INS") p.payments++;
      else if (t === "END") p.endorsements++;
    }
    by.set(csr, p);
  }
  return [...by.values()].sort((a, b) => b.fees - a.fees);
}

const pad = (n: number) => String(n).padStart(2, "0");

// Same day one month over (Mar 31 → Feb 28)
function shiftMonth(key: string, by: number) {
  const [y, m, d] = key.split("-").map(Number);
  const first = new Date(y, m - 1 + by, 1);
  const dim = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return `${first.getFullYear()}-${pad(first.getMonth() + 1)}-${pad(Math.min(d, dim))}`;
}

function monthsBetween(from: string, to: string) {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  while ((y < ty || (y === ty && m <= tm)) && out.length < 24) {
    out.push(`${y}-${pad(m)}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

const shortDate = (k: string) =>
  new Date(k + "T12:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

// Office is open Mon–Sat
function openDays(y: number, m: number, from: number, to: number) {
  let n = 0;
  for (let d = from; d <= to; d++)
    if (new Date(y, m - 1, d).getDay() !== 0) n++;
  return n;
}

// How much bigger the full month should be than what's in so far
function monthFactor(month: string, lastDataKey: string) {
  if (!lastDataKey.startsWith(month)) return 1;
  const [y, m] = month.split("-").map(Number);
  const dim = new Date(y, m, 0).getDate();
  const last = Number(lastDataKey.slice(8, 10));
  if (last >= dim) return 1;
  const done = openDays(y, m, 1, last);
  return done ? openDays(y, m, 1, dim) / done : 1;
}

export default function AgentActivityPage() {
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [date, setDate] = useState(chicagoToday());
  const [data, setData] = useState<ComputerDay[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [hover, setHover] = useState<{ computer: string; seg: Segment } | null>(
    null,
  );
  const thisMonthStart = chicagoToday().slice(0, 8) + "01";
  const [from, setFrom] = useState(thisMonthStart);
  const [to, setTo] = useState(chicagoToday());
  const [prod, setProd] = useState<Prod[]>([]);
  const [prodPrev, setProdPrev] = useState<Prod[]>([]);
  const [prodLoading, setProdLoading] = useState(false);
  const [lastDataDay, setLastDataDay] = useState("");
  const [cmp, setCmp] = useState({ from: "", to: "", curTo: "" });
  const [metric, setMetric] = useState<"fees" | "policies">("fees");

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
      const res = await fetch(`/api/agent-activity?date=${date}`, {
        cache: "no-store",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(json.detail || json.error || "Couldn't load activity");
      setData(json.computers || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load activity");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isCheckingAuth) return;
    load();
    // Today's view refreshes itself every 2 minutes
    if (date !== chicagoToday()) return;
    const id = setInterval(load, 120000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCheckingAuth, date]);

  // The chosen range, and the same days one month earlier
  useEffect(() => {
    if (isCheckingAuth || !from || !to || from > to) return;
    let cancelled = false;
    setProdLoading(true);
    const get = (m: string): Promise<ProdReceipt[]> =>
      fetch(`/api/accounting/receipts?month=${m}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : []))
        .then((rs) => (Array.isArray(rs) ? rs : []))
        .catch(() => []);
    const range = async (a: string, b: string) =>
      (await Promise.all(monthsBetween(a, b).map(get)))
        .flat()
        .filter((r) => r.dateKey >= a && r.dateKey <= b);

    (async () => {
      const cur = await range(from, to);
      // Compare only through the last imported day, so both sides cover the same days
      const last = cur.reduce((m, r) => (r.dateKey > m ? r.dateKey : m), "");
      const end = last && last < to ? last : to;
      const pf = shiftMonth(from, -1);
      const pt = shiftMonth(end, -1);
      const prev = await range(pf, pt);
      if (cancelled) return;
      setProd(production(cur));
      setProdPrev(production(prev));
      setLastDataDay(last);
      setCmp({ from: pf, to: pt, curTo: end });
    })()
      .catch(() => {})
      .finally(() => !cancelled && setProdLoading(false));
    return () => {
      cancelled = true;
    };
  }, [isCheckingAuth, from, to]);

  const rows = useMemo(
    () =>
      data
        .map((c) => ({ ...c, stats: analyze(c.samples) }))
        .sort((a, b) => a.computer.localeCompare(b.computer)),
    [data],
  );

  const hours = Array.from(
    { length: DAY_END - DAY_START + 1 },
    (_, i) => DAY_START + i,
  );
  const isToday = date === chicagoToday();

  if (isCheckingAuth) {
    return (
      <div className="h-screen flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    );
  }

  return (
    <AdminShell activePath="/admin/agent-activity">
      <CodeGate
        title="Agent Activity"
        subtitle="Enter the super admin password"
        storageKey="agent_activity_unlocked_at"
      >
        <div className="min-h-screen bg-slate-50 p-6">
          <div className="max-w-6xl mx-auto">
            <button
              onClick={() => (window.location.href = "/admin/super-admin")}
              className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-800 mb-3 transition-colors"
            >
              <ChevronLeft className="w-4 h-4" />
              Back to Super Admin
            </button>

            <div className="flex flex-wrap items-start justify-between gap-4 mb-5">
              <div>
                <h1 className="text-xl font-semibold text-gray-900">
                  Agent Activity
                </h1>
                <p className="text-sm text-gray-500">
                  Mouse and keyboard use on each office computer, minute by
                  minute. Idle can still be work — a phone call with a customer
                  looks idle here.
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

            {/* Production: chosen range vs the same days last month */}
            <div className="bg-white border border-gray-100 rounded-2xl p-5 mb-5">
              <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
                <div>
                  <p className="font-semibold text-gray-900">Production</p>
                  <p className="text-xs text-gray-400">
                    From Accounting (Matrix CSR). Only as current as the last
                    CSV import.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    type="date"
                    value={from}
                    max={to}
                    onChange={(e) => e.target.value && setFrom(e.target.value)}
                    className="px-2.5 py-1.5 text-sm border border-gray-200 rounded-lg bg-white"
                  />
                  <span className="text-sm text-gray-400">to</span>
                  <input
                    type="date"
                    value={to}
                    min={from}
                    max={chicagoToday()}
                    onChange={(e) => e.target.value && setTo(e.target.value)}
                    className="px-2.5 py-1.5 text-sm border border-gray-200 rounded-lg bg-white"
                  />
                  <button
                    onClick={() => {
                      setFrom(thisMonthStart);
                      setTo(chicagoToday());
                    }}
                    className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
                  >
                    This month
                  </button>
                  <button
                    onClick={() => {
                      const s = shiftMonth(thisMonthStart, -1);
                      const dim = new Date(
                        Number(s.slice(0, 4)),
                        Number(s.slice(5, 7)),
                        0,
                      ).getDate();
                      setFrom(s);
                      setTo(`${s.slice(0, 8)}${pad(dim)}`);
                    }}
                    className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
                  >
                    Last month
                  </button>
                </div>
              </div>

              {prodLoading ? (
                <div className="flex justify-center py-10">
                  <Loader2 className="w-6 h-6 animate-spin text-gray-300" />
                </div>
              ) : prod.length === 0 ? (
                <p className="text-sm text-gray-400 py-6 text-center">
                  No receipts imported for these dates.
                </p>
              ) : (
                (() => {
                  const month = from.slice(0, 7);
                  const curEnd = cmp.curTo || to;
                  const monthToDate =
                    from === `${month}-01` &&
                    month === chicagoToday().slice(0, 7) &&
                    to >= curEnd;
                  const f = monthToDate ? monthFactor(month, lastDataDay) : 1;
                  const showProj = f > 1.001;

                  const val = (p?: Prod) =>
                    !p ? 0 : metric === "fees" ? p.fees : p.newPol + p.rewrites;
                  const show = (n: number) =>
                    metric === "fees" ? money(n) : String(Math.round(n));
                  // A tiny last month (new agent, or receipts not credited) makes % meaningless
                  const minBase = metric === "fees" ? 200 : 2;
                  const change = (now: number, before: number) =>
                    before >= minBase
                      ? Math.round(((now - before) / before) * 100)
                      : null;
                  const Change = ({ c }: { c: number | null }) =>
                    c === null ? (
                      <span className="text-gray-300">—</span>
                    ) : (
                      <span
                        className={`font-semibold ${c >= 0 ? "text-emerald-600" : "text-red-600"}`}
                      >
                        {c >= 0 ? "▲" : "▼"} {Math.abs(c)}%
                      </span>
                    );

                  const list = [
                    ...new Set([...prod, ...prodPrev].map((p) => p.csr)),
                  ]
                    .map((n) => {
                      const cur = val(prod.find((p) => p.csr === n));
                      const prev = val(prodPrev.find((p) => p.csr === n));
                      return { n, cur, prev, proj: cur * f };
                    })
                    .filter((r) => r.cur || r.prev)
                    .sort((a, b) => b.cur - a.cur);
                  const team = list.reduce(
                    (s, r) => ({
                      cur: s.cur + r.cur,
                      prev: s.prev + r.prev,
                      proj: s.proj + r.proj,
                    }),
                    { cur: 0, prev: 0, proj: 0 },
                  );
                  const prevLabel = `${shortDate(cmp.from)} – ${shortDate(cmp.to)}`;
                  const curLabel = `${shortDate(from)} – ${shortDate(curEnd)}`;
                  const chartData = list.map((r) => {
                    const shared = /admin account|not recorded/i.test(r.n);
                    return {
                      name: shared ? r.n : r.n.split(" ")[0],
                      full: r.n,
                      prev: Math.round(r.prev),
                      cur: Math.round(r.cur),
                      chg: change(r.cur, r.prev),
                      shared,
                    };
                  });
                  const Tip = ({
                    active,
                    payload,
                  }: {
                    active?: boolean;
                    payload?: { payload: (typeof chartData)[number] }[];
                  }) => {
                    if (!active || !payload?.length) return null;
                    const d = payload[0].payload;
                    return (
                      <div className="bg-white border border-gray-200 rounded-lg p-3 shadow-sm text-xs">
                        <p className="font-semibold text-gray-900 mb-1">
                          {d.full}
                        </p>
                        <p className="text-gray-500">
                          {prevLabel}:{" "}
                          <span className="font-medium">{show(d.prev)}</span>
                        </p>
                        <p className="text-green-600">
                          {curLabel}:{" "}
                          <span className="font-medium">{show(d.cur)}</span>
                        </p>
                        <p className="border-t border-gray-100 mt-1 pt-1">
                          <Change c={d.chg} />
                        </p>
                      </div>
                    );
                  };
                  const totalFees = prod.reduce((s, p) => s + p.fees, 0);

                  return (
                    <>
                      {/* Team totals */}
                      <div className="flex flex-wrap items-end justify-between gap-4 mb-5 pb-4 border-b border-gray-100">
                        <div className="flex flex-wrap gap-6">
                          <div>
                            <p className="text-[11px] text-gray-400">
                              {shortDate(from)} – {shortDate(curEnd)}
                            </p>
                            <p className="text-lg font-bold text-gray-900">
                              {show(team.cur)}
                            </p>
                          </div>
                          <div>
                            <p className="text-[11px] text-gray-400">
                              {shortDate(cmp.from)} – {shortDate(cmp.to)}
                            </p>
                            <p className="text-lg font-bold text-gray-400">
                              {show(team.prev)}
                            </p>
                          </div>
                          <div>
                            <p className="text-[11px] text-gray-400">Change</p>
                            <p className="text-lg">
                              <Change c={change(team.cur, team.prev)} />
                            </p>
                          </div>
                          {showProj && (
                            <div>
                              <p className="text-[11px] text-gray-400">
                                Expected by month end
                              </p>
                              <p className="text-lg font-bold text-emerald-700">
                                ~{show(team.proj)}
                              </p>
                            </div>
                          )}
                        </div>
                        <div className="flex gap-1 border border-gray-200 rounded-lg overflow-hidden text-xs">
                          {(
                            [
                              ["fees", "Agency fees"],
                              ["policies", "New + rewrites"],
                            ] as const
                          ).map(([k, l]) => (
                            <button
                              key={k}
                              onClick={() => setMetric(k)}
                              className={`px-3 py-1.5 transition ${
                                metric === k
                                  ? "bg-gray-900 text-white"
                                  : "text-gray-600 hover:bg-gray-50"
                              }`}
                            >
                              {l}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Same days: last month (gray) vs this period (green) */}
                      <ResponsiveContainer width="100%" height={240}>
                        <BarChart
                          data={chartData}
                          margin={{ top: 4, right: 0, left: 0, bottom: 0 }}
                          barCategoryGap="25%"
                          barGap={4}
                        >
                          <CartesianGrid
                            strokeDasharray="3 3"
                            stroke="#f3f4f6"
                            vertical={false}
                          />
                          <XAxis
                            dataKey="name"
                            tick={{ fontSize: 11, fill: "#9ca3af" }}
                            axisLine={false}
                            tickLine={false}
                          />
                          <YAxis
                            tick={{ fontSize: 11, fill: "#9ca3af" }}
                            axisLine={false}
                            tickLine={false}
                            width={40}
                            allowDecimals={false}
                            tickFormatter={(v: number) =>
                              metric === "fees"
                                ? v >= 1000
                                  ? `$${Math.round(v / 1000)}k`
                                  : `$${v}`
                                : String(v)
                            }
                          />
                          <Tooltip
                            content={<Tip />}
                            cursor={{ fill: "#f9fafb" }}
                          />
                          <Bar
                            dataKey="prev"
                            fill="#d1d5db"
                            radius={[4, 4, 0, 0]}
                            maxBarSize={36}
                          />
                          <Bar
                            dataKey="cur"
                            radius={[4, 4, 0, 0]}
                            maxBarSize={36}
                          >
                            {chartData.map((d) => (
                              <Cell
                                key={d.full}
                                fill={d.shared ? "#9ca3af" : "#16a34a"}
                              />
                            ))}
                          </Bar>
                        </BarChart>
                      </ResponsiveContainer>

                      <div className="flex flex-wrap gap-4 mt-2 mb-5 text-[11px] text-gray-500">
                        <span className="flex items-center gap-1.5">
                          <span
                            className="w-3 h-3 rounded-sm inline-block"
                            style={{ background: "#d1d5db" }}
                          />
                          {prevLabel}
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span
                            className="w-3 h-3 rounded-sm inline-block"
                            style={{ background: "#16a34a" }}
                          />
                          {curLabel}
                        </span>
                        <span className="text-gray-400">
                          Hover a bar for details · % compares the same days of
                          each month
                        </span>
                      </div>

                      {/* Detail table for the chosen range */}
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead>
                            <tr className="text-[11px] text-gray-400 text-right">
                              <th className="text-left font-medium pb-2">
                                Agent
                              </th>
                              <th className="font-medium pb-2">New</th>
                              <th className="font-medium pb-2">Rewrites</th>
                              <th className="font-medium pb-2">Renewals</th>
                              <th className="font-medium pb-2">Payments</th>
                              <th className="font-medium pb-2">Endorse.</th>
                              <th className="font-medium pb-2">Premium</th>
                              <th className="font-medium pb-2 pl-4">
                                Agency fees
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50">
                            {prod.map((p) => {
                              const share = totalFees
                                ? (p.fees / totalFees) * 100
                                : 0;
                              const shared = /admin account|not recorded/i.test(
                                p.csr,
                              );
                              return (
                                <tr
                                  key={p.csr}
                                  className={`text-right ${shared ? "text-gray-400" : "text-gray-700"}`}
                                >
                                  <td className="text-left py-2">
                                    <p
                                      className={`font-semibold ${shared ? "text-gray-400" : "text-gray-900"}`}
                                    >
                                      {p.csr}
                                    </p>
                                    <p className="text-[11px] text-gray-400">
                                      {p.receipts} receipts
                                      {p.offices.length
                                        ? ` · ${p.offices.join(", ")}`
                                        : ""}
                                    </p>
                                  </td>
                                  <td className="py-2 font-bold text-gray-900">
                                    {p.newPol}
                                  </td>
                                  <td className="py-2">{p.rewrites}</td>
                                  <td className="py-2">{p.renewals}</td>
                                  <td className="py-2">{p.payments}</td>
                                  <td className="py-2">{p.endorsements}</td>
                                  <td className="py-2">{money(p.premium)}</td>
                                  <td className="py-2 pl-4">
                                    <p className="font-bold text-gray-900">
                                      {money(p.fees)}
                                    </p>
                                    <p className="text-[11px] text-gray-400">
                                      {share.toFixed(0)}% of fees
                                      {showProj
                                        ? ` · ~${money(p.fees * f)} by month end`
                                        : ""}
                                    </p>
                                    {(() => {
                                      const before =
                                        prodPrev.find((x) => x.csr === p.csr)
                                          ?.fees || 0;
                                      return before >= 200 ? (
                                        <p className="text-[11px]">
                                          <Change
                                            c={Math.round(
                                              ((p.fees - before) / before) *
                                                100,
                                            )}
                                          />{" "}
                                          <span className="text-gray-400">
                                            vs {prevLabel}
                                          </span>
                                        </p>
                                      ) : null;
                                    })()}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        {prod.some((p) => /admin account/i.test(p.csr)) && (
                          <p className="text-[11px] text-gray-400 mt-2">
                            &quot;Admin Account&quot; receipts can&apos;t be
                            credited to anyone. Ask agents to use their own
                            Matrix login.
                          </p>
                        )}
                      </div>
                    </>
                  );
                })()
              )}
            </div>

            {/* Legend */}
            <div className="flex flex-wrap items-center gap-4 text-xs text-gray-500 mb-4">
              {[
                ["bg-emerald-500", "Working (mouse/keyboard)"],
                ["bg-amber-300", "No movement 2+ min"],
                ["bg-slate-300", "Screen locked"],
                [
                  "bg-white border border-dashed border-gray-300",
                  "Computer off / Chrome closed",
                ],
              ].map(([c, l]) => (
                <span key={l} className="flex items-center gap-1.5">
                  <span className={`w-3 h-3 rounded-sm inline-block ${c}`} />
                  {l}
                </span>
              ))}
            </div>

            {error && (
              <p className="text-sm text-red-600 bg-red-50 border border-red-100 px-3 py-2 rounded-lg mb-4">
                {error}
              </p>
            )}

            {loading && !rows.length ? (
              <div className="flex justify-center py-16">
                <Loader2 className="w-8 h-8 animate-spin text-gray-300" />
              </div>
            ) : rows.length === 0 ? (
              <div className="bg-white border border-gray-100 rounded-2xl py-14 text-center text-sm text-gray-500">
                No activity recorded for this day.
              </div>
            ) : (
              <div className="space-y-3">
                {rows.map(({ computer, stats }) => {
                  const tracked = stats.active + stats.idle + stats.locked;
                  const pct = tracked
                    ? Math.round((stats.active / tracked) * 100)
                    : 0;
                  return (
                    <div
                      key={computer}
                      className="bg-white border border-gray-100 rounded-2xl p-5"
                    >
                      {/* Header */}
                      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
                        <div>
                          <p className="font-semibold text-gray-900">
                            {computer}
                          </p>
                          <p className="text-xs text-gray-400">
                            {stats.agents.length
                              ? `Signed in to TurboRater: ${stats.agents.join(", ")}`
                              : "No TurboRater sign-in seen"}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-5 text-right">
                          {[
                            {
                              l: "First / last",
                              v:
                                stats.first !== undefined
                                  ? `${clock(stats.first)} – ${clock(stats.last)}`
                                  : "—",
                              c: "text-gray-900",
                            },
                            {
                              l: "Working",
                              v: hrs(stats.active),
                              c: "text-emerald-700",
                            },
                            {
                              l: "No movement",
                              v: hrs(stats.idle),
                              c: "text-amber-700",
                            },
                            {
                              l: "Active share",
                              v: `${pct}%`,
                              c:
                                pct >= 60
                                  ? "text-emerald-700"
                                  : pct >= 40
                                    ? "text-amber-700"
                                    : "text-red-600",
                            },
                          ].map((s) => (
                            <div key={s.l}>
                              <p className="text-[11px] text-gray-400">{s.l}</p>
                              <p className={`text-sm font-bold ${s.c}`}>
                                {s.v}
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>

                      {/* Timeline */}
                      <div className="relative">
                        <div className="relative h-8 rounded-lg overflow-hidden border border-dashed border-gray-200 bg-white">
                          {stats.segments
                            .filter((s) => s.state !== "off")
                            .map((s) => (
                              <div
                                key={s.start}
                                onMouseEnter={() =>
                                  setHover({ computer, seg: s })
                                }
                                onMouseLeave={() => setHover(null)}
                                className={`absolute top-0 bottom-0 ${COLORS[s.state]}`}
                                style={{
                                  left: `${((s.start - DAY_START * 60) / SPAN) * 100}%`,
                                  width: `${((s.end - s.start) / SPAN) * 100}%`,
                                }}
                              />
                            ))}
                        </div>
                        {/* Hour ticks */}
                        <div className="relative h-4 mt-1">
                          {hours.map((h) => (
                            <span
                              key={h}
                              className="absolute text-[10px] text-gray-400 -translate-x-1/2"
                              style={{
                                left: `${((h - DAY_START) / (DAY_END - DAY_START)) * 100}%`,
                              }}
                            >
                              {((h + 11) % 12) + 1}
                              {h >= 12 ? "p" : "a"}
                            </span>
                          ))}
                        </div>
                        {hover?.computer === computer && (
                          <div className="text-xs text-gray-600 mt-1">
                            {clock(hover.seg.start)} – {clock(hover.seg.end)} ·{" "}
                            <b>
                              {hover.seg.state === "active"
                                ? "Working"
                                : hover.seg.state === "idle"
                                  ? "No movement"
                                  : "Screen locked"}
                            </b>{" "}
                            ({hrs(hover.seg.end - hover.seg.start)})
                          </div>
                        )}
                      </div>

                      {/* Details */}
                      <div className="grid sm:grid-cols-2 gap-4 mt-3 pt-3 border-t border-gray-100">
                        <div>
                          <p className="text-xs font-semibold text-gray-500 mb-1.5">
                            Breaks over {IDLE_FLAG_MIN} min
                          </p>
                          {stats.gaps.length ? (
                            <div className="flex flex-wrap gap-1.5">
                              {stats.gaps.map((g) => (
                                <span
                                  key={g.start}
                                  className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200"
                                >
                                  {clock(g.start)} – {clock(g.end)} (
                                  {hrs(g.end - g.start)})
                                </span>
                              ))}
                            </div>
                          ) : (
                            <p className="text-xs text-gray-400">None</p>
                          )}
                        </div>
                        <div>
                          <p className="text-xs font-semibold text-gray-500 mb-1.5">
                            Where the time went (working minutes)
                          </p>
                          {stats.topDomains.length ? (
                            <div className="space-y-1">
                              {stats.topDomains.map(([d, n]) => (
                                <div
                                  key={d}
                                  className="flex items-center gap-2 text-xs"
                                >
                                  <span className="w-36 truncate text-gray-700">
                                    {d}
                                  </span>
                                  <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                                    <div
                                      className="h-full bg-slate-500"
                                      style={{
                                        width: `${(n / Math.max(stats.active, 1)) * 100}%`,
                                      }}
                                    />
                                  </div>
                                  <span className="w-12 text-right text-gray-500">
                                    {hrs(n)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="text-xs text-gray-400">—</p>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </CodeGate>
    </AdminShell>
  );
}
