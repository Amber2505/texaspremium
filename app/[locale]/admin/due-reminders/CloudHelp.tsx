// app/[locale]/admin/due-reminders/CloudHelp.tsx
// The cloud browser, live on the page. Watch it work; press Take control and then
// just use the screen: click, scroll and type on it like your own browser. Press
// "Give back to AI" to let it carry on from there, or Done on the billing page.
// Your steps are remembered for that carrier, so next time it does it alone.
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  CloudOff,
  Globe,
  Hand,
  Keyboard,
  Loader2,
  Monitor,
  MoreHorizontal,
  Lightbulb,
  Pause,
  PenLine,
  Play,
  SkipForward,
  Square,
} from "lucide-react";

interface HelpReq {
  id: string;
  carrier: string;
  policy: string;
  customer?: string;
  question: string;
  url: string;
  title?: string;
  screenshot: string;
  pending: number;
  updated_at: string;
  select?: { x: number; y: number; label: string; options: string[] } | null;
  computer?: string;
}

interface LiveState {
  computer: string;
  online: boolean;
  busy: boolean;
  taskId: string;
  carrier: string;
  policy: string;
  customer?: string | null;
  note: string;
  paused: boolean;
  control?: string | null;
  url: string;
  screenshot: string;
  site?: string;
  notes?: { note: string; near: string }[];
}

// Keys passed straight to the cloud browser (everything else printable is typed)
const SPECIAL = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

// One cloud screen (Cloud, Cloud-2, Cloud-3...): watch it, Take control, help it
function Screen({
  live,
  reqs,
  load,
}: {
  live: LiveState | null;
  reqs: HelpReq[];
  load: () => void;
}) {
  const [handing, setHanding] = useState<"" | "take" | "stop">("");
  const [error, setError] = useState("");
  const [menu, setMenu] = useState(false);
  const [goUrl, setGoUrl] = useState("");
  const [typing, setTyping] = useState(""); // keys typed but not sent yet
  const [focused, setFocused] = useState(false);
  const [clickMark, setClickMark] = useState<{ x: number; y: number } | null>(
    null,
  );
  // Draw around something on the screen to show the AI where the info is
  const [drawMode, setDrawMode] = useState(false);
  const [path, setPath] = useState<{ x: number; y: number }[]>([]);
  const drawing = useRef(false);
  const [box, setBox] = useState<{
    x: number;
    y: number;
    x2: number;
    y2: number;
  } | null>(null); // in cloud-browser page pixels
  const [boxNote, setBoxNote] = useState("");
  const [tip, setTip] = useState("");
  const [saved, setSaved] = useState("");
  const [liveTip, setLiveTip] = useState(""); // a tip while the AI works, no Take control
  const [sending, setSending] = useState(false);

  const imgRef = useRef<HTMLImageElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve()); // keeps actions in order
  const typeBuf = useRef("");
  const typeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheel = useRef({ dy: 0, x: 0, y: 0 });
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const req = reqs[0];

  // Clear "Handing over…" once the browser reacts (help opens or the task ends)
  useEffect(() => {
    if (handing && (reqs.length || !live?.busy)) setHanding("");
  }, [handing, reqs.length, live?.busy]);

  // You're in control: put the keyboard on the screen right away
  useEffect(() => {
    if (req) screenRef.current?.focus();
  }, [req?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const control = async (c: "take" | "stop" | "pause" | "resume") => {
    setError("");
    if (c === "take" || c === "stop") setHanding(c);
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "live",
          control: c,
          computer: live?.computer || "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't send");
      setTimeout(load, 400);
    } catch (e) {
      setHanding("");
      setError(e instanceof Error ? e.message : "Couldn't send");
    }
  };

  // A tip while the AI works: saved for this site (every screen) and acted on right away
  const sendLiveTip = async () => {
    const t = liveTip.trim();
    if (!t || !live) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "live_tip",
          computer: live.computer,
          text: t,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(data.detail || data.error || "Couldn't send");
      setLiveTip("");
      setSaved(t);
      setTimeout(() => setSaved(""), 5000);
      setTimeout(load, 400);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't send");
    } finally {
      setSending(false);
    }
  };

  // Forget a wrong tip / mark for this site
  const forget = async (n: { note: string; near: string }) => {
    if (
      !live?.site ||
      !confirm(`Forget this tip for ${live.site}?\n\n${n.note}`)
    )
      return;
    try {
      const res = await fetch("/api/due-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "hint_delete",
          site: live.site,
          note: n.note,
          near: n.near,
        }),
      });
      if (!res.ok) throw new Error("Couldn't forget it");
      setTimeout(load, 300);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't forget it");
    }
  };

  // What the AI knows about the site on screen, each with a ✕ to forget it
  const notesBox =
    live?.notes && live.notes.length > 0 ? (
      <div className="mt-2 bg-white border border-gray-200 rounded-lg px-3 py-2">
        <p className="text-[11px] font-semibold text-gray-500 mb-1">
          What the AI knows about {live.site}
        </p>
        <ul className="space-y-0.5">
          {live.notes.map((n, i) => (
            <li
              key={i}
              className="flex items-start gap-2 text-xs text-gray-700"
            >
              <Lightbulb className="w-3 h-3 text-amber-500 mt-0.5 flex-shrink-0" />
              <span className="flex-1 min-w-0">
                {n.note}
                {n.near && (
                  <span className="text-gray-400">
                    {" "}
                    · marked near “{n.near.slice(0, 70)}”
                  </span>
                )}
              </span>
              <button
                onClick={() => forget(n)}
                title="Forget this tip"
                className="text-gray-300 hover:text-red-600 flex-shrink-0"
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  // One action to the cloud browser. Sent one after another so order is kept.
  const act = useCallback(
    (action: Record<string, unknown>) => {
      if (!req) return;
      const id = req.id;
      queue.current = queue.current.then(async () => {
        try {
          const res = await fetch("/api/due-reminders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "help", id, act: action }),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.detail || data.error || "Couldn't send");
          }
          setError("");
        } catch (e) {
          setError(e instanceof Error ? e.message : "Couldn't send");
        }
      });
      setTimeout(load, 500);
    },
    [req, load],
  );

  const flushTyping = useCallback(() => {
    if (typeTimer.current) clearTimeout(typeTimer.current);
    typeTimer.current = null;
    if (typeBuf.current) {
      act({ type: "type", text: typeBuf.current });
      typeBuf.current = "";
      setTyping("");
    }
  }, [act]);

  const finish = (type: "resume" | "done" | "down" | "skip") => {
    flushTyping();
    setMenu(false);
    act({ type });
  };

  // Screen pixels -> cloud browser page pixels
  const toPage = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return {
      x: Math.round((clientX - r.left) * (img.naturalWidth / r.width)),
      y: Math.round((clientY - r.top) * (img.naturalHeight / r.height)),
      mx: clientX - r.left,
      my: clientY - r.top,
    };
  };

  // ── Drawing: freehand around the spot; its outline box is sent to the worker ──
  const local = (e: React.PointerEvent) => {
    const r = imgRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onDrawStart = (e: React.PointerEvent) => {
    if (!imgRef.current) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    drawing.current = true;
    setBox(null);
    setPath([local(e)]);
  };
  const onDrawMove = (e: React.PointerEvent) => {
    if (drawing.current) setPath((p) => [...p, local(e)]);
  };
  const onDrawEnd = () => {
    drawing.current = false;
    const img = imgRef.current;
    if (!img || path.length < 2) return;
    const r = img.getBoundingClientRect();
    const k = img.naturalWidth / r.width;
    const xs = path.map((p) => p.x);
    const ys = path.map((p) => p.y);
    setBox({
      x: Math.round(Math.min(...xs) * k),
      y: Math.round(Math.min(...ys) * k),
      x2: Math.round(Math.max(...xs) * k),
      y2: Math.round(Math.max(...ys) * k),
    });
  };
  const sendMark = () => {
    if (!box) return;
    act({ type: "mark", ...box, text: boxNote.trim() });
    setSaved(boxNote.trim() || "Marked spot");
    setTimeout(() => setSaved(""), 4000);
    setBox(null);
    setPath([]);
    setBoxNote("");
    setDrawMode(false);
  };
  const sendTip = () => {
    const t = tip.trim();
    if (!t) return;
    act({ type: "hint", text: t });
    setSaved(t);
    setTimeout(() => setSaved(""), 4000);
    setTip("");
  };

  const onClick = (e: React.MouseEvent) => {
    if (drawMode) return;
    screenRef.current?.focus();
    const p = toPage(e.clientX, e.clientY);
    if (!p) return;
    flushTyping();
    setClickMark({ x: p.mx, y: p.my });
    setTimeout(() => setClickMark(null), 900);
    act({ type: "click", x: p.x, y: p.y });
  };

  // Mouse wheel scrolls the cloud browser (not this page). Native listener so it
  // can stop the page from scrolling; bursts are merged into one scroll.
  useEffect(() => {
    const el = screenRef.current;
    if (!el || !req) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = toPage(e.clientX, e.clientY);
      if (!p) return;
      wheel.current = { dy: wheel.current.dy + e.deltaY, x: p.x, y: p.y };
      if (!wheelTimer.current)
        wheelTimer.current = setTimeout(() => {
          const w = wheel.current;
          wheel.current = { dy: 0, x: 0, y: 0 };
          wheelTimer.current = null;
          if (Math.abs(w.dy) >= 1)
            act({ type: "scroll", dy: Math.round(w.dy), x: w.x, y: w.y });
        }, 180);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [req, act]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      flushTyping();
      act({ type: "back" });
      return;
    }
    if (e.ctrlKey || e.metaKey) return; // Ctrl+V comes through onPaste
    if (SPECIAL.has(e.key)) {
      e.preventDefault();
      if (e.key === "Backspace" && typeBuf.current) {
        typeBuf.current = typeBuf.current.slice(0, -1); // not sent yet: just drop it
        setTyping(typeBuf.current);
        return;
      }
      flushTyping();
      act({ type: "key", key: e.key });
      return;
    }
    if (e.key.length === 1) {
      e.preventDefault();
      typeBuf.current += e.key;
      setTyping(typeBuf.current);
      if (typeTimer.current) clearTimeout(typeTimer.current);
      typeTimer.current = setTimeout(flushTyping, 350);
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const text = e.clipboardData.getData("text");
    if (!text) return;
    e.preventDefault();
    typeBuf.current += text.slice(0, 200);
    flushTyping();
  };

  // ── Nothing to help with: what the cloud browser is doing ────────────────
  if (!req) {
    if (!live) return null;
    if (!live.busy) {
      return (
        <div className="flex items-center gap-3 bg-white border border-gray-200 rounded-2xl px-4 py-2.5 mb-4 text-sm">
          <Monitor className="w-4 h-4 text-gray-400" />
          <span
            className={`w-2 h-2 rounded-full ${
              !live.online
                ? "bg-red-500"
                : live.paused
                  ? "bg-amber-500"
                  : "bg-green-500"
            }`}
          />
          <span className="text-gray-700">
            <b>{live.computer}</b>{" "}
            {!live.online
              ? "is offline (check the due-worker on Railway)"
              : live.paused
                ? "is paused"
                : "is idle. It checks new policies as they come in."}
          </span>
          <button
            onClick={() => control(live.paused ? "resume" : "pause")}
            className="ml-auto px-3 py-1 rounded-lg border border-gray-300 text-gray-700 flex items-center gap-1"
          >
            {live.paused ? (
              <>
                <Play className="w-3.5 h-3.5" /> Resume
              </>
            ) : (
              <>
                <Pause className="w-3.5 h-3.5" /> Pause
              </>
            )}
          </button>
          {error && <span className="text-red-600">{error}</span>}
        </div>
      );
    }
    return (
      <div className="bg-slate-50 border-2 border-slate-300 rounded-2xl p-4 mb-4">
        <div className="flex flex-wrap items-center gap-3 mb-2">
          <Monitor className="w-5 h-5 text-slate-600 flex-shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-gray-900 text-sm">
              <span className="text-[11px] font-bold text-slate-500 mr-1.5">
                {live.computer}
              </span>
              {live.carrier || "Checking a policy"}
              {live.policy ? ` · ${live.policy}` : ""}
              {live.customer ? ` · ${live.customer}` : ""}
            </p>
            <p className="text-xs text-gray-600 flex items-center gap-1.5">
              <Loader2 className="w-3 h-3 animate-spin flex-shrink-0" />
              {handing === "take"
                ? "Handing control to you…"
                : handing === "stop"
                  ? "Stopping…"
                  : live.note || "Working…"}
            </p>
          </div>
          <button
            onClick={() => control("stop")}
            disabled={!!handing}
            title="Stop this policy"
            className="p-2 rounded-lg bg-white border border-gray-300 text-red-600 hover:bg-red-50 disabled:opacity-50"
          >
            <Square className="w-4 h-4" />
          </button>
          <button
            onClick={() => control("pause")}
            title="Finish this policy, then stop until you press Resume"
            className="p-2 rounded-lg bg-white border border-gray-300 text-gray-600"
          >
            <Pause className="w-4 h-4" />
          </button>
        </div>
        <div className="relative border border-gray-300 rounded-lg overflow-hidden bg-white group">
          {live.screenshot ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`data:image/jpeg;base64,${live.screenshot}`}
              alt="Cloud browser"
              className="w-full select-none"
            />
          ) : (
            <div className="h-48 flex items-center justify-center text-sm text-gray-400">
              Connecting to the screen…
            </div>
          )}
          <button
            onClick={() => control("take")}
            disabled={!!handing}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 px-5 py-2.5 rounded-full bg-amber-500 text-white font-semibold shadow-lg hover:bg-amber-600 disabled:opacity-60 flex items-center gap-2"
          >
            {handing === "take" ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Hand className="w-4 h-4" />
            )}
            Take control
          </button>
        </div>
        <div className="mt-2 flex gap-2">
          <div className="relative flex-1">
            <Lightbulb className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-amber-500" />
            <input
              value={liveTip}
              onChange={(e) => setLiveTip(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && sendLiveTip()}
              placeholder="Tell the AI while it works, e.g. open the Payments tab for the next due date"
              className="w-full pl-8 pr-3 py-2 text-sm border border-gray-300 rounded-lg bg-white"
            />
          </div>
          <button
            onClick={sendLiveTip}
            disabled={!liveTip.trim() || sending}
            className="px-3 py-2 text-sm font-semibold rounded-lg bg-amber-500 text-white disabled:opacity-40"
          >
            {sending ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              "Send tip"
            )}
          </button>
        </div>
        {saved && (
          <p className="text-xs text-green-700 mt-1">
            ✓ Sent: “{saved}”. The AI acts on it at its next step and remembers
            it for {live.site || "this site"}.
          </p>
        )}
        {notesBox}
        {error && <p className="text-sm text-red-600 mt-2">{error}</p>}
      </div>
    );
  }

  // ── You're in control: the screen is the browser ─────────────────────────
  const tookControl = req.question.startsWith("You have control");
  return (
    <div className="bg-amber-50 border-2 border-amber-300 rounded-2xl p-4 mb-4">
      <div className="flex flex-wrap items-center gap-3 mb-2">
        <Hand className="w-5 h-5 text-amber-600 flex-shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-gray-900 text-sm">
            <span className="text-[11px] font-bold text-amber-700 mr-1.5">
              {req.computer || live?.computer}
            </span>
            {tookControl ? "You're in control" : "Needs your help"}:{" "}
            {req.carrier || "carrier"} · {req.policy}
            {req.customer ? ` · ${req.customer}` : ""}
            {reqs.length > 1 && (
              <span className="font-normal text-gray-500">
                {" "}
                · {reqs.length - 1} more waiting
              </span>
            )}
          </p>
          {!tookControl && (
            <p className="text-xs text-gray-700">{req.question}</p>
          )}
        </div>
        <button
          onClick={() => {
            setDrawMode(!drawMode);
            setBox(null);
            setPath([]);
          }}
          title="Draw around where the information is, so the AI knows where to look"
          className={`px-3 py-2 text-sm font-semibold rounded-lg border flex items-center gap-1.5 ${
            drawMode
              ? "bg-rose-600 text-white border-rose-600"
              : "bg-white text-gray-700 border-gray-300"
          }`}
        >
          <PenLine className="w-4 h-4" /> {drawMode ? "Drawing…" : "Mark"}
        </button>
        <button
          onClick={() => finish("resume")}
          className="px-3 py-2 text-sm font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 flex items-center gap-1.5"
        >
          <Bot className="w-4 h-4" /> Give back to AI
        </button>
        <button
          onClick={() => finish("skip")}
          title="Move on to the next policy"
          className="px-3 py-2 text-sm font-semibold rounded-lg bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 flex items-center gap-1.5"
        >
          <SkipForward className="w-4 h-4" /> Skip
        </button>
        <button
          onClick={() => finish("done")}
          title="This page shows the policy's amount due"
          className="px-3 py-2 text-sm font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 flex items-center gap-1.5"
        >
          <Check className="w-4 h-4" /> Done
        </button>
        <div className="relative">
          <button
            onClick={() => setMenu(!menu)}
            className="p-2 rounded-lg bg-white border border-gray-300 text-gray-600"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
          {menu && (
            <div className="absolute right-0 top-full mt-1 z-20 w-64 bg-white border border-gray-200 rounded-xl shadow-lg p-2 text-sm">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const u = goUrl.trim();
                  if (!u) return;
                  flushTyping();
                  act({
                    type: "goto",
                    url: /^https?:\/\//.test(u) ? u : `https://${u}`,
                  });
                  setGoUrl("");
                  setMenu(false);
                }}
                className="flex gap-1 mb-1"
              >
                <input
                  value={goUrl}
                  onChange={(e) => setGoUrl(e.target.value)}
                  placeholder="Go to a website…"
                  className="flex-1 min-w-0 px-2 py-1.5 border border-gray-200 rounded-lg text-sm"
                />
                <button className="px-2 rounded-lg bg-gray-100 text-gray-700">
                  <Globe className="w-4 h-4" />
                </button>
              </form>
              <button
                onClick={() => finish("down")}
                className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-gray-50 flex items-center gap-2 text-gray-700"
              >
                <CloudOff className="w-4 h-4" /> Site is down (try later)
              </button>
              <button
                onClick={() => finish("skip")}
                className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-gray-50 flex items-center gap-2 text-gray-700"
              >
                <SkipForward className="w-4 h-4" /> Skip this policy
              </button>
            </div>
          )}
        </div>
      </div>

      <div
        ref={screenRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          flushTyping();
        }}
        className={`relative rounded-lg overflow-hidden bg-white outline-none border-2 ${
          focused ? "border-amber-500" : "border-gray-300"
        }`}
      >
        {req.screenshot ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={imgRef}
            src={`data:image/jpeg;base64,${req.screenshot}`}
            alt="Cloud browser"
            onClick={onClick}
            draggable={false}
            className="w-full cursor-pointer select-none"
          />
        ) : (
          <div className="h-48 flex items-center justify-center text-sm text-gray-400">
            Waiting for the screen…
          </div>
        )}
        {drawMode && req.screenshot && (
          <svg
            className="absolute inset-0 w-full h-full cursor-crosshair touch-none"
            onPointerDown={onDrawStart}
            onPointerMove={onDrawMove}
            onPointerUp={onDrawEnd}
          >
            {path.length > 1 && (
              <polyline
                points={path.map((p) => `${p.x},${p.y}`).join(" ")}
                fill="rgba(225,29,72,0.08)"
                stroke="#e11d48"
                strokeWidth={3}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}
          </svg>
        )}
        {clickMark && (
          <span
            className="absolute w-6 h-6 -ml-3 -mt-3 rounded-full border-2 border-red-500 bg-red-500/20 pointer-events-none animate-ping"
            style={{ left: clickMark.x, top: clickMark.y }}
          />
        )}
        <span className="absolute top-2 left-2 px-2 py-1 rounded bg-black/60 text-white text-[11px] flex items-center gap-1 pointer-events-none">
          <Keyboard className="w-3 h-3" />
          {focused
            ? "Click, scroll and type on the screen"
            : "Click the screen to use it"}
        </span>
        {(typing || req.pending > 0) && (
          <span className="absolute top-2 right-2 px-2 py-1 rounded bg-black/60 text-white text-xs flex items-center gap-1 pointer-events-none max-w-[60%] truncate">
            <Loader2 className="w-3 h-3 animate-spin flex-shrink-0" />
            {typing ? `Typing “${typing.slice(-30)}”` : "Working…"}
          </span>
        )}
      </div>
      {drawMode && (
        <div className="mt-2 flex flex-wrap items-center gap-2 bg-white border-2 border-rose-300 rounded-lg p-2">
          <PenLine className="w-4 h-4 text-rose-600 flex-shrink-0" />
          {box ? (
            <>
              <input
                autoFocus
                value={boxNote}
                onChange={(e) => setBoxNote(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && sendMark()}
                placeholder="What's here? e.g. Next due date, Last payment"
                className="flex-1 min-w-[200px] px-2 py-1.5 border border-gray-200 rounded-lg text-sm"
              />
              <button
                onClick={sendMark}
                className="px-3 py-1.5 text-sm font-semibold rounded-lg bg-rose-600 text-white"
              >
                Save mark
              </button>
              <button
                onClick={() => {
                  setBox(null);
                  setPath([]);
                }}
                className="px-2 py-1.5 text-sm text-gray-500"
              >
                Redo
              </button>
            </>
          ) : (
            <span className="text-sm text-gray-600">
              Circle the spot on the screen that shows the information (scroll
              first if it&apos;s lower down).
            </span>
          )}
        </div>
      )}

      <div className="mt-2 flex gap-2">
        <div className="relative flex-1">
          <Lightbulb className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-amber-500" />
          <input
            value={tip}
            onChange={(e) => setTip(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && sendTip()}
            placeholder="Tip for the AI, e.g. scroll down to Coverage Summary for the next due date"
            className="w-full pl-8 pr-3 py-2 text-sm border border-gray-300 rounded-lg bg-white"
          />
        </div>
        <button
          onClick={sendTip}
          disabled={!tip.trim()}
          className="px-3 py-2 text-sm font-semibold rounded-lg bg-amber-500 text-white disabled:opacity-40"
        >
          Send tip
        </button>
      </div>
      {saved && (
        <p className="text-xs text-green-700 mt-1">
          ✓ Remembered for {req.carrier || "this carrier"}: “{saved}”. The AI
          uses it now and on every future check.
        </p>
      )}
      {notesBox}

      <p className="text-[11px] text-gray-500 mt-1 truncate">
        {req.title ? `${req.title} · ` : ""}
        {req.url} · Passwords you type are never saved · Alt+← goes back
      </p>

      {req.select && (
        <div className="mt-3 bg-white border-2 border-amber-400 rounded-lg p-3">
          <p className="text-sm font-semibold text-gray-900 mb-2">
            Choose from the dropdown
            {req.select.label ? `: ${req.select.label}` : ""}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {req.select.options.map((o) => (
              <button
                key={o}
                onClick={() =>
                  act({
                    type: "select",
                    x: req.select!.x,
                    y: req.select!.y,
                    value: o,
                  })
                }
                className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 hover:bg-amber-50 hover:border-amber-400"
              >
                {o}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && <p className="text-sm text-red-600 mt-2">{error}</p>}
    </div>
  );
}

// Every cloud screen, side by side. A screen you're helping or controlling gets the full width.
export default function CloudHelp() {
  const [screens, setScreens] = useState<LiveState[]>([]);
  const [help, setHelp] = useState<HelpReq[]>([]);

  const load = useCallback(async () => {
    try {
      const d = await fetch("/api/due-reminders?live=1", {
        cache: "no-store",
      }).then((r) => r.json());
      setScreens(d.screens || []);
      setHelp(d.help || []);
    } catch {}
  }, []);

  const helping = help.length > 0;
  const active = helping || screens.some((s) => s.busy);
  // You're using the screen: refresh fast so it feels like your own browser. Slower while it
  // works on its own, slow when idle
  useEffect(() => {
    let stop = false;
    let t: ReturnType<typeof setTimeout>;
    const loop = async () => {
      await load();
      if (!stop) t = setTimeout(loop, helping ? 250 : active ? 700 : 3000);
    };
    loop();
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [load, active, helping]);

  if (!screens.length && !help.length) return null;
  const names = screens.map((s) => s.computer);
  const reqsFor = (name: string, i: number) =>
    help.filter(
      (h) =>
        (h.computer || "Cloud") === name ||
        // a request from a screen that isn't listed: show it on the first one
        (i === 0 && !names.includes(h.computer || "Cloud")),
    );
  const list = screens.length
    ? screens
    : [{ computer: help[0].computer || "Cloud" } as LiveState];
  return (
    <div className="grid gap-3 lg:grid-cols-2 mb-4">
      {list.map((s, i) => {
        const reqs = reqsFor(s.computer, i);
        const wide = reqs.length > 0 || list.length === 1;
        return (
          <div
            key={s.computer}
            className={`[&>div]:mb-0 ${wide ? "lg:col-span-2" : ""}`}
          >
            <Screen live={screens.length ? s : null} reqs={reqs} load={load} />
          </div>
        );
      })}
    </div>
  );
}
