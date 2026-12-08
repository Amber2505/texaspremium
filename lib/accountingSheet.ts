// lib/accountingSheet.ts
// Mirrors Accounting into the "Accounting updated" Google Sheet: one tab per month ("December 2026"),
// the exact columns of AgencyMatrix's Transaction Details, one row per CSV line.
// Each CSV line is saved as-is (accounting_raw_rows), and every sync rebuilds the month's tab from the
// database, so re-uploads update rows, missed days get filled, and nothing is duplicated.
// The accountant's own columns to the right of "Franchise Fee" (Checked, Notes...) stay with their row.
import { JWT } from "google-auth-library";
import type { Db } from "mongodb";

export const SHEET_HEADERS = [
  "Cust ID", "Customer", "Customer Type", "Receipt", "Reference", "Date/Time", "Type", "Policy #",
  "Policy Type", "Company", "Carrier Receipt", "CSR", "Office", "Method", "Premium", "Fees", "Total",
  "Franchise Fee",
];
const NCOLS = SHEET_HEADERS.length; // A..R
const TEXT_COLS = new Set([4, 7]); // Reference, Policy #: keep leading zeros (0201030251)
const RAW = "accounting_raw_rows";

type Raw = Record<string, string>;
type RawDoc = { dateKey: string; line: number; cells: Raw; importedAt: Date };

export function dateKeyOf(dateTime: string) {
  const m = (dateTime || "").match(/^(\d{2})-(\d{2})-(\d{2,4})/);
  if (!m) return "unknown";
  return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[1]}-${m[2]}`;
}

function whenOf(dateTime: string) {
  const m = (dateTime || "").match(/^(\d{2})-(\d{2})-(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?/i);
  if (!m) return 0;
  let h = Number(m[4]) % 12;
  if ((m[7] || "").toUpperCase() === "PM") h += 12;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return Date.UTC(y, Number(m[1]) - 1, Number(m[2]), h, Number(m[5]), Number(m[6] || 0));
}

/** Save the CSV lines exactly as they came, replacing those days (same as the receipts import). */
export async function saveRawRows(db: Db, rows: Raw[], onlyDates?: string[]) {
  const docs: RawDoc[] = [];
  const now = new Date();
  rows.forEach((cells, line) => {
    const dateKey = dateKeyOf(cells["Date/Time"] || "");
    if (dateKey === "unknown" || (onlyDates && !onlyDates.includes(dateKey))) return;
    if (!SHEET_HEADERS.some((h) => (cells[h] || "").trim())) return;
    docs.push({ dateKey, line, cells, importedAt: now });
  });
  const dates = [...new Set(docs.map((d) => d.dateKey))];
  if (!dates.length) return dates;
  const col = db.collection<RawDoc>(RAW);
  await col.deleteMany({ dateKey: { $in: dates } });
  await col.insertMany(docs);
  return dates;
}

function tabName(monthKey: string) {
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

const money = (n: unknown) => (typeof n === "number" ? n.toFixed(2) : String(n ?? ""));

/** Every line of the month, oldest first. Days imported before lines were saved as-is are rebuilt
 *  from the receipts (the columns those don't keep are left blank). */
async function monthLines(db: Db, monthKey: string): Promise<string[][]> {
  const re = { $regex: `^${monthKey}-` };
  const raw = await db.collection<RawDoc>(RAW).find({ dateKey: re }).sort({ dateKey: 1, line: 1 }).toArray();
  const rawDays = new Set(raw.map((r) => r.dateKey));
  const lines: { cells: string[]; when: number; receipt: number; i: number }[] = [];
  raw.forEach((r) =>
    lines.push({
      cells: SHEET_HEADERS.map((h) => String(r.cells[h] ?? "").trim()),
      when: whenOf(r.cells["Date/Time"]),
      receipt: Number(r.cells["Receipt"]) || 0,
      i: lines.length,
    }),
  );
  const old = await db.collection("accounting_info").find({ dateKey: re }).toArray();
  for (const r of old) {
    if (rawDays.has(r.dateKey)) continue;
    for (const row of r.rows || []) {
      lines.push({
        cells: [
          r.custId, r.customer, "", r.receiptNo, r.referenceNo, r.dateTime, "", row.policyNo,
          row.policyType, row.company, "", "", "", row.method, money(row.premium), money(row.fees),
          money(row.total), "",
        ].map((v) => String(v ?? "")),
        when: whenOf(r.dateTime),
        receipt: Number(r.receiptNo) || 0,
        i: lines.length,
      });
    }
  }
  lines.sort((a, b) => a.when - b.when || a.receipt - b.receipt || a.i - b.i);
  return lines.map((l) => l.cells);
}

// Identifies a line across syncs: customer + receipt + its position within that receipt
function keyer() {
  const seen = new Map<string, number>();
  return (row: string[]) => {
    const base = `${(row[0] || "").trim()}|${(row[3] || "").trim()}`;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return `${base}|${n}`;
  };
}

/** Rebuild one month's tab. Returns what happened; never throws when the Sheet isn't set up. */
export async function syncMonthToSheet(db: Db, monthKey: string) {
  const sheetId = process.env.ACCOUNTING_SHEET_ID;
  const credsRaw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!sheetId || !credsRaw) return { ok: false, skipped: "Google Sheet isn't set up" };
  const creds = JSON.parse(credsRaw);
  const auth = new JWT({
    email: creds.client_email,
    key: String(creds.private_key || "").replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const { token } = await auth.getAccessToken();
  const api = async (path: string, init?: RequestInit) => {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      cache: "no-store",
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Google Sheets ${r.status}: ${body?.error?.message || "error"}`);
    return body;
  };

  const title = tabName(monthKey);
  const meta = await api("?fields=sheets.properties.title");
  const titles: string[] = (meta.sheets || []).map((s: { properties: { title: string } }) => s.properties.title);
  if (!titles.includes(title)) {
    await api(":batchUpdate", {
      method: "POST",
      body: JSON.stringify({
        requests: [{ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } }],
      }),
    });
  }
  const range = (a1: string) => encodeURIComponent(`'${title.replace(/'/g, "''")}'!${a1}`);

  // The accountant's own columns (after Franchise Fee) stay with their line
  const existing: string[][] = (await api(`/values/${range("A1:Z")}`)).values || [];
  const extraHead = (existing[0] || []).slice(NCOLS);
  const extras = new Map<string, string[]>();
  const oldKey = keyer();
  for (const row of existing.slice(1)) {
    const k = oldKey(row);
    const ex = row.slice(NCOLS);
    if (ex.some((v) => String(v ?? "").trim())) extras.set(k, ex);
  }

  const lines = await monthLines(db, monthKey);
  const newKey = keyer();
  const values = [
    [...SHEET_HEADERS, ...extraHead],
    ...lines.map((cells) => {
      const k = newKey(cells);
      const shown = cells.map((v, c) => (TEXT_COLS.has(c) && v ? `'${v}` : v));
      return [...shown, ...(extras.get(k) || [])];
    }),
  ];
  await api(`/values/${range("A2:Z")}:clear`, { method: "POST", body: "{}" });
  await api(`/values/${range("A1")}?valueInputOption=USER_ENTERED`, {
    method: "PUT",
    body: JSON.stringify({ values }),
  });
  return { ok: true, tab: title, rows: lines.length };
}

/** Sync each month touched by these days; errors are reported, not thrown (the import still counts). */
export async function syncDaysToSheet(db: Db, dateKeys: string[]) {
  const months = [...new Set(dateKeys.filter((d) => /^\d{4}-\d{2}/.test(d)).map((d) => d.slice(0, 7)))];
  const out: Record<string, unknown> = {};
  for (const m of months) {
    try {
      out[m] = await syncMonthToSheet(db, m);
    } catch (e) {
      console.error("[sheet] sync failed", m, e);
      out[m] = { ok: false, error: e instanceof Error ? e.message : "sync failed" };
    }
  }
  return out;
}