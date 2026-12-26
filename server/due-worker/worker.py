# worker.py — Texas Premium due-date reminder cloud worker (Railway)
#
# Works exactly like one more office computer named "Cloud": it asks astral_api
# /reminders/next for a task, does it in its own Chrome, and reports back. So the
# reminders keep running with every office computer off.
#   report  -> sign in to AgencyMatrix, pull the due-date report, send the rows
#   policy  -> open the policy on the carrier site (signing in if needed),
#              send the page text; astral_api decides text / skip / review.
#              Carriers with no known lookup: an AI agent searches the policy and
#              clicks through to billing, like a person; what works is saved per
#              site and replayed with no AI.
#
# Logins come from Bitwarden (synced every hour, so changed passwords are picked
# up). Email verification codes are read from EMAIL_INTERNAL. Authenticator-app
# codes (Progressive) are requested from the admin by text + the admin page.
# AI is only used when a page can't be figured out by the normal rules; what it
# finds is saved per site and reused with no AI.

import email
import html as htmllib
import imaplib
import base64
import json
import random
import os
import re
import subprocess
import threading
import time
import traceback
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from email.utils import parsedate_to_datetime
from urllib.parse import urlparse

import requests
from playwright.sync_api import sync_playwright

ASTRAL = os.getenv("ASTRAL_API_URL", "https://astraldbapi.herokuapp.com").rstrip("/")
KEY = os.environ["OFFICE_CAPTURE_KEY"]
NAME = os.getenv("WORKER_NAME", "Cloud")
DATA = os.getenv("DATA_DIR", "/data")
PROFILE = os.path.join(DATA, "chrome-profile")
RECIPES = os.path.join(DATA, "recipes.json")
IMAP_HOST = os.getenv("EMAIL_INTERNAL_IMAP", "imap.gmail.com")
AI_MODEL = os.getenv("DUE_REMINDER_MODEL", "gpt-4o-mini")
AM_HOME = "https://agents.agencymatrix.com/"
AM_HOST = "agents.agencymatrix.com"
# The report pages agents use. The worker opens them on the live screen before pulling.
AM_DUE_PAGE = "https://agents.agencymatrix.com/#/reports/due_dates"
AM_TX_PAGE = "https://agents.agencymatrix.com/#/reports/trans_detail"
AM_RENEW_PAGE = "https://agents.agencymatrix.com/#/reports/renewal_cancel"
RENEW_URL = "https://agents.agencymatrix.com/rptRenewals2.php?Action=Run"
RENEW_FIELDS = {"territory": "21889", "division": "23094", "region": "22632", "district": "69830",
                "office[]": "0", "customerType": "0", "customerSubType": "0", "policyStatus": "RENEWALS",
                "insuranceType": "Any", "company[]": "0", "policyType": "0", "sdateDateRange": "Date Range",
                "orderBy": "Office", "saveReportFrequency": "None"}
HEADERS = {"X-Office-Key": KEY}


_beat = time.time()  # last sign of life; the watchdog restarts the worker if it goes stale
WATCHDOG_MIN = float(os.getenv("WATCHDOG_MIN", "20"))


def log(*a):
    global _beat
    _beat = time.time()
    print(datetime.now().strftime("%H:%M:%S"), *a, flush=True)


def log_beat():
    global _beat
    _beat = time.time()


def _watchdog():
    """A browser call can hang forever (crashed tab, stuck page). Nothing is logged then
    and the worker drops off the admin page, so exit and let Railway restart it."""
    while True:
        time.sleep(60)
        quiet = time.time() - _beat
        if WATCHDOG_MIN > 0 and quiet > WATCHDOG_MIN * 60:
            print(datetime.now().strftime("%H:%M:%S"),
                  f"[watchdog] nothing happened for {int(quiet // 60)} min, restarting", flush=True)
            os._exit(1)


def site_domain(host):
    parts = (host or "").lower().split(".")
    return ".".join(parts[-2:]) if len(parts) >= 2 else (host or "").lower()


def api(path, body, tries=4, timeout=90):
    """POST to astral. While astral restarts (deploy: 503 / connection refused) wait and retry."""
    for i in range(tries):
        try:
            r = requests.post(f"{ASTRAL}{path}", json=body, headers=HEADERS, timeout=timeout)
            if r.status_code >= 500 and i < tries - 1:
                time.sleep(5 * (i + 1))
                continue
            r.raise_for_status()
            return r.json()
        except (requests.ConnectionError, requests.Timeout):
            if i == tries - 1:
                raise
            time.sleep(5 * (i + 1))


# ---------------- Bitwarden ----------------
class Vault:
    """Reads logins with the Bitwarden CLI from the office's own vault. Signs in with
    the personal API key if set (else email + master password), unlocks with the
    master password, re-syncs hourly so changed passwords are picked up."""

    def __init__(self):
        self.items, self.loaded = None, 0.0

    def _bw(self, *args, extra=None):
        # --nointeraction: never sit waiting for a prompt; the env vars keep the CLI
        # quiet (no update notice mixed into the JSON) and pointed at our server.
        env = {**os.environ, "BITWARDENCLI_APPDATA_DIR": os.getenv("BITWARDENCLI_APPDATA_DIR", "/data/bw"),
               "BW_NOINTERACTION": "true", "NODE_NO_WARNINGS": "1", **(extra or {})}
        r = subprocess.run(["bw", *args, "--nointeraction"], capture_output=True, text=True, timeout=180, env=env)
        if r.returncode:
            msg = (r.stderr or r.stdout).strip()
            for secret in (os.getenv("BITWARDEN_PASSWORD"), os.getenv("BW_CLIENTSECRET")):
                if secret:
                    msg = msg.replace(secret, "***")
            raise RuntimeError(f"Bitwarden {args[0]} failed: {msg[:250]}")
        return r.stdout.strip()

    @staticmethod
    def _json(out, default):
        """bw sometimes prints a notice before the JSON: read from the first { or [."""
        i = min([k for k in (out.find("{"), out.find("[")) if k >= 0], default=-1)
        return json.loads(out[i:]) if i >= 0 else default

    def _login(self):
        server = os.getenv("BW_SERVER", "").strip()  # e.g. https://vault.bitwarden.eu for an EU account
        if server:
            try:
                self._bw("config", "server", server)
            except RuntimeError as e:  # "Logout required before server config update"
                log(f"[vault] {e}")
        if os.getenv("BW_CLIENTID") and os.getenv("BW_CLIENTSECRET"):
            # API key: no "new device" email code from Bitwarden
            self._bw("login", "--apikey")
        else:
            self._bw("login", os.environ["BITWARDEN_EMAIL"], "--passwordenv", "BITWARDEN_PASSWORD")

    def load(self, force=False):
        if not force and self.items is not None and time.time() - self.loaded < 3600:
            return
        if not os.getenv("BITWARDEN_PASSWORD"):
            raise RuntimeError("Bitwarden: BITWARDEN_PASSWORD (master password) isn't set on Railway")
        st = self._json(self._bw("status"), {})
        status = st.get("status")
        want = (os.getenv("BITWARDEN_EMAIL") or "").strip().lower()
        if status != "unauthenticated" and want and (st.get("userEmail") or "").lower() not in ("", want):
            log(f"[vault] signed in as {st.get('userEmail')}, switching to {want}")
            self._bw("logout")
            status = "unauthenticated"
        if status == "unauthenticated":
            self._login()
        try:
            session = self._bw("unlock", "--passwordenv", "BITWARDEN_PASSWORD", "--raw")
        except RuntimeError as e:
            if "not logged in" in str(e).lower():
                self._login()
                session = self._bw("unlock", "--passwordenv", "BITWARDEN_PASSWORD", "--raw")
            else:
                raise RuntimeError(f"{e} (check BITWARDEN_PASSWORD: it must be the master password)")
        self._bw("sync", "--session", session)
        items = self._json(self._bw("list", "items", "--session", session), [])
        self.items = [i for i in items if i.get("type") == 1 and (i.get("login") or {}).get("password")]
        self.loaded = time.time()
        no_site = sum(1 for i in self.items if not (i["login"].get("uris") or []))
        log(f"[vault] signed in as {st.get('userEmail') or want}: {len(self.items)} logins"
            + (f" ({no_site} have no website saved, matched by name)" if no_site else ""))

    def login_for(self, host):
        """Best login for this site: exact host first, then same domain."""
        if site_domain(host) == "agencymatrix.com" and os.getenv("MATRIX_LOGIN") and os.getenv("MATRIX_PASSWORD"):
            return {"user": os.environ["MATRIX_LOGIN"], "pass": os.environ["MATRIX_PASSWORD"], "item": "MATRIX_LOGIN"}
        self.load()
        host = LOGIN_ALIAS.get(site_domain(host), host)
        host, dom = host.lower(), site_domain(host)
        best, score = None, -1.0
        for it in self.items:
            for u in (it["login"].get("uris") or []):
                raw = (u.get("uri") or "").strip()
                if not raw:
                    continue
                h = (urlparse(raw if "://" in raw else "https://" + raw).hostname or "").lower()
                s = 3.0 if h == host else 2.0 if h and site_domain(h) == dom else -1.0
                if s < 0:
                    continue
                if re.search(r"admin|texas premium", it.get("name") or "", re.I):
                    s += 0.5
                if s > score:
                    best, score = it, s
        if not best:
            # No website match: an item whose name has the site's main word
            # ("Safeway" for www.safewayxchange.com), Texas Premium / admin logins first
            core = re.sub(r"(agents?|portal|login|online|xchange|exchange|ins(urance)?|mga|group)$", "",
                          dom.split(".")[0]) or dom.split(".")[0]
            for it in self.items:
                name = re.sub(r"[^a-z0-9]", "", (it.get("name") or "").lower())
                if len(core) >= 4 and (core in name or (len(name) >= 4 and name in dom.split(".")[0])):
                    s = 1.0 + (0.5 if re.search(r"admin|texas premium", it.get("name") or "", re.I) else 0)
                    if s > score:
                        best, score = it, s
        if not best:
            return None
        return {"user": best["login"].get("username") or "", "pass": best["login"]["password"],
                "item": best.get("name"), "fields": _bw_fields(best)}


    def login_by_name(self, names):
        """A login whose Bitwarden name or website has a word from the carrier's name
        ("Apollo Managing General Agency" -> the item named "Apollo MGA")."""
        self.load()
        words = {w for n in names for w in re.findall(r"[a-z]{4,}", (n or "").lower())} - GENERIC_WORDS
        best, score = None, 0.0
        for it in self.items:
            uris = " ".join((u.get("uri") or "") for u in (it["login"].get("uris") or []))
            hay = ((it.get("name") or "") + " " + uris).lower()
            s = sum(1 for w in words if w in hay)
            if not s:
                continue
            if re.search(r"admin|texas premium|agent|producer|portal", hay):
                s += 0.5
            if s > score:
                best, score = it, s
        if not best:
            return None
        return {"user": best["login"].get("username") or "", "pass": best["login"]["password"],
                "item": best.get("name"), "fields": _bw_fields(best)}

    def site_for(self, names):
        """The carrier's agent site from Bitwarden, matched by carrier name words
        ("Kemper Insurance company" -> the Bitwarden login named/linked "kemper")."""
        self.load()
        words = {w for n in names for w in re.findall(r"[a-z]{4,}", (n or "").lower())} - GENERIC_WORDS
        if not words:
            return None
        best, score = None, 0.0
        for it in self.items:
            uris = [(u.get("uri") or "").strip() for u in (it["login"].get("uris") or [])]
            uris = [u if "://" in u else "https://" + u for u in uris if u]
            if not uris:
                continue
            hay = ((it.get("name") or "") + " " + " ".join(uris)).lower()
            s = sum(1 for w in words if w in hay)
            if not s:
                continue
            if re.search(r"agent|producer|portal", hay):
                s += 0.5
            if s > score:
                # Saved addresses are often one-time sign-in links (?state=…&nonce=…) that
                # expire: keep just the page
                best, score = uris[0].split("?")[0].split("#")[0], s
        return best


def _bw_fields(item):
    """Bitwarden custom fields on a login (Agent Code, Producer #...) as {label: value}."""
    return {f["name"].strip(): str(f["value"]) for f in (item.get("fields") or [])
            if f.get("type") in (0, 1) and (f.get("name") or "").strip() and f.get("value")}


GENERIC_WORDS = {"insurance", "company", "casualty", "mutual", "county", "group", "agency", "services",
                 "general", "national", "american", "texas", "lloyds", "exchange", "managing", "corporation",
                 "underwriting", "underwriters", "specialty", "personal", "lines", "auto", "automobile"}

# Sites whose sign-in should always use a specific Bitwarden login (by its website).
# National General: always the main agency login, never the rewards one.
# Add more on Railway: DUE_LOGIN_ALIAS='{"carrier.com": "login.carrier.com"}'
LOGIN_ALIAS = {"natgenagency.com": "login.natgenagency.com", "natgenrewards.com": "login.natgenagency.com"}
try:
    LOGIN_ALIAS.update(json.loads(os.getenv("DUE_LOGIN_ALIAS") or "{}"))
except Exception:
    pass

vault = Vault()


# ---------------- Verification codes ----------------
def _email_text(msg):
    parts = []
    for p in (msg.walk() if msg.is_multipart() else [msg]):
        if p.get_content_type() in ("text/plain", "text/html"):
            try:
                parts.append(p.get_payload(decode=True).decode(p.get_content_charset() or "utf-8", "ignore"))
            except Exception:
                pass
    return re.sub(r"<[^>]+>", " ", " ".join(parts))


def _code_inboxes():
    """Every inbox a carrier may send a verification code to:
    EMAIL_INTERNAL (preinsurance2024@gmail.com / appointment@) and
    EMAIL_USER (texaspremiuminsuranceservices@gmail.com: support@, nhussain@)."""
    out = []
    for u, p in (("EMAIL_INTERNAL", "EMAIL_INTERNAL_PASS"), ("EMAIL_USER", "EMAIL_PASS")):
        user, pw = os.getenv(u), os.getenv(p)
        if user and pw and user not in [x[0] for x in out]:
            out.append((user, pw))
    return out


def _code_in_inbox(user, pw, since_ts, words):
    m = imaplib.IMAP4_SSL(IMAP_HOST)
    try:
        m.login(user, pw)
        m.select("INBOX")
        day = datetime.fromtimestamp(since_ts - 86400, timezone.utc).strftime("%d-%b-%Y")
        _, data = m.search(None, f'(SINCE "{day}")')
        for mid in reversed(data[0].split()[-30:]):
            _, raw = m.fetch(mid, "(RFC822)")
            msg = email.message_from_bytes(raw[0][1])
            try:
                sent = parsedate_to_datetime(msg.get("Date"))
                if sent.tzinfo is None:  # "-0000" dates come back without a zone: they're UTC
                    sent = sent.replace(tzinfo=timezone.utc)
                if sent.timestamp() < since_ts - 60:
                    continue
            except Exception:
                continue
            subject = str(email.header.make_header(email.header.decode_header(msg.get("Subject") or "")))
            body = _email_text(msg)
            hay = f"{msg.get('From')} {subject} {body}".lower()
            # Some carriers' code emails have only generic words ("National General"): a code
            # email that came in after we asked for it counts too
            if not any(w in hay for w in words) and not (
                    sent.timestamp() >= since_ts - 30 and
                    re.search(r"verification|security code|one[- ]time|passcode|sign[- ]in code|login code|your code", hay)):
                continue
            hit = re.search(r"(?<![\d$.,])(\d{6})(?![\d,])", f"{subject} {body}") or \
                re.search(r"(?<![\d$.,])(\d{4,8})(?![\d,])", f"{subject} {body}")
            if hit:
                return hit.group(1)
        return None
    finally:
        try:
            m.logout()
        except Exception:
            pass


def _wait_live(page, secs):
    """A person's pause, but Take control / Stop still answer right away."""
    end = time.time() + secs
    while time.time() < end:
        live.tick(page)
        time.sleep(min(0.25, max(0.0, end - time.time())))


def _wait_ticking(secs):
    """Sleep, but keep the live view / Take control / Stop answering."""
    end = time.time() + secs
    while time.time() < end:
        live.tick()
        time.sleep(0.5)


def email_code(since_ts, host, timeout=240, carrier=""):
    """Newest code this carrier emailed after since_ts, from any of our inboxes."""
    boxes = _code_inboxes()
    if not boxes:
        log("[code] no inbox set (EMAIL_INTERNAL / EMAIL_USER)")
        return None
    words = {site_domain(host).split(".")[0]} | (
        {w for w in re.findall(r"[a-z]{4,}", (carrier or "").lower())} - GENERIC_WORDS)
    end = time.time() + timeout
    while time.time() < end:
        _wait_ticking(6)
        for user, pw in boxes:
            try:
                code = _code_in_inbox(user, pw, since_ts, words)
            except Exception as e:
                log(f"[code] inbox check failed for {user}: {e}")
                continue
            if code:
                log(f"[code] email code for {host} found in {user}")
                return code
    log(f"[code] no code from {host} in {', '.join(u for u, _ in boxes)} after {timeout}s")
    return None


def email_link(since_ts, host, timeout=240, carrier=""):
    """The sign-in link a carrier emailed after since_ts (for sites with no code option)."""
    words = {site_domain(host).split(".")[0]} | (
        {w for w in re.findall(r"[a-z]{4,}", (carrier or "").lower())} - GENERIC_WORDS)
    end = time.time() + timeout
    while time.time() < end:
        _wait_ticking(6)
        for user, pw in _code_inboxes():
            try:
                m = imaplib.IMAP4_SSL(IMAP_HOST)
                m.login(user, pw)
                m.select("INBOX")
                day = datetime.fromtimestamp(since_ts - 86400, timezone.utc).strftime("%d-%b-%Y")
                _, data = m.search(None, f'(SINCE "{day}")')
                for mid in reversed(data[0].split()[-30:]):
                    _, raw = m.fetch(mid, "(RFC822)")
                    msg = email.message_from_bytes(raw[0][1])
                    sent = parsedate_to_datetime(msg.get("Date"))
                    if sent.tzinfo is None:
                        sent = sent.replace(tzinfo=timezone.utc)
                    if sent.timestamp() < since_ts - 60:
                        continue
                    html = " ".join(p.get_payload(decode=True).decode(p.get_content_charset() or "utf-8", "ignore")
                                    for p in (msg.walk() if msg.is_multipart() else [msg])
                                    if p.get_content_type() in ("text/html", "text/plain") and p.get_payload(decode=True))
                    if not any(w in f"{msg.get('From')} {msg.get('Subject')} {html}".lower() for w in words):
                        continue
                    for url in re.findall(r'https://[^\s"\'<>]+', html):
                        url = url.replace("&amp;", "&")
                        if re.search(r"sign|log-?in|auth|magic|verify|token|session", url, re.I) and \
                                not re.search(r"unsubscribe|privacy|terms|help", url, re.I):
                            m.logout()
                            log(f"[code] sign-in link for {host} found in {user}")
                            return url
                m.logout()
            except Exception as e:
                log(f"[code] inbox check failed for {user}: {e}")
    return None


def admin_code(host, carrier):
    """Authenticator-app code: text the admin, wait for it on the admin page."""
    api("/reminders/need-code", {"computer": NAME, "host": host, "carrier": carrier})
    log(f"[code] waiting for admin to enter the {carrier} authenticator code")
    end = time.time() + 600
    while time.time() < end:
        _wait_ticking(8)
        try:
            r = requests.get(f"{ASTRAL}/reminders/code", params={"host": host},
                             headers=HEADERS, timeout=20).json()
            if r.get("code"):
                return r["code"]
        except Exception:
            pass
    return None


# ---------------- Page helpers (run inside the page) ----------------
MARK_JS = r"""() => {
  const vis = (el) => !!el && !el.disabled && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== "hidden" && el.getBoundingClientRect().width > 0;
  document.querySelectorAll("[data-tp]").forEach((e) => e.removeAttribute("data-tp"));
  const inputs = [...document.querySelectorAll("input")].filter(vis);
  const textish = inputs.filter((i) => /^(text|email|tel|number|)$/i.test(i.getAttribute("type") || ""));
  const hint = (el) => [el.name, el.id, el.placeholder, el.getAttribute("aria-label"),
    el.getAttribute("autocomplete"), el.labels && el.labels[0] && el.labels[0].innerText].join(" ").toLowerCase();
  const text = (document.body && document.body.innerText || "").slice(0, 6000);
  const loginPage = /login|signin|sign-in|logon|auth|sso/i.test(location.href) || /sign in|log in|login/i.test(document.title);
  const pass = inputs.find((i) => i.type === "password");
  let user = null;
  if (pass) {
    const before = textish.filter((i) => i.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING).reverse();
    user = before.find((i) => /user|login|email|account|\bid\b/.test(hint(i))) || before[0] || null;
  } else if (loginPage) {
    user = textish.find((i) => /user|login|e-?mail|account/.test(hint(i)) && !/search|polic/.test(hint(i))) || null;
  }
  const otpWords = /verification code|security code|one[- ]time|passcode|authenticat|2-step|two-step|two-factor|enter (the|your) code|code (was |has been )?sent|verify your identity/i;
  const asksCode = !pass && otpWords.test(text);
  const otp = asksCode ? (textish.find((i) => /code|otp|token|pin|verif|passcode/.test(hint(i))) ||
    (textish.length === 1 ? textish[0] : null)) : null;
  const label = (b) => (b.innerText || b.value || b.getAttribute("aria-label") || "").trim();
  const GO_RE = /^(log ?in|sign ?in|submit|continue|next|verify|send( code)?|ok|go)$/i;
  const goText = (b) => label(b).replace(/[^A-Za-z ]+/g, " ").trim();
  const goBtn = (scope) => [...(scope || document).querySelectorAll("button, input[type=submit], input[type=button], a[role=button], a")]
    .filter(vis).find((b) => GO_RE.test(goText(b))) ||
    // Some sites draw the button as a plain box (Trexis' SUBMIT): any small clickable-looking thing with that word
    [...(scope || document).querySelectorAll("[role=button], [onclick], div, span, label")]
      .filter((b) => vis(b) && (b.innerText || "").trim().length <= 20 && b.querySelectorAll("div, span").length <= 3)
      .find((b) => GO_RE.test(goText(b)));
  const mark = (el, v) => el && el.setAttribute("data-tp", v);
  mark(pass, "pass"); mark(user, "user"); mark(otp, "otp");
  const anchor = pass || otp || user;
  mark(goBtn(anchor && anchor.closest("form")) || goBtn(), "go");
  const emailOpt = asksCode && !otp ? [...document.querySelectorAll("label, button, a, input[type=radio], [role=radio], li")]
    .filter(vis).find((e) => /\be-?mail\b/i.test(label(e)) && label(e).length < 80) : null;
  mark(emailOpt, "email");
  const remember = [...document.querySelectorAll("input[type=checkbox]")].filter(vis)
    .find((c) => /remember|trust|don.?t ask/i.test((c.labels && c.labels[0] && c.labels[0].innerText) || c.parentElement.innerText || ""));
  mark(remember, "remember");
  return { pass: !!pass, user: !!user, otp: !!otp, asksCode, emailOpt: !!emailOpt,
           authApp: /authenticator/i.test(text) && !/e-?mail/i.test(text.slice(0, 1500)) };
}"""

# Sign-in boxes besides username/password (Apollo's AGENT CODE): match each one to a
# Bitwarden custom field by its label. Also reports boxes left with no matching field.
EXTRA_JS = r"""(labels) => {
  const vis = (el) => !!el && !el.disabled && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== "hidden" && el.getBoundingClientRect().width > 0;
  const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  document.querySelectorAll("[data-tpx]").forEach((e) => e.removeAttribute("data-tpx"));
  const pass = [...document.querySelectorAll("input[type=password]")].find(vis);
  const scope = (pass && pass.closest("form")) || document;
  const boxes = [...scope.querySelectorAll("input")].filter(vis).filter((i) =>
    /^(text|email|tel|number|)$/i.test(i.getAttribute("type") || "") && !i.hasAttribute("data-tp"));
  const hint = (el) => {
    const p = el.parentElement, prev = el.previousElementSibling;
    const own = p && p.querySelectorAll("input").length === 1 ? (p.innerText || "") : "";
    return [el.name, el.id, el.placeholder, el.getAttribute("aria-label"),
      el.labels && el.labels[0] && el.labels[0].innerText, prev && prev.innerText, own].join(" ");
  };
  const hits = [];
  labels.forEach((l, k) => {
    const want = norm(l);
    if (want.length < 3) return;
    const el = boxes.find((b) => !b.hasAttribute("data-tpx") && norm(hint(b)).includes(want));
    if (el) { el.setAttribute("data-tpx", String(k)); hits.push(k); }
  });
  const user = /user|login|e-?mail|account/i;
  const missing = pass ? boxes.filter((b) => !b.hasAttribute("data-tpx") && !b.value && !user.test(hint(b)))
    .map((b) => (hint(b).replace(/\s+/g, " ").trim() || "a box").slice(0, 40)) : [];
  return { hits, missing };
}"""

# Multi-factor sign-in: when a site offers text / call / authenticator / email, always
# pick email (the worker reads that inbox). If a code was already sent to a phone,
# use the site's "try another way" / "email instead" link to switch to email.
MFA_JS = r"""() => {
  const vis = (el) => !!el && !el.disabled && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== "hidden" && el.getBoundingClientRect().width > 0;
  document.querySelectorAll("[data-tpm]").forEach((e) => e.removeAttribute("data-tpm"));
  const text = (document.body && document.body.innerText || "").slice(0, 5000);
  const mfa = /verification code|security code|one[- ]time|passcode|2-step|two-step|two-factor|multi-?factor|\bmfa\b|verify (it'?s|that it'?s) you|verify your identity|confirm your identity|send (me )?(a |the )?code|receive (a |the |your )?(code|passcode)|how (would|do) you (like|want) to (receive|get|verify)|choose (a |your )?(verification )?(method|option)|delivery method/i;
  const label = (e) =>((e.labels && e.labels[0] && e.labels[0].innerText) || e.innerText || e.value ||
  e.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
  const around = (e) => label(e) + " " + ((e.closest("label, li, tr") || e.parentElement || e).innerText || "").replace(/\s+/g, " ").slice(0, 160);
  const emailRe = /\be-?mail\b|[\w.*-]+@[\w*-]+\.[\w.*]+/i;
  const phoneRe = /\b(text|sms|call|phone|voice|mobile|cell|authenticator)\b/i;
  const notIt = /forgot|change|update|edit|contact us|help|privacy|unsubscribe/i;
  // A "we emailed you a sign-in link" page (THREE): ask for a code instead, the worker reads codes
  if (/sign[- ]?in link|log[- ]?in link|magic link|click the link in (the|your) e-?mail/i.test(text)) {
    const inst = [...document.querySelectorAll("a, button, [role=button]")].filter(vis)
      .find((e) => /code instead|use a code|send (me )?a code|enter (a )?code/i.test(label(e)));
    if (inst) {
      inst.setAttribute("data-tpm", "codeinstead");
      return { kind: "codeinstead", how: label(inst).slice(0, 60) };
    }
    return { kind: "magiclink" };
  }
  if (!mfa.test(text)) return { kind: null };
  // 1) a dropdown of methods
  for (const s of document.querySelectorAll("select")) {
    if (!vis(s)) continue;
    const o = [...s.options].find((x) => emailRe.test(x.text));
    if (o && [...s.options].some((x) => phoneRe.test(x.text))) {
      s.setAttribute("data-tpm", "emailsel");
      return { kind: "choice", select: o.text.trim(), how: "dropdown" };
    }
  }
  // 2) radio buttons / buttons / links / list items
  const cands = [...document.querySelectorAll("input[type=radio], [role=radio], label, button, a, li, [role=button], [role=option], [role=menuitem]")]
    .filter((e) => e.type === "radio" ? !!e.closest("label, li, div") : vis(e));
  const phoneOpt = cands.some((e) => phoneRe.test(label(e).slice(0, 80)) || (e.type === "radio" && phoneRe.test(around(e))));
  const email = cands.find((e) => {
    const l = e.type === "radio" ? around(e) : label(e);
    return l && l.length < 140 && emailRe.test(l) && !notIt.test(l) &&
      !(e.tagName === "A" && /^mailto:/i.test(e.getAttribute("href") || ""));
  });
  if (email && (phoneOpt || /send|code|verif/i.test(label(email)))) {
    const radio = email.matches("input[type=radio]") ? email
      : (email.querySelector && email.querySelector("input[type=radio]")) ||
        (email.tagName === "LABEL" && email.htmlFor && document.getElementById(email.htmlFor));
    (radio || email).setAttribute("data-tpm", "email");
    return { kind: "choice", radio: !!radio, how: label(email).slice(0, 60) };
  }
  // 3) a code box, but the code went to a phone: switch to email
  const toPhone = /(sent|texted|text message|sms|call(ed|ing)?)[^.]{0,80}(phone|number|ending|mobile|\*{2,}|x{3,}|\d{4}\b)/i.test(text) ||
                  /phone (number )?ending|authenticator app/i.test(text);
  // Progressive asks for an authenticator code first: any link to email, or to another method
  const other = cands.find((e) => { const l = label(e).slice(0, 100);
    return vis(e) && !notIt.test(l) && !(e.tagName === "A" && /^mailto:/i.test(e.getAttribute("href") || "")) &&
      /e-?mail|(different|another|other|alternate)\b[\w\s]{0,25}\b(method|way|option)s?|try another|more options|didn'?t (get|receive)|can'?t (access|use)|lost (my |your )?(device|phone)/i.test(l); });
  if (toPhone && other) {
    other.setAttribute("data-tpm", "other");
    return { kind: "switch", how: label(other).slice(0, 60) };
  }
  return { kind: null };
}"""

# Same search logic as the extension (duedates.js)
FILL_JS = r"""([policy, inputSel, buttonSel]) => {
  const visible = (el) => el && el.offsetParent !== null && !el.disabled;
  const words = (el) => [el.placeholder, el.name, el.id, el.getAttribute("aria-label"), el.title,
    el.closest("form, table, div") && el.closest("form, table, div").innerText.slice(0, 200)].join(" ").toLowerCase();
  let input = inputSel ? document.querySelector(inputSel) : null;
  if (!visible(input)) {
    const boxes = [...document.querySelectorAll("input[type=text], input[type=search], input:not([type])")].filter(visible);
    const score = (el) => { const w = words(el);
      return (/polic/.test(w) ? 3 : 0) + (/find customer|search|quick search/.test(w) ? 2 : 0) + (/user|password|login|zip|email/.test(w) ? -5 : 0); };
    input = boxes.sort((a, b) => score(b) - score(a))[0];
    if (!input || score(input) <= 0) return { ok: false };
  }
  input.setAttribute("data-tp", "search");
  let button = buttonSel ? document.querySelector(buttonSel) : null;
  if (!visible(button)) {
    const scope = input.closest("form") || (input.closest("table, div") && input.closest("table, div").parentElement) || document;
    button = [...scope.querySelectorAll("button, input[type=submit], input[type=button], input[type=image], a")].filter(visible)
      .find((b) => /^(search|go|find|submit)$/i.test((b.innerText || b.value || b.title || b.getAttribute("aria-label") || "").trim()));
  }
  if (button) button.setAttribute("data-tp", "searchgo");
  return { ok: true, button: !!button };
}"""

OPEN_JS = r"""(policy) => {
  const norm = (s) => (s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const text = document.body && document.body.innerText || "";
  if (/amount due|next amount due|payment due|next due|due date|due on|amount outstanding|outstanding invoice|invoice due|current due|minimum due|balance due|past due|installment|next payment|last payment|amount owed/i.test(text)) return false;
  const link = [...document.querySelectorAll("a")].find((a) => a.offsetParent !== null && norm(a.innerText).includes(norm(policy)));
  if (!link) return false;
  link.removeAttribute("target");
  link.click();
  return true;
}"""

LIST_JS = r"""() => {
  const vis = (el) => el && el.offsetParent !== null && !el.disabled;
  const els = [...document.querySelectorAll("input, button, a, [role=button]")].filter(vis).slice(0, 150);
  return els.map((e, i) => ({ i, tag: e.tagName.toLowerCase(), type: e.type || "", id: e.id || "",
    name: e.getAttribute("name") || "", placeholder: e.placeholder || "",
    text: (e.innerText || e.value || e.getAttribute("aria-label") || e.title || "").trim().slice(0, 40) }));
}"""

# AgencyMatrix reports: send the report form's own request, with every field the form has
# today (an old hard-coded field list made AgencyMatrix answer with its home page).
AM_FORM_POST_JS = r"""async ([overrides, fallbackUrl, fallbackFields]) => {
  const f = [...document.querySelectorAll("form")].find((x) => x.querySelector("[name=sdate]"));
  let url = fallbackUrl, body;
  if (f) {
    const fd = new FormData(f);
    for (const [k, v] of Object.entries(overrides)) fd.set(k, v);
    const act = f.getAttribute("action");
    if (act && /\.php/i.test(act)) {
      url = new URL(act, location.href).href;
      if (!/Action=/i.test(url)) url += (url.includes("?") ? "&" : "?") + "Action=Run";
    }
    body = new URLSearchParams([...fd].filter(([, v]) => typeof v === "string"));
  } else {
    body = new URLSearchParams({ ...fallbackFields, ...overrides });
  }
  const res = await fetch(url, { method: "POST", credentials: "include",
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  return { status: res.status, html: await res.text(), fromForm: !!f,
           fields: f ? [...new Set([...new FormData(f).keys()])] : [] };
}"""

SET_FIELDS_JS = r"""(o) => {
  for (const [k, v] of Object.entries(o)) {
    const el = document.querySelector(`input[name="${k}"]`);
    if (!el) continue;
    el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
}"""

DUE_URL = "https://agents.agencymatrix.com/rptDueDate2.php?Action=Run"
DUE_FIELDS = {"territory": "21889", "division": "23094", "region": "22632", "district": "69830",
              "office[]": "0", "customerType": "0", "customerSubType": "0", "sdateDateRange": "Date Range",
              "orderBy": "DayDue|Day Due", "language": "Any|Any", "saveReportFrequency": "None",
              "saveReportReportType": "HTML-Link"}

# ---------------- Live view: the admin page watches this browser ----------------
class Stopped(BaseException):
    """Admin pressed Stop task. BaseException so no 'except Exception' swallows it."""


class TakeOver(BaseException):
    """Admin pressed Take control."""


class SiteDown(BaseException):
    """The carrier site is down / in its nightly maintenance: try other carriers."""


DOWN_RE = re.compile(
    r"scheduled maintenance|under maintenance|maintenance (window|mode|in progress)|"
    r"temporarily (unavailable|down)|currently (unavailable|down|offline)|"
    r"system (is )?(currently |temporarily )?(unavailable|down|offline)|"
    r"(site|service|application|portal) (is )?(currently |temporarily )?(unavailable|down|offline)|"
    r"outside (of )?(our |normal |regular )?(business|system|service|operating) hours|"
    r"(available|back) (again )?(from|between|at|after) \d|"
    r"bad gateway|service unavailable|gateway time-?out", re.I)


def check_down(page):
    """Raise SiteDown if the page is a maintenance / outage page. Only short pages
    count, so a normal portal page that mentions 'maintenance' somewhere doesn't."""
    try:
        text = page.evaluate("() => (document.body && document.body.innerText || '').slice(0, 4000)") or ""
    except Exception:
        return
    if len(text.strip()) < 2500 and DOWN_RE.search(text):
        site = site_domain(urlparse(page.url).hostname or "")
        line = DOWN_RE.search(text).group(0)
        raise SiteDown(f"{site} is down for now ('{line}')")


# Agent sign-in pages for carriers whose site sends a signed-out visitor to the INSURED
# login. Add more on Railway: DUE_SITE_LOGIN='{"carrier.com": "https://..."}'
SITE_LOGIN = {"connectinsurance.com": "https://tx.connectinsurance.com/portal/security/login/prod"}
try:
    SITE_LOGIN.update(json.loads(os.getenv("DUE_SITE_LOGIN") or "{}"))
except Exception:
    pass
INSURED_RE = re.compile(r"/insd\b|/insured|/policyholder|/customer-?portal|/my-?account", re.I)


def _leave_insured_site(page):
    """Landed on the customer (insured) site: go to the agent sign-in page instead."""
    site = site_domain(urlparse(page.url).hostname or "")
    if site in SITE_LOGIN and INSURED_RE.search(urlparse(page.url).path or ""):
        log(f"[login] {site}: that's the insured site, going to the agent sign-in")
        page.goto(SITE_LOGIN[site], wait_until="domcontentloaded", timeout=45000)
        settle(page)
        return True
    return False


def open_site(page, url):
    """page.goto that turns 'site down' into SiteDown instead of a review card."""
    site = site_domain(urlparse(url).hostname or "")
    try:
        resp = page.goto(url, wait_until="commit", timeout=45000)  # the rest loads in settle(), Take control stays live
    except Exception as e:
        msg = str(e).split("\n")[0]
        if "net::ERR" in msg or "Timeout" in msg:
            raise SiteDown(f"{site} isn't loading ({msg[:80]})")
        raise
    if resp is not None and resp.status >= 500:
        raise SiteDown(f"{site} returned error {resp.status}")
    settle(page)
    _leave_insured_site(page)
    check_down(page)

class HelpBusy(BaseException):
    """Another screen is already waiting for your help: this policy goes back in line."""


LIVE_EVERY = float(os.getenv("DUE_LIVE_EVERY_SEC", "1"))


class Live:
    def __init__(self):
        self.task, self.status, self.last, self.watching = None, "Starting", 0.0, False
        self.paused = False  # True while a person is driving (help mode) or a report runs
        self.hold = False    # admin pressed Pause: finish nothing new until Resume
        self.defer, self.pending = False, None  # hold a Take control until the AI's step is recorded
        self.tips = []  # tips typed on the admin page while the AI works (no Take control)
        self._control = None   # Take control / Stop that came back from astral, not acted on yet
        self._sending = False  # a ping is on its way (sent in the background, never holds up the work)

    def start(self, task, status):
        self.task, self.last, self.paused, self.defer, self.pending = task, 0.0, False, False, None
        self.tips, self._control = [], None
        self.status = status
        log(f"[live] {status}")

    def say(self, status, page=None):
        self.status = status[:200]
        log(f"[live] {self.status}")
        if page is not None:
            self.tick(page, force=True)

    def _send(self, body):
        """Runs in the background: the trip to astral never slows the browser down."""
        try:
            r = api("/reminders/live", body, tries=1, timeout=8)
        except Exception:
            r = None  # astral not updated yet / network blip: never break a check over this
        if r:
            was = self.watching
            self.watching = bool(r.get("watching"))
            if self.watching and not was:
                self.last = 0.0  # someone just opened the page: send a screenshot right away
            self.hold = bool(r.get("paused"))
            self.tips += [str(x).strip() for x in (r.get("tips") or []) if str(x).strip()]
            if r.get("control") and body.get("id") and body["id"] == (self.task or {}).get("id"):
                self._control = r["control"]
        self._sending = False

    def tick(self, page=None, force=False):
        t = self.task or {}
        if not self._sending and (force or time.time() - self.last >= LIVE_EVERY):
            self.last = time.time()
            names = t.get("names") or []
            body = {"computer": NAME, "id": t.get("id", ""), "carrier": names[0] if names else "",
                    "policy": t.get("policy") or (t.get("search") or {}).get("policy") or "",
                    "note": self.status, "url": "", "screenshot": ""}
            if page is not None:
                try:
                    body["url"] = page.url
                except Exception:
                    pass
                # Every second while someone watches, and at least every 10s otherwise. The
                # screenshot is taken here (the browser can't be used from two threads)
                if not self.paused and t.get("id") and (
                        self.watching or time.time() - getattr(self, "last_shot", 0) >= 10):
                    body["screenshot"] = _shot(page)
                    self.last_shot = time.time()
            self._sending = True
            threading.Thread(target=self._send, args=(body,), daemon=True).start()
        # Stop / Take control: checked on every tick, not only when a ping goes out
        control = self._control or (None if self.defer else self.pending)
        if not control:
            return
        self._control = None
        if self.paused or not t.get("id"):
            return
        if self.defer:
            self.pending = control or self.pending
            return
        self.pending = None
        if control == "stop":
            raise Stopped()
        if control == "take":
            raise TakeOver()

    def idle(self, status="Idle"):
        self.task, self.status, self.paused = None, status, False
        self.tick(force=True)


live = Live()


# The agency is licensed only in Texas: a blank state dropdown is always Texas.
# Only blank ones ("Select...", "--", empty), never a state that's already filled in.
TEXAS_JS = r"""() => {
  const picked = [];
  for (const s of document.querySelectorAll("select")) {
    if (s.disabled || s.offsetParent === null) continue;
    const opts = [...s.options];
    const tx = opts.find((o) => /^(texas|tx)$/i.test(o.text.trim()) || /^(texas|tx)$/i.test((o.value || "").trim()));
    if (!tx || s.value === tx.value) continue;
    const label = ((s.labels && s.labels[0] && s.labels[0].innerText) || s.getAttribute("aria-label") || s.name || s.id || "").trim();
    if (!/state/i.test(label) && opts.length < 40) continue;
    const cur = s.selectedIndex >= 0 ? opts[s.selectedIndex] : null;
    const blank = !cur || !s.value || /^(-+|select.*|choose.*|please.*|state)$/i.test(cur.text.trim());
    // On a sign-in form the state is the agency's, so it's always Texas (Safeway starts on California)
    const login = (s.form ? !!s.form.querySelector("input[type=password]")
                          : /^(agent |agency )?state$/i.test(label) && !!document.querySelector("input[type=password]"));
    if (!blank && !login) continue;
    s.value = tx.value;
    s.dispatchEvent(new Event("input", { bubbles: true }));
    s.dispatchEvent(new Event("change", { bubbles: true }));
    picked.push(label.slice(0, 40) || "state");
  }
  return picked;
}"""


def pick_texas(page):
    try:
        picked = page.evaluate(TEXAS_JS)
    except Exception:
        return
    if picked:
        log(f"[texas] picked Texas in: {', '.join(picked)}")


def _wait_loaded(page, secs=30):
    """Wait for the page to load in 1-second slices, so Take control / Stop answer right away
    even on a slow carrier site (one 30-second wait used to hold your button that long)."""
    end = time.time() + secs
    while time.time() < end:
        try:
            page.wait_for_load_state("domcontentloaded", timeout=1000)
            return
        except Exception:
            live.tick(page)


def settle(page, ms=4000):
    _wait_loaded(page)
    # Stop waiting as soon as the page has gone quiet (most pages: well under a second)
    end = time.time() + ms / 1000
    try:
        page.wait_for_load_state("networkidle", timeout=min(ms, 3000))
        end = min(end, time.time() + 0.4)
    except Exception:
        pass
    pick_texas(page)
    # Wait in small slices so the live view stays fresh and Stop/Take control react fast
    while True:
        live.tick(page)
        left = end - time.time()
        if left <= 0:
            break
        page.wait_for_timeout(int(min(left, LIVE_EVERY) * 1000))


_mouse = [random.randint(200, 900), random.randint(150, 600)]


def _human_move(page, x, y):
    """Glide the mouse to (x, y) on a slightly curved path, like a hand."""
    sx, sy = _mouse
    cx = (sx + x) / 2 + random.uniform(-80, 80)
    cy = (sy + y) / 2 + random.uniform(-60, 60)
    steps = random.randint(14, 26)
    for i in range(1, steps + 1):
        t = i / steps
        px = (1 - t) ** 2 * sx + 2 * (1 - t) * t * cx + t ** 2 * x
        py = (1 - t) ** 2 * sy + 2 * (1 - t) * t * cy + t ** 2 * y
        page.mouse.move(px, py)
        time.sleep(random.uniform(0.006, 0.02))
    _mouse[0], _mouse[1] = x, y


def human_click(loc):
    """Move to the element, pause, press, release. Falls back to a normal click."""
    try:
        loc.scroll_into_view_if_needed(timeout=5000)
        box = loc.bounding_box()
    except Exception:
        box = None
    if not box:
        return loc.click()
    page = loc.page
    x = box["x"] + box["width"] * random.uniform(0.3, 0.7)
    y = box["y"] + box["height"] * random.uniform(0.35, 0.65)
    _human_move(page, x, y)
    time.sleep(random.uniform(0.08, 0.25))
    page.mouse.down()
    time.sleep(random.uniform(0.04, 0.12))
    page.mouse.up()


def human_type(loc, text):
    """Click into the box and type ONE character at a time at a person's uneven pace
    (short pauses now and then), the way carriers' robot checks expect."""
    human_click(loc)
    time.sleep(random.uniform(0.2, 0.5))
    try:
        if loc.input_value():
            loc.press("Control+a")
            time.sleep(random.uniform(0.1, 0.25))
            loc.press("Backspace")
    except Exception:
        loc.fill("")
    kb = loc.page.keyboard
    pause_at = random.randint(4, 9)
    for n, ch in enumerate(text, 1):
        kb.type(ch)
        time.sleep(random.uniform(0.07, 0.22))
        if n % 4 == 0:
            live.tick(loc.page)
        if n == pause_at:
            time.sleep(random.uniform(0.3, 0.8))
            pause_at += random.randint(4, 9)


def fill_extra_fields(fr, cred):
    """Fill sign-in boxes beyond username/password from the Bitwarden login's custom
    fields of the same name. Returns the boxes it couldn't fill (no matching field)."""
    fields = cred.get("fields") or {}
    labels = list(fields)
    try:
        out = fr.evaluate(EXTRA_JS, labels)
    except Exception:
        return []
    for k in out["hits"]:
        try:
            human_type(fr.locator(f'[data-tpx="{k}"]').first, fields[labels[k]])
            time.sleep(random.uniform(0.4, 0.9))
        except Exception as e:
            log(f"[login] couldn't type {labels[k]}: {str(e)[:80]}")
    if out["hits"]:
        log(f"[login] filled {', '.join(labels[k] for k in out['hits'])} from Bitwarden ({cred.get('item')})")
    if out["missing"]:
        log(f"[login] sign-in also asks for: {', '.join(out['missing'])} (no matching custom field in Bitwarden)")
    return out["missing"]


def click_or_enter(page, sel, field_sel):
    """Click the sign-in / submit button; if the page didn't react, press Enter in the box."""
    url = getattr(page, "url", "")
    if page.locator(sel).count():
        human_click(page.locator(sel).first)
        if not field_sel:
            return
        time.sleep(1.5)
        try:
            box = page.locator(field_sel).first
            if getattr(page, "url", "") == url and box.count() and box.is_visible() and box.input_value():
                log("[login] the button didn't sign in, pressing Enter")
                box.press("Enter")
        except Exception:
            pass
    elif field_sel and page.locator(field_sel).count():
        page.locator(field_sel).first.press("Enter")


# Scroll the page and every scrollable box top to bottom (some summary pages only load
# the billing / last payment parts once you scroll to them), then back to the top.
SCROLL_ALL_JS = r"""async () => {
  const until = Date.now() + 2500;  // never more than a few seconds, so Stop / Take control answer
  const boxes = [document.scrollingElement, ...[...document.querySelectorAll("body *")].filter((e) =>
    e.scrollHeight > e.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))].filter(Boolean).slice(0, 8);
  for (const el of boxes) {
    const step = Math.max(400, el.clientHeight * 0.9);
    for (let y = 0; y < Math.min(el.scrollHeight, 15000) && Date.now() < until; y += step) {
      el.scrollTop = y;
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  await new Promise((r) => setTimeout(r, 250));
  boxes.forEach((el) => { el.scrollTop = 0; });
  return boxes.length;
}"""


def read_page(page):
    """All the text on the page, including parts you'd have to scroll to and
    boxes inside frames (Apollo's Coverage Summary, for example)."""
    try:
        # Billing boxes often load a few seconds after the page: wait for them (up to 6s)
        end = time.time() + 6
        while time.time() < end:
            try:
                if BILLING_RE.search(page.evaluate("() => (document.body && document.body.innerText) || ''") or ""):
                    break
            except Exception:
                break
            live.tick(page)
            page.wait_for_timeout(500)
        for fr in page.frames:
            try:
                fr.evaluate(SCROLL_ALL_JS)
            except Exception:
                pass
            live.tick(page)
        parts = []
        for i, fr in enumerate(page.frames):
            try:
                t = fr.evaluate("() => (document.body && document.body.innerText || '')") or ""
            except Exception:
                continue
            t = re.sub(r"[ \t]+", " ", re.sub(r"\n\s*\n+", "\n", t)).strip()
            if len(t) > 30:
                parts.append(t if i == 0 else f"--- section ---\n{t}")
        text = "\n".join(parts)
        mark = _find_mark(page)
        if mark:
            text = (f"THE AGENCY MARKED THIS SPOT AS WHERE THE DUE DATE / AMOUNT IS: {mark['text']}\n"
                    f"--- full page ---\n{text}")
        return {"text": text[:30000], "finalUrl": page.url, "title": page.title()}
    except Exception as e:
        return {"text": "", "finalUrl": page.url, "title": "", "error": str(e)[:200]}


# Sites whose policy page keeps the amount due / next due date on another tab.
# The tab is clicked before the page is read (read_page then scrolls through it).
# Add more on Railway: DUE_SITE_TABS='{"carrier.com": ["Billing"]}'
SITE_TABS = {"falconinsgroup.com": ["Billing"]}
try:
    SITE_TABS.update(json.loads(os.getenv("DUE_SITE_TABS") or "{}"))
except Exception:
    pass
# Built-in tips for the billing reader (yours from the admin page are added to these)
SITE_TIPS = {"falconinsgroup.com": "Open the Payments tab. Under 'Installment Payments' the FIRST row is the next "
                                   "due date and its amount. If the last row of 'Policy Payments' shows a Balance "
                                   "above 0, that amount is owed now (with a pending cancellation it must be paid "
                                   "by the cancel date shown at the top)."}

CLICK_TAB_JS = r"""(names) => {
  const vis = (el) => el && el.offsetParent !== null && el.getBoundingClientRect().width > 0;
  for (const want of names) {
    const el = [...document.querySelectorAll("a, button, [role=tab], li, span")].filter(vis)
      .find((e) => (e.innerText || "").trim().toLowerCase() === want.toLowerCase());
    if (el) { el.removeAttribute && el.removeAttribute("target"); el.click(); return want; }
  }
  return null;
}"""


def open_billing_tab(page):
    """Click the site's billing tab first, if it has one (Falcon). Returns the tab clicked."""
    tabs = SITE_TABS.get(site_domain(urlparse(page.url).hostname or ""))
    if not tabs:
        return None
    try:
        hit = page.evaluate(CLICK_TAB_JS, tabs)
    except Exception:
        hit = None
    if hit:
        live.say(f"Opening the {hit} tab", page)
        settle(page, 4000)
    return hit


# ---------------- Tips you give the AI (per site, remembered) ----------------
def _user_hints(url):
    """Your tips and marks for this site: shared ones from astral (any screen) plus this disk's."""
    site = site_domain(urlparse(url or "").hostname or "")
    if not site:
        return []
    out = list((_lessons(site) or {}).get("hints") or [])
    for h in (recipes().get("_hints") or {}).get(site) or []:
        if not any(o.get("note") == h.get("note") and o.get("near") == h.get("near") for o in out):
            out.append(h)
    return out[-8:]


def site_hints(url, *more_urls):
    lines, seen = [], set()
    for u in (url, *more_urls):
        site = site_domain(urlparse(u or "").hostname or "")
        if not site or site in seen:
            continue
        seen.add(site)
        if site in SITE_TIPS:
            lines.append(f"- {SITE_TIPS[site]}")
        for h in _user_hints(u):
            if h.get("near"):
                lab = _label_of(h["near"])
                lines.append(f"- {h['note']}" + (f" (the agency circled it on the screen: it's next to the words "
                                                  f"'{lab}')" if lab else f" (circled on the screen near: {h['near'][:150]})"))
            else:
                lines.append(f"- {h['note']}")
    return "\n".join(lines)


def add_hint(url, note, near=""):
    site = site_domain(urlparse(url or "").hostname or "")
    if not site or not (note or near):
        return
    data = recipes()
    hints = dict(data.get("_hints") or {})
    lst = [h for h in (hints.get(site) or []) if h.get("note") != note or h.get("near") != near]
    lst.append({"note": (note or "The information you need is here")[:200], "near": (near or "")[:300]})
    hints[site] = lst[-6:]
    data["_hints"] = hints
    os.makedirs(DATA, exist_ok=True)
    with open(RECIPES, "w") as f:
        json.dump(data, f, indent=1)
    try:  # shared with the other screens
        api("/reminders/hint", {"site": site, "note": (note or "The information you need is here")[:200],
                                "near": (near or "")[:300]}, tries=2)
        _lesson_cache.pop(site, None)
    except Exception as e:
        log(f"[hint] couldn't share the tip with astral: {str(e)[:80]}")
    log(f"[hint] {site}: {note!r}" + (f" near {near[:60]!r}" if near else ""))


# ---------------- Saved per-site steps (only AI writes these) ----------------
def recipes():
    try:
        with open(RECIPES) as f:
            return json.load(f)
    except Exception:
        return {}


def save_recipe(host, key, value):
    r = recipes()
    r.setdefault(host, {})[key] = value
    os.makedirs(DATA, exist_ok=True)
    with open(RECIPES, "w") as f:
        json.dump(r, f, indent=1)


def selector_for(el):
    for attr in ("id", "name", "placeholder"):
        if el.get(attr):
            v = el[attr].replace('"', '\\"')
            return f'{el["tag"]}[{attr}="{v}"]'
    return None


def ai_pick_search(page, host):
    """One AI call: which box searches by policy number and which button runs it.
    Saved for this site, so it isn't asked again unless the site changes."""
    key = os.getenv("OPENAI_API_KEY")
    if not key:
        return None
    els = page.evaluate(LIST_JS)
    prompt = ("These are the visible inputs and buttons on an insurance agent portal page. Which input is the box "
              "to search for a policy by POLICY NUMBER, and which element runs that search? "
              'Answer JSON only: {"input": index|null, "button": index|null}\n\n' + json.dumps(els))
    try:
        r = requests.post("https://api.openai.com/v1/chat/completions",
                          headers={"Authorization": f"Bearer {key}"}, timeout=60,
                          json={"model": AI_MODEL, "temperature": 0, "response_format": {"type": "json_object"},
                                "messages": [{"role": "user", "content": prompt}]})
        r.raise_for_status()
        pick = json.loads(r.json()["choices"][0]["message"]["content"])
    except Exception as e:
        log(f"[ai] search pick failed: {e}")
        return None
    by_i = {e["i"]: e for e in els}
    inp = by_i.get(pick.get("input")) if isinstance(pick.get("input"), int) else None
    btn = by_i.get(pick.get("button")) if isinstance(pick.get("button"), int) else None
    found = {"input": selector_for(inp) if inp else None, "button": selector_for(btn) if btn else None}
    if found["input"]:
        save_recipe(host, "search", found)
        log(f"[ai] learned the policy search on {host}: {found}")
        return found
    return None


# ---------------- Signing in ----------------
def _login_frame(page):
    """The page or iframe that holds the sign-in form (some carriers put it in an iframe)."""
    st = page.evaluate(MARK_JS)
    if st["pass"] or st["user"] or st["otp"] or st["asksCode"]:
        return page, st
    for fr in page.frames[1:]:
        try:
            fst = fr.evaluate(MARK_JS)
        except Exception:
            continue
        if fst["pass"] or fst["user"] or fst["otp"]:
            return fr, fst
    return page, st


def _wait_signed_in(page, frame, timeout=12000):
    """After pressing Sign in: wait until the password box is gone (or the page moved on)."""
    url = page.url
    end = time.time() + timeout / 1000
    while time.time() < end:
        page.wait_for_timeout(500)
        live.tick(page)
        try:
            if page.url != url or not frame.evaluate(
                    "() => [...document.querySelectorAll('input[type=password]')].some((i) => i.getClientRects().length > 0)"):
                break
        except Exception:
            break  # the frame went away: the page moved on
    settle(page, 3000)


# A tip like "email is name@x.com" / "username: tpins01": the sign-in uses that name
# (the password always comes from Bitwarden, never from a tip)
TIP_EMAIL_RE = re.compile(r"\b(?:e-?mail|user\s*name|user\s*id|login)\b[^@\n]{0,25}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)", re.I)
TIP_USER_RE = re.compile(r"\b(?:user\s*name|user\s*id|login(?:\s*id)?)\s*(?:is|:|=)\s*[\"']?([\w.@+-]{3,})", re.I)


def _tip_username(*hosts):
    for h in hosts:
        if not h:
            continue
        for tip in reversed(_user_hints(f"https://{h}")):
            note = tip.get("note") or ""
            m = TIP_EMAIL_RE.search(note) or TIP_USER_RE.search(note)
            if m:
                return m.group(1).strip(".,;\"'")
    return None


def _find_cred(host, home_host, carrier):
    """Bitwarden login for this sign-in page: its own site, then the carrier's portal
    site (sign-in often happens on a different address), then the carrier's name.
    A username you gave in a tip for the site wins over Bitwarden's."""
    cred = None
    for h in (host, home_host):
        if h and not cred:
            cred = vault.login_for(h)
    if not cred and carrier:
        cred = vault.login_by_name([carrier])
    user = _tip_username(host, home_host)
    if cred and user and user != cred.get("user"):
        log(f"[login] {site_domain(host or home_host or '')}: using the username from your tip ({user}), "
            f"not the one in Bitwarden '{cred.get('item')}'")
        cred = {**cred, "user": user}
    return cred


def _mfa(fr):
    try:
        return fr.evaluate(MFA_JS)
    except Exception:
        return {"kind": None}


LOGINISH_JS = r"""() => /log-?in|sign-?in|logon|auth|sso|identity|account/i.test(location.href + " " + document.title) ||
  ((document.body && document.body.innerText) || "").trim().length < 200"""


def _wait_for_login_form(page, secs=8):
    """On a page that looks like a sign-in page but shows no form yet, wait for the form."""
    try:
        if not any(fr.evaluate(LOGINISH_JS) for fr in page.frames[:1]):
            return False
    except Exception:
        return False
    end = time.time() + secs
    while time.time() < end:
        live.tick(page)
        page.wait_for_timeout(500)
        fr, st = _login_frame(page)
        if st["pass"] or st["user"] or st["otp"]:
            return True
    return False


def sign_in_if_needed(page, host, carrier, home_host=None):
    """Handles login forms (also username-first and iframe ones), 'send code by email'
    choices and code boxes. Returns (error_or_None, signed_in_now)."""
    did, code_sent_at, pass_tries, user_only, switched = False, None, 0, 0, 0
    waited = False
    for _ in range(8):
        fr, st = _login_frame(page)
        login_host = (urlparse(page.url).hostname or host or "").lower()
        if st["pass"] or st["user"]:
            try:
                cred = _find_cred(login_host, home_host or host, carrier)
            except Exception as e:
                log(f"[vault] {e}")
                return str(e)[:200], did
            if not cred:
                log(f"[login] no Bitwarden login matches {login_host} / {home_host or host} / {carrier}")
                return (f"No Bitwarden login found for {site_domain(login_host)} ({carrier}). Add the login "
                        f"in Bitwarden with that website, or name it after the carrier"), did
            missing = fill_extra_fields(fr, cred)
            if missing and pass_tries >= 1:
                return (f"Sign-in to {site_domain(login_host)} also needs {', '.join(missing)}. In Bitwarden, "
                        f"add a custom field with that name to '{cred['item']}'"), did
            if st["pass"] and pass_tries >= 2:
                return f"Sign-in to {site_domain(login_host)} was rejected (check the password in Bitwarden: {cred['item']})", did
            if st["user"] and not st["pass"]:
                user_only += 1
                if user_only > 2:
                    return f"Sign-in to {site_domain(login_host)} won't take the username ({cred['item']})", did
            if st["user"]:
                human_type(fr.locator("[data-tp=user]").first, cred["user"])
            if st["pass"]:
                time.sleep(random.uniform(0.3, 0.8))
                human_type(fr.locator("[data-tp=pass]").first, cred["pass"])
                pass_tries += 1
            if fr.locator("[data-tp=remember]").count():
                try:
                    fr.locator("[data-tp=remember]").first.check()
                except Exception:
                    pass
            click_or_enter(fr, "[data-tp=go]", "[data-tp=pass]" if st["pass"] else "[data-tp=user]")
            did = True
            log(f"[login] {login_host} with Bitwarden '{cred['item']}'" + ("" if st["pass"] else " (username first)"))
            if st["pass"]:
                _wait_signed_in(page, fr)
                continue
        elif (m := _mfa(fr))["kind"] == "choice" and not code_sent_at:
            # Text / call / authenticator / email: always email
            try:
                if m.get("select"):
                    fr.locator("[data-tpm=emailsel]").first.select_option(label=m["select"])
                elif m.get("radio"):
                    fr.locator("[data-tpm=email]").first.check(force=True)
                else:
                    fr.locator("[data-tpm=email]").first.click()
            except Exception as e:
                log(f"[code] couldn't pick email on {login_host}: {e}")
                return f"{carrier}: couldn't choose email for the verification code", did
            sent_at = time.time() - 5
            page.wait_for_timeout(1200)
            again = fr.evaluate(MARK_JS)  # clicking "Email me" often sends it right away
            if not again["otp"] and fr.locator("[data-tp=go]").count():
                click_or_enter(fr, "[data-tp=go]", None)
            code_sent_at = sent_at
            did = True
            log(f"[code] picked email for the code on {login_host} ({m.get('how')})")
        elif not code_sent_at and m["kind"] == "codeinstead":
            fr.locator("[data-tpm=codeinstead]").first.click()
            code_sent_at = time.time() - 5
            did = True
            log(f"[code] {login_host} sent a sign-in link: asked for a code instead ({m.get('how')})")
        elif m["kind"] == "magiclink" and not code_sent_at:
            # No "code instead" option: open the sign-in link from the email ourselves
            link = email_link(time.time() - 300, login_host, carrier=carrier)
            if not link:
                return f"{carrier}: sign-in link email never arrived", did
            page.goto(link, wait_until="domcontentloaded", timeout=45000)
            code_sent_at = time.time()
            did = True
            log(f"[code] opened the sign-in link from the email for {login_host}")
        elif not code_sent_at and switched < 2 and m["kind"] == "switch":
            fr.locator("[data-tpm=other]").first.click()
            switched += 1
            log(f"[code] the code went to a phone on {login_host}: switching to email ({m.get('how')})")
        elif st["otp"]:
            if st["authApp"] and not code_sent_at:
                code = admin_code(login_host, carrier)
            else:
                code = email_code(code_sent_at or time.time() - 180, login_host, carrier=carrier)
            if not code:
                return f"{carrier}: verification code never arrived", did
            fr.evaluate(MARK_JS)
            box = fr.locator("[data-tp=otp]")
            if not box.count():
                box = fr.locator("input[autocomplete=one-time-code]:visible, input[placeholder*=code i]:visible, "
                                 "input[name*=code i]:visible, input[id*=code i]:visible")
            if not box.count():
                return f"{carrier}: got the code but couldn't find the box to type it in", did
            box.first.click()
            box.first.fill("")
            box.first.press_sequentially(code, delay=random.randint(60, 120))
            log(f"[code] typed the code into {login_host}")
            if fr.locator("[data-tp=remember]").count():
                try:
                    fr.locator("[data-tp=remember]").first.check()
                except Exception:
                    pass
            click_or_enter(fr, "[data-tp=go]", "[data-tp=otp]")
            did = True
            _wait_signed_in(page, fr)
            continue
        else:
            if not did and not waited:
                waited = True
                if _wait_for_login_form(page):  # the form was still loading
                    continue
            return None, did
        settle(page, 3000)
    return f"Still on the sign-in page for {site_domain(urlparse(page.url).hostname or host)}", did


# ---------------- AI agent (finds a policy on a site with no known lookup) ----------------
# Like a person would: search the policy number, open it, click to the billing page.
# What worked is saved per site and replayed with no AI; AI only runs again when
# the saved steps stop working.
OBSERVE_JS = r"""(start) => {
  const vis = (el) => {
    if (!el || el.disabled || !el.getClientRects().length) return false;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== "hidden" && s.opacity !== "0";
  };
  document.querySelectorAll("[data-tpi]").forEach((e) => e.removeAttribute("data-tpi"));
  const els = [...document.querySelectorAll("input, button, select, textarea, a, [role=button], [role=tab], [role=link], [role=menuitem], [onclick]")]
    .filter(vis).filter((e) => !(e.tagName === "INPUT" && /^hidden$/i.test(e.type || ""))).slice(0, 160);
  const out = els.map((e, k) => {
    const i = start + k;  // numbers keep counting across frames
    e.setAttribute("data-tpi", String(i));
    const sel = e.tagName === "SELECT";
    const secret = e.tagName === "INPUT" && /^password$/i.test(e.type || "");
    const r = e.getBoundingClientRect();
    return { i, tag: e.tagName.toLowerCase(), type: sel ? "" : (e.type || ""), id: e.id || "", name: e.getAttribute("name") || "",
      placeholder: e.placeholder || "", aria: e.getAttribute("aria-label") || (e.labels && e.labels[0] ? e.labels[0].innerText.trim().slice(0, 40) : ""),
      text: sel || secret ? "" : (e.innerText || e.value || e.title || e.alt || "").trim().replace(/\s+/g, " ").slice(0, 50),
      options: sel ? [...e.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 30) : undefined,
      selected: sel && e.selectedIndex >= 0 ? (e.options[e.selectedIndex].text || "").trim() : undefined,
      seen: r.bottom > 0 && r.top < innerHeight };
  });
  return { url: location.href, title: document.title, elements: out,
           text: (document.body && document.body.innerText || "").replace(/\s+\n/g, "\n").slice(0, 3500) };
}"""

# Red number tags on everything clickable, only while the AI's screenshot is taken
MARKS_JS = r"""(show) => {
  document.querySelectorAll(".tp-mark").forEach((m) => m.remove());
  if (!show) return;
  for (const e of document.querySelectorAll("[data-tpi]")) {
    const r = e.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    const box = document.createElement("div");
    box.className = "tp-mark";
    box.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;` +
      "border:1px solid rgba(225,29,72,.7);z-index:2147483646;pointer-events:none";
    const tag = document.createElement("div");
    tag.className = "tp-mark";
    tag.textContent = e.getAttribute("data-tpi");
    tag.style.cssText = `position:fixed;left:${Math.max(0, r.left - 3)}px;top:${Math.max(0, r.top - 9)}px;` +
      "z-index:2147483647;background:#e11d48;color:#fff;font:bold 11px/13px Arial;padding:0 3px;border-radius:3px;pointer-events:none";
    document.body.append(box, tag);
  }
}"""

POLICY_PAGE_JS = r"""(policy) => {
  const norm = (s) => (s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const text = document.body && document.body.innerText || "";
  const base = norm((policy || "").replace(/[-\s]\d{2,4}\s*$/, ""));
  const t = norm(text);
  return (t.includes(norm(policy)) || (base.length >= 6 && t.includes(base))) &&
    /amount due|next amount due|payment due|next due|due date|due on|amount outstanding|outstanding invoice|invoice due|current due|minimum due|balance due|past due|installment|next payment|last payment|amount owed/i.test(text);
}"""

FIND_JS = r"""(d) => {
  const vis = (el) => el && el.offsetParent !== null && !el.disabled;
  document.querySelectorAll("[data-tp=r]").forEach((e) => e.removeAttribute("data-tp"));
  let el = null;
  if (d.id && !/\d{5,}/.test(d.id)) el = document.getElementById(d.id);
  if (!vis(el) && d.name) el = document.querySelector(`${d.tag}[name="${CSS.escape(d.name)}"]`);
  if (!vis(el) && d.placeholder) el = document.querySelector(`${d.tag}[placeholder="${CSS.escape(d.placeholder)}"]`);
  const norm = (s) => (s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!vis(el) && d.text === "{policy}" && d.policy) el = [...document.querySelectorAll(d.tag || "a")].find((e) => vis(e) &&
    norm(e.innerText || e.value).includes(norm(d.policy))) || null;
  else if (!vis(el) && d.text) el = [...document.querySelectorAll(d.tag || "*")].find((e) => vis(e) &&
    (e.innerText || e.value || e.title || e.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 50) === d.text) || null;
  if (!vis(el)) return false;
  el.setAttribute("data-tp", "r");
  return true;
}"""


def _observe(page):
    """Numbered buttons/links/boxes from the page AND every frame in it, plus all the text."""
    obs, n = None, 0
    for fr in page.frames:
        try:
            o = fr.evaluate(OBSERVE_JS, n)
        except Exception:
            continue
        if obs is None:
            obs = o
        else:
            obs["elements"] += o["elements"]
        n += len(o["elements"])
        if n >= 220:
            break
    obs = obs or {"url": page.url, "title": "", "elements": []}
    obs["text"] = _page_text(page)[:3500]
    return obs


def _tpi(page, i):
    """The element with number i, in whichever frame it's in."""
    for fr in page.frames:
        try:
            loc = fr.locator(f'[data-tpi="{i}"]')
            if loc.count():
                return loc.first
        except Exception:
            continue
    return page.locator(f'[data-tpi="{i}"]').first


def _ai_shot(page):
    """Screenshot with the number tags on (in frames too), for the AI to look at."""
    def marks(on):
        for fr in page.frames:
            try:
                fr.evaluate(MARKS_JS, on)
            except Exception:
                pass
    try:
        marks(True)
        return _shot(page, 70)
    except Exception:
        return ""
    finally:
        marks(False)


def ai_next_action(policy, names, obs, history, hints="", shot=""):
    """The AI looks at a screenshot of the page (every clickable thing has a red number
    tag) plus the same list in text, and picks ONE next action."""
    key = os.getenv("OPENAI_API_KEY")
    if not key:
        return {"action": "fail", "reason": "OPENAI_API_KEY not set"}
    els = "\n".join(
        f'[{e["i"]}] {e["tag"]}{("/" + e["type"]) if e["type"] else ""} '
        + ("(password box)" if e["type"] == "password" else
           repr(e["text"] or e["placeholder"] or e["aria"] or e["name"] or e["id"]))
        + (f' dropdown, now {e.get("selected")!r}, options: {e["options"]}' if e.get("options") is not None else "")
        + ("" if e.get("seen", True) else "  (below/above the screen: scroll to see it)")
        for e in obs["elements"])
    prompt = (
        (f"INSTRUCTIONS FROM THE AGENCY FOR THIS SITE. Follow them exactly. They come from people who use "
         f"this site every day and they override the general rules below:\n{hints}\n\n" if hints else "")
        + "You operate an insurance AGENT portal in a web browser, like a careful person at a desk. "
        f"Goal: open policy number {policy} (carrier: {', '.join(names)}) and reach the page that shows "
        "THAT policy's billing: amount due and next payment due date.\n"
        "You get a SCREENSHOT of the screen. Every clickable or typeable thing has a small red number tag; "
        "the same numbers are listed in text below. Look at the screenshot to decide.\n"
        "Rules, in this order:\n"
        "1. SIGNED IN FIRST. If the screen shows a sign-in form (username / email / password boxes), answer "
        "login with those box numbers. Never look for or search a policy before you are signed in. Signs you "
        "are signed in: a log out / sign out link, 'Logged in as', the agent's name or number, a dashboard.\n"
        f"2. SEARCH BY THE NUMBER. Every site has a search box (often at the top of the page). Type the full "
        f"policy number {policy} into it "
        "('Policy #', 'Policy Number', 'Quick Search', 'Find', 'Search'), then run the search. Never open a "
        "policy from a recent / list / dashboard just because it's there or first.\n"
        f"3. Most sites first show a list or folder of policies: open only the one whose policy number is "
        f"{policy} (an ending like -00 or -01 is fine). If the results show only other numbers, search again.\n"
        f"4. DONE only when the page shows policy {policy} AND its billing, e.g. 'The next payment is due by "
        "<date> for the amount of <amount>', 'Amount Due', 'Outstanding Invoice Due on', 'Next Installment', "
        "'Current Balance'. The billing summary is often in a side box or corner. If the page shows a "
        "DIFFERENT policy number, it's the wrong policy: go back and search.\n"
        "5. Once the policy is open, LOOK FOR THE DUE DATE LIKE A PERSON: go through the tabs (Summary, "
        "Vehicles, Drivers, Billing / Payments / Payment Schedule), scroll down, expand sections. If there is "
        "no due date (paid in full), the renewal / expiration date is what to find. Never give up while the policy is open and you "
        "haven't tried the billing tab and scrolling. If the page is still loading, wait. Don't repeat an "
        "action that changed nothing.\n"
        "6. Use as few steps as possible. If a past example below shows a shorter way, do it that way. Move "
        "around by clicking on the site; don't use goto to jump to other websites.\n"
        "7. The agency is licensed only in Texas: whenever a page asks for a state, choose Texas (TX).\n"
        "Answer JSON only, one of:\n"
        '{"action":"login","user":N|null,"pass":N|null,"submit":N|null}  (sign-in form: give the box numbers; '
        "the computer types the saved username and password itself)\n"
        '{"action":"click","i":N}\n'
        '{"action":"type","i":N,"text":"...","enter":true|false}   (never a password)\n'
        '{"action":"select","i":N,"option":"exact option text"}   (for a dropdown)\n'
        '{"action":"scroll","dir":"down"|"up"}\n'
        '{"action":"wait"}   (page still loading)\n'
        '{"action":"goto","url":"https://..."}\n'
        '{"action":"back"}\n'
        '{"action":"done"}\n'
        '{"action":"fail","reason":"..."}  (policy not found, or the site can\'t do it)\n\n'
        + f"Your previous actions:\n{chr(10).join(history[-10:]) or '(none)'}\n\n"
        f"URL: {obs['url']}\nTitle: {obs['title']}\n\nPage text (start):\n{obs['text']}\n\n"
        + (f"Billing lines found anywhere on this page (scroll to see them):\n" + "\n".join(obs["due"]) + "\n\n"
           if obs.get("due") else "")
        + 
        f"Numbered elements:\n{els}"
    )
    content = [{"type": "text", "text": prompt}]
    if shot:
        content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{shot}", "detail": os.getenv("DUE_SHOT_DETAIL", "high")}})
    try:
        r = requests.post("https://api.openai.com/v1/chat/completions",
                          headers={"Authorization": f"Bearer {key}"}, timeout=90,
                          json={"model": os.getenv("DUE_AGENT_MODEL", "gpt-4.1-mini"), "temperature": 0,
                                "response_format": {"type": "json_object"},
                                "messages": [{"role": "user", "content": content}]})
        r.raise_for_status()
        return json.loads(r.json()["choices"][0]["message"]["content"])
    except Exception as e:
        return {"action": "fail", "reason": f"AI error: {e}"[:200]}


def _other_policies(text, policy):
    """Policy numbers on the page that look like ours but aren't (EAL1942573 vs EAL1926075)."""
    p = _norm_js(policy)
    pre = re.match(r"[A-Z]*", p).group(0)
    if pre:
        pat = rf"\b{re.escape(pre[:2])}[A-Z]*-?\d{{{max(5, len(p) - len(pre) - 3)},}}[-0-9A-Z]*\b"
    else:
        pat = rf"\b\d{{{max(6, len(p) - 2)},{len(p) + 2}}}\b"
    out = []
    for m in re.findall(pat, (text or "").upper()):
        if not _policy_in(policy, m) and m not in out:
            out.append(m)
    return out


def _human_scroll(page, direction=1):
    _human_move(page, random.uniform(300, 900), random.uniform(250, 550))
    for _ in range(random.randint(3, 6)):
        page.mouse.wheel(0, direction * random.randint(90, 180))
        time.sleep(random.uniform(0.06, 0.2))
    settle(page, 1500)


def _ai_login(page, act, by_i, host, carrier):
    """The AI pointed at the sign-in boxes: type the Bitwarden login into them like a person.
    The password never goes to the AI. Returns a problem or None."""
    login_host = (urlparse(page.url).hostname or host or "").lower()
    try:
        cred = _find_cred(login_host, host, carrier)
    except Exception as e:
        return str(e)[:120]
    if not cred:
        return f"no Bitwarden login for {site_domain(login_host)}"
    u, p, s = (by_i.get(act.get(k)) for k in ("user", "pass", "submit"))
    if not u and not p:
        return "login needs the username or password box number"
    if p and p.get("type") != "password":
        return f"[{p['i']}] isn't a password box"
    missing = fill_extra_fields(page, cred)
    if missing:
        log(f"[login] {site_domain(login_host)}: no Bitwarden field for {', '.join(missing)}")
    if u:
        human_type(_tpi(page, u["i"]), cred["user"])
        time.sleep(random.uniform(0.5, 1.1))
    if p:
        human_type(_tpi(page, p["i"]), cred["pass"])
        time.sleep(random.uniform(0.4, 0.9))
    if s:
        human_click(_tpi(page, s["i"]))
    else:
        _tpi(page, (p or u)["i"]).press("Enter")
    log(f"[login] {site_domain(login_host)}: signed in where the AI pointed ({cred['item']})")
    settle(page, 5000)
    return None


def _ai_wait(page, fn, *args):
    """Run an AI call in the background and keep the live view / Take control
    responsive while it thinks (nothing has been done on the page yet, so a
    Take control here loses nothing)."""
    box = {}
    th = threading.Thread(target=lambda: box.setdefault("r", fn(*args)), daemon=True)
    th.start()
    deferred, live.defer = live.defer, False
    try:
        while th.is_alive():
            live.tick(page)
            th.join(0.3)
    finally:
        live.defer = deferred
    return box.get("r") or {"action": "fail", "reason": "AI gave no answer"}


def _desc(e):
    return {k: e[k] for k in ("tag", "id", "name", "placeholder", "text")}

SIGNED_OUT_JS = r"""() => {
  const vis = (e) => e.getClientRects().length > 0;
  const words = [...document.querySelectorAll("a, button, [role=button], input[type=submit]")].filter(vis)
    .map((e) => (e.innerText || e.value || "").trim().toLowerCase()).filter((t) => t && t.length < 30);
  if (words.some((t) => /^(log ?out|sign ?out|log ?off)$/.test(t))) return false;
  return words.some((t) => /^(agent |producer )?(log ?in|sign ?in)( here| now)?$/.test(t));
}"""


def _signed_out(page):
    """A sign-in form, or a home page with a Log in button and no Log out: not signed in yet."""
    if _on_login(page):
        return True
    for fr in page.frames:
        try:
            if fr.evaluate(SIGNED_OUT_JS):
                return True
        except Exception:
            continue
    return False


def _do_step(ctx, page, step, policy):
    """Run one saved/AI step. Returns the page now in front (a click may open a new tab)."""
    before = len(ctx.pages)
    if step["do"] == "goto":
        page.goto(step["url"], wait_until="domcontentloaded", timeout=45000)
    elif step["do"] == "back":
        page.go_back(wait_until="domcontentloaded", timeout=30000)
    else:
        loc = None
        until = time.time() + float(os.getenv("DUE_STEP_WAIT_SEC", "15"))
        while loc is None:  # slow sites: give the button time to show up before calling it broken
            for fr in page.frames:  # the button may be inside a frame
                try:
                    if fr.evaluate(FIND_JS, {**step["target"], "policy": policy}):
                        loc = fr.locator("[data-tp=r]").first
                        break
                except Exception:
                    continue
            if loc is None:
                if time.time() > until:
                    break
                _wait_live(page, 0.5)
        if loc is None:
            raise RuntimeError(f"step target not found: {step['target']}")
        if step["do"] == "select":
            loc.select_option(label=step["option"])
        elif step["do"] == "type":
            human_type(loc, step["text"].replace("{policy}", policy))
            if step.get("enter"):
                loc.press("Enter")
        else:
            human_click(loc)
    settle(page, 3000)
    if len(ctx.pages) > before:
        newest = ctx.pages[-1]
        settle(newest, 3000)
        return newest
    return page


def _label_of(near):
    """The words in a circled spot that stay the same for every policy ('Next Payment Due'),
    not the date or amount that change."""
    for part in (near or "").split(" | "):
        part = part.strip().rstrip(":").strip()
        if len(re.findall(r"[A-Za-z]{3,}", part)) >= 1 and not re.search(r"\d{3,}", part) and 3 <= len(part) <= 60:
            return part
    return ""


def _marked_labels(url):
    """Labels from spots you marked on this site ('Outstanding Invoice Due on')."""
    out = []
    for h in _user_hints(url):
        lab = _label_of(h.get("near") or "")
        if lab and lab not in out:
            out.append(lab)
    return out


FIND_LABEL_JS = r"""(labels) => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walk.nextNode())) {
    const t = norm(n.textContent);
    if (!t) continue;
    const hit = labels.find((l) => t.includes(norm(l)));
    if (!hit) continue;
    let box = n.parentElement;
    for (let k = 0; k < 4 && box && (box.innerText || "").length < 80; k++) box = box.parentElement;
    const el = n.parentElement;
    if (!el || el.getBoundingClientRect().width === 0) continue;
    el.scrollIntoView({ block: "center" });
    return { label: hit, text: ((box && box.innerText) || t).replace(/\s+/g, " ").trim().slice(0, 300) };
  }
  return null;
}"""


def _find_mark(page):
    """Scroll to the spot you circled before on this site. Returns what's written there, or None."""
    labels = _marked_labels(page.url)
    if not labels:
        return None
    for fr in page.frames:
        try:
            hit = fr.evaluate(FIND_LABEL_JS, labels)
        except Exception:
            continue
        if hit:
            return hit
    return None


def _policy_in(policy, text):
    """The policy number is on the page, with or without its ending (AIM25351304 vs AIM25351304-00)."""
    t, p = _norm_js(text), _norm_js(policy)
    base = _norm_js(re.sub(r"[-\s]\d{2,4}\s*$", "", (policy or "").strip()))
    if bool(p) and (p in t or (len(base) >= 6 and base in t)):
        return True
    # Some carriers add a digit at the front of the number (United: TXY-1034163 -> TXY-11034163).
    # astral then checks the customer's name, so a different customer's policy still gets caught.
    m = re.fullmatch(r"([A-Z]*)(\d{6,})", p) or re.fullmatch(r"([A-Z]*)(\d{6,})", base)
    if m:
        pre, dig = m.groups()
        for extra in re.findall(rf"{pre}(\d{{1,2}}){dig}", t):
            if extra:
                return True
    return False


def _page_text(page):
    """Words on the page AND inside its frames (Excellent and others show the policy in a frame)."""
    out = []
    for fr in page.frames:
        try:
            out.append(fr.evaluate("() => (document.body && document.body.innerText) || ''") or "")
        except Exception:
            pass
    return "\n".join(out)


def _on_policy_page(page, policy):
    try:
        text = _page_text(page)
        if not _policy_in(policy, text):
            return False
        labels = _marked_labels(page.url)
        if labels:  # you circled where the due date is on this site: that spot must be showing
            return any(l.lower() in text.lower() for l in labels)
        return _has_due(text)
    except Exception:
        return False


BILLING_RE = re.compile(r"amount due|next amount due|payment due|next due|due date|due on|amount outstanding|outstanding invoice|invoice due|current due|minimum due|balance due|past due|installment|next payment|last payment|amount owed|"
                        r"current due|minimum due|balance due", re.I)


_DATE = (r"(?:\d{1,2}/\d{1,2}/\d{2,4}|\d{4}-\d{2}-\d{2}|"
         r"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})")
_DUE_WORDS = r"(?:due|next payment|next installment|installment|amount owed|balance|invoice|payment schedule)"
DUE_DATE_RE = re.compile(rf"{_DUE_WORDS}[\s\S]{{0,120}}?{_DATE}|{_DATE}[^\n]{{0,40}}?{_DUE_WORDS}", re.I)


def _has_due(text):
    """A due / payment word with a date right next to it: the billing info is really showing."""
    return bool(DUE_DATE_RE.search(text or ""))


def _due_lines(text, n=8):
    """Billing lines anywhere on the page (also below the screen), for the AI to look at."""
    out = []
    for line in (text or "").splitlines():
        line = line.strip()
        if line and len(line) < 200 and re.search(_DUE_WORDS, line, re.I) and line not in out:
            out.append(line)
        if len(out) >= n:
            break
    return out


# Tabs / links where carriers keep the due date. Tried in this order once the policy is open.
DIG_TABS = ["Billing", "Billing & Payments", "Billing and Payments", "Payments", "Payment Schedule",
            "Billing Summary", "Billing Information", "Installments", "Account Summary", "Billing History", "Invoices",
            # then the rest of the policy, like a person looking through every tab
            "Summary", "Policy Summary", "Overview", "Policy Details", "Policy Info", "Coverages", "Coverage",
            "Vehicles", "Drivers", "Renewal", "History", "Transactions"]


def _scroll_all(page):
    for fr in page.frames:
        try:
            fr.evaluate(SCROLL_ALL_JS)
        except Exception:
            pass
        live.tick(page)


def _dig_for_due(page):
    """On the policy but no due date yet: scroll, then open the tabs one by one (Billing
    first, then Summary, Vehicles, Drivers...) and scroll each, like a person, until a due
    date shows. Returns the tab that showed it (for the saved steps), "" if scrolling alone
    found it, or None."""
    _scroll_all(page)
    if _has_due(_page_text(page)):
        return ""
    tried = 0
    for name in DIG_TABS:
        if tried >= 8:
            break
        hit = None
        for fr in page.frames:
            try:
                hit = fr.evaluate(CLICK_TAB_JS, [name])
            except Exception:
                hit = None
            if hit:
                break
        if not hit:
            continue
        tried += 1
        live.say(f"Looking in the {hit} tab for the due date", page)
        settle(page, 3500)
        _scroll_all(page)
        if _has_due(_page_text(page)):
            log(f"[agent] found the due date in the {hit} tab")
            return hit
    log(f"[agent] looked through {tried} tabs, no due date yet")
    return None


def _portal_override(names):
    """DUE_PORTALS on Railway: {"EXCELLENT": "https://isiapp.excellentins.com/..."} (a word of the
    carrier's name -> where to start). Wins over everything else."""
    try:
        table = json.loads(os.getenv("DUE_PORTALS") or "{}")
    except Exception:
        return None
    joined = " ".join(_norm_js(n) for n in names or [])
    for key, url in table.items():
        if _norm_js(key) and _norm_js(key) in joined and str(url).startswith("https://"):
            return url
    return None


def _root(url):
    u = urlparse(url or "")
    return f"{u.scheme}://{u.netloc}/" if u.scheme and u.netloc else url


def _compact(steps):
    """Drop wasted steps before saving: a step undone by Back, the same click twice in a row,
    and typing that was typed over later in the same box."""
    out = []
    for st in steps:
        if st.get("do") == "back" and out and not out[-1].get("login"):
            out.pop()
            continue
        if out and st.get("do") == "click" and out[-1].get("do") == "click" and out[-1].get("target") == st.get("target"):
            continue
        if st.get("do") == "type":
            out = [o for o in out if not (o.get("do") == "type" and o.get("target") == st.get("target")
                                          and not o.get("enter"))]
        out.append(st)
    # A detour that came back to a click taken before (Billing > Summary > Billing): drop the detour
    i = 0
    while i < len(out):
        st = out[i]
        if st.get("do") == "click" and not st.get("login"):
            for j in range(len(out) - 1, i, -1):
                if out[j].get("do") == "click" and out[j].get("target") == st.get("target"):
                    del out[i:j]
                    break
        i += 1
    return out


def _ai_trim(steps):
    """The AI looks over the steps before they're saved and drops the ones that weren't
    needed. If the shorter list stops working, the next policy's run learns it again."""
    key = os.getenv("OPENAI_API_KEY")
    if not key or len(steps) <= 3:
        return steps
    lines = "\n".join(f"{n}. {_step_words(st)}" for n, st in enumerate(steps, 1))
    try:
        r = requests.post("https://api.openai.com/v1/chat/completions",
                          headers={"Authorization": f"Bearer {key}"}, timeout=25,
                          json={"model": os.getenv("DUE_AGENT_MODEL", "gpt-4.1-mini"), "temperature": 0,
                                "response_format": {"type": "json_object"},
                                "messages": [{"role": "user", "content": (
                                    "These are the steps taken on an insurance agent website, after signing in, to "
                                    "open one policy and reach the page with its due date. Remove the steps that "
                                    "weren't needed: detours, wrong clicks, repeated searches, tabs opened and left, "
                                    "a menu opened and then closed. Keep the order. Always keep typing the policy "
                                    "number, running the search (button or Enter), opening the policy result, any "
                                    "menu click needed to reach the search box, and the last click that showed the "
                                    "billing. When unsure, keep the step. "
                                    'Answer JSON only: {"keep":[step numbers]}\n\n' + lines)}]})
        r.raise_for_status()
        keep = json.loads(r.json()["choices"][0]["message"]["content"]).get("keep") or []
        keep = sorted({int(k) for k in keep if 1 <= int(k) <= len(steps)})
    except Exception as e:
        log(f"[learn] couldn't trim the steps: {str(e)[:80]}")
        return steps
    must = {n for n, st in enumerate(steps, 1)
            if st.get("text") == "{policy}" or (st.get("target") or {}).get("text") == "{policy}"}
    keep = sorted(set(keep) | must | {len(steps)})
    if len(keep) < len(steps):
        log(f"[learn] trimmed the saved steps from {len(steps)} to {len(keep)}")
    return [steps[n - 1] for n in keep]


def _reset_learning():
    """DUE_RESET_LEARNING on Railway (any value but 0): forget every saved step, tip, mark and
    remembered website on this computer, once per value (set it to 2 to reset again later)."""
    stamp = os.getenv("DUE_RESET_LEARNING", "0").strip()
    if stamp in ("", "0"):
        return
    data = recipes()
    if data.get("_reset") == stamp:
        return
    os.makedirs(DATA, exist_ok=True)
    with open(RECIPES, "w") as f:
        json.dump({"_migrated": True, "_reset": stamp}, f)  # _migrated: don't re-send old steps to astral
    _lesson_cache.clear()
    log(f"[learn] RESET: forgot all saved steps, tips, marks and websites on this computer ({stamp})")


def shows_billing(result, policy):
    text = result.get("text") or ""
    return bool(policy) and _policy_in(policy, text) and bool(BILLING_RE.search(text))


SIGNIN_TROUBLE = re.compile(r"bitwarden|rejected|code|authenticator", re.I)


# ---------------- "Ask Amber" help mode ----------------
# When the AI is stuck (sign-in it can't finish, policy it can't find, site it
# doesn't know), the worker pauses, texts the admin, and shows the live browser
# on the Due-date Reminders page. Clicks and typing there drive this browser; the
# steps are saved per site so next time no help (and no AI) is needed.
# 0 (default) = wait until someone takes over; it only moves on when you press Skip / Site is down
HELP_WAIT_MIN = int(os.getenv("DUE_HELP_WAIT_MIN", "0"))
HELP_KEYS = {"Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowDown", "ArrowUp", "ArrowLeft",
             "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"}
_help_snooze_until = 0.0

POINT_JS = r"""([x, y]) => {
  let el = document.elementFromPoint(x, y);
  if (!el) return null;
  if (el.tagName === "IFRAME" || el.tagName === "FRAME") return { frame: true };  // look inside it
  el = el.closest("a, button, input, select, textarea, label, [role=button], [role=tab], [role=link], [role=menuitem], [onclick], tr, li");
  if (!el) return null;  // clicked empty space: do it, but don't save it as a step
  const sel = el.tagName === "SELECT";
  return { tag: el.tagName.toLowerCase(), id: el.id || "", name: el.getAttribute("name") || "",
    placeholder: el.placeholder || "",
    text: sel ? "" : (el.innerText || el.value || el.title || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 50),
    full: sel ? "" : (el.innerText || "").replace(/\s+/g, " ").slice(0, 400),
    options: sel ? [...el.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 60) : null,
    label: sel ? ((el.labels && el.labels[0] && el.labels[0].innerText.trim()) || el.getAttribute("aria-label") || el.name || "").slice(0, 60) : "" };
}"""

# Text inside a box you drew on the screen (so the AI knows what to look for)
MARK_TEXT_JS = r"""([x1, y1, x2, y2]) => {
  const out = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walk.nextNode()) && out.length < 40) {
    const t = n.textContent.replace(/\s+/g, " ").trim();
    if (!t) continue;
    const r = document.createRange(); r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    if (b.width && b.right >= x1 && b.left <= x2 && b.bottom >= y1 && b.top <= y2) out.push(t);
  }
  return out.join(" | ").slice(0, 300);
}"""

FOCUS_JS = r"""() => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  return { tag: el.tagName.toLowerCase(), id: el.id || "", name: el.getAttribute("name") || "",
    placeholder: el.placeholder || "", text: "", secret: (el.type || "").toLowerCase() === "password" };
}"""


def _mark_text(page, box):
    """Words inside the spot you circled, in the page or a frame under it."""
    out = []
    for fr in page.frames:
        try:
            off = (0, 0)
            if fr != page.main_frame:
                b = fr.frame_element().bounding_box()
                if not b:
                    continue
                off = (b["x"], b["y"])
            t = fr.evaluate(MARK_TEXT_JS, [box[0] - off[0], box[1] - off[1], box[2] - off[0], box[3] - off[1]])
            if t:
                out.append(t)
        except Exception:
            continue
    return " | ".join(out)[:300]


def _point(page, x, y):
    """What you clicked at (x, y), looking inside frames too (the button, not 'the frame')."""
    desc = page.evaluate(POINT_JS, [x, y])
    if not (desc and desc.get("frame") is True and len(desc) == 1):
        return desc
    for fr in page.frames[1:]:
        try:
            box = fr.frame_element().bounding_box()
        except Exception:
            continue
        if box and box["x"] <= x <= box["x"] + box["width"] and box["y"] <= y <= box["y"] + box["height"]:
            d = fr.evaluate(POINT_JS, [x - box["x"], y - box["y"]])
            if d and len(d) > 1:
                d["frame"] = True
                return d
            return None
    return None


def _on_login(page):
    """A password box is showing (page or frame): this step is part of signing in."""
    for fr in page.frames:
        try:
            if fr.evaluate("() => [...document.querySelectorAll('input[type=password]')]"
                           ".some((i) => i.getClientRects().length > 0)"):
                return True
        except Exception:
            continue
    return False


_cdp = {}  # page -> its DevTools session, for fast screenshots


def _shot(page, quality=45):
    """Screenshot for the admin page, fast. Playwright's page.screenshot waits for fonts
    and a quiet page (up to 30s on busy carrier sites), which froze the live view and
    made Take control show "Waiting for the screen". Chrome's own capture doesn't wait."""
    try:
        if page.is_closed():
            return ""
    except Exception:
        return ""
    try:
        cdp = _cdp.get(id(page))
        if cdp is None:
            cdp = page.context.new_cdp_session(page)
            _cdp.clear() if len(_cdp) > 20 else None
            _cdp[id(page)] = cdp
        r = cdp.send("Page.captureScreenshot", {"format": "jpeg", "quality": quality})
        if r and r.get("data"):
            return r["data"]
    except Exception:
        _cdp.pop(id(page), None)
    try:
        return base64.b64encode(page.screenshot(type="jpeg", quality=40, timeout=4000,
                                                animations="disabled", caret="hide")).decode()
    except Exception:
        return ""


def ask_for_help(ctx, page, task, question, forced=False):
    """Returns (result, page, steps). result: done | skip | timeout | snoozed.
    forced: the admin pressed Take control (no snooze, no text message)."""
    global _help_snooze_until
    if not forced and HELP_WAIT_MIN > 0 and time.time() < _help_snooze_until:
        return "snoozed", page, []
    if not forced and page.url.startswith("http"):
        check_down(page)  # a site in maintenance isn't something you can help with
    live.paused = True
    live.say(("Your turn: " if forced else "Waiting for your help: ") + question[:150], page)
    try:
        return _help_loop(ctx, page, task, question, forced)
    finally:
        live.paused = False
        live.say("Back to work", None)


def _follow_tip(ctx, page, task, tip, steps, hid):
    """You typed a tip on the help screen: the AI does it right now, on this page, while you
    watch (up to 8 actions), and remembers it for this site. What it does is saved like your
    own clicks, so next time it's part of the way."""
    policy, names = task.get("policy") or "", task.get("names") or []
    history = [f"(the person helping you just said: {tip!r}. Do exactly that now, on this page)"]
    rules = (f"THE PERSON HELPING YOU JUST SAID: {tip}\nDo exactly that now, one action at a time. When it's "
             "done (or the page shows the policy's billing), answer done.\n" + (site_hints(page.url) or ""))

    def show(note):
        try:
            api("/reminders/help/frame", {"id": hid, "url": page.url, "title": f"AI: {note}"[:200],
                                          "screenshot": _shot(page)}, tries=1, timeout=15)
        except Exception:
            pass

    for n in range(8):
        show(f"following your tip ({n + 1}): {tip}")
        try:
            obs = _observe(page)
            obs["due"] = _due_lines(_page_text(page))
            act = ai_next_action(policy, names, obs, history, rules, _ai_shot(page))
        except Exception as e:
            log(f"[tip] AI couldn't read the page: {str(e)[:100]}")
            break
        kind = act.get("action")
        log(f"[tip] {tip!r} -> {json.dumps(act)[:160]}")
        by_i = {e["i"]: e for e in obs["elements"]}
        try:
            if kind == "login":  # a sign-in form: type the login (your tip's username, Bitwarden's password)
                problem = _ai_login(page, act, by_i, urlparse(page.url).hostname or "", names[0] if names else "")
                history.append("login" + (f"  -> {problem}" if problem else ""))
                continue
            if kind in ("done", "fail", None):
                break
            if kind == "wait":
                settle(page, 3000)
                history.append("wait")
            elif kind == "scroll":
                _human_scroll(page, -1 if act.get("dir") == "up" else 1)
                history.append(f"scroll {act.get('dir') or 'down'}")
            elif kind == "back":
                page.go_back(wait_until="domcontentloaded", timeout=30000)
                steps.append({"do": "back"})
                history.append("back")
                settle(page, 2500)
            elif kind in ("click", "type", "select"):
                el = by_i.get(act.get("i"))
                if not el or (kind == "type" and el.get("type") == "password"):
                    history.append(f"(can't use element {act.get('i')})")
                    continue
                step = {"do": kind, "target": _desc(el)}
                loc = _tpi(page, el["i"])
                before = len(ctx.pages)
                if kind == "click":
                    if _norm_js(policy) and _norm_js(policy) in _norm_js(el["text"]):
                        step["target"] = {**step["target"], "id": "", "text": "{policy}"}
                    human_click(loc)
                elif kind == "type":
                    text = str(act.get("text") or "")
                    step.update(text="{policy}" if _norm_js(text) == _norm_js(policy) else text,
                                enter=bool(act.get("enter")))
                    human_type(loc, text)
                    if act.get("enter"):
                        loc.press("Enter")
                else:
                    opt = str(act.get("option") or "")
                    if el.get("options") is None or opt not in el["options"]:
                        history.append(f"(pick one of the dropdown's options, not {opt!r})")
                        continue
                    step["option"] = opt
                    loc.select_option(label=opt)
                steps.append(step)
                history.append(f"{kind} [{el['i']}] {el['text'] or el['placeholder'] or el['name']!r}")
                settle(page, 3000)
                if len(ctx.pages) > before:
                    page = ctx.pages[-1]
                    settle(page, 3000)
            else:
                break
        except Exception as e:
            history.append(f"  -> failed: {str(e)[:80]}")
    show(f"did your tip: {tip}. Press Done if the due date shows, or type another tip")
    return page


def _help_loop(ctx, page, task, question, forced):
    global _help_snooze_until
    hid = task["id"]
    policy = task.get("policy") or ""
    names = task.get("names") or []
    opened = api("/reminders/help/open", {"id": hid, "computer": NAME, "carrier": names[0] if names else "",
                                          "policy": policy, "question": question, "url": page.url,
                                          "screenshot": _shot(page), "quiet": forced,
                                          "kind": task.get("type") or ""}) or {}
    if opened.get("busy"):  # one question at a time: you're already helping another screen
        log(f"[help] another screen is waiting for you: {policy} goes back in line")
        raise HelpBusy()
    log(f"[help] asking for help: {question}")
    wait = HELP_WAIT_MIN * 60 if HELP_WAIT_MIN > 0 else float("inf")
    steps, deadline, last_frame = [], time.time() + wait, time.time()
    hints_given = task.setdefault("_hints_given", [])
    choose = None  # a dropdown the admin clicked: its options, shown on the admin page
    last_act, npages = 0.0, len(ctx.pages)
    while time.time() < deadline:
        log_beat()  # waiting for you isn't "stuck"
        # A click opened a new tab (or the tab closed): show the one in front
        if len(ctx.pages) > npages or page.is_closed():
            page = ctx.pages[-1]
            last_frame = 0
        npages = len(ctx.pages)
        try:
            acts = api("/reminders/help/take", {"id": hid}, tries=2, timeout=15).get("actions") or []
        except Exception:
            acts = []
        if acts:
            last_act = time.time()
        for a in acts:
            deadline = max(deadline, time.time() + wait)  # someone is helping
            t = a.get("type")
            if t == "down":  # admin looked and says the site is down
                api("/reminders/help/close", {"id": hid, "status": "down"})
                log("[help] admin says the site is down")
                raise SiteDown(f"{site_domain(urlparse(page.url).hostname or '')} marked down from the admin page")
            if t in ("done", "skip", "resume"):  # resume = "Let AI continue" from here
                api("/reminders/help/close", {"id": hid, "status": t})
                log(f"[help] {t} ({len(steps)} steps)")
                return t, page, steps
            try:
                if t == "click":
                    x, y = float(a["x"]), float(a["y"])
                    desc = _point(page, x, y)
                    login_now = _on_login(page)
                    if desc and desc.get("options") is not None:
                        # A dropdown's list is drawn outside the page, so it never shows in the
                        # screenshot: send its options to the admin page to pick from instead
                        choose = {"x": x, "y": y, "label": desc.get("label") or "", "options": desc["options"]}
                        last_frame = 0
                        continue
                    full = ""
                    if desc:
                        desc.pop("options", None)
                        desc.pop("label", None)
                        full = desc.pop("full", "") or ""
                    before = len(ctx.pages)
                    page.mouse.move(x - 3, y - 2)
                    page.mouse.click(x, y, delay=random.randint(30, 70))
                    if desc and (desc["id"] or desc["name"] or desc["placeholder"] or desc["text"]):
                        st = {"do": "click", "target": desc, "login": login_now}
                        if policy and _policy_in(policy, full or desc["text"] or ""):
                            # A row/link showing this policy: found by the number next time
                            st["target"] = {**desc, "id": "", "text": "{policy}"}
                        steps.append(st)
                    time.sleep(0.15)  # no waiting for the page: new screens stream in right after
                elif t == "select":
                    x, y, value = float(a["x"]), float(a["y"]), str(a.get("value") or "")
                    desc = page.evaluate(POINT_JS, [x, y])
                    page.evaluate("""([x, y]) => { document.querySelectorAll("[data-tps]").forEach((e) => e.removeAttribute("data-tps"));
                        const el = document.elementFromPoint(x, y); const s = el && el.closest("select"); if (s) s.setAttribute("data-tps", "1"); }""", [x, y])
                    page.locator("[data-tps]").first.select_option(label=value)
                    choose = None
                    if desc:
                        desc.pop("options", None)
                        desc.pop("label", None)
                        desc.pop("full", None)
                        steps.append({"do": "select", "target": desc, "option": value})
                    time.sleep(0.15)
                elif t == "type":
                    text = str(a.get("text") or "")
                    focused = page.evaluate(FOCUS_JS)
                    for ch in text:  # one key at a time, at your own typing speed
                        page.keyboard.type(ch)
                        time.sleep(random.uniform(0.015, 0.045))
                    if focused and not focused.pop("secret", False):
                        prev = steps[-1] if steps and steps[-1]["do"] == "type" and steps[-1]["target"] == focused else None
                        full = (prev["text"] if prev and prev["text"] != "{policy}" else (policy if prev else "")) + text
                        st = {"do": "type", "target": focused, "login": _on_login(page),
                              "text": "{policy}" if policy and _norm_js(full) == _norm_js(policy) else full}
                        if prev:
                            steps[-1] = st
                        else:
                            steps.append(st)
                elif t == "key" and a.get("key") in HELP_KEYS:
                    page.keyboard.press(a["key"])
                    if a["key"] == "Enter" and steps and steps[-1]["do"] == "type":
                        steps[-1]["enter"] = True
                    if a["key"] == "Backspace" and steps and steps[-1]["do"] == "type" and steps[-1]["text"] != "{policy}":
                        steps[-1]["text"] = steps[-1]["text"][:-1]
                elif t == "goto" and str(a.get("url") or "").startswith("http"):
                    page.goto(a["url"], wait_until="commit", timeout=45000)
                    steps.append({"do": "goto", "url": a["url"]})
                elif t == "scroll":
                    if a.get("x") is not None and a.get("y") is not None:
                        page.mouse.move(float(a["x"]), float(a["y"]))  # scroll the part under the mouse
                    page.mouse.wheel(0, max(-3000.0, min(3000.0, float(a.get("dy") or 500))))
                    time.sleep(0.15)
                elif t == "back":
                    page.go_back(wait_until="commit", timeout=30000)
                    steps.append({"do": "back"})
                elif t == "hint":  # a tip typed on the admin page: remembered, and done right now
                    tip = str(a.get("text") or "").strip()
                    add_hint(page.url, tip)
                    hints_given.append(tip)
                    page = _follow_tip(ctx, page, task, tip, steps, hid)
                    last_frame = 0
                elif t == "mark":  # you drew around something: remember what's in that spot
                    box = [float(a["x"]), float(a["y"]), float(a.get("x2") or a["x"]), float(a.get("y2") or a["y"])]
                    box = [min(box[0], box[2]), min(box[1], box[3]), max(box[0], box[2]), max(box[1], box[3])]
                    near = _mark_text(page, box)
                    add_hint(page.url, str(a.get("text") or "").strip() or "The billing information is here", near)
                    hints_given.append(f"{a.get('text') or 'look here'} (near: {near[:120]})")
            except Exception as e:
                log(f"[help] action {t} failed: {e}")
        busy = time.time() - last_act < 8  # you're using it: stream the screen fast
        if acts or time.time() - last_frame > (0.3 if busy else 1.2):
            try:
                title = page.title()
            except Exception:
                title = ""
            try:
                api("/reminders/help/frame", {"id": hid, "url": page.url, "title": title,
                                              "screenshot": _shot(page), "select": choose}, tries=1, timeout=10)
            except Exception:
                pass
            last_frame = time.time()
        time.sleep(0.05 if busy else 0.25)
    api("/reminders/help/close", {"id": hid, "status": "timeout"})
    if forced:
        return "timeout", page, steps
    _help_snooze_until = time.time() + 60 * 60
    log("[help] nobody answered; won't ask again for an hour")
    return "timeout", page, steps


# ---------------- Lessons: what people (and the AI) did on each site ----------------
# Every help session and every AI run that reached the policy is saved in astral
# (Carriers page > Learned). The AI is shown the last few as examples, and the newest
# one that works for any policy is replayed with no AI. Delete a wrong one there.
_lesson_cache = {}


def _lessons(site):
    hit = _lesson_cache.get(site)
    if hit and time.time() - hit[0] < 120:  # other screens learn too: refresh every 2 minutes
        return hit[1]
    try:
        out = api("/reminders/lessons", {"site": site}, tries=2)
    except Exception as e:
        log(f"[learn] couldn't load lessons for {site}: {str(e)[:100]}")
        out = None
    _lesson_cache[site] = (time.time(), out)
    return out


def _saved_steps(site, key):
    les = _lessons(site)
    if les is None:  # astral unreachable: use the copy on this disk
        return recipes().get(site, {}).get(key)
    return (les.get("replay") or {}).get(key)


def _step_words(s):
    t = s.get("target") or {}
    what = t.get("text") or t.get("placeholder") or t.get("name") or t.get("id") or "?"
    if what == "{policy}":
        what = "the result showing the policy number"
    where = (" (on the sign-in page)" if s.get("login") else "") + (" (inside a frame)" if t.get("frame") else "")
    if s.get("do") == "type":
        txt = ("the policy number" if s.get("text") == "{policy}" else
               "the sign-in details" if s.get("login") else repr(s.get("text")))
        return f"typed {txt} into {what!r}" + (" and pressed Enter" if s.get("enter") else "") + where
    if s.get("do") == "click":
        return f"clicked {what!r}{where}"
    if s.get("do") == "select":
        return f"picked {s.get('option')!r} in {what!r}{where}"
    if s.get("do") == "goto":
        return f"went to {s.get('url')}"
    return "went back"


def _lessons_text(site):
    les = _lessons(site) or {}
    out = []
    for n, l in enumerate(les.get("examples") or [], 1):
        who = "a person did it" if l.get("by") == "person" else "the AI did it"
        lines = [f"  {k}. {_step_words(s)}" for k, s in enumerate(l.get("steps") or [], 1)]
        out.append(f"Time {n} ({who}, and it worked):\n" + "\n".join(lines))
    if not out:
        return ""
    return ("How this was done on this site before. Do it the same way (the page may look a little "
            "different, and use the policy number you were given):\n" + "\n\n".join(out))


def _save_lesson(site, policy, steps, by, worked, replay=False, key="agent"):
    if not site or not steps:
        return
    clean = []
    for s in steps:
        s = json.loads(json.dumps(s))
        if s.get("login") and s.get("do") == "type":
            s["text"] = ""  # never keep what was typed on a sign-in page
        clean.append(s)
    try:
        api("/reminders/lesson", {"site": site, "policy": policy, "steps": clean[:40], "by": by,
                                  "worked": bool(worked), "replay": bool(replay), "key": key}, tries=2)
        log(f"[learn] {site}: saved {len(clean)} steps ({by}{', replayable' if replay else ''})")
    except Exception as e:
        log(f"[learn] couldn't save the lesson for {site}: {str(e)[:100]}")
    _lesson_cache.pop(site, None)


def _lesson_ok(site, key):
    """The saved way worked again: astral resets its misses."""
    try:
        api("/reminders/lesson/ok", {"site": site, "key": key}, tries=1, timeout=10)
    except Exception:
        pass


def _migrate_recipes():
    """One time: send the steps learned before (recipes.json) to astral as lessons."""
    data = recipes()
    if data.get("_migrated"):
        return
    n = 0
    for site, keys in data.items():
        if site.startswith("_") or not isinstance(keys, dict):
            continue
        for key in ("agent", "agent_after_lookup"):
            if isinstance(keys.get(key), list) and keys[key]:
                _save_lesson(site, "", keys[key], "saved", True, replay=True, key=key)
                n += 1
    data["_migrated"] = True
    os.makedirs(DATA, exist_ok=True)
    with open(RECIPES, "w") as f:
        json.dump(data, f, indent=1)
    log(f"[learn] moved {n} saved step lists to astral")


def _portal_memory(names):
    return (recipes().get("_portals") or {}).get(_norm_js(names[0])) if names else None


def _remember_portal(names, url):
    if names and url.startswith("http"):
        portals = dict(recipes().get("_portals") or {})
        portals[_norm_js(names[0])] = url
        data = recipes()
        data["_portals"] = portals
        with open(RECIPES, "w") as f:
            json.dump(data, f, indent=1)


BILL_SPOT_JS = r"""() => {
  const re = /amount due|payment due|next (payment|installment|due)|due date|balance due|past due|minimum due|outstanding|pending cancel|notice of cancel|cancel+ed|reinstat/i;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walk.nextNode())) {
    if (!re.test(n.textContent)) continue;
    const el = n.parentElement;
    if (!el || !el.getClientRects().length) continue;
    const r = el.getBoundingClientRect();
    if (r.top >= 0 && r.bottom <= innerHeight) return false;  // already in the first picture
    el.scrollIntoView({ block: "center" });
    return true;
  }
  return false;
}"""


def _billing_shots(pg):
    """What a person looks at: the top of the page, plus the billing / cancellation part
    when it's further down. The reader sees these along with the page text."""
    shots = []
    try:
        pg.evaluate("() => window.scrollTo(0, 0)")
    except Exception:
        pass
    s = _shot(pg, 60)
    if s:
        shots.append(s)
    for fr in pg.frames:
        try:
            if fr.evaluate(BILL_SPOT_JS):
                pg.wait_for_timeout(300)
                s = _shot(pg, 60)
                if s:
                    shots.append(s)
                break
        except Exception:
            continue
    return shots


def _read_until_clear(ctx, pg, task):
    """Read the policy page and have astral check it can find what it needs (due date,
    amount, autopay). If it can't, look again first (the page may still have been loading),
    then ask you to show it (go to the right tab, Mark the due date and amount, or type a
    tip) instead of giving up. Only Skip moves on."""
    policy = task.get("policy") or ""
    pg = pg if task.get("_after_done") else _after_open(ctx, pg, policy)
    out, shown, looked_again = read_page(pg), [], False
    for _ in range(int(os.getenv("DUE_READ_HELP_ROUNDS", "5"))):
        try:
            peek = api("/reminders/peek", {"id": task.get("id", ""), "text": out.get("text", ""),
                                           "title": out.get("title", ""), "shots": _billing_shots(pg),
                                           "hints": site_hints(out.get("finalUrl") or "")}, tries=2)
        except Exception as e:
            log(f"[read] couldn't check the page with astral: {str(e)[:100]}")
            return out, pg
        if peek.get("facts"):
            out["facts"] = peek["facts"]  # astral uses this read, no second AI call
        problem = peek.get("problem")
        if not problem:
            _learn_after_open(pg, policy, shown)
            return out, pg
        if not looked_again:
            # Most "can't find it" were a page still loading: look again like a person first
            looked_again = True
            log(f"[read] {policy}: {problem}. Looking again before asking for help")
            settle(pg, 4000)
            if not _has_due(_page_text(pg)):
                _dig_for_due(pg)
            out = read_page(pg)
            continue
        log(f"[read] {policy}: {problem}. Asking for help")
        res, pg, hsteps = ask_for_help(
            ctx, pg, task,
            f"{problem} (policy {policy}). Show me: open the tab where it is, use Mark to circle the due date "
            "and the amount (or type a tip), then press Done. Press Skip only if it can't be found.")
        if res == "skip":
            return {**out, "facts": None, "error": "SKIPPED_BY_YOU"}, pg
        if res not in ("done", "resume"):
            return out, pg
        shown += [st for st in hsteps if not st.get("login")]
        out = read_page(pg)  # again, now with your marks and tips
        out.pop("facts", None)
    return out, pg


def _learn_after_open(pg, policy, shown):
    """You showed where the due date is (a tab, a link) once the policy was open: every screen
    does those clicks on its own next time, right after opening a policy on this site."""
    if not shown:
        return
    site = site_domain(urlparse(pg.url).hostname or "")
    steps = _compact(shown)
    save_recipe(site, "after_open", steps)
    _save_lesson(site, policy, steps, "person", True, replay=True, key="after_open")
    _lesson_cache.pop(site, None)
    log(f"[learn] {site}: remembered your {len(steps)} step(s) to reach the due date once a policy is open")


def _after_open(ctx, pg, policy):
    """Clicks you showed before for this site (e.g. the Payments tab), done before reading."""
    site = site_domain(urlparse(pg.url).hostname or "")
    steps = _saved_steps(site, "after_open") if site else None
    if not steps:
        return pg
    live.say(f"Doing the {len(steps)} step(s) you showed me for {site}", pg)
    for st in steps:
        try:
            pg = _do_step(ctx, pg, st, policy)
        except Exception as e:
            log(f"[learn] {site}: a remembered step didn't work ({str(e)[:80]}), reading the page as it is")
            break
    return pg


# Per site, the page this screen reached right after signing in. The next policy on the same
# site opens that page (still signed in) instead of the sign-in page, so it doesn't log in again.
_SESSION_HOME = {}


def run_agent(ctx, page, task, recipe_key="agent"):
    policy, names = task["policy"], task.get("names") or []
    carrier = names[0] if names else "this carrier"
    task.pop("_after_done", None)
    start = _portal_override(names) or task.get("portal") or _portal_memory(names) or vault.site_for(names)
    helped = False

    if not start:
        page.goto("about:blank")
        res, page2, hsteps = ask_for_help(
            ctx, page, task, f"I don't know {carrier}'s agent website. Use 'Go to' to open it, "
                             f"sign in if needed, open policy {policy}'s billing page, then press Done.")
        if res not in ("done", "resume"):
            return {"error": f"No website known for {carrier} (save its login in Bitwarden, or help when asked)",
                    "text": ""}
        first_goto = next((s["url"] for s in hsteps if s["do"] == "goto"), page2.url)
        _remember_portal(names, first_goto)
        if res == "done":
            out, page2 = _read_until_clear(ctx, page2, task)
            if page2 is not page:
                page2.close()
            return out
        start = first_goto  # "Let AI continue": the AI takes it from this site

    host = (urlparse(start).hostname or "").lower()
    site = site_domain(host)

    if task.get("here"):
        # You just handed it back: carry on from this exact page (no reload, no saved steps)
        saved = None
        home = page.url
        err = None
        live.say(f"AI continues from your page for policy {policy}", page)
    else:
        again = _SESSION_HOME.get(site)
        live.say(f"{'Back on' if again else 'Opening'} {site} for policy {policy}", page)
        open_site(page, again or start)
        err, _ = sign_in_if_needed(page, host, carrier, home_host=host)
        check_down(page)
        if again and (err or _on_login(page)):  # the session ran out: from the sign-in page, like before
            _SESSION_HOME.pop(site, None)
            open_site(page, start)
            err, _ = sign_in_if_needed(page, host, carrier, home_host=host)
            check_down(page)
    if err:
        log(f"[agent] {site}: {err}. The AI will look at the screen and try to sign in")
    pending_saved = None
    if not task.get("here"):
        home = page.url
        if not err and not _on_login(page) and not _signed_out(page):
            _SESSION_HOME[site] = home
        saved = None if err else _saved_steps(site, recipe_key)
        if err:  # the AI signs in first, then the saved way is still used
            pending_saved = _saved_steps(site, recipe_key)
        elif saved and _signed_out(page):
            # Signed out (NatGen's home page shows Log in, no form): sign in first, then the saved
            # way. Running it now would fail and count against steps that are fine.
            log(f"[agent] {site}: not signed in yet, signing in before the saved steps")
            pending_saved, saved = saved, None

    def replay(steps, what):
        """Run saved steps with no AI. The page with the policy open, or None (back on home)."""
        cur = page
        try:
            for step in steps:
                cur = _do_step(ctx, cur, step, policy)
            if _policy_in(policy, _page_text(cur)):
                return cur
            log(f"[agent] {site}: {what} didn't open the policy")
        except Exception as e:
            log(f"[agent] {site}: {what} failed ({str(e)[:100]})")
        if cur is not page:
            try:
                cur.close()
            except Exception:
                pass
        page.goto(home, wait_until="domcontentloaded", timeout=45000)
        settle(page)
        return None

    saved_failed = False
    # 1) Saved steps for this site: no AI. The shortened way first; if it dropped a step that
    #    was needed, the full way you showed (also no AI), which then becomes the saved way.
    if saved:
        live.say(f"Following the {len(saved)} saved steps for {site}", page)
        cur = replay(saved, "the saved steps")
        if cur is None:
            full = _saved_steps(site, recipe_key + "_full")
            if full and full != saved:
                live.say(f"Trying the full {len(full)} steps for {site}", page)
                cur = replay(full, "the full saved steps")
                if cur is not None:
                    log(f"[learn] {site}: the shortened way missed a step, using the full {len(full)} steps")
                    save_recipe(site, recipe_key, full)
                    _save_lesson(site, policy, full, "saved", True, replay=True, key=recipe_key)
        if cur is not None:
            # The policy is open: that's what these steps are for. The clicks you showed
            # after it opens (e.g. the Payments tab) and reading the due date come next
            log(f"[agent] {site}: saved steps worked (no AI)")
            _lesson_ok(site, recipe_key)
            out, cur = _read_until_clear(ctx, cur, task)
            if cur is not page:
                cur.close()
            return out
        if _signed_out(page):
            # The site signed us out on the way: not the steps' fault. Sign in, then the same steps
            log(f"[agent] {site}: signed out during the saved steps, signing in and trying them again")
            pending_saved = saved
        else:
            saved_failed = True
            log(f"[agent] {site}: saved steps didn't open the policy, AI takes over")
            try:  # after 3 misses in a row every screen stops using that way
                api("/reminders/lesson/bad", {"site": site, "key": recipe_key}, tries=2)
                _lesson_cache.pop(site, None)
            except Exception:
                pass

    # 2) AI drives the site, one action at a time; a person helps when it's stuck
    cur, history, steps = page, [], []
    last_try = None  # (action, page before it): the same action on an unchanged page is refused
    ai_signin, gave_up, done_no_due, dug = 0, 0, 0, set()
    lessons = _lessons_text(site)
    for _round in range(int(os.getenv("DUE_AGENT_ROUNDS", "4"))):  # AI, a person helps, AI again...
        stuck, took = None, False
        for _ in range(int(os.getenv("DUE_AGENT_MAX_STEPS", "25"))):
          try:
            live.defer = False
            live.say(f"AI is looking for policy {policy}" + (f" · last: {history[-1]}" if history else ""), cur)
            err, _ = sign_in_if_needed(cur, (urlparse(cur.url).hostname or host), carrier, home_host=host)
            if err and ai_signin < 2:  # let the AI look at the screen and sign in before asking you
                ai_signin += 1
                history.append(f"(the automatic sign-in didn't work: {err[:120]}. Look at the screen and sign in "
                               "with login, clicking whatever the site needs first)")
                err = None
            if err:
                res, cur, _ = ask_for_help(ctx, cur, task, f"{err}. Please sign in on the screen, "
                                                           "then press Let AI continue.")
                if res not in ("done", "resume"):
                    return {"error": err, **read_page(cur)}
                helped = True
                continue
            if pending_saved and not _signed_out(cur):
                trying, pending_saved = pending_saved, None
                live.say(f"Signed in. Following the {len(trying)} saved steps for {site}", cur)
                try:
                    for step in trying:
                        cur = _do_step(ctx, cur, step, policy)
                    if _policy_in(policy, _page_text(cur)):
                        log(f"[agent] {site}: saved steps worked after signing in")
                        _lesson_ok(site, recipe_key)
                        break
                except Exception as e:
                    log(f"[agent] {site}: saved steps after sign-in failed ({str(e)[:80]}), AI continues")
                    try:  # signed in this time, so it really is the steps
                        api("/reminders/lesson/bad", {"site": site, "key": recipe_key}, tries=2)
                        _lesson_cache.pop(site, None)
                    except Exception:
                        pass
            if live.tips:  # tips you typed on the admin page while it works: act on them now
                for tip in live.tips:
                    task.setdefault("_hints_given", []).append(tip)
                    history.append(f"(the agency just told you: {tip!r}. Do that now)")
                    log(f"[tip] live tip for {site}: {tip}")
                live.tips = []
                _lesson_cache.pop(site, None)
            if not task.get("_after_done") and _policy_in(policy, _page_text(cur)) and \
                    _saved_steps(site_domain(urlparse(cur.url).hostname or ""), "after_open"):
                # The policy is open: do the clicks you showed for this site (e.g. the Payments tab)
                task["_after_done"] = True
                cur = _after_open(ctx, cur, policy)
            tips = site_hints(cur.url, start)
            mark = _find_mark(cur) if _policy_in(policy, _page_text(cur)) else None
            # With your own tips for this site the AI decides when it's there (so it can follow them,
            # e.g. "open the Billing tab"), unless the spot you circled is already showing
            own_tips = _user_hints(cur.url) or _user_hints(start)
            if _on_policy_page(cur, policy) and (mark or not own_tips):
                break
            if mark:
                history.append(f"(the spot the agency circled is on screen now: {mark['text'][:200]})")
            elif cur.url not in dug and _policy_in(policy, _page_text(cur)) and not _has_due(_page_text(cur)):
                dug.add(cur.url)
                tab = _dig_for_due(cur)
                if tab:
                    steps.append({"do": "click", "target": {"tag": "", "id": "", "name": "", "placeholder": "",
                                                            "text": tab}})
                    history.append(f"click {tab!r} (opened the billing tab to find the due date)")
                    continue
                if tab == "":
                    history.append("(scrolled the policy page: the due date is further down)")
            _wait_live(cur, random.uniform(1.0, 2.5))  # look at the page like a person before acting
            obs = _observe(cur)
            obs["due"] = _due_lines(_page_text(cur))
            shot = _ai_shot(cur)
            act = _ai_wait(cur, ai_next_action, policy, names, obs, history,
                           "\n".join(filter(None, [tips, *task.get("_hints_given", [])])) +
                           (f"\n\n{lessons}" if lessons else ""), shot)
            kind = act.get("action")
            by_i = {e["i"]: e for e in obs["elements"]}
            log(f"[agent] {site}: AI -> {json.dumps(act)[:160]}")
            if kind == "done":
                ptext = _page_text(cur)
                if _policy_in(policy, ptext) and (_has_due(ptext) or done_no_due >= 2):
                    break
                if _policy_in(policy, ptext):
                    done_no_due += 1
                    history.append("(done refused: the policy is open but no due date with a date is showing. "
                                   "Open the Billing / Payments tab and scroll down to find it)")
                    continue
                others = _other_policies(ptext, policy)
                history.append(f"(done refused: this page doesn't show policy {policy}"
                               + (f", it shows {', '.join(others[:3])}" if others else "")
                               + f". Search for {policy} itself)")
                continue
            if kind == "wait":
                history.append("wait")
                settle(cur, 4000)
                continue
            if kind == "scroll":
                history.append(f"scroll {act.get('dir') or 'down'}")
                _human_scroll(cur, -1 if act.get("dir") == "up" else 1)
                continue
            if kind == "login":
                history.append("login")
                problem = _ai_login(cur, act, by_i, host, carrier)
                if problem:
                    history.append(f"  -> {problem}")
                continue
            if kind == "fail" and _policy_in(policy, _page_text(cur)) and \
                    re.search(r"cancel|expired|inactive|lapsed|non-?renew|terminated", act.get("reason") or "", re.I):
                # The policy is open and it's cancelled/expired: that's the answer, astral skips it
                log(f"[agent] {site}: policy is open, {act.get('reason')}")
                break
            if kind == "fail" and gave_up < 2:
                gave_up += 1
                history.append(f"(don't give up yet: {act.get('reason') or ''}. Try another way: the search box, "
                               "the Billing / Payments tab, scrolling down, or the menu)")
                continue
            if kind == "fail" or kind not in ("click", "type", "select", "goto", "back"):
                stuck = f"AI couldn't find the policy: {act.get('reason') or kind}"
                break
            if kind in ("click", "type"):
                el = by_i.get(act.get("i"))
                if not el:
                    history.append(f"(invalid element {act.get('i')})")
                    continue
                if kind == "type" and el.get("type") == "password":
                    history.append(f"(refused: [{el['i']}] is a password box, use login)")
                    continue
                others = _other_policies(el["text"] or "", policy) if kind == "click" else []
                if others and not _policy_in(policy, el["text"] or ""):
                    history.append(f"(refused: [{el['i']}] is policy {others[0]}, not {policy}. Search for {policy})")
                    continue
                text = str(act.get("text") or "")
                fp = hash(cur.url + _page_text(cur)[:6000])
                key = (kind, json.dumps(_desc(el), sort_keys=True), text)
                if last_try and last_try == (key, fp):
                    history.append(f"(refused: you just did {kind} [{el['i']}] and nothing changed. Do something "
                                   "else: another element, the search box, a tab, scroll, or back)")
                    continue
                last_try = (key, fp)
                step = {"do": kind, "target": _desc(el)}
                if kind == "click" and _norm_js(policy) in _norm_js(el["text"]):
                    # A results link showing this policy number: match by the number next time
                    step["target"] = {**step["target"], "id": "", "text": "{policy}"}
                if kind == "type":
                    step.update(text="{policy}" if _norm_js(text) == _norm_js(policy) else text,
                                enter=bool(act.get("enter")))
                history.append(f"{kind} [{el['i']}] {el['text'] or el['placeholder'] or el['name']!r}"
                               + (f" text={text!r}" if kind == "type" else ""))
                try:
                    loc = _tpi(cur, el["i"])
                    before = len(ctx.pages)
                    _wait_live(cur, random.uniform(0.4, 1.2))  # people pause before acting
                    live.defer = True  # a Take control waits only for this one action
                    if kind == "type":
                        human_type(loc, text)
                        if act.get("enter"):
                            loc.press("Enter")
                    else:
                        human_click(loc)
                    steps.append(step)
                    live.defer = False
                    settle(cur, 3000)
                    if len(ctx.pages) > before:
                        cur = ctx.pages[-1]
                        settle(cur, 3000)
                except Exception as e:
                    history.append(f"  -> failed: {str(e)[:80]}")
                    continue
            elif kind == "select":
                el = by_i.get(act.get("i"))
                opt = str(act.get("option") or "")
                if not el or el.get("options") is None or opt not in el["options"]:
                    history.append(f"(select needs a dropdown and one of its options: {act.get('i')} {opt!r})")
                    continue
                step = {"do": "select", "target": _desc(el), "option": opt}
                history.append(f"select [{el['i']}] {el['aria'] or el['name'] or el['id']!r} -> {opt!r}")
                try:
                    _wait_live(cur, random.uniform(0.4, 1.0))
                    live.defer = True
                    _tpi(cur, el["i"]).select_option(label=opt)
                    steps.append(step)
                    live.defer = False
                    settle(cur, 2500)
                except Exception as e:
                    history.append(f"  -> failed: {str(e)[:80]}")
                    continue
            elif kind == "goto":
                step = {"do": "goto", "url": str(act.get("url") or "")}
                if not step["url"].startswith("https://"):
                    history.append("(goto needs https://)")
                    continue
                allowed = step["url"].split("?")[0] in (start.split("?")[0], home.split("?")[0]) or step["url"] in tips
                if not allowed:
                    history.append(f"(refused goto {step['url'][:80]}: stay on this site and click your way there)")
                    continue
                history.append(f"goto {step['url']}")
                live.defer = True
                cur.goto(step["url"], wait_until="domcontentloaded", timeout=45000)
                steps.append(step)
                live.defer = False
                settle(cur)
            else:
                step = {"do": "back"}
                history.append("back")
                live.defer = True
                cur.go_back(wait_until="domcontentloaded", timeout=30000)
                steps.append(step)
                live.defer = False
                settle(cur)
          except TakeOver:
            stuck, took = "You took control", True
            break
          finally:
            live.defer = False
        else:
            stuck = "AI ran out of steps before reaching the policy"
        if not took and live.pending == "take":  # pressed during the AI's very last step
            live.pending, stuck, took = None, "You took control", True

        if not stuck:
            break
        res, cur, hsteps = ask_for_help(
            ctx, cur, task,
            (f"You have control of {site}. Do what's needed (or click through to policy {policy}'s amount due), "
             "then press Let AI continue (or Done on the billing page)."
             if took else
             f"I couldn't get to policy {policy}'s billing on {site} ({stuck}). Help me past this step and press "
             "Let AI continue, or click through to the amount due and press Done."),
            forced=took)
        if res not in ("done", "resume"):
            return {"error": stuck[:200], **read_page(cur)}
        steps += hsteps
        helped = True
        if res == "done":
            break
        for st in hsteps:
            tg = st.get("target") or {}
            history.append(f"(person) {st['do']} {tg.get('text') or tg.get('placeholder') or tg.get('name') or tg.get('id') or st.get('url') or ''!r}"
                           + (f" -> {st['option']!r}" if st.get("option") else ""))
        history.append("(a person helped with the steps above; continue from this page)")
        log(f"[agent] {site}: you helped with {len(hsteps)} steps, AI continues")

    reached = _on_policy_page(cur, policy)
    if steps and (reached or helped):
        # Replayed next time with no AI: the steps after signing in, with the policy number
        # as a placeholder, when they work for any policy (they use the policy number, or
        # they start from a policy page, like clicking the Billing tab)
        steps = _compact(steps)
        full_steps = [st for st in steps if not st.get("login")]
        # Streamlined before saving (detours, wrong clicks, repeats). The full way is kept too:
        # if the short one ever misses a step, the full one runs, still with no AI
        replay_steps = _ai_trim(full_steps)
        steps = [st for st in steps if st.get("login")] + replay_steps
        uses_policy = any(st.get("text") == "{policy}" or (st.get("target") or {}).get("text") == "{policy}"
                          for st in replay_steps)
        replay = bool(replay_steps) and (uses_policy or recipe_key == "agent_after_lookup")
        if replay and saved and not saved_failed and len(saved) <= len(replay_steps):
            replay = False  # the saved way still works and is as short: keep it
        if replay:
            save_recipe(site, recipe_key, replay_steps)
            log(f"[learn] {site}: new saved way, {len(replay_steps)} steps"
                + (f" (shortened from {len(full_steps)})" if len(full_steps) > len(replay_steps) else ""))
            if recipe_key != "_resumed" and len(full_steps) > len(replay_steps):
                _save_lesson(site, policy, full_steps, "person" if helped else "AI", True,
                             replay=True, key=recipe_key + "_full")
        # Every run that got there (with your help or not) is an example for the AI next time
        _save_lesson(site, policy, steps, "person" if helped else "AI", True,
                     replay=replay and recipe_key != "_resumed", key=recipe_key)
    live.say(f"Reading policy {policy}'s billing", cur)
    open_billing_tab(cur)
    out, cur = _read_until_clear(ctx, cur, task)
    if cur is not page:
        cur.close()
    return out


def _norm_js(s):
    return re.sub(r"[^A-Z0-9]", "", (s or "").upper())


# ---------------- Tasks ----------------
def cell_text(html):
    t = re.sub(r"<br\s*/?>", " ", html, flags=re.I)
    t = re.sub(r"<[^>]+>", "", t).replace("&nbsp;", " ").replace("&amp;", "&")
    t = t.replace("&#39;", "'").replace("&apos;", "'")
    return re.sub(r"\s+", " ", t).strip()


def parse_due_report(html):
    rows = []
    # Works on the raw report and on the page as the browser shows it (class="rc3")
    pat = re.compile(r"<tr class=['\"]?rc[34]['\"]?[^>]*>([\s\S]*?)</tr>"
                     r"(?:\s*<tr class=['\"]?tablesorter-childRow['\"]?[^>]*>([\s\S]*?)</tr>)?", re.I)
    td = re.compile(r"<td[^>]*>([\s\S]*?)</td>", re.I)
    for m in pat.finditer(html):
        c = [cell_text(x) for x in td.findall(m.group(1))]
        if len(c) < 17:
            continue
        detail = [cell_text(x) for x in td.findall(m.group(2))] if m.group(2) else []
        rows.append({"custId": c[1], "customer": c[2], "customerType": c[3], "businessName": c[4],
                     "phone1": c[6], "phone2": c[7], "office": c[8], "company": c[9], "companyLegal": c[10],
                     "lineType": c[11], "agent": c[12], "policy": c[13], "effDate": c[14], "expDate": c[15],
                     "dueDay": c[16], "address": detail[2] if len(detail) > 2 else ""})
    return rows


def parse_renewal_report(html):
    """Renewal Cancellation List rows, by the column names in its header row."""
    tr = re.compile(r"<tr[^>]*>([\s\S]*?)</tr>", re.I)
    cell = re.compile(r"<t[dh][^>]*>([\s\S]*?)</t[dh]>", re.I)
    head, rows = None, []
    for m in tr.finditer(html):
        cells = [cell_text(x) for x in cell.findall(m.group(1))]
        if head is None:
            if "CustID" in cells and any(c.replace(" ", "") == "PolicyNumber" for c in cells):
                head = [c.replace(" ", "").lower() for c in cells]
            continue
        if len(cells) != len(head):
            continue
        r = dict(zip(head, cells))
        if not r.get("policynumber") or not re.search(r"\d", r.get("custid", "")):
            continue
        rows.append({"custId": r.get("custid"), "customer": r.get("customer"), "customerType": r.get("customertype"),
                     "businessName": r.get("businessname"), "phone1": r.get("phone1"), "phone2": r.get("phone2"),
                     "office": r.get("office"), "company": r.get("company"), "companyLegal": r.get("companylegalname"),
                     "lineType": r.get("policytype"), "agent": r.get("policyagentofrecord"),
                     "policy": r.get("policynumber"), "effDate": r.get("effdate"), "expDate": r.get("expdate"),
                     "matrixStatus": r.get("status")})
    return rows


# AgencyMatrix: signed in = its menu shows; signed out = a password box shows.
# (Visible check that also works for floating login boxes, unlike offsetParent.)
AM_STATE_JS = r"""() => {
  const vis = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && !el.disabled;
  const t = (document.body && document.body.innerText) || "";
  const pw = [...document.querySelectorAll("input[type=password]")].some(vis);
  const inside = !pw && /Rolodex|File Locker|E\.O\.D\./.test(t);
  // Step 1 of the login is just "Username:" + "Next >" (no password box yet)
  const user = !inside && /user\s*name/i.test(t) &&
    [...document.querySelectorAll("input[type=text], input[type=email], input:not([type])")].some(vis);
  return { inside, login: pw || user };
}"""

# The RUN REPORT button is a picture: find it by its text, alt, title, value or image name
RUN_MARK_JS = r"""() => {
  const vis = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  document.querySelectorAll("[data-tp=amrun]").forEach((e) => e.removeAttribute("data-tp"));
  const re = /run\s*_?report|runreport|btn_?run|run_?btn/i;
  const hits = [...document.querySelectorAll("a, button, input, img, div, span, td")].filter(vis).filter((e) =>
    re.test([(e.innerText || "").slice(0, 40), e.value, e.alt, e.title, e.getAttribute("src"), e.id, e.className].join(" ")));
  if (!hits.length) return false;
  hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height -
                      b.getBoundingClientRect().width * b.getBoundingClientRect().height);
  const el = hits[0];
  (el.closest("a, button") || el).setAttribute("data-tp", "amrun");
  return true;
}"""


def _am_state(page):
    """'in' (menu showing), 'login' (password box showing, page or iframe), or None (still loading)."""
    login = False
    for fr in page.frames:
        try:
            st = fr.evaluate(AM_STATE_JS)
        except Exception:
            continue
        if st["inside"]:
            return "in"
        login = login or st["login"]
    return "login" if login else None


def _am_wait_state(page, secs=25):
    end = time.time() + secs
    while time.time() < end:
        st = _am_state(page)
        if st:
            return st
        live.tick(page)
        page.wait_for_timeout(500)
    return None


AM_USER_SEL = "input[type=text]:visible, input[type=email]:visible, input:not([type]):visible"
AM_BTN_RE = re.compile(r"next|log\s*in|sign\s*in|submit|continue", re.I)


def _am_find(page, sel):
    """First visible match for sel in the page or any of its frames: (frame, locator)."""
    for fr in page.frames:
        try:
            loc = fr.locator(sel).first
            if loc.count():
                return fr, loc
        except Exception:
            continue
    return None, None


def _am_press(fr, box):
    """Click the form's Next > / Log In button like a person (Enter if there isn't one)."""
    for btn in fr.get_by_role("button", name=AM_BTN_RE).all() + \
            fr.locator("input[type=submit], input[type=button], input[type=image]").all():
        try:
            if btn.is_visible():
                human_click(btn)
                return
        except Exception:
            continue
    box.press("Enter")


def _am_login(page):
    """Sign in like a person with MATRIX_LOGIN / MATRIX_PASSWORD. AgencyMatrix asks in two
    steps: Username + Next >, then Password + Log In. Returns an error or None."""
    user = (os.getenv("MATRIX_LOGIN") or "").strip()
    pw = (os.getenv("MATRIX_PASSWORD") or "").strip()
    if not user or not pw:
        return "MATRIX_LOGIN / MATRIX_PASSWORD aren't set on Railway"
    try:
        live.say("Signing in to AgencyMatrix", page)
        fr, pbox = _am_find(page, "input[type=password]:visible")
        if not pbox:
            # Step 1: username, then Next >
            fr, ubox = _am_find(page, AM_USER_SEL)
            if not ubox:
                return "couldn't find AgencyMatrix's username box"
            time.sleep(random.uniform(0.5, 1.2))
            human_type(ubox, user)
            time.sleep(random.uniform(0.4, 0.9))
            _am_press(fr, ubox)
            log(f"[login] AgencyMatrix: typed username ({user}), pressed Next")
            end = time.time() + 20
            while time.time() < end:
                fr, pbox = _am_find(page, "input[type=password]:visible")
                if pbox:
                    break
                live.tick(page)
                page.wait_for_timeout(500)
            if not pbox:
                return "AgencyMatrix didn't show the password box after Next (check MATRIX_LOGIN)"
        else:
            # One-page form: fill the username too if it's empty
            ubox = fr.locator(AM_USER_SEL).first
            if ubox.count() and not (ubox.input_value() or "").strip():
                time.sleep(random.uniform(0.5, 1.2))
                human_type(ubox, user)
        # Step 2: password, then Log In
        time.sleep(random.uniform(0.5, 1.0))
        human_type(pbox, pw)
        time.sleep(random.uniform(0.3, 0.7))
        _am_press(fr, pbox)
        log(f"[login] AgencyMatrix with MATRIX_LOGIN ({user})")
        return None
    except Exception as e:
        log(f"[login] AgencyMatrix typing failed: {str(e)[:150]}")
        return f"couldn't type into AgencyMatrix's sign-in form ({str(e)[:80]})"


def _am_open(ctx, page, task, what):
    """Open AgencyMatrix signed in (MATRIX_LOGIN / MATRIX_PASSWORD). If that doesn't work,
    ask the admin to sign in on the live screen. Returns (page, error or None)."""
    live.say(f"Opening AgencyMatrix to pull {what}", page)
    page.goto(AM_HOME, wait_until="domcontentloaded", timeout=45000)
    err = None
    for _ in range(3):
        st = _am_wait_state(page)
        if st == "in":
            return page, None
        if st == "login":
            err = _am_login(page)
            if err:
                break
            st = _am_wait_state(page, 30)
            if st == "in":
                log("[login] AgencyMatrix: signed in")
                return page, None
            # Still not in: an email code page or similar. The general sign-in handles codes
            err2, _ = sign_in_if_needed(page, AM_HOST, "AgencyMatrix")
            err = err2 or "AgencyMatrix didn't accept MATRIX_LOGIN / MATRIX_PASSWORD"
            if _am_wait_state(page, 15) == "in":
                return page, None
        else:
            err = f"AgencyMatrix never finished loading ({page.url})"
            page.reload(wait_until="domcontentloaded", timeout=45000)
    log(f"[login] AgencyMatrix: {err}")
    res, page, _ = ask_for_help(ctx, page, task, f"AgencyMatrix: {err}. Please sign in on the screen, "
                                                 "then press Let AI continue.")
    if res not in ("done", "resume"):
        return page, err
    return page, None if _am_wait_state(page, 15) == "in" else err


def _am_form_frame(page):
    """The page or frame that holds the report form (it may sit inside a frame)."""
    for test in ("() => !!document.querySelector('[name=sdate]')",
                 "() => /Report Selection/.test((document.body && document.body.innerText) || '')"):
        for fr in page.frames:
            try:
                if fr.evaluate(test):
                    return fr
            except Exception:
                continue
    return None


def _am_report_page(ctx, page, task, url, what):
    """Open the AgencyMatrix report page (Policy Due Dates / Transaction Detail) on the
    live screen. Signs in again if AgencyMatrix logged us out. Returns (page, error or None)."""
    for attempt in range(2):
        live.say(f"Opening {what} in AgencyMatrix", page)
        page.goto(url, wait_until="domcontentloaded", timeout=45000)
        end = time.time() + 25
        while time.time() < end:
            if _am_form_frame(page):
                live.say(f"{what} open, pulling the report", page)
                return page, None
            live.tick(page)
            page.wait_for_timeout(500)
        if attempt == 0:
            page, err = _am_open(ctx, page, task, what)  # logged out: sign in, then try once more
            if err:
                return page, err
    return page, f"the {what} page didn't load (still on {page.url})"


def _am_guarded(ctx, page, task, what, work):
    """Run work(page) with Take control available: after you hand it back, it runs again."""
    for _ in range(3):
        try:
            return work(page)
        except TakeOver:
            res, page, _ = ask_for_help(ctx, ctx.pages[-1], task, f"You have control of AgencyMatrix ({what}). "
                                        "Do what's needed, then press Let AI continue.", forced=True)
            if res not in ("done", "resume"):
                raise Stopped()
    return work(page)


def _am_run_click(ctx, page, fr, overrides, good):
    """Like a person: fill in the dates, click the RUN REPORT button, read the report that opens."""
    live.say("Pressing RUN REPORT", page)
    try:
        fr.evaluate(SET_FIELDS_JS, overrides)
        if not fr.evaluate(RUN_MARK_JS):
            log("[am] couldn't find the RUN REPORT button")
            return None, page
        fr.locator("[data-tp=amrun]").first.click(timeout=10000)
    except Exception as e:
        log(f"[am] couldn't press RUN REPORT: {str(e)[:150]}")
        return None, page
    end = time.time() + 60
    while time.time() < end:
        for pg in list(ctx.pages):
            for f in pg.frames:  # the report shows up in a new tab, this tab, or the frame
                try:
                    shown = f.evaluate("() => document.title + ' ' + ((document.body && document.body.innerText) || '').slice(0, 1500)")
                except Exception:
                    continue
                if good(shown):  # right report, right date, whatever the address is
                    try:
                        f.wait_for_load_state("load", timeout=30000)
                    except Exception:
                        pass
                    html = f.content()
                    log(f"[am] report is on the screen ({f.url[:80]})")
                    if pg is not page:
                        pg.close()
                    return html, page
        live.tick(page)
        page.wait_for_timeout(500)
    return None, page


def _html_text(h):
    """The words of an HTML page as they read on screen (no tags, &nbsp; etc. turned into spaces)."""
    t = re.sub(r"<(script|style)[\s\S]*?</\1>", " ", h or "", flags=re.I)
    t = htmllib.unescape(re.sub(r"<[^>]+>", " ", t))
    return re.sub(r"\s+", " ", t.replace("\xa0", " "))


def am_run(ctx, page, task, form_url, what, overrides, url, fields, good):
    """Run an AgencyMatrix report: 1) the report form's own request, 2) if that doesn't
    bring the report back, click RUN REPORT like a person. Returns (html or None, page, why)."""
    fr = _am_form_frame(page)
    if not fr:  # the last RUN REPORT left the form: open it again
        page, err = _am_report_page(ctx, page, task, form_url, what)
        if err:
            return None, page, err
        fr = _am_form_frame(page)
        if not fr:
            return None, page, f"the {what} form isn't on the screen ({page.url})"
    try:
        out = fr.evaluate(AM_FORM_POST_JS, [overrides, url, fields])
    except Exception as e:
        out = {"status": 0, "html": "", "fromForm": False, "fields": [], "err": str(e)[:100]}
    if out.get("status") == 200 and good(_html_text(out.get("html"))):
        log(f"[am] {what}: report came back from the direct request")
        return out["html"], page, None
    log(f"[am] {what}: direct request didn't bring the report back (HTTP {out.get('status')}, "
        f"form {'found' if out.get('fromForm') else 'not found'}, fields: "
        f"{', '.join(out.get('fields') or [])[:300]}). Clicking RUN REPORT instead")
    html, page = _am_run_click(ctx, page, fr, overrides, good)
    if html:  # already checked on the screen: right report, right date
        return html, page, None
    return None, page, "the report didn't come back after clicking RUN REPORT"


def run_report(ctx, page, task):
    def fail(why):
        log(f"[report] failed: {why}")
        return api("/reminders/report", {"computer": NAME, "runId": task["runId"], "ok": False, "error": why})

    def work(page):
        page, err = _am_open(ctx, page, task, "the due-date report")
        if err:
            return "fail", err, page
        page, err = _am_report_page(ctx, page, task, AM_DUE_PAGE, "Policy Due Dates")
        if err:
            return "fail", err, page
        by_target = {}
        for q in task["queries"]:
            live.say(f"Pulling the due-date report for {q['target']}", page)
            day = q["query"]
            args = ({"sdate": day, "edate": day}, DUE_URL, DUE_FIELDS,
                    lambda h, d=day: "Policy Due Dates By" in h and d in h)  # right report, right date
            html, page, why = am_run(ctx, page, task, AM_DUE_PAGE, "Policy Due Dates", *args)
            if html is None:
                log(f"[report] {q['target']}: {why}")
                res, page, _ = ask_for_help(
                    ctx, page, task, f"The due-date report for {q['target']} didn't come back ({why}). "
                                     "Check the screen (sign in again if needed), then press Let AI continue.")
                if res in ("done", "resume"):
                    html, page, why = am_run(ctx, page, task, AM_DUE_PAGE, "Policy Due Dates", *args)
                if html is None:
                    return "fail", f"Due-date report: {why}", page
            rows = parse_due_report(html)
            log(f"[report] {q['target']}: {len(rows)} policies")
            by_target.setdefault(q["target"], []).extend(rows)
        # Renewals: the Renewal Cancellation List for policies expiring in 10 days
        renewals = {}
        if task.get("renewals"):
            page, err = _am_report_page(ctx, page, task, AM_RENEW_PAGE, "Renewal Cancellation List")
            for q in task["renewals"] if not err else []:
                day = q["query"]
                live.say(f"Pulling the renewal list for {q['target']}", page)
                args = ({"sdate": day, "edate": day}, RENEW_URL, RENEW_FIELDS,
                        lambda h, d=day: "Renewal Cancellation List" in h and d in h)
                html, page, why = am_run(ctx, page, task, AM_RENEW_PAGE, "Renewal Cancellation List", *args)
                if html is None:
                    log(f"[report] renewals {q['target']}: {why}")  # the due-date texts still go out
                    continue
                rows = parse_renewal_report(html)
                log(f"[report] renewals {q['target']}: {len(rows)} policies")
                renewals.setdefault(q["target"], []).extend(rows)
            if err:
                log(f"[report] renewal list didn't open: {err}")
        return "ok", (by_target, renewals), page

    try:
        status, val, page = _am_guarded(ctx, page, task, "due-date report", work)
    except Stopped:
        return fail("Stopped from the admin page")
    except SiteDown as e:
        return fail(f"AgencyMatrix is down: {e}")
    if status == "fail":
        return fail(val)
    due_rows, renew_rows = val
    results = ([{"target": t, "rows": rows} for t, rows in due_rows.items()] +
               [{"target": t, "rows": rows, "kind": "renewal"} for t, rows in renew_rows.items()])
    live.say(f"Sending {sum(len(r['rows']) for r in results)} due policies to the list", page)
    out = api("/reminders/report", {"computer": NAME, "runId": task["runId"], "ok": True, "results": results})
    log(f"[report] sent {sum(len(r['rows']) for r in results)} rows -> {out}")


# ---------------- Daily: Transaction Details -> Accounting ----------------
# Same direct request the Transaction Details page sends; the HTML table is turned
# into the same columns as the CSV and sent to the Accounting import.
TX_URL = os.getenv("AM_TX_URL") or "https://agents.agencymatrix.com/rptTransDetail2.php?Action=Run"
TX_FIELDS = {"territory": "21889", "division": "23094", "region": "22632", "district": "69830",
             "office[]": "0", "customerType": "0", "customerSubType": "0", "company": "0|- All Companies -",
             "dateType": "trandate|Transaction Date", "sdateDateRange": "Date Range", "adateDateRange": "Date Range",
             "orderBy": "All|All", "tranType": "All|All", "status": "Any|Any Status", "carrier": "0|No",
             "saveReportFrequency": "None", "saveReportReportType": "HTML-Link"}

# Turns the Transaction Detail report into the same columns as the CSV
TX_PARSE_JS = r"""(html) => {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const clean = (t) => (t || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  let headers = null;
  const rows = [];
  for (const table of doc.querySelectorAll("table")) {
    const trs = [...table.querySelectorAll("tr")];
    const hi = trs.findIndex((tr) => {
      const cells = [...tr.children].map((c) => clean(c.textContent));
      return cells.includes("Receipt") && (cells.includes("Policy Type") || cells.includes("Method"));
    });
    if (hi < 0) continue;
    const h = [...trs[hi].children].map((c) => clean(c.textContent));
    if (!headers) headers = h;
    for (const tr of trs.slice(hi + 1)) {
      const cells = [...tr.children].map((c) => clean(c.textContent));
      if (cells.length !== h.length || cells.join("") === h.join("")) continue;
      const row = {};
      h.forEach((name, i) => { if (name) row[name] = cells[i]; });
      if (tr.querySelector("s, strike, del") || /line-through/.test(tr.getAttribute("style") || "")) row._void = "VOIDED";
      rows.push(row);
    }
  }
  const text = clean(doc.body ? doc.body.textContent : "");
  if (!headers && !/no (records|results|transactions)|nothing to report/i.test(text))
    return { ok: false, error: "Couldn't find the Transaction Detail table", sample: text.slice(0, 300) };
  return { ok: true, headers: headers || [], rows };
}"""

SITE_URL = os.getenv("SITE_URL", "https://www.texaspremiumins.com").rstrip("/")


def run_txreport(ctx, page, task):
    """task: {"date": "11/23/2026", "dateKey": "2026-11-23"}"""
    day, key = task["date"], task["dateKey"]

    def done(ok, **info):
        api("/accounting/pull-done", {"dateKey": key, "ok": ok, **info})

    try:
        page, err = _am_open(ctx, page, task, f"Transaction Details for {day}")
        if err:
            return done(False, error=err)
        page, err = _am_report_page(ctx, page, task, AM_TX_PAGE, "Transaction Detail")
        if err:
            return done(False, error=err)
        try:
            asof = datetime.now(ZoneInfo("America/Chicago")).strftime("%m/%d/%Y")
        except Exception:  # no time-zone data: Central time without daylight saving is close enough here
            asof = datetime.now(timezone.utc).astimezone(timezone(timedelta(hours=-6))).strftime("%m/%d/%Y")
        live.say(f"Pulling Transaction Details for {day}", page)
        def work(pg):
            html, pg, why = am_run(ctx, pg, task, AM_TX_PAGE, "Transaction Detail",
                                   {"sdate": day, "edate": day, "adate": asof}, TX_URL, TX_FIELDS,
                                   lambda h: "Transaction Detail - " in h and day in h)
            if html is None:
                return {"ok": False, "error": why}
            return pg.evaluate(TX_PARSE_JS, html)

        out = _am_guarded(ctx, page, task, "Transaction Details", work)
        if not out.get("ok"):
            log(f"[tx] {day}: {out.get('error')} {out.get('sample', '')}")
            return done(False, error=out.get("error", "")[:200])
        r = requests.post(f"{SITE_URL}/api/accounting/auto-import", timeout=120,
                          headers={"X-Office-Key": KEY},
                          json={"dateKey": key, "headers": out["headers"], "rows": out["rows"]})
        info = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        if not r.ok:
            log(f"[tx] {day}: import refused {r.status_code} {info}")
            return done(False, error=str(info.get("error") or f"HTTP {r.status_code}")[:200])
        log(f"[tx] {day}: {len(out['rows'])} rows -> {info}")
        return done(True, inserted=info.get("inserted", 0), rows=len(out["rows"]))
    except (Stopped, SiteDown) as e:
        log(f"[tx] {day}: {type(e).__name__} {e}")
        return done(False, error=f"{type(e).__name__}: {e}"[:200])
    except Exception as e:  # any other crash: record it so it retries, instead of staying "running"
        log(f"[tx] {day}: {type(e).__name__}: {e}")
        return done(False, error=f"{type(e).__name__}: {e}"[:200])


# ---------------- Update a policy in AgencyMatrix (you approved it on the card) ----------------
AM_ROW_EDIT_JS = r"""(policy) => {
  const n = (s) => (s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const p = n(policy), base = n(policy.replace(/[-\s]\d{2,4}\s*$/, ""));
  document.querySelectorAll("[data-tpam]").forEach((e) => e.removeAttribute("data-tpam"));
  for (const tr of document.querySelectorAll("tr")) {
    if (tr.querySelector("tr")) continue;  // the innermost row only
    const t = n(tr.innerText);
    if (!(t.includes(p) || (base.length >= 6 && t.includes(base)))) continue;
    const b = [...tr.querySelectorAll("a, button, input[type=button], input[type=submit], span")]
      .find((e) => ((e.innerText || e.value || "").trim().toLowerCase() === "edit") && e.offsetParent !== null);
    if (b) { b.setAttribute("data-tpam", "edit"); return { ok: true, row: tr.innerText.replace(/\s+/g, " ").slice(0, 300) }; }
  }
  return { ok: false };
}"""

AM_FORM_JS = r"""() => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const want = { due: /^payment due day:?$/, eff: /^eff(ective)? date:?$/, exp: /^exp(iration)? date:?$/,
                 pol: /^policy number:?$/ };
  document.querySelectorAll("[data-tpam]").forEach((e) => e.removeAttribute("data-tpam"));
  const out = {};
  for (const cell of document.querySelectorAll("td, th, label, span, div, b")) {
    if (cell.children.length > 3) continue;
    const t = norm(cell.innerText);
    for (const [k, re] of Object.entries(want)) {
      if (out[k] !== undefined || !re.test(t)) continue;
      let inp = null;
      const row = cell.closest("tr");
      if (row) inp = row.querySelector("input[type=text], input:not([type])");
      for (let nx = cell.nextElementSibling, i = 0; !inp && nx && i < 3; nx = nx.nextElementSibling, i++)
        inp = nx.matches("input") ? nx : nx.querySelector("input[type=text], input:not([type])");
      if (inp && inp.offsetParent !== null) { inp.setAttribute("data-tpam", k); out[k] = inp.value.trim(); }
    }
  }
  const save = [...document.querySelectorAll("input[type=submit], input[type=button], button, a")]
    .find((e) => (e.value || e.innerText || "").trim().toLowerCase() === "save" && e.offsetParent !== null);
  if (save) save.setAttribute("data-tpam", "save");
  out.save = !!save;
  return out;
}"""


def _am_find_frame(page, js, arg=None, key="ok"):
    """Run js in the page and its frames; the first frame where it found what it looked for."""
    for fr in page.frames:
        try:
            r = fr.evaluate(js, arg) if arg is not None else fr.evaluate(js)
        except Exception:
            continue
        if r and r.get(key):
            return fr, r
    return None, None


def run_amupdate(ctx, page, task):
    """task: {"id", "custId", "policy", "set": {"due_day", "eff", "exp"}, "undo"}.
    Opens the customer in AgencyMatrix, Edit on that policy's row, types the new Payment Due
    Day / Eff Date / Exp Date like a person, saves, and checks the row shows them."""
    policy, cust = task.get("policy") or "", str(task.get("custId") or "").strip()
    want = {k: str(v) for k, v in (task.get("set") or {}).items() if v not in (None, "")}

    def done(ok, error="", before=None, after=None):
        try:
            api("/reminders/am-update/done", {"id": task["id"], "ok": ok, "error": error[:300],
                                               "before": before or {}, "after": after or {}})
        except Exception as e:
            log(f"[am-update] couldn't report back: {e}")
        log(f"[am-update] {policy}: {'done' if ok else 'failed'} {error}")

    try:
        if not cust.isdigit():
            return done(False, "No AgencyMatrix customer ID for this policy")
        if not want:
            return done(False, "Nothing to change")
        page, err = _am_open(ctx, page, task, f"policy {policy}")
        if err:
            return done(False, err)
        cust_url = f"{AM_HOME}customersDisplay.php?id={cust}"

        def work(pg):
            live.say(f"Opening {task.get('customer') or 'the customer'} in AgencyMatrix", pg)
            pg.goto(cust_url, wait_until="domcontentloaded", timeout=45000)
            settle(pg, 4000)
            fr, r = _am_find_frame(pg, AM_ROW_EDIT_JS, policy)
            if not fr:
                return {"ok": False, "error": f"Policy {policy} isn't on the customer's Policies tab"}
            live.say(f"Editing policy {policy}", pg)
            human_click(fr.locator("[data-tpam=edit]").first)
            settle(pg, 4000)
            ffr, form = None, None
            for _ in range(10):
                ffr, form = _am_find_frame(pg, AM_FORM_JS, key="save")
                if ffr and form.get("due") is not None:
                    break
                live.tick(pg)
                pg.wait_for_timeout(700)
            if not ffr or form.get("due") is None:
                return {"ok": False, "error": "The Policy Edit form didn't open"}
            # Safety: the form must be for this policy
            n = lambda x: re.sub(r"[^A-Z0-9]", "", (x or "").upper())
            if form.get("pol") and n(policy) not in n(form["pol"]) and n(form["pol"]) not in n(policy):
                return {"ok": False, "error": f"The edit form shows policy {form['pol']}, not {policy}"}
            before = {"due_day": form.get("due") or "", "eff": form.get("eff") or "", "exp": form.get("exp") or ""}
            fields = {"due_day": "due", "eff": "eff", "exp": "exp"}
            changed = {}
            for k, v in want.items():
                box = fields.get(k)
                if not box:
                    continue
                # Look at the form again before every box: a new Eff Date makes AgencyMatrix redo the
                # Exp Date box (new value, and the mark on it is gone), which made the click time out
                for _ in range(6):
                    f2, form2 = _am_find_frame(pg, AM_FORM_JS, key="save")
                    if f2 and form2.get(box) is not None:
                        ffr, form = f2, form2
                        break
                    live.tick(pg)
                    pg.wait_for_timeout(700)
                if form.get(box) is None:
                    continue
                if (form.get(box) or "").lstrip("0") == v.lstrip("0"):
                    continue  # already right (AgencyMatrix may have filled it in from the Eff Date)
                live.say(f"Typing the new {'Payment Due Day' if k == 'due_day' else k.upper() + ' date'}: {v}", pg)
                loc = ffr.locator(f"[data-tpam={box}]").first
                human_type(loc, v)
                loc.press("Tab")  # closes a date picker
                pg.wait_for_timeout(1500)  # AgencyMatrix recalculates the other dates
                changed[k] = v
            if changed:
                # Before Save: every box must hold what we want (AgencyMatrix may have changed one)
                f2, form2 = _am_find_frame(pg, AM_FORM_JS, key="save")
                if f2:
                    ffr, form = f2, form2
                wrong = [k for k, v in want.items() if fields.get(k) and form.get(fields[k]) is not None
                         and (form.get(fields[k]) or "").lstrip("0") != v.lstrip("0")]
                if wrong:
                    pg.goto(cust_url, wait_until="domcontentloaded", timeout=45000)  # leave without saving
                    return {"ok": False, "before": before,
                            "error": f"AgencyMatrix changed {', '.join(wrong)} after typing, so nothing was saved"}
            if not changed:
                pg.goto(cust_url, wait_until="domcontentloaded", timeout=45000)  # leave without saving
                return {"ok": True, "before": before, "after": before, "note": "already matched"}
            live.say("Saving the policy in AgencyMatrix", pg)
            time.sleep(random.uniform(0.5, 1.2))
            human_click(ffr.locator("[data-tpam=save]").first)
            settle(pg, 5000)
            # Check: the policy row now shows the new values
            pg.goto(cust_url, wait_until="domcontentloaded", timeout=45000)
            settle(pg, 4000)
            fr2, r2 = _am_find_frame(pg, AM_ROW_EDIT_JS, policy)
            row = (r2 or {}).get("row") or ""
            cells = row.split(" ")
            missing = [k for k, v in changed.items()
                       if (k == "due_day" and v.lstrip("0") not in [c.lstrip("0") for c in cells])
                       or (k != "due_day" and v not in row and v.replace("/", "-") not in row)]  # row shows 12-04-2026
            if missing:
                return {"ok": False, "error": f"Saved, but the row doesn't show the new {', '.join(missing)} ({row[:120]})",
                        "before": before}
            return {"ok": True, "before": before,
                    "after": {"due_day": form.get("due") or "", "eff": form.get("eff") or "", "exp": form.get("exp") or ""}}

        out = _am_guarded(ctx, page, task, f"policy {policy}", work)
        return done(bool(out.get("ok")), out.get("error", out.get("note", "")), out.get("before"), out.get("after"))
    except (Stopped, SiteDown) as e:
        return done(False, f"{type(e).__name__}: {e}")
    except Exception as e:
        return done(False, f"{type(e).__name__}: {e}")


AM_CUST_JS = r"""() => {
  const vis = (e) => e && e.offsetParent !== null;
  const pick = (sel) => [...document.querySelectorAll(sel)].find(vis) || null;
  const save = document.querySelector("#submitButtonCustomerForm01");
  if (!save) return { ok: false };
  document.querySelectorAll("[data-tpcu]").forEach((e) => e.removeAttribute("data-tpcu"));
  const type = document.querySelector("select[name=customerTypesId]");
  const out = { ok: true, id: (document.querySelector("#customerId") || {}).value || "",
                type: type ? (type.value.split("|")[1] || "") : "" };
  const mark = (k, e) => { if (e) { e.setAttribute("data-tpcu", k); out[k] = (e.value || "").trim(); } };
  mark("business", pick("tr.commercial input[name=businessname]"));
  mark("dba", pick("tr.commercial input[name=name]"));   // personal lines' Name has the same id
  mark("email", pick("#input_email"));
  mark("email2", pick("#input_email2"));                // personal lines only
  save.setAttribute("data-tpcu", "save");
  return out;
}"""


def run_amcustomer(ctx, page, task):
    """task: {"id", "custId", "customer", "set": {"dba", "emails"} | old values, "undo"}.
    Opens customerEdit.php, fills ONLY empty boxes: Commercial DBA (never left blank), Email with
    the newest SignWell email, Email 2 (personal lines) with an older different one. Saves and
    checks the page shows them. Put back (undo) types the old values back exactly."""
    cust = str(task.get("custId") or "").strip()
    want, undo = task.get("set") or {}, bool(task.get("undo"))
    labels = {"dba": "DBA", "email": "Email", "email2": "Email 2"}

    def done(ok, error="", before=None, after=None):
        try:
            api("/reminders/bob/customer/done", {"id": task["id"], "ok": ok, "error": error[:300],
                                                 "before": before or {}, "after": after or {}})
        except Exception as e:
            log(f"[am-customer] couldn't report back: {e}")
        log(f"[am-customer] {task.get('customer')} ({cust}): {'done' if ok else 'failed'} {error}")

    try:
        if not cust.isdigit():
            return done(False, "No AgencyMatrix customer ID")
        page, err = _am_open(ctx, page, task, f"{task.get('customer') or 'the customer'}'s profile")
        if err:
            return done(False, err)
        url = f"{AM_HOME}customerEdit.php?id={cust}"

        def read(pg):
            for _ in range(12):
                fr, form = _am_find_frame(pg, AM_CUST_JS)
                if fr:
                    return fr, form
                live.tick(pg)
                pg.wait_for_timeout(700)
            return None, None

        def work(pg):
            live.say(f"Opening {task.get('customer') or 'the customer'}'s profile in AgencyMatrix", pg)
            pg.goto(url, wait_until="domcontentloaded", timeout=45000)
            settle(pg, 3000)
            fr, form = read(pg)
            if not fr:
                return {"ok": False, "error": "The customer's Edit page didn't open"}
            if form.get("id") and form["id"] != cust:  # safety: the right customer
                return {"ok": False, "error": f"The Edit page is for customer {form['id']}, not {cust}"}
            commercial = (form.get("type") or "").lower().startswith("commercial")
            before = {k: form[k] for k in labels if form.get(k) is not None}
            plan = {}
            if undo:
                plan = {k: v or "" for k, v in want.items() if k in before and before[k] != (v or "")}
            else:
                if commercial and "dba" in before and not before["dba"]:
                    plan["dba"] = want.get("dba") or form.get("business") or task.get("customer") or ""
                emails = [e for e in (want.get("emails") or []) if e]
                cur = (before.get("email") or "").lower()
                if "email" in before and not cur and emails:
                    plan["email"], cur = emails[0], emails[0].lower()
                if not commercial and "email2" in before and not before["email2"]:
                    other = next((e for e in emails if e.lower() != cur), None)
                    if other:
                        plan["email2"] = other
            plan = {k: v for k, v in plan.items() if v is not None and not (k == "dba" and not v and not undo)}
            if not plan:
                return {"ok": True, "before": before, "after": before, "note": "nothing empty to fill"}
            for k, v in plan.items():
                live.say(f"Typing {labels[k]}: {v or '(blank)'}", pg)
                loc = fr.locator(f"[data-tpcu={k}]").first
                human_type(loc, v)
                loc.press("Tab")  # Matrix checks the email when it changes
                time.sleep(random.uniform(0.8, 1.5))
            live.say("Saving the customer in AgencyMatrix", pg)
            time.sleep(random.uniform(0.5, 1.2))
            human_click(fr.locator("[data-tpcu=save]").first)
            settle(pg, 5000)
            pg.goto(url, wait_until="domcontentloaded", timeout=45000)
            settle(pg, 3000)
            _, form2 = read(pg)
            after = {k: (form2 or {}).get(k) or "" for k in before}
            missing = [labels[k] for k, v in plan.items() if (after.get(k) or "").lower() != (v or "").lower()]
            if missing:
                return {"ok": False, "error": f"Saved, but {', '.join(missing)} didn't stick", "before": before}
            return {"ok": True, "before": before, "after": after}

        out = _am_guarded(ctx, page, task, f"{task.get('customer')}'s profile", work)
        return done(bool(out.get("ok")), out.get("error", out.get("note", "")), out.get("before"), out.get("after"))
    except (Stopped, SiteDown) as e:
        return done(False, f"{type(e).__name__}: {e}")
    except Exception as e:
        return done(False, f"{type(e).__name__}: {e}")


def run_policy(ctx, page, task):
    url = task["url"]
    host = (urlparse(url).hostname or "").lower()
    search = task.get("search")
    policy = (search or {}).get("policy") or ""

    live.say(f"Opening {site_domain(host)}" + (f" for policy {policy}" if policy else ""), page)
    open_site(page, url)
    names = task.get("names") or []
    err, signed_in = sign_in_if_needed(page, host, names[0] if names else site_domain(host), home_host=host)
    check_down(page)
    if err:
        return {"error": err, **read_page(page)}
    if signed_in:  # portals usually land on their home page after a sign-in
        page.goto(url, wait_until="domcontentloaded", timeout=45000)
        settle(page)

    if search:
        saved = recipes().get(host, {}).get("search")
        steps = [saved] if saved else []
        steps.append({"input": search.get("input"), "button": search.get("button")})
        done = False
        for step in steps:
            r = page.evaluate(FILL_JS, [policy, step.get("input"), step.get("button")])
            if r.get("ok"):
                done = True
                break
        if not done:
            if saved:
                save_recipe(host, "search", None)  # site changed: learn it again
            step = ai_pick_search(page, host)
            if step and page.evaluate(FILL_JS, [policy, step["input"], step.get("button")]).get("ok"):
                done = True
        if not done:
            return {"error": "Couldn't find the policy search box", **read_page(page)}
        live.say(f"Searching policy {policy}", page)
        human_type(page.locator("[data-tp=search]").first, policy)
        before = len(ctx.pages)
        click_or_enter(page, "[data-tp=searchgo]", "[data-tp=search]")
        settle(page)
        if page.evaluate(OPEN_JS, policy):
            settle(page)
        if len(ctx.pages) > before:  # opened in a new tab
            newest = ctx.pages[-1]
            settle(newest, 3000)
            open_billing_tab(newest)
            out = read_page(newest)
            newest.close()
            return out
    # Logged out on the way (session expired, sent to a sign-in page)? Sign in, open the policy again
    _leave_insured_site(page)
    err2, again = sign_in_if_needed(page, host, names[0] if names else site_domain(host), home_host=host)
    if again and not search:
        page.goto(url, wait_until="domcontentloaded", timeout=45000)
        settle(page)
    open_billing_tab(page)
    return read_page(page)


HUMAN_JS = r"""
Object.defineProperty(navigator, "webdriver", { get: () => undefined });
Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
Object.defineProperty(navigator, "platform", { get: () => "Win32" });
Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 8 });
if (!window.chrome) window.chrome = { runtime: {} };
"""


def start_screen():
    """Real Chrome needs a screen. Start a virtual one (Xvfb) if there isn't one, so it
    works even when Railway's Start Command skips xvfb-run. Returns True = run headless."""
    if os.getenv("HEADLESS", "0") == "1":
        return True
    if os.environ.get("DISPLAY"):
        return False
    # A killed container leaves the old screen's lock behind; Restart reuses /tmp,
    # so the new Xvfb would think :99 is taken and quit. Clear it first.
    for stale in ("/tmp/.X99-lock", "/tmp/.X11-unix/X99"):
        try:
            os.unlink(stale)
        except FileNotFoundError:
            pass
        except Exception as e:
            log(f"Couldn't clear {stale}: {e}")
    try:
        xvfb = subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1366x900x24", "-nolisten", "tcp", "-ac"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except FileNotFoundError:
        log("Xvfb isn't installed: running Chrome headless")
        return True
    os.environ["DISPLAY"] = ":99"
    for _ in range(100):
        if xvfb.poll() is not None:  # Xvfb quit: no screen, run headless instead of crash-looping
            log("Virtual screen didn't start: running Chrome headless")
            os.environ.pop("DISPLAY", None)
            return True
        if os.path.exists("/tmp/.X11-unix/X99"):
            break
        time.sleep(0.1)
    log("Virtual screen :99 started")
    return False


def take_over(ctx, task, question=None):
    """Admin pressed Take control outside the AI loop (signing in, saved steps, search),
    or something broke and it waits for you (question set)."""
    page = ctx.pages[-1] if ctx.pages else ctx.new_page()
    policy = task.get("policy") or (task.get("search") or {}).get("policy") or ""
    res, page, steps = ask_for_help(ctx, page, {**task, "policy": policy},
                                    question or f"You have control. Click through to policy {policy}'s amount "
                                                "due, then press Done, or Let AI continue.", forced=not question)
    if res == "resume":  # the AI takes it from the page you left it on (not saved as the site's steps)
        return run_agent(ctx, page, {**task, "policy": policy, "portal": page.url, "here": True},
                         recipe_key="_resumed")
    if res != "done":
        return {"error": "Taken over from the admin page and not finished", **read_page(page)}
    if steps:
        steps = _compact(steps)
        site = site_domain(urlparse(steps[0].get("url") or page.url).hostname or "")
        full_steps = [st for st in steps if not st.get("login")]
        replay_steps = _ai_trim(full_steps)  # streamlined; your full way is kept as the backup
        steps = [st for st in steps if st.get("login")] + replay_steps
        replay = task.get("mode") == "agent" and any(
            st.get("text") == "{policy}" or (st.get("target") or {}).get("text") == "{policy}" for st in replay_steps)
        if replay:
            save_recipe(site, "agent", replay_steps)
            if len(full_steps) > len(replay_steps):
                _save_lesson(site, policy, full_steps, "person", True, replay=True, key="agent_full")
        _save_lesson(site, policy, steps, "person", True, replay=replay, key="agent")
    out, page = _read_until_clear(ctx, page, {**task, "policy": policy})
    return out


def main():
    os.makedirs(PROFILE, exist_ok=True)
    # A container that was killed leaves Chrome's lock files on the volume, and the
    # next start then refuses the profile ("in use on another computer"). Only this
    # worker uses the volume, so clear them.
    for name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
        try:
            os.unlink(os.path.join(PROFILE, name))  # unlink also removes broken symlinks
        except FileNotFoundError:
            pass
        except Exception as e:
            log(f"Couldn't clear {name}: {e}")
    headless = start_screen()
    with sync_playwright() as p:
        # Looks like a normal person's Chrome: real (non-headless) window on a virtual
        # screen, a regular Chrome user agent, no automation flags, Texas time zone.
        ctx = p.chromium.launch_persistent_context(
            PROFILE, headless=headless,
            viewport={"width": 1366, "height": 900}, locale="en-US", timezone_id="America/Chicago",
            user_agent=os.getenv("BROWSER_UA", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                                               "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
            args=["--disable-blink-features=AutomationControlled", "--no-sandbox",
                  "--disable-dev-shm-usage", "--window-size=1366,900"],
            ignore_default_args=["--enable-automation"],
        )
        ctx.add_init_script(HUMAN_JS)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        am_page = None

        def am_tab():
            """AgencyMatrix work happens in its own tab: the carrier site in the other tab stays
            open and signed in, so the next policy on that site doesn't sign in again."""
            nonlocal am_page
            if am_page is None or am_page.is_closed():
                am_page = ctx.new_page()
            try:
                am_page.bring_to_front()
            except Exception:
                pass
            return am_page

        log(f"Cloud worker '{NAME}' started")
        threading.Thread(target=_watchdog, daemon=True).start()
        try:
            vault.load(force=True)  # say right away whether Bitwarden works
        except Exception as e:
            log(f"[vault] NOT WORKING: {e}")
        try:
            _reset_learning()
        except Exception as e:
            log(f"[learn] couldn't reset: {e}")
        try:
            _migrate_recipes()
        except Exception as e:
            log(f"[learn] couldn't move saved steps: {e}")
        while True:
            log_beat()
            busy = False
            if live.hold:  # Paused from the admin page
                live.idle("Paused from the admin page")
                time.sleep(10)
                continue
            try:
                for _ in range(25):
                    if live.hold:
                        break
                    task = api("/reminders/next", {"computer": NAME})
                    kind = task.get("type")
                    if kind == "amupdate":
                        busy = True
                        task.setdefault("names", ["AgencyMatrix"])
                        live.start(task, f"Updating policy {task.get('policy')} in AgencyMatrix")
                        run_amupdate(ctx, am_tab(), task)
                    elif kind == "amcustomer":
                        busy = True
                        task.setdefault("names", ["AgencyMatrix"])
                        live.start(task, f"Fixing {task.get('customer')}'s profile in AgencyMatrix")
                        run_amcustomer(ctx, am_tab(), task)
                    elif kind == "txreport":
                        busy = True
                        task.setdefault("names", ["AgencyMatrix"])
                        live.start(task, f"Pulling Transaction Details for {task['date']} from AgencyMatrix")
                        run_txreport(ctx, am_tab(), task)
                    elif kind == "report":
                        busy = True
                        # The live view shows it, with Take control / Stop and help if sign-in fails
                        task.setdefault("id", f"report-{task['runId']}")
                        task.setdefault("names", ["AgencyMatrix"])
                        live.start(task, "Pulling the due-date report from AgencyMatrix")
                        run_report(ctx, am_tab(), task)
                    elif kind == "policy":
                        busy = True
                        live.start(task, "Starting a policy check")
                        try:
                            page.bring_to_front()
                        except Exception:
                            pass
                        try:
                            if task.get("mode") == "agent":
                                result = run_agent(ctx, page, task)
                            elif os.getenv("DUE_AI_ONLY", "1") == "1":
                                # Ignore the old saved lookups: the AI (and you) learn every site fresh
                                pol = task.get("policy") or (task.get("search") or {}).get("policy") or ""
                                result = run_agent(ctx, page, {**task, "policy": pol, "mode": "agent",
                                                               "portal": task.get("portal") or _root(task.get("url"))})
                            else:
                                result = run_policy(ctx, page, task)
                                # The saved lookup didn't reach the billing page (site changed,
                                # billing on another tab...): let the AI take it from there
                                policy = task.get("policy") or (task.get("search") or {}).get("policy") or ""
                                if policy and not shows_billing(result, policy):
                                    log(f"[policy] {task['id']}: lookup didn't reach billing, AI takes over")
                                    alt = run_agent(ctx, page, {**task, "policy": policy, "portal": task["url"]},
                                                    recipe_key="agent_after_lookup")
                                    if not alt.get("error") or not result.get("text"):
                                        result = alt
                        except SiteDown as e:
                            live.say(f"{e}. Moving on to other carriers", None)
                            result = {"error": f"SITE_DOWN: {e}"[:300], "text": ""}
                        except HelpBusy:
                            result = {"error": "HELP_BUSY", "text": ""}
                        except Stopped:
                            log(f"[policy] {task['id']}: stopped from the admin page")
                            result = {"error": "Stopped from the admin page", "text": "", "finalUrl": ""}
                        except TakeOver:
                            result = take_over(ctx, task)
                        except Exception as e:
                            log(f"[policy] {task['id']}: {type(e).__name__}: {e}"[:300])
                            try:  # don't move on by itself: show it and wait for you
                                result = take_over(ctx, task, f"Something went wrong ({type(e).__name__}: "
                                                              f"{str(e)[:100]}). Take over and open the policy's "
                                                              "amount due, then press Done, or press Skip.")
                            except HelpBusy:
                                result = {"error": "HELP_BUSY", "text": ""}
                            except (Stopped, TakeOver):
                                result = {"error": f"{type(e).__name__}: {e}"[:300], **read_page(page)}
                            except SiteDown as e2:
                                result = {"error": f"SITE_DOWN: {e2}"[:300], "text": ""}
                        # Close extra tabs a carrier site opened so the next check starts clean
                        for extra in ctx.pages[1:]:
                            if extra is not page and extra is not am_page:
                                try:
                                    extra.close()
                                except Exception:
                                    pass
                        hints = site_hints(result.get("finalUrl") or task.get("url") or "")
                        out = api("/reminders/check", {"computer": NAME, "runId": task["runId"], "id": task["id"],
                                                       "url": task.get("url") or result.get("finalUrl") or "",
                                                       **result, "hints": hints})
                        log(f"[policy] {task['id']} -> {out.get('status')}"
                            f"{' (' + result['error'] + ')' if result.get('error') else ''}")
                    else:
                        break
            except (Exception, Stopped, TakeOver, SiteDown, HelpBusy):
                log("[loop] error:\n" + traceback.format_exc()[-1500:])
                try:
                    page.close()
                except Exception:
                    pass
                page = ctx.new_page()
            live.idle()
            time.sleep(5 if busy else 60)


if __name__ == "__main__":
    main()