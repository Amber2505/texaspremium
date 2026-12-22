// app/[locale]/admin/due-reminders/BookOfBusiness.tsx
// Book of Business clean-up: duplicates to hide, carrier due day / Eff / Exp for Matrix,
// empty DBA / Email / Email 2 to fill, cancelled policies with a rewrite hint.
// Nothing here texts a customer.
"use client";

import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Loader2, RefreshCw, X } from "lucide-react";

const MATRIX = "https://agents.agencymatrix.com/customersDisplay.php?id=";

type AmStatus =
  | "proposed"
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "undone";

interface BobCheck {
  _id: string;
  policy: string;
  customer: string;
  cust_id?: string;
  carrier: string;
  agent?: string;
  office?: string;
  status: "pending" | "checked" | "review" | "skipped";
  reason?: string | null;
  matrix_status?: string;
  eff_date?: string;
  exp_date?: string;
  duplicate?: boolean;
  rewrite?: string[];
  page_url?: string;
  facts?: { amount_due?: number | null; status?: string };
  am_update?: {
    status: AmStatus;
    due_day?: number | null;
    eff?: string | null;
    exp?: string | null;
    matrix_eff?: string | null;
    matrix_exp?: string | null;
    note?: string | null;
    error?: string | null;
    undo?: boolean;
    before?: { due_day?: string; eff?: string; exp?: string };
  };
}

interface BobCustomer {
  _id: string;
  cust_id: string;
  customer: string;
  business_name?: string;
  commercial?: boolean;
  policies?: string[];
  emails?: { email: string; sent_at?: string }[];
  fix: {
    status: AmStatus | "none";
    want?: { dba?: string; emails?: string[] };
    before?: Record<string, string>;
    after?: Record<string, string>;
    changed?: string[];
    note?: string | null;
    error?: string | null;
    undo?: boolean;
  };
}

interface Upload {
  _id: string;
  file?: string;
  by?: string;
  created_at?: string;
  counts?: Record<string, number>;
  duplicates?: {
    policy: string;
    rows: {
      custId: string;
      customer: string;
      office: string;
      agent: string;
      status: string;
      premium: number;
    }[];
  }[];
}

// Book of Business CSV -> rows for astral (columns found by name, so order doesn't matter)
const COLS: Record<string, string> = {
  custId: "custid",
  customer: "customer",
  businessName: "business name",
  customerType: "customer type",
  policy: "policy #",
  eff: "eff date",
  exp: "exp date",
  can: "can date",
  status: "status",
  company: "company",
  companyLegal: "company legal name",
  agent: "agent",
  office: "office",
  policyType: "policy type",
  premium: "term premium",
};

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

export async function bobRowsFromFile(f: File) {
  const buf = await f.arrayBuffer();
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.includes("\uFFFD"))
    text = new TextDecoder("windows-1252").decode(buf);
  const [head, ...body] = parseCsv(text.replace(/^\uFEFF/, ""));
  const idx = (head || []).map((h) => h.trim().toLowerCase());
  if (!idx.includes("policy #") || !idx.includes("custid"))
    throw new Error(
      "That doesn't look like the Book of Business report (no CustID / Policy # column)",
    );
  return body.map((r) =>
    Object.fromEntries(
      Object.entries(COLS).map(([k, h]) => [
        k,
        (r[idx.indexOf(h)] || "").trim(),
      ]),
    ),
  );
}

function who() {
  try {
    return (
      JSON.parse(localStorage.getItem("admin_session") || "{}").username || ""
    );
  } catch {
    return "";
  }
}
const mdy = (iso?: string | null) => {
  if (!iso) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : iso;
};
const when = (iso?: string) =>
  iso
    ? new Date(iso).toLocaleString("en-US", {
        timeZone: "America/Chicago",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "";

const TABS = [
  { key: "dates", label: "Dates" },
  { key: "profiles", label: "Profiles" },
  { key: "duplicates", label: "Duplicates" },
  { key: "cancelled", label: "Cancelled & skipped" },
  { key: "review", label: "Needs review" },
  { key: "pending", label: "Not checked yet" },
] as const;

export default function BookOfBusiness({
  uploadId,
  onClose,
}: {
  uploadId?: string;
  onClose: () => void;
}) {
  const [upload, setUpload] = useState(uploadId || "");
  const [data, setData] = useState<{
    uploads: Upload[];
    upload: Upload | null;
    checks: BobCheck[];
    customers: BobCustomer[];
  } | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("dates");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch(
        `/api/due-reminders?bob=1&upload=${encodeURIComponent(upload)}`,
        { cache: "no-store" },
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.detail || d.error || "Couldn't load");
      setData(d);
      if (!upload && d.upload?._id) setUpload(d.upload._id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upload]);

  const post = async (key: string, body: Record<string, unknown>) => {
    setBusy(key);
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, by: who() }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.detail || d.error || "Couldn't save");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save");
    } finally {
      setBusy(null);
    }
  };

  const checks = data?.checks || [];
  const customers = (data?.customers || []).filter(
    (c) => c.fix?.status !== "none",
  );
  const dupes = data?.upload?.duplicates || [];
  const lists = useMemo(
    () => ({
      dates: checks.filter((c) => c.status === "checked"),
      profiles: customers,
      duplicates: dupes,
      cancelled: checks.filter((c) => c.status === "skipped"),
      review: checks.filter((c) => c.status === "review"),
      pending: checks.filter((c) => c.status === "pending"),
    }),
    [checks, customers, dupes],
  );
  const proposedDates = checks.filter(
    (c) => c.am_update?.status === "proposed",
  ).length;
  const proposedFixes = customers.filter(
    (c) => c.fix.status === "proposed",
  ).length;

  const applyAll = (what: "dates" | "profiles") => {
    const n = what === "dates" ? proposedDates : proposedFixes;
    if (
      !confirm(
        what === "dates"
          ? `Update ${n} policies in AgencyMatrix with the carrier's due day / Eff / Exp? Only values that differ are typed.`
          : `Fix ${n} customer profiles in AgencyMatrix? Only empty DBA / Email / Email 2 boxes are filled.`,
      )
    )
      return;
    post(`all-${what}`, { action: "bob_apply", upload, what });
  };

  const amUpdate = (c: BobCheck, undo = false) => {
    const a = c.am_update!;
    const msg = undo
      ? `Put ${c.customer}'s policy ${c.policy} back to due day ${a.before?.due_day || "?"}, ${a.before?.eff || "?"} – ${a.before?.exp || "?"}?`
      : `Update ${c.customer}'s policy ${c.policy} in AgencyMatrix` +
        (a.due_day ? ` to due day ${a.due_day}` : "") +
        (a.eff ? `, Eff ${a.eff}` : "") +
        (a.exp ? `, Exp ${a.exp}` : "") +
        "?";
    if (confirm(msg)) post(c._id, { action: "am_update", id: c._id, undo });
  };

  const fixProfile = (c: BobCustomer, undo = false) => {
    const msg = undo
      ? `Put ${c.customer}'s profile back the way it was?`
      : `Fill ${c.customer}'s empty boxes in AgencyMatrix?`;
    if (confirm(msg)) post(c._id, { action: "bob_customer", id: c._id, undo });
  };

  const Status = ({
    s,
    undo,
    what,
  }: {
    s: AmStatus;
    undo?: boolean;
    what: string;
  }) =>
    s === "queued" || s === "running" ? (
      <span className="flex items-center gap-1 text-blue-700 font-semibold">
        <Loader2 className="w-3 h-3 animate-spin" />
        {undo ? "Putting back…" : `${what}…`}
      </span>
    ) : s === "undone" ? (
      <span className="text-gray-600">Put back to the old values</span>
    ) : null;

  const counts = data?.upload?.counts || {};

  return (
    <div className="bg-white border border-gray-100 rounded-2xl p-4 mb-4">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div>
          <h2 className="font-semibold text-gray-900">
            Book of Business clean-up
          </h2>
          <p className="text-xs text-gray-500">
            {counts.policies ?? 0} policies · {counts.customers ?? 0} customers
            {data?.upload?.created_at &&
              ` · uploaded ${when(data.upload.created_at)}${data.upload.by ? ` by ${data.upload.by}` : ""}`}
            . Runs after due-date and renewal reminders. Never texts anyone.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {(data?.uploads?.length || 0) > 1 && (
            <select
              value={upload}
              onChange={(e) => setUpload(e.target.value)}
              className="px-2 py-1.5 text-xs border border-gray-200 rounded-lg bg-white"
            >
              {data!.uploads.map((u) => (
                <option key={u._id} value={u._id}>
                  {when(u.created_at)} · {u.file || u._id}
                </option>
              ))}
            </select>
          )}
          <button
            onClick={load}
            className="p-2 rounded-lg border border-gray-200 text-gray-500 hover:text-gray-800"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
          </button>
          <button
            onClick={onClose}
            className="p-2 rounded-lg border border-gray-200 text-gray-500 hover:text-gray-800"
            title="Back to due-date reminders"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {!data?.upload && !loading ? (
        <p className="text-sm text-gray-500 py-8 text-center">
          No Book of Business uploaded yet.
        </p>
      ) : (
        <>
          {(proposedDates > 0 || proposedFixes > 0) && (
            <div className="flex flex-wrap gap-2 mb-3">
              {proposedDates > 0 && (
                <button
                  onClick={() => applyAll("dates")}
                  disabled={busy === "all-dates"}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  Update all dates in Matrix ({proposedDates})
                </button>
              )}
              {proposedFixes > 0 && (
                <button
                  onClick={() => applyAll("profiles")}
                  disabled={busy === "all-profiles"}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50"
                >
                  Fix all profiles ({proposedFixes})
                </button>
              )}
            </div>
          )}

          <div className="flex gap-1 p-1 bg-gray-100 rounded-lg mb-3 overflow-x-auto">
            {TABS.map((t) => (
              <button
                key={t.key}
                onClick={() => setTab(t.key)}
                className={`flex-1 whitespace-nowrap px-2 py-2 text-xs sm:text-sm font-semibold rounded-md transition ${
                  tab === t.key
                    ? "bg-white text-gray-900 shadow-sm"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                {t.label}{" "}
                <span className="text-gray-400 font-normal">
                  {lists[t.key].length}
                </span>
              </button>
            ))}
          </div>

          {error && (
            <p className="text-sm text-red-600 bg-red-50 border border-red-100 px-3 py-2 rounded-lg mb-3">
              {error}
            </p>
          )}

          <div className="space-y-2">
            {lists[tab].length === 0 && (
              <p className="text-sm text-gray-500 py-8 text-center">
                Nothing here.
              </p>
            )}

            {tab === "duplicates" &&
              dupes.map((d) => (
                <div
                  key={d.policy}
                  className="border border-amber-200 bg-amber-50 rounded-xl p-3 text-sm"
                >
                  <p className="font-semibold text-amber-900">
                    Policy {d.policy} is in AgencyMatrix {d.rows.length} times.
                    Hide the extra one.
                  </p>
                  {d.rows.map((r, i) => (
                    <p key={i} className="text-xs text-amber-900 mt-1">
                      <a
                        href={MATRIX + r.custId}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold underline"
                      >
                        {r.customer}
                      </a>{" "}
                      · {r.office} · {r.agent} · {r.status} · $
                      {Number(r.premium || 0).toFixed(2)}
                    </p>
                  ))}
                </div>
              ))}

            {tab === "profiles" &&
              customers.map((c) => {
                const f = c.fix;
                const emails = f.want?.emails || [];
                return (
                  <div
                    key={c._id}
                    className="border border-gray-100 rounded-xl p-3 text-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <a
                          href={MATRIX + c.cust_id}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-semibold text-gray-900 hover:underline"
                        >
                          {c.customer}
                        </a>
                        <span className="text-xs text-gray-500">
                          {" "}
                          · {c.commercial
                            ? "Commercial"
                            : "Personal Lines"} ·{" "}
                          {(c.policies || []).join(", ")}
                        </span>
                        {f.status !== "done" && (
                          <div className="text-xs text-gray-700 mt-1 space-y-0.5">
                            {f.want?.dba !== undefined && (
                              <p>
                                DBA → <b>{f.want.dba}</b>{" "}
                                <span className="text-gray-400">
                                  (only if empty)
                                </span>
                              </p>
                            )}
                            {emails[0] && (
                              <p>
                                Email → <b>{emails[0]}</b>{" "}
                                <span className="text-gray-400">
                                  (only if empty)
                                </span>
                              </p>
                            )}
                            {!c.commercial && emails[1] && (
                              <p>
                                Email 2 → <b>{emails[1]}</b>{" "}
                                <span className="text-gray-400">
                                  (only if empty, or the one Email doesn&apos;t
                                  have)
                                </span>
                              </p>
                            )}
                          </div>
                        )}
                        {f.status === "done" && (
                          <div className="text-xs text-green-700 mt-1 space-y-0.5">
                            {(f.changed || []).length ? (
                              (f.changed || []).map((k) => (
                                <p key={k}>
                                  ✓{" "}
                                  {k === "dba"
                                    ? "DBA"
                                    : k === "email"
                                      ? "Email"
                                      : "Email 2"}
                                  :{" "}
                                  <span className="text-gray-400 line-through">
                                    {f.before?.[k] || "empty"}
                                  </span>{" "}
                                  → <b>{f.after?.[k]}</b>
                                </p>
                              ))
                            ) : (
                              <p>
                                ✓ Nothing was empty
                                {f.note ? ` (${f.note})` : ""}
                              </p>
                            )}
                          </div>
                        )}
                        {f.status === "failed" && f.error && (
                          <p className="text-xs text-red-600 mt-1">{f.error}</p>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 text-xs">
                        <Status
                          s={f.status as AmStatus}
                          undo={f.undo}
                          what="Fixing profile"
                        />
                        {(f.status === "proposed" || f.status === "failed") && (
                          <button
                            onClick={() => fixProfile(c)}
                            disabled={busy === c._id}
                            className="px-2.5 py-1 font-semibold rounded-md bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50"
                          >
                            {f.status === "failed"
                              ? "Try again"
                              : "Fix profile"}
                          </button>
                        )}
                        {f.status === "done" &&
                          (f.changed || []).length > 0 && (
                            <button
                              onClick={() => fixProfile(c, true)}
                              disabled={busy === c._id}
                              className="px-2 py-1 rounded-md text-gray-500 hover:bg-gray-100"
                            >
                              Put back
                            </button>
                          )}
                      </div>
                    </div>
                  </div>
                );
              })}

            {tab !== "profiles" &&
              tab !== "duplicates" &&
              (lists[tab] as BobCheck[]).map((c) => {
                const a = c.am_update;
                return (
                  <div
                    key={c._id}
                    className="border border-gray-100 rounded-xl p-3 text-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p>
                          {c.cust_id ? (
                            <a
                              href={MATRIX + c.cust_id}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-semibold text-gray-900 hover:underline"
                            >
                              {c.customer}
                            </a>
                          ) : (
                            <b>{c.customer}</b>
                          )}
                          <span className="text-xs text-gray-500">
                            {" "}
                            · {c.carrier} · {c.policy}
                            {c.agent && ` · ${c.agent}`}
                            {c.duplicate && (
                              <b className="text-amber-700"> · duplicate</b>
                            )}
                          </span>
                        </p>
                        {c.reason && (
                          <p className="text-xs text-gray-700 mt-1">
                            {c.reason}
                          </p>
                        )}
                        {a && (
                          <div className="mt-1.5 text-xs bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 flex flex-wrap items-center gap-2">
                            <span className="text-blue-900">
                              Matrix Eff {a.matrix_eff || mdy(c.eff_date)} · Exp{" "}
                              {a.matrix_exp || mdy(c.exp_date)} → carrier
                              {a.due_day ? (
                                <>
                                  {" "}
                                  due day <b>{a.due_day}</b>
                                </>
                              ) : null}
                              {a.eff && (
                                <>
                                  {" "}
                                  · Eff{" "}
                                  <b
                                    className={
                                      a.eff !== a.matrix_eff
                                        ? "text-red-700"
                                        : ""
                                    }
                                  >
                                    {a.eff}
                                  </b>
                                </>
                              )}
                              {a.exp && (
                                <>
                                  {" "}
                                  · Exp{" "}
                                  <b
                                    className={
                                      a.exp !== a.matrix_exp
                                        ? "text-red-700"
                                        : ""
                                    }
                                  >
                                    {a.exp}
                                  </b>
                                </>
                              )}
                            </span>
                            {(a.status === "proposed" ||
                              a.status === "failed") && (
                              <button
                                onClick={() => amUpdate(c)}
                                disabled={busy === c._id}
                                className="px-2.5 py-1 font-semibold rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                              >
                                {a.status === "failed"
                                  ? "Try again"
                                  : "Update Matrix"}
                              </button>
                            )}
                            <Status
                              s={a.status}
                              undo={a.undo}
                              what="Updating Matrix"
                            />
                            {a.status === "done" && (
                              <>
                                <span className="text-green-700 font-semibold">
                                  ✓ Updated in Matrix
                                  {a.note ? ` (${a.note})` : ""}
                                </span>
                                {a.before && (
                                  <button
                                    onClick={() => amUpdate(c, true)}
                                    disabled={busy === c._id}
                                    className="px-2 py-1 rounded-md text-gray-500 hover:bg-white"
                                  >
                                    Put back
                                  </button>
                                )}
                              </>
                            )}
                            {a.status === "proposed" && a.note && (
                              <span className="w-full text-gray-500">
                                {a.note}
                              </span>
                            )}
                            {a.status === "failed" && a.error && (
                              <span className="w-full text-red-600">
                                {a.error}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 text-xs">
                        {c.page_url && (
                          <a
                            href={c.page_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 rounded-md text-gray-600 hover:bg-gray-100 flex items-center gap-1"
                          >
                            Carrier page <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                        {c.status === "review" && (
                          <button
                            onClick={() =>
                              post(c._id, { action: "recheck", id: c._id })
                            }
                            disabled={busy === c._id}
                            className="px-2.5 py-1 font-semibold rounded-md bg-slate-100 text-slate-700 hover:bg-slate-200"
                          >
                            Re-check
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
          </div>
        </>
      )}
    </div>
  );
}
