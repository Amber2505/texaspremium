//admin/message-stored/page.tsx
/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
} from "react";
import { RingCentralMessage } from "@/lib/models/message";
import { io, Socket } from "socket.io-client";
import Image from "next/image";
import { franc } from "franc"; //helpful for determining whether to use English or Spanish footer in scheduled messages based on message content
import AdminShell from "../_components/AdminShell";

interface ConversationSummary {
  phoneNumber: string;
  conversationId?: string; // NEW: Unique identifier for conversation
  participants?: string[]; // NEW: All participants in conversation
  isGroup?: boolean; // NEW: Flag for group messages
  messageCount: number;
  lastMessage: RingCentralMessage;
  lastMessageTime: string;
  unreadCount?: number;
  matchingMessages?: string[]; // For content search results
}

// Type for stored message filtering
interface StoredMessage {
  id?: string;
  direction?: string;
  readStatus?: string;
}

// Type for attachment
interface MessageAttachment {
  id?: string;
  uri?: string;
  azureUrl?: string;
  type?: string;
  contentType?: string;
  filename?: string;
  textContent?: string; // cached body of a text/plain part (see attachment-text route)
}

interface ScheduledMessage {
  _id: string;
  conversationId: string;
  phoneNumbers: string[];
  message: string;
  scheduledAt: string;
  status: string;
  createdAt: string;
  lastError?: string;
}

interface ScheduledConvSummary {
  conversationId: string;
  phoneNumbers: string[];
  scheduledCount: number;
  nextScheduledAt: string;
  messages: ScheduledMessage[];
}

function InlineTranslate({
  text,
  direction = "to-en",
  label = "Translate",
}: {
  text: string;
  direction?: string;
  label?: string;
}) {
  const [translated, setTranslated] = useState("");
  const [loading, setLoading] = useState(false);
  const [shown, setShown] = useState(false);

  const translate = async () => {
    if (shown) {
      setShown(false);
      return;
    }
    if (translated) {
      setShown(true);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/messages/translate-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, direction }),
      });
      const data = await res.json();
      if (data.translated) {
        setTranslated(data.translated);
        setShown(true);
      }
    } catch {
      /* silent */
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mt-1 mb-1">
      <button
        onClick={translate}
        className="flex items-center gap-1 text-[10px] text-gray-400 hover:text-blue-500 transition-colors"
      >
        {loading ? (
          <div className="w-3 h-3 border border-gray-400 border-t-transparent rounded-full animate-spin" />
        ) : (
          <span>🌐</span>
        )}
        {loading ? "Translating…" : shown ? "Hide" : label}
      </button>
      {shown && translated && (
        <div className="mt-1 px-2 py-1.5 bg-blue-50 border border-blue-100 rounded-lg text-xs text-gray-700 italic">
          {translated}
        </div>
      )}
    </div>
  );
}

// Single source of truth for merging message batches: dedupe by id (the
// server copy always wins) and re-sort chronologically. Without the sort,
// any batch that comes back out of order re-appends mid-thread messages
// to the bottom, which reads as "old messages disappeared, then moved."
function mergeMessages(
  existing: RingCentralMessage[],
  incoming: RingCentralMessage[],
  { dropOptimistic = false } = {},
): RingCentralMessage[] {
  const byId = new Map<string, RingCentralMessage>();
  for (const m of existing) {
    if (!m.id) continue;
    if (dropOptimistic && m.id.startsWith("optimistic-")) {
      // This optimistic message is going away — now it's safe to free its
      // blob URLs. Doing it any earlier breaks the preview mid-render.
      for (const a of m.attachments || []) {
        const url = (a as MessageAttachment).azureUrl;
        if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
      }
      continue;
    }
    byId.set(m.id, m);
  }
  for (const m of incoming) {
    if (m.id) byId.set(m.id, m);
  }
  return Array.from(byId.values()).sort(
    (a, b) =>
      new Date(a.creationTime).getTime() - new Date(b.creationTime).getTime(),
  );
}

// RingCentral delivers an inline "reply to a message" as an MMS whose real
// text lives in a tiny text/plain part instead of `subject` — which is just
// the placeholder "Replied to a message:". Without this the words never
// render at all and staff have to download a .txt to read "Hi how are you".
// Goes through /api/download to dodge CORS on the blob.
// RingCentral delivers an inline "reply to a message" as an MMS whose real
// text lives in a text/plain part with NO uri — only an attachment id. It has
// to be pulled from RC's message-store content endpoint with a token, so this
// goes through our own route, which caches the result into Mongo so each
// attachment costs exactly one RC call, ever.
function InlineTextAttachment({
  messageId,
  isOutbound,
  cachedText,
}: {
  messageId: string;
  isOutbound: boolean;
  cachedText?: string;
}) {
  const [text, setText] = useState<string | null>(cachedText ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (cachedText !== undefined) return; // already stored — no request at all
    let cancelled = false;
    fetch(
      `/api/messages/attachment-text?messageId=${encodeURIComponent(messageId)}`,
    )
      .then((r) =>
        r.ok ? r.json() : Promise.reject(new Error("fetch failed")),
      )
      .then((d) => {
        if (!cancelled) setText((d.text ?? "").trim());
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [messageId, cachedText]);

  if (failed || text === "") return null;
  if (text === null)
    return <span className="text-xs opacity-50">Loading reply…</span>;

  return (
    <p
      className={`break-words whitespace-pre-wrap text-sm sm:text-base ${
        isOutbound ? "text-white" : "text-gray-900"
      }`}
    >
      {text}
    </p>
  );
}

interface VCardContact {
  name: string;
  phones: { label: string; number: string }[];
  emails: string[];
}

// Handles vCard 2.1 (TEL;HOME:) and 3.0/4.0 (TEL;TYPE=CELL:), and files
// containing several BEGIN:VCARD blocks — contact-app exports often repeat
// the same person, once with the number and once without.
function parseVCards(raw: string): VCardContact[] {
  const blocks = raw
    .split(/BEGIN:VCARD/i)
    .slice(1)
    .map((b) => b.split(/END:VCARD/i)[0]);

  const contacts: VCardContact[] = [];

  for (const block of blocks) {
    // Unfold: a leading space/tab means the line continues the previous one
    const lines = block
      .replace(/\r\n[ \t]/g, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let name = "";
    let fallbackName = "";
    const phones: { label: string; number: string }[] = [];
    const emails: string[] = [];

    for (const line of lines) {
      const sep = line.indexOf(":");
      if (sep === -1) continue;
      const rawKey = line.slice(0, sep);
      const value = line.slice(sep + 1).trim();
      if (!value) continue;

      const parts = rawKey.split(";");
      const key = parts[0].toUpperCase();
      const params = parts.slice(1).map((p) => p.toUpperCase());

      if (key === "FN") {
        name = value;
      } else if (key === "N" && !fallbackName) {
        // N is Last;First;Middle;Prefix;Suffix — reorder to First Last
        const [last, first, middle] = value.split(";");
        fallbackName = [first, middle, last].filter(Boolean).join(" ").trim();
      } else if (key === "TEL") {
        const label =
          params
            .find(
              (p) => !p.startsWith("TYPE=") && p !== "PREF" && p !== "VOICE",
            )
            ?.toLowerCase() ||
          params
            .find((p) => p.startsWith("TYPE="))
            ?.replace("TYPE=", "")
            .toLowerCase() ||
          "phone";
        phones.push({ label, number: value });
      } else if (key === "EMAIL") {
        emails.push(value);
      }
    }

    const finalName = name || fallbackName;
    if (finalName || phones.length) {
      contacts.push({ name: finalName, phones, emails });
    }
  }

  // Merge duplicates by name — keep the block that actually has details
  const byName = new Map<string, VCardContact>();
  for (const c of contacts) {
    const key = c.name.toLowerCase();
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, c);
      continue;
    }
    for (const p of c.phones) {
      if (
        !existing.phones.some(
          (e) => e.number.replace(/\D/g, "") === p.number.replace(/\D/g, ""),
        )
      ) {
        existing.phones.push(p);
      }
    }
    for (const e of c.emails) {
      if (!existing.emails.includes(e)) existing.emails.push(e);
    }
  }

  return Array.from(byName.values());
}

function VCardAttachment({
  url,
  filename,
  isOutbound,
}: {
  url: string;
  filename?: string;
  isOutbound: boolean;
}) {
  const [contacts, setContacts] = useState<VCardContact[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;

    fetch(url)
      .then((res) => res.text())
      .then((raw) => {
        if (!active) return;
        setContacts(parseVCards(raw));
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setContacts([]);
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [url]);

  const primary = contacts[0];
  const label = primary?.name || filename || "Contact card";

  return (
    <div
      className={`max-w-sm rounded-xl border p-3 shadow-sm ${
        isOutbound
          ? "bg-blue-700 border-blue-600 text-white"
          : "bg-white border-gray-200 text-gray-900"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{label}</p>
          {loading ? (
            <p className="mt-1 text-xs opacity-70">Loading contact…</p>
          ) : primary ? (
            <div className="mt-2 space-y-1 text-xs">
              {primary.phones.map((phone, idx) => (
                <div
                  key={`${phone.label}-${phone.number}-${idx}`}
                  className="flex items-center gap-2"
                >
                  <span className="uppercase tracking-wide opacity-70">
                    {phone.label}
                  </span>
                  <a
                    href={`tel:${phone.number.replace(/\s+/g, "")}`}
                    className="truncate underline-offset-2 hover:underline"
                  >
                    {phone.number}
                  </a>
                </div>
              ))}
              {primary.emails.map((email, idx) => (
                <div key={`${email}-${idx}`} className="truncate">
                  <a
                    href={`mailto:${email}`}
                    className="underline-offset-2 hover:underline"
                  >
                    {email}
                  </a>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-1 text-xs opacity-70">vCard attachment</p>
          )}
        </div>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className={`inline-flex items-center rounded px-2 py-1 text-[10px] font-medium ${
            isOutbound
              ? "bg-blue-600 hover:bg-blue-500"
              : "bg-gray-100 hover:bg-gray-200"
          }`}
          title={filename || "Open vCard"}
        >
          Open
        </a>
      </div>
    </div>
  );
}

const EMOJI_GROUPS: { label: string; emojis: string[] }[] = [
  {
    label: "Common",
    emojis: ["👍", "🙏", "✅", "😊", "❤️", "👌", "🎉", "😂", "🙌", "👏"],
  },
  {
    label: "Smileys",
    emojis: [
      "😀",
      "😃",
      "😄",
      "😁",
      "😅",
      "😊",
      "🙂",
      "😉",
      "😍",
      "🥰",
      "😘",
      "😎",
      "🤗",
      "🤔",
      "😐",
      "😕",
      "🙁",
      "😢",
      "😭",
      "😅",
      "😳",
      "🤝",
      "🫡",
      "😴",
    ],
  },
  {
    label: "Business",
    emojis: [
      "📄",
      "📋",
      "📅",
      "💳",
      "💰",
      "🚗",
      "🏠",
      "📞",
      "📧",
      "⏰",
      "✍️",
      "📎",
      "🔒",
      "🧾",
      "🏦",
      "📊",
    ],
  },
  {
    label: "Symbols",
    emojis: [
      "✅",
      "❌",
      "⚠️",
      "❗",
      "❓",
      "⭐",
      "🔴",
      "🟢",
      "🟡",
      "➡️",
      "🔁",
      "💯",
      "🆗",
      "🔔",
      "📌",
      "➕",
    ],
  },
];

// GSM-7 basic + extension sets. Anything outside these forces the whole
// message to UCS-2, which cuts the per-segment limit from 160 chars to 70 —
// one emoji in a 150-char reminder turns 1 segment into 3.
const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7_EXTENDED = "^{}\\[~]|€";

function smsInfo(text: string): {
  encoding: "GSM-7" | "UCS-2";
  chars: number;
  segments: number;
  remaining: number;
} {
  const isGsm = [...text].every(
    (c) => GSM7_BASIC.includes(c) || GSM7_EXTENDED.includes(c),
  );

  if (isGsm) {
    // Extended chars occupy two septets each
    const units = [...text].reduce(
      (n, c) => n + (GSM7_EXTENDED.includes(c) ? 2 : 1),
      0,
    );
    const single = 160;
    const multi = 153; // 7 septets go to the concatenation header
    const segments =
      units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi);
    const cap = segments <= 1 ? single : multi * segments;
    return {
      encoding: "GSM-7",
      chars: units,
      segments,
      remaining: cap - units,
    };
  }

  // UCS-2 counts UTF-16 code units, so an emoji outside the BMP costs 2
  const units = text.length;
  const single = 70;
  const multi = 67;
  const segments =
    units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi);
  const cap = segments <= 1 ? single : multi * segments;
  return { encoding: "UCS-2", chars: units, segments, remaining: cap - units };
}

const NEEDS_REPLY_AFTER_MS = 30 * 60 * 1000;

// Closers that don't need an answer — keeps "gracias" from pinning a thread.
// Deliberately excludes "yes"/"si": those often answer our own question
// ("want me to renew?") and DO need action.
const ACK_ONLY =
  /^(ok(ay)?|k|thanks?|thank you|thx|ty|gracias|muchas gracias|ok gracias|perfect|perfecto|great|got it|sounds good|will do|cool|👍|🙏|❤️|✅|👌)[\s.!]*$/i;

const AUTO_REPLY_MARKER =
  /automated after-hours message|mensaje automático fuera de horario/i;

// iPhone tapbacks arrive as plain SMS: Liked "…", Loved "…"
const TAPBACK =
  /^(Liked|Loved|Laughed at|Emphasized|Disliked|Questioned|Le gustó|Le encantó)\s+[“"]/i;

type ReplyVerdict = { needsReply: boolean; reason: string };

// Free checks only — decides which threads are even worth asking the AI about
function isReplyCandidate(conv: ConversationSummary, now: number): boolean {
  const m = conv.lastMessage;
  if (!m || !m.id) return false;
  // Our after-hours auto-reply doesn't count as a human answer
  const isAutoReply =
    m.direction === "Outbound" && AUTO_REPLY_MARKER.test(m.subject || "");
  if (m.direction !== "Inbound" && !isAutoReply) return false;
  if (m.type === "AnsweredCall") return false; // they talked on the phone
  const text = (m.subject || "").trim();
  if (!isAutoReply && text && !m.attachments?.length) {
    if (ACK_ONLY.test(text) || TAPBACK.test(text)) return false;
  }
  return now - new Date(conv.lastMessageTime).getTime() >= NEEDS_REPLY_AFTER_MS;
}

const verdictKey = (conv: ConversationSummary) =>
  `${conv.conversationId || conv.phoneNumber}:${conv.lastMessage?.id}`;

// No verdict yet = pinned (fail open) so nothing hides if the AI is down
function needsReply(
  conv: ConversationSummary,
  now: number,
  verdicts: Record<string, ReplyVerdict>,
): boolean {
  if (!isReplyCandidate(conv, now)) return false;
  return verdicts[verdictKey(conv)]?.needsReply !== false;
}

function formatWaiting(ms: number): string {
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  return `${Math.floor(hrs / 24)}d`;
}

function EmojiPicker({
  onPick,
  onClose,
}: {
  onPick: (emoji: string) => void;
  onClose: () => void;
}) {
  const [group, setGroup] = useState(0);

  return (
    <div className="absolute bottom-full mb-2 left-0 z-50 w-72 bg-white border border-gray-200 rounded-xl shadow-xl overflow-hidden">
      <div className="flex border-b border-gray-100">
        {EMOJI_GROUPS.map((g, i) => (
          <button
            key={g.label}
            onClick={() => setGroup(i)}
            className={`flex-1 px-2 py-2 text-[11px] font-semibold transition-colors ${
              group === i
                ? "text-blue-600 border-b-2 border-blue-600"
                : "text-gray-400 hover:text-gray-600"
            }`}
          >
            {g.label}
          </button>
        ))}
        <button
          onClick={onClose}
          className="px-2 text-gray-300 hover:text-gray-500"
          title="Close"
        >
          <svg
            className="w-4 h-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>
      <div className="grid grid-cols-8 gap-0.5 p-2 max-h-48 overflow-y-auto">
        {EMOJI_GROUPS[group].emojis.map((e, i) => (
          <button
            key={`${e}-${i}`}
            onClick={() => onPick(e)}
            className="text-xl leading-none p-1.5 rounded-lg hover:bg-gray-100 transition-colors"
          >
            {e}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function MessageStoredPage() {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [filterType, setFilterType] = useState<"all" | "unread" | "scheduled">(
    "all",
  );
  const [selectedPhone, setSelectedPhone] = useState<string | null>(null);
  const [selectedConversationId, setSelectedConversationId] = useState<
    string | null
  >(null); // NEW
  const [selectedParticipants, setSelectedParticipants] = useState<string[]>(
    [],
  ); // NEW
  const [conversation, setConversation] = useState<RingCentralMessage[]>([]);
  // Mirror of `conversation` so callbacks can read the latest messages
  // without re-creating themselves on every incoming message.
  const conversationRef = useRef<RingCentralMessage[]>([]);
  // Where the user was before older messages were prepended — restored after commit
  const scrollRestoreRef = useRef<{ height: number; top: number } | null>(null);
  // Becomes true once the initial scroll-to-bottom (or the user) has scrolled,
  // so "scrollTop is 0" isn't mistaken for "user scrolled to the top"
  const userScrolledRef = useRef(false);
  const [mounted, setMounted] = useState(false);
  const [messageInput, setMessageInput] = useState("");
  const [sending, setSending] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const [showNewMessageModal, setShowNewMessageModal] = useState(false);
  const [newPhoneNumber, setNewPhoneNumber] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [openDropdown, setOpenDropdown] = useState<string | null>(null);
  const [shouldScrollToBottom, setShouldScrollToBottom] = useState(true);
  const FOOTER_EN = `\n\nNote: This is a scheduled reminder. If this has already been taken care of, please disregard — or reply to update your status.`;
  const FOOTER_ES = `\n\nNota: Este es un recordatorio programado. Si esto ya fue atendido, por favor ignórelo — o responda para actualizar su estado.`;
  const getFooter = (text: string): string => {
    if (!text || text.trim().length < 10) return FOOTER_EN;
    const lang = franc(text, { only: ["eng", "spa"] });
    return lang === "spa" ? FOOTER_ES : FOOTER_EN;
  };
  // Delete features
  const [selectMode, setSelectMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(
    new Set(),
  );

  // Image lightbox state
  const [lightboxImage, setLightboxImage] = useState<{
    url: string;
    filename: string;
    allImages: Array<{ url: string; filename: string }>;
    currentIndex: number;
  } | null>(null);

  // Server-side pagination state
  const [hasMore, setHasMore] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const conversationsListRef = useRef<HTMLDivElement>(null);
  const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // Only the newest list request may write to state
  const fetchSeqRef = useRef(0);

  // Message pagination state
  const [hasMoreMessages, setHasMoreMessages] = useState(true);
  const [isLoadingMoreMessages, setIsLoadingMoreMessages] = useState(false);
  // State flips a render late, so fast scroll events could fire two loads for
  // the same page. A ref lock is instant.
  const loadingOlderRef = useRef(false);
  const dupPagesRef = useRef(0);
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [messagesSkip, setMessagesSkip] = useState(0);
  const [isLoadingConversation, setIsLoadingConversation] = useState(false);
  const [activeSearchText, setActiveSearchText] = useState(""); // Track search when viewing conversation
  const [matchingMessageIndices, setMatchingMessageIndices] = useState<
    number[]
  >([]);

  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [scheduledDateTime, setScheduledDateTime] = useState("");
  const [scheduling, setScheduling] = useState(false);
  const [scheduledMessages, setScheduledMessages] = useState<
    ScheduledMessage[]
  >([]);
  const [showScheduledPanel, setShowScheduledPanel] = useState(false);
  const [editingScheduled, setEditingScheduled] =
    useState<ScheduledMessage | null>(null);
  const [editScheduledDateTime, setEditScheduledDateTime] = useState("");
  const [savingScheduledEdit, setSavingScheduledEdit] = useState(false);

  // Menu and details modal state
  const [showChatMenu, setShowChatMenu] = useState(false);
  const [showDetailsModal, setShowDetailsModal] = useState(false);
  const [editingScheduledMessage, setEditingScheduledMessage] = useState("");
  const [scheduledConversations, setScheduledConversations] = useState<
    ScheduledConvSummary[]
  >([]);
  const sendingRef = useRef<HTMLDivElement>(null);
  const isSendingRef = useRef(false);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // Off hides MissedCall/AnsweredCall entries so the thread is just messages
  // and voicemails. Defaults OFF — turning it on needs the accounting code.
  const [showCalls, setShowCalls] = useState(false);
  const [showCallCodeModal, setShowCallCodeModal] = useState(false);
  const [callCode, setCallCode] = useState("");
  const [callCodeError, setCallCodeError] = useState("");
  const [verifyingCallCode, setVerifyingCallCode] = useState(false);

  const verifyCallCode = async () => {
    if (!callCode.trim()) return;
    setVerifyingCallCode(true);
    setCallCodeError("");
    try {
      const res = await fetch("/api/messages/verify-call-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: callCode.trim() }),
      });
      const data = await res.json();
      if (!data.valid) {
        setCallCodeError("Incorrect code.");
        setCallCode("");
        return;
      }
      const now = new Date();
      const endOfDay = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        23,
        59,
        59,
        999,
      ).getTime();
      setShowCalls(true);
      localStorage.setItem(
        "show_calls",
        JSON.stringify({ enabled: true, expiresAt: endOfDay }),
      );
      setShowCallCodeModal(false);
      setCallCode("");
    } catch {
      setCallCodeError("Could not verify. Try again.");
    } finally {
      setVerifyingCallCode(false);
    }
  };
  const [claims, setClaims] = useState<
    Record<
      string,
      { agentName: string; claimedAt: string; previousAgent?: string | null }
    >
  >({});
  const [agentName, setAgentName] = useState("");
  const [showNamePrompt, setShowNamePrompt] = useState(false);
  const [nameInput, setNameInput] = useState("");
  const [agentList, setAgentList] = useState<string[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [newAgent, setNewAgent] = useState("");
  const [newAgentCode, setNewAgentCode] = useState("");
  const [newAgentError, setNewAgentError] = useState("");
  const [removeAgent, setRemoveAgent] = useState<string | null>(null);
  const [removeCode, setRemoveCode] = useState("");
  const [removeError, setRemoveError] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [claiming, setClaiming] = useState(false);

  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [replyVerdicts, setReplyVerdicts] = useState<
    Record<string, ReplyVerdict>
  >({});
  // Keys already asked about this session — the 10s poll must never re-ask
  const requestedVerdictsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const pending = conversations
      .filter((c) => isReplyCandidate(c, now))
      .filter((c) => !requestedVerdictsRef.current.has(verdictKey(c)))
      .map((c) => ({
        conversationId: c.conversationId || c.phoneNumber,
        lastMessageId: c.lastMessage.id as string,
      }));
    if (pending.length === 0) return;

    const t = setTimeout(async () => {
      pending.forEach((p) =>
        requestedVerdictsRef.current.add(
          `${p.conversationId}:${p.lastMessageId}`,
        ),
      );
      for (let i = 0; i < pending.length; i += 25) {
        try {
          const res = await fetch("/api/messages/reply-status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ items: pending.slice(i, i + 25) }),
          });
          const data = await res.json();
          if (data.verdicts) {
            setReplyVerdicts((prev) => ({ ...prev, ...data.verdicts }));
          }
        } catch {
          /* fail open — stays pinned */
        }
      }
    }, 1500);
    return () => clearTimeout(t);
  }, [conversations, now]);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);
  const emojiPickerRef = useRef<HTMLDivElement>(null);
  const [showInlineSearch, setShowInlineSearch] = useState(false);
  const [inlineSearchInput, setInlineSearchInput] = useState("");
  const inlineSearchRef = useRef<HTMLInputElement>(null);

  // Translation state
  const [conversationLanguage, setConversationLanguage] = useState<"en" | "es">(
    "en",
  );
  const [showTranslatePreview, setShowTranslatePreview] = useState(false);
  const [translatedText, setTranslatedText] = useState("");
  const [translating, setTranslating] = useState(false);
  const [togglingLanguage, setTogglingLanguage] = useState(false);
  const [pendingTranslation, setPendingTranslation] = useState("");
  const [pendingTranslationInput, setPendingTranslationInput] = useState("");
  const translateDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const translationCacheRef = useRef<Map<string, string>>(new Map());
  const [scheduleTranslatedText, setScheduleTranslatedText] = useState("");
  const [translatingForSchedule, setTranslatingForSchedule] = useState(false);
  const [isRecurring, setIsRecurring] = useState(false);
  const [recurringExpirationDate, setRecurringExpirationDate] = useState("");

  // setMonth() overflows: Jan 31 + 1 month lands on Mar 3, and every later
  // date inherits that drift. Rebuild each date from the original day-of-month
  // instead, clamping to the last day when the target month is shorter.
  const getMonthlyDates = (
    startDatetime: string,
    expirationDate: string,
  ): string[] => {
    const dates: string[] = [];
    const start = new Date(startDatetime);
    // "2027-03-15" parses as UTC midnight — evening of the 14th in CST — and
    // setHours then clamps to the wrong day, silently dropping the last month.
    const [expYear, expMonth, expDay] = expirationDate.split("-").map(Number);
    const expiry = new Date(expYear, expMonth - 1, expDay, 23, 59, 59, 999);

    const anchorDay = start.getDate();
    const hours = start.getHours();
    const minutes = start.getMinutes();

    for (let i = 0; i < 120; i++) {
      const year = start.getFullYear();
      const month = start.getMonth() + i;

      // Day 0 of the following month = last day of this one
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      const day = Math.min(anchorDay, daysInMonth);

      const next = new Date(year, month, day, hours, minutes, 0, 0);
      if (next > expiry) break;
      dates.push(next.toISOString());
    }

    return dates;
  };

  const audioUnlockedRef = useRef(false);
  const socketRef = useRef<Socket | null>(null);
  const notificationPermissionRef = useRef(false);
  // The socket effect runs on [mounted] only, so anything it closes over is
  // frozen at mount. Mirror what its handlers need.
  const selectedConversationIdRef = useRef<string | null>(null);
  const refreshListRef = useRef<() => void>(() => {});

  // Unlock audio on first user interaction (Chrome requires this)
  useEffect(() => {
    const unlock = () => {
      if (audioUnlockedRef.current) return;
      const audio = new Audio("/message_sound.mp3");
      audio.volume = 0;
      audio
        .play()
        .then(() => {
          audio.pause();
          audioUnlockedRef.current = true;
        })
        .catch(() => {});

      // Browsers require a user gesture to prompt for notification
      // permission — piggyback on the same click/keydown as the audio unlock
      if (
        typeof Notification !== "undefined" &&
        Notification.permission === "default"
      ) {
        Notification.requestPermission().then((perm) => {
          notificationPermissionRef.current = perm === "granted";
        });
      } else if (typeof Notification !== "undefined") {
        notificationPermissionRef.current =
          Notification.permission === "granted";
      }
    };
    document.addEventListener("click", unlock);
    document.addEventListener("keydown", unlock);
    return () => {
      document.removeEventListener("click", unlock);
      document.removeEventListener("keydown", unlock);
    };
  }, []);

  const scrollToBottom = useCallback(() => {
    if (shouldScrollToBottom) {
      const container = messagesContainerRef.current;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    }
  }, [shouldScrollToBottom]);

  const scrollToBottomRef = useRef(scrollToBottom);
  useEffect(() => {
    scrollToBottomRef.current = scrollToBottom;
  }, [scrollToBottom]);

  // Lightbox functions - memoized for useEffect dependency
  const closeLightbox = useCallback(() => setLightboxImage(null), []);

  const navigateLightbox = useCallback((direction: "prev" | "next") => {
    setLightboxImage((current) => {
      if (!current) return null;
      const newIndex =
        direction === "prev"
          ? current.currentIndex - 1
          : current.currentIndex + 1;
      if (newIndex >= 0 && newIndex < current.allImages.length) {
        const newImage = current.allImages[newIndex];
        return {
          ...current,
          url: newImage.url,
          filename: newImage.filename,
          currentIndex: newIndex,
        };
      }
      return current;
    });
  }, []);

  // Back to conversations (for mobile)
  const handleBack = useCallback(() => {
    setSelectedPhone(null);
    setSelectedConversationId(null); // NEW
    setSelectedParticipants([]); // NEW
    setSelectMode(false);
    setSelectedMessageIds(new Set());
    setActiveSearchText("");
    setMatchingMessageIndices([]);
  }, []);

  // NEW: Helper to format phone number
  const formatPhoneNumber = (p: string) => {
    const c = p.replace(/\D/g, "");
    // Remove +1 and format as (XXX) XXX-XXXX
    if (c.length === 11 && c.startsWith("1")) {
      return `(${c.slice(1, 4)}) ${c.slice(4, 7)}-${c.slice(7)}`;
    }
    if (c.length === 10) {
      return `(${c.slice(0, 3)}) ${c.slice(3, 6)}-${c.slice(6)}`;
    }
    return p;
  };

  // NEW: Helper to display conversation name (single or group)
  const getConversationName = (conv: ConversationSummary) => {
    if (conv.isGroup && conv.participants && conv.participants.length > 1) {
      // Group: show "Name, Name, Name (3)"
      const formatted = conv.participants.map((p) => formatPhoneNumber(p));
      if (formatted.length <= 2) {
        return formatted.join(", ");
      }
      return `${formatted.slice(0, 2).join(", ")} +${formatted.length - 2}`;
    }
    // Single conversation
    return formatPhoneNumber(conv.phoneNumber);
  };

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    conversationRef.current = conversation;
  }, [conversation]);

  useEffect(() => {
    selectedConversationIdRef.current = selectedConversationId;
  }, [selectedConversationId]);

  // Same fetch the 10s poll does — exposed so the socket can trigger it
  // immediately instead of waiting for the next tick.
  useEffect(() => {
    refreshListRef.current = () => {
      if (searchInput.trim() || filterType === "scheduled") return;
      fetch(
        `/api/messages?skip=0&limit=25${
          filterType === "unread" ? "&unreadOnly=true" : ""
        }`,
      )
        .then((r) =>
          r.ok ? r.json() : Promise.reject(new Error(r.statusText)),
        )
        .then((data) => {
          setConversations(data.conversations || []);
          setTotalCount(data.total || 0);
        })
        .catch(() => {
          /* the 10s poll will pick it up */
        });
    };
  }, [searchInput, filterType]);

  // Sync notification permission on mount so an already-granted permission
  // doesn't stay false until the first click
  useEffect(() => {
    if (typeof Notification !== "undefined") {
      notificationPermissionRef.current = Notification.permission === "granted";
    }
  }, []);

  // Call visibility expires with the admin session (11:59 PM), so an unlock
  // never carries into the next day.
  useEffect(() => {
    const raw = localStorage.getItem("show_calls");
    if (!raw) return;

    try {
      const { enabled, expiresAt } = JSON.parse(raw);
      if (enabled && Date.now() < expiresAt) {
        setShowCalls(true);
      } else {
        localStorage.removeItem("show_calls");
      }
    } catch {
      // Legacy plain "true"/"false" value from before the expiry existed
      localStorage.removeItem("show_calls");
    }
  }, []);

  // Turn it off the moment the day rolls over, even on a page left open
  useEffect(() => {
    if (!showCalls) return;
    const check = setInterval(() => {
      const raw = localStorage.getItem("show_calls");
      if (!raw) {
        setShowCalls(false);
        return;
      }
      try {
        const { expiresAt } = JSON.parse(raw);
        if (Date.now() >= expiresAt) {
          localStorage.removeItem("show_calls");
          setShowCalls(false);
        }
      } catch {
        localStorage.removeItem("show_calls");
        setShowCalls(false);
      }
    }, 60000);
    return () => clearInterval(check);
  }, [showCalls]);

  // Agent name is per-machine and expires at midnight, so a shared
  // workstation doesn't carry yesterday's agent into today.
  useEffect(() => {
    const raw = localStorage.getItem("agent_name");
    if (!raw) return;
    try {
      const { name, expiresAt } = JSON.parse(raw);
      if (name && Date.now() < expiresAt) {
        setAgentName(name);
      } else {
        localStorage.removeItem("agent_name");
      }
    } catch {
      // Legacy plain-string value from before the expiry existed
      localStorage.removeItem("agent_name");
    }
  }, []);

  const saveAgentName = (name: string) => {
    const now = new Date();
    const endOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      23,
      59,
      59,
      999,
    ).getTime();
    localStorage.setItem(
      "agent_name",
      JSON.stringify({ name, expiresAt: endOfDay }),
    );
    setAgentName(name);
  };

  const fetchClaims = useCallback(async () => {
    try {
      const res = await fetch("/api/messages/claims");
      const data = await res.json();
      const map: Record<
        string,
        { agentName: string; claimedAt: string; previousAgent?: string | null }
      > = {};
      for (const c of data.claims || []) {
        map[c.conversationId] = {
          agentName: c.agentName,
          claimedAt: c.claimedAt,
          previousAgent: c.previousAgent || null,
        };
      }
      setClaims(map);
    } catch {
      /* next poll picks it up */
    }
  }, []);

  useEffect(() => {
    if (!mounted) return;
    fetchClaims();
    const id = setInterval(fetchClaims, 15000);
    return () => clearInterval(id);
  }, [mounted, fetchClaims]);

  // One list of names (Admin adds new ones): "janette" / "Janette" can't split someone's chats
  const fetchAgents = useCallback(async () => {
    try {
      const res = await fetch("/api/messages/agents", { cache: "no-store" });
      const data = await res.json();
      if (Array.isArray(data.agents))
        setAgentList(
          data.agents.filter((a: unknown) => typeof a === "string" && a),
        );
    } catch {
      /* the prompt shows an empty list until it loads */
    }
  }, []);

  useEffect(() => {
    if (!mounted) return;
    fetchAgents();
    try {
      const s = JSON.parse(localStorage.getItem("admin_session") || "{}");
      setIsAdmin(/^(admin|zayn)$/i.test(String(s.username || "").trim()));
    } catch {
      setIsAdmin(false);
    }
  }, [mounted, fetchAgents]);

  // A name saved on this computer before the list existed (lowercase, typo): fix it or pick again
  useEffect(() => {
    if (!agentName || !agentList.length || agentList.includes(agentName))
      return;
    const match = agentList.find(
      (a) => a.toLowerCase() === agentName.toLowerCase(),
    );
    if (match) saveAgentName(match);
    else {
      localStorage.removeItem("agent_name");
      setAgentName("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentName, agentList]);

  const claimThread = async (convId: string) => {
    if (!agentName) {
      setNameInput("");
      setShowNamePrompt(true);
      return;
    }
    setClaiming(true);
    try {
      const res = await fetch("/api/messages/claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: convId, agentName }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || "Could not claim this chat.");
      }
      await fetchClaims();
    } finally {
      setClaiming(false);
    }
  };

  // Another agent's chat: only after they agreed (asked every time)
  const takeOverThread = async (convId: string) => {
    if (!agentName) {
      setNameInput("");
      setShowNamePrompt(true);
      return;
    }
    const owner = claims[convId]?.agentName;
    if (!owner) return;
    if (
      !confirm(
        `${owner} is handling this chat.\n\nDid you already talk to ${owner}, and are they OK with you taking it over?\n\nPress OK only if they agreed.`,
      )
    )
      return;
    setClaiming(true);
    try {
      const res = await fetch("/api/messages/claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          agentName,
          takeover: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) alert(data.error || "Could not take over this chat.");
      await fetchClaims();
    } finally {
      setClaiming(false);
    }
  };

  // Admin: remove an ex-employee (their chats move to Zayn) — needs the admin code
  const removeAgentNow = async () => {
    if (!removeAgent || !removeCode.trim()) return;
    const res = await fetch("/api/messages/agents", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: removeAgent, code: removeCode }),
    });
    const d = await res.json().catch(() => ({}));
    if (res.status === 403) {
      setRemoveError("Incorrect code.");
      setRemoveCode("");
      return;
    }
    if (!res.ok) return setRemoveError(d.error || "Couldn't remove.");
    if (nameInput === removeAgent) setNameInput("");
    alert(
      `${removeAgent} removed. ${d.moved ?? 0} open chat${d.moved === 1 ? "" : "s"} moved to ${d.movedTo || "Zayn"}.`,
    );
    setRemoveAgent(null);
    setRemoveCode("");
    await fetchAgents();
    await fetchClaims();
  };

  // Admin: add a new agent — needs the admin code
  const addAgentNow = async () => {
    if (!newAgent.trim() || !newAgentCode.trim()) return;
    const res = await fetch("/api/messages/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newAgent, code: newAgentCode }),
    });
    const d = await res.json().catch(() => ({}));
    if (res.status === 403) {
      setNewAgentError("Incorrect code.");
      setNewAgentCode("");
      return;
    }
    if (!res.ok) return setNewAgentError(d.error || "Couldn't add.");
    setNewAgent("");
    setNewAgentCode("");
    setAdding(false);
    await fetchAgents();
    if (d.name) setNameInput(d.name);
    setPickerOpen(false);
  };

  const [showMyQueue, setShowMyQueue] = useState(true);
  const [confirmMarkAll, setConfirmMarkAll] = useState(false);

  // Claims for this agent, newest first. Falls back to the conversationId
  // itself for display — it's the comma-joined phone list, so it renders
  // fine even when that thread isn't in the loaded page of conversations.
  const myThreads = Object.entries(claims)
    .filter(([, c]) => c.agentName === agentName && agentName)
    .sort(
      (a, b) =>
        new Date(b[1].claimedAt).getTime() - new Date(a[1].claimedAt).getTime(),
    )
    .map(([convId, c]) => {
      const conv = conversations.find(
        (x) => (x.conversationId || x.phoneNumber) === convId,
      );
      return {
        convId,
        claimedAt: c.claimedAt,
        conv,
        displayName: conv
          ? getConversationName(conv)
          : convId
              .split(",")
              .map((p) => formatPhoneNumber(p))
              .join(", "),
        preview: conv?.lastMessage?.subject || "",
        unread: (conv?.unreadCount ?? 0) > 0,
      };
    });

  // Oldest-waiting first: the customer who's been ignored longest is the
  // one most likely to have given up. Only reorder the plain "All" view —
  // search results and Unread keep their own ordering.
  const waitingConvs = conversations
    .filter((c) => needsReply(c, now, replyVerdicts))
    .sort(
      (a, b) =>
        new Date(a.lastMessageTime).getTime() -
        new Date(b.lastMessageTime).getTime(),
    );
  const orderedConversations =
    filterType === "all" && !searchInput.trim() && waitingConvs.length
      ? [
          ...waitingConvs,
          ...conversations.filter((c) => !waitingConvs.includes(c)),
        ]
      : conversations;

  const switchAgent = () => {
    setNameInput(agentName);
    setShowNamePrompt(true);
  };

  const releaseThread = async (convId: string) => {
    setClaiming(true);
    try {
      await fetch("/api/messages/claims", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: convId }),
      });
      await fetchClaims();
    } finally {
      setClaiming(false);
    }
  };

  // Load all drafts from localStorage on mount
  useEffect(() => {
    const allDrafts: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith("draft_")) {
        const convId = key.replace("draft_", "");
        allDrafts[convId] = localStorage.getItem(key) || "";
      }
    }
    setDrafts(allDrafts);
  }, []);

  // Authentication check - redirect to /admin if not logged in
  useEffect(() => {
    const checkAuth = () => {
      const savedSession = localStorage.getItem("admin_session");
      if (!savedSession) {
        window.location.href = "/admin";
        return;
      }

      try {
        const session = JSON.parse(savedSession);
        const now = Date.now();

        if (now >= session.expiresAt) {
          localStorage.removeItem("admin_session");
          window.location.href = "/admin";
        }
      } catch {
        localStorage.removeItem("admin_session");
        window.location.href = "/admin";
      }
    };

    checkAuth();

    // Check every minute
    const interval = setInterval(checkAuth, 60000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    if (filterType === "scheduled") {
      fetchAllScheduledConversations();
    } else {
      fetchMessages(0, "", filterType, false);
    }
  }, [mounted, filterType]);

  // Polling for new messages (only refresh if not searching and on first page)
  useEffect(() => {
    if (!mounted) return;
    const interval = setInterval(() => {
      // Only auto-refresh if not searching
      if (!searchInput.trim() && filterType !== "scheduled") {
        fetch(
          `/api/messages?skip=0&limit=25${
            filterType === "unread" ? "&unreadOnly=true" : ""
          }`,
        )
          .then((r) =>
            r.ok ? r.json() : Promise.reject(new Error(r.statusText)),
          )
          .then((data) => {
            const newConversations = data.conversations || [];
            // CRITICAL FIX: Replace state entirely with fresh API data
            // This removes conversations that no longer exist in MongoDB
            if (newConversations.length >= 0) {
              setConversations(newConversations);
              setTotalCount(data.total || 0);
            }
          })
          .catch(() => {
            /* transient — next tick in 10s will pick it up */
          });
      }
    }, 10000); // 10 seconds
    return () => clearInterval(interval);
  }, [mounted, searchInput, filterType]);

  useEffect(() => {
    if (shouldScrollToBottom && conversation.length > 0) {
      const lastMsg = conversation[conversation.length - 1];
      // Only auto-scroll for outbound (just sent) or optimistic messages
      if (
        lastMsg?.direction === "Outbound" ||
        lastMsg?.id?.startsWith("optimistic-")
      ) {
        scrollToBottom();
      }
    }
  }, [conversation, scrollToBottom, shouldScrollToBottom]);

  useEffect(() => {
    const handler = () => openDropdown && setOpenDropdown(null);
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [openDropdown]);

  // Close chat menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        chatMenuRef.current &&
        !chatMenuRef.current.contains(event.target as Node)
      ) {
        setShowChatMenu(false);
      }
    };

    if (showChatMenu) {
      document.addEventListener("mousedown", handleClickOutside);
      return () =>
        document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [showChatMenu]);

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const onScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      setShouldScrollToBottom(scrollHeight - scrollTop - clientHeight < 100);
    };
    container.addEventListener("scroll", onScroll);
    return () => container.removeEventListener("scroll", onScroll);
  }, [selectedPhone]);

  // Poll active conversation for new messages (every 5 seconds)
  useEffect(() => {
    if (selectedConversationId) {
      fetchScheduledMessages(selectedConversationId);
    }
    if (!selectedConversationId || !mounted) return;

    const pollConversation = async () => {
      try {
        // Get the timestamp of the last real message we have
        const lastRealMsg = [...conversation]
          .reverse()
          .find((m) => !m.id?.startsWith("optimistic-"));
        const sinceParam = lastRealMsg?.creationTime
          ? `&since=${encodeURIComponent(lastRealMsg.creationTime)}`
          : "&skip=0&limit=50";

        const res = await fetch(
          `/api/messages/conversation?conversationId=${encodeURIComponent(
            selectedConversationId,
          )}${sinceParam}`,
        );
        const data = await res.json();

        // The agent may have switched threads while this was in flight —
        // merging now would paste the old conversation into the new one.
        if (selectedConversationIdRef.current !== selectedConversationId) {
          return;
        }

        const newMessages: RingCentralMessage[] = data.messages || [];
        if (newMessages.length === 0) return;

        // Check if there are optimistic messages that need replacing
        const hasOptimistic = conversation.some((m) =>
          m.id?.startsWith("optimistic-"),
        );

        // When using 'since', any returned messages are by definition new
        // When using skip/limit fallback, check if last message changed
        const hasNewMessage = newMessages.length > 0;

        if (hasNewMessage || hasOptimistic) {
          // Capture scroll position BEFORE state update
          const container = messagesContainerRef.current;
          const wasAtBottom = container
            ? container.scrollHeight -
                container.scrollTop -
                container.clientHeight <
              150
            : true;

          setConversation((prev) =>
            mergeMessages(prev, newMessages, { dropOptimistic: true }),
          );

          await markAsRead(selectedConversationId);

          setConversations((prev) =>
            prev.map((c) =>
              (c.conversationId || c.phoneNumber) === selectedConversationId
                ? { ...c, unreadCount: 0 }
                : c,
            ),
          );

          // Only scroll to bottom if user was already near the bottom
          // Use requestAnimationFrame to wait for DOM to update first
          if (wasAtBottom) {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
              });
            });
          }
        }
      } catch (error) {
        console.error("Failed to poll conversation:", error);
      }
    };

    // Poll every 5 seconds
    const interval = setInterval(pollConversation, 5000);
    return () => clearInterval(interval);
  }, [
    selectedConversationId,
    mounted,
    conversation.length,
    shouldScrollToBottom,
    scrollToBottom,
  ]);

  // Load older messages when scrolling up - useCallback version
  const loadMoreMessages = useCallback(async () => {
    if (!selectedConversationId || loadingOlderRef.current || !hasMoreMessages)
      return;

    loadingOlderRef.current = true;
    setIsLoadingMoreMessages(true);
    const container = messagesContainerRef.current;
    const previousScrollHeight = container?.scrollHeight || 0;

    try {
      // Anchor on the oldest message we actually hold rather than a count.
      // messagesSkip stays as a fallback for the case where the anchor is
      // gone from the server's array (deleted message).
      const oldestId = conversationRef.current.find((m) => m.id)?.id;
      const pageParam = oldestId
        ? `&beforeId=${encodeURIComponent(oldestId)}`
        : `&skip=${messagesSkip}`;

      const res = await fetch(
        `/api/messages/conversation?conversationId=${encodeURIComponent(
          selectedConversationId,
        )}${pageParam}&limit=10`,
      );
      const data = await res.json();

      // The agent switched threads while this page was in flight — merging
      // now pastes conversation A's history into conversation B, and
      // corrupts B's messagesSkip/hasMoreMessages on the way out.
      if (selectedConversationIdRef.current !== selectedConversationId) return;

      const olderMessages = data.messages || [];

      if (olderMessages.length > 0) {
        const existingIds = new Set(conversationRef.current.map((m) => m.id));
        const newUniqueMessages = olderMessages.filter(
          (msg: { id?: string }) => msg.id && !existingIds.has(msg.id),
        );

        if (newUniqueMessages.length > 0) {
          // Restored in a layout effect once React has actually committed the
          // new rows — a rAF here could fire first and measure the old height.
          scrollRestoreRef.current = container
            ? { height: container.scrollHeight, top: container.scrollTop }
            : null;
          setConversation((prev) => mergeMessages(prev, newUniqueMessages));
        }
        // Advance by what we actually kept, not the raw batch size —
        // counting duplicates here is what walks skip= past a window of
        // older messages and leaves a hole in the thread. Overlap on the
        // next page is harmless; a gap isn't.
        setMessagesSkip((prev) => prev + newUniqueMessages.length);
        // A page of nothing but duplicates means we've hit the start — without
        // this the auto-fill check below would refetch the same page forever.
        // One duplicate page used to end paging for good. Trust the server's
        // hasMore, but stop after 2 duplicate pages in a row so it can't loop.
        dupPagesRef.current =
          newUniqueMessages.length > 0 ? 0 : dupPagesRef.current + 1;
        setHasMoreMessages(!!data.hasMore && dupPagesRef.current < 2);
      } else {
        setHasMoreMessages(false);
      }
    } catch {
      console.error("Failed to load more messages");
    } finally {
      loadingOlderRef.current = false;
      setIsLoadingMoreMessages(false);
    }
  }, [
    selectedConversationId,
    isLoadingMoreMessages,
    hasMoreMessages,
    messagesSkip,
  ]);

  // Load older messages when scrolling to top
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container || !selectedConversationId) return;

    const handleScroll = () => {
      userScrolledRef.current = true;
      if (isLoadingMoreMessages || !hasMoreMessages || isLoadingConversation)
        return;
      // Don't treat "hasn't scrolled yet" as "scrolled to the top" — a thread
      // that just opened is at scrollTop 0 until scrollToBottom lands.
      if (
        container.scrollTop < 100 &&
        container.scrollHeight > container.clientHeight
      ) {
        loadMoreMessages();
      }
    };

    container.addEventListener("scroll", handleScroll);
    return () => container.removeEventListener("scroll", handleScroll);
  }, [
    selectedConversationId,
    isLoadingMoreMessages,
    hasMoreMessages,
    isLoadingConversation,
    loadMoreMessages,
  ]);

  // Keep the user's place after older messages are prepended — runs after
  // the DOM has the new rows, before paint, so there's no jump.
  useLayoutEffect(() => {
    const saved = scrollRestoreRef.current;
    const container = messagesContainerRef.current;
    if (!saved || !container) return;
    scrollRestoreRef.current = null;
    container.scrollTop = container.scrollHeight - saved.height + saved.top;
  }, [conversation]);

  useEffect(() => {
    userScrolledRef.current = false;
  }, [selectedConversationId]);

  // A scroll event can't fire when the user is already pinned at the top, or
  // when the thread is too short to scroll (common with hidden call rows).
  // After every load, check again and keep going until there's room to scroll.
  useEffect(() => {
    if (
      !selectedConversationId ||
      isLoadingConversation ||
      isLoadingMoreMessages ||
      !hasMoreMessages
    )
      return;
    let cancelled = false;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (cancelled) return;
        const c = messagesContainerRef.current;
        if (!c) return;
        const notFilled = c.scrollHeight <= c.clientHeight + 20;
        const pinnedAtTop = userScrolledRef.current && c.scrollTop < 100;
        if (notFilled || pinnedAtTop) loadMoreMessages();
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [
    conversation.length,
    showCalls,
    selectedConversationId,
    isLoadingConversation,
    isLoadingMoreMessages,
    hasMoreMessages,
    loadMoreMessages,
  ]);

  // Single persistent Socket.IO connection for the whole page — joins a
  // global "sms-admins" room so notifications fire regardless of which
  // conversation (if any) is currently open.
  useEffect(() => {
    if (!mounted) return;

    const socket = io(process.env.NEXT_PUBLIC_SOCKET_URL!, {
      transports: ["websocket", "polling"],
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      socket.emit("join-sms-admin-room");
      // This effect runs on [mounted] only, so selectedConversationId is
      // frozen at null here — after a reconnect the open thread's room was
      // never rejoined. Read it from the ref instead.
      const convId = selectedConversationIdRef.current;
      if (convId) {
        socket.emit("join-conversation", { conversationId: convId });
      }
    });

    socket.on("newRingCentralMessage", (data: any) => {
      console.log("📨 socket event received", data);
      const isInbound = data.direction === "Inbound" || !data.direction;
      const convId = data.conversationId || data.phoneNumber;

      if (isInbound) {
        if (audioUnlockedRef.current) {
          const audio = new Audio("/message_sound.mp3");
          audio.volume = 1.0;
          audio.play().catch((err) => console.log("Audio failed:", err));
        }

        // Native browser notification — fires even if the tab isn't focused
        if (notificationPermissionRef.current) {
          try {
            // Title = sender's number (group chats show the first participant + count)
            const senders = String(convId || "")
              .split(",")
              .filter(Boolean);
            const notifTitle =
              senders.length > 1
                ? `${formatPhoneNumber(senders[0])} +${senders.length - 1}`
                : senders.length === 1
                  ? formatPhoneNumber(senders[0])
                  : "New message";

            // No text = it's an attachment-only MMS
            const notifBody =
              data.subject?.trim() ||
              (data.hasAttachments ? "Shared an image" : "Shared an image");

            const notif = new Notification(notifTitle, {
              body: notifBody,
              icon: "/logo.png",
              tag: convId,
            });
            notif.onclick = () => {
              window.focus();
              notif.close();
            };
          } catch {
            /* silent — sound + badge still cover it */
          }
        }

        // Optimistic badge bump for a row we already have…
        setConversations((prev) =>
          prev.map((c) =>
            (c.conversationId || c.phoneNumber) === convId
              ? { ...c, unreadCount: (c.unreadCount ?? 0) + 1 }
              : c,
          ),
        );

        // …but a map can't add a NEW conversation, update the preview text, or
        // reorder. Pull the real list. Slight delay covers the write landing;
        // conversationSaved below handles it properly when it arrives.
        setTimeout(() => refreshListRef.current(), 400);
      }

      // If it's the conversation currently open, fetch and merge it in
      const openConvId = selectedConversationIdRef.current;
      if (openConvId && convId === openConvId) {
        fetch(
          `/api/messages/conversation?conversationId=${encodeURIComponent(
            openConvId,
          )}&skip=0&limit=10`,
        )
          .then((r) => r.json())
          .then((d) => {
            if (selectedConversationIdRef.current !== openConvId) return;
            const newMessages = d.messages || [];
            setConversation((prev) => mergeMessages(prev, newMessages));
            scrollToBottomRef.current();
          });
      }
    });

    socket.on("conversationSaved", () => {
      refreshListRef.current();
    });

    socket.on("readStatusChanged", (data: any) => {
      setConversations((prev) =>
        prev.map((c) =>
          (c.conversationId || c.phoneNumber) === data.conversationId
            ? { ...c, unreadCount: data.unreadCount }
            : c,
        ),
      );
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted]);

  // Keep room membership in sync as the user switches conversations,
  // without tearing down the whole socket connection
  useEffect(() => {
    const socket = socketRef.current;
    const convId = selectedConversationId;
    if (!socket || !convId) return;

    socket.emit("join-conversation", { conversationId: convId });

    return () => {
      socket.emit("leave-conversation", { conversationId: convId });
    };
  }, [selectedConversationId]);

  // Server-side infinite scroll
  useEffect(() => {
    const element = conversationsListRef.current;
    if (!element) return;

    const handleScroll = () => {
      if (isLoadingMore || !hasMore) return;
      const { scrollTop, scrollHeight, clientHeight } = element;
      const isNearBottom = scrollHeight - scrollTop - clientHeight < 100;

      if (isNearBottom && filterType !== "scheduled") {
        fetchMessages(
          conversations.length,
          searchInput,
          filterType as "all" | "unread",
          true,
        );
      }
    };

    element.addEventListener("scroll", handleScroll);
    return () => element.removeEventListener("scroll", handleScroll);
  }, [isLoadingMore, hasMore, conversations.length, searchInput]);

  // Keyboard navigation for lightbox
  useEffect(() => {
    if (!lightboxImage) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeLightbox();
      if (e.key === "ArrowLeft") navigateLightbox("prev");
      if (e.key === "ArrowRight") navigateLightbox("next");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightboxImage, closeLightbox, navigateLightbox]);

  useEffect(() => {
    if (!showEmojiPicker) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (
        emojiPickerRef.current &&
        !emojiPickerRef.current.contains(event.target as Node)
      ) {
        setShowEmojiPicker(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showEmojiPicker]);

  // Cleanup search timeout on unmount
  useEffect(() => {
    return () => {
      if (searchTimeoutRef.current) {
        clearTimeout(searchTimeoutRef.current);
      }
    };
  }, []);

  // Auto-resize textarea
  useEffect(() => {
    const textarea = messageInputRef.current;
    if (!textarea) return;

    const adjustHeight = () => {
      textarea.style.height = "auto";
      const newHeight = Math.min(textarea.scrollHeight, 160);
      textarea.style.height = newHeight + "px";
    };

    textarea.addEventListener("input", adjustHeight);
    adjustHeight();

    return () => textarea.removeEventListener("input", adjustHeight);
  }, [messageInput]);

  const fetchMessages = async (
    skip = 0,
    search = "",
    filter: "all" | "unread" | "scheduled" = "all",
    append = false,
  ) => {
    if (skip === 0 && !append) setLoading(true);
    else setIsLoadingMore(true);
    const seq = ++fetchSeqRef.current;

    try {
      const params = new URLSearchParams({
        skip: skip.toString(),
        limit: "25",
      });
      if (search.trim()) {
        params.append("search", search.trim());
      }

      if (filter === "unread") {
        params.append("unreadOnly", "true");
      }

      const res = await fetch(`/api/messages?${params}`);
      const data = await res.json();
      if (seq !== fetchSeqRef.current) return; // a newer search already answered

      const newConversations = data.conversations || [];
      const total = data.total || newConversations.length;

      if (append) {
        setConversations((prev) => {
          // Deduplicate: only add conversations that don't already exist
          const existingKeys = new Set(
            prev.map((c) => c.conversationId || c.phoneNumber),
          );
          const uniqueNew = newConversations.filter(
            (c: ConversationSummary) =>
              !existingKeys.has(c.conversationId || c.phoneNumber),
          );
          return [...prev, ...uniqueNew];
        });
      } else {
        setConversations(newConversations);
      }

      setTotalCount(total);
      setHasMore(skip + newConversations.length < total);
    } catch {
      // Error handled silently
    } finally {
      setLoading(false);
      setIsLoadingMore(false);
      setIsInitialLoad(false);
    }
  };

  // Debounced search
  const handleSearchChange = (value: string) => {
    setSearchInput(value);
    setConfirmMarkAll(false);

    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
    }

    searchTimeoutRef.current = setTimeout(() => {
      setConversations([]);
      setHasMore(true);
      if (filterType !== "scheduled") {
        fetchMessages(0, value, filterType, false);
      }
    }, 300);
  };

  const viewConversation = async (
    conv: ConversationSummary,
    searchText?: string,
  ) => {
    const conversationId = conv.conversationId || conv.phoneNumber;
    const participants = conv.participants || [conv.phoneNumber];

    // Persist current draft to sidebar before switching
    if (selectedConversationId && messageInput.trim()) {
      setDrafts((prev) => ({
        ...prev,
        [selectedConversationId]: messageInput,
      }));
    } else if (selectedConversationId) {
      setDrafts((prev) => {
        const n = { ...prev };
        delete n[selectedConversationId];
        return n;
      });
    }

    setSelectedPhone(conv.phoneNumber); // Keep for backward compatibility
    setSelectedConversationId(conversationId); // NEW
    setSelectedParticipants(participants); // NEW
    const savedDraft = localStorage.getItem(
      `draft_${conv.conversationId || conv.phoneNumber}`,
    );
    setMessageInput(savedDraft || "");
    setSelectMode(false);
    setSelectedMessageIds(new Set());
    setIsLoadingConversation(true);
    setConversation([]);
    setMessagesSkip(0);
    setHasMoreMessages(true);
    dupPagesRef.current = 0;
    setActiveSearchText("");
    setMatchingMessageIndices([]);
    setConversationLanguage("en");

    // Only scroll to bottom if NOT searching
    setShouldScrollToBottom(!searchText);

    try {
      let url = `/api/messages/conversation?conversationId=${encodeURIComponent(
        conversationId,
      )}`;

      if (searchText && searchText.trim()) {
        url += `&searchText=${encodeURIComponent(searchText.trim())}`;
      } else {
        url += `&skip=0&limit=10`;
      }

      const res = await fetch(url);
      const data = await res.json();

      // Another conversation was opened while this was loading — discard.
      if (selectedConversationIdRef.current !== conversationId) return;

      // If conversation not found (no messages and total is 0), remove it from list
      if (data.total === 0 && (!data.messages || data.messages.length === 0)) {
        console.log(
          `⚠️ Conversation ${conversationId} not found in MongoDB - removing from list`,
        );

        // Remove from conversations list
        setConversations((prev) =>
          prev.filter(
            (c) => (c.conversationId || c.phoneNumber) !== conversationId,
          ),
        );

        // Clear selected conversation
        setSelectedPhone(null);
        setSelectedConversationId(null);
        setSelectedParticipants([]);
        setConversation([]);
        setIsLoadingConversation(false);

        alert(
          "This conversation no longer exists and has been removed from the list.",
        );
        return;
      }

      setConversation(data.messages || []);
      setHasMoreMessages(data.hasMore || false);
      setMessagesSkip(data.messages?.length || 0);
      setConversationLanguage(data.language || "en");

      if (searchText && searchText.trim()) {
        const normalize = (s: string) =>
          s
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ")
            .trim();
        const needle = normalize(searchText);
        const clientIndices = (data.messages || [])
          .map((msg: RingCentralMessage, i: number) =>
            normalize(msg.subject || "").includes(needle) ? i : -1,
          )
          .filter((i: number) => i !== -1);
        setMatchingMessageIndices(clientIndices);
      }

      await markAsRead(conversationId);

      // Pull RC's actual read status for all inbound messages in this conversation
      // This fixes messages that were read in RingCentral but still show unread here
      // Only messages RC still thinks are unread — re-marking already-read
      // ids burns RC quota on every conversation open for no effect.
      // Voicemails and call-log entries carry synthetic ids (vm_/call_) that
      // RingCentral's SMS message-store doesn't know about — sending them
      // would just burn quota on errors.
      const allInboundIds = (data.messages || [])
        .filter(
          (m: StoredMessage) =>
            m.direction === "Inbound" &&
            m.readStatus === "Unread" &&
            m.id &&
            !/^(vm_|call_)/.test(m.id),
        )
        .map((m: StoredMessage) => m.id as string);

      if (allInboundIds.length > 0) {
        // Mark as read in RingCentral
        await fetch("/api/messages/mark-read-ringcentral", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageIds: allInboundIds }),
        });
      }

      setConversations((prev) =>
        prev.map((c) =>
          (c.conversationId || c.phoneNumber) === conversationId
            ? { ...c, unreadCount: 0 }
            : c,
        ),
      );

      if (searchText && searchText.trim()) {
        const normalize = (s: string) =>
          s
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ")
            .trim();
        const needle = normalize(searchText);
        // Newest match first: that's the one the agent is almost always after
        const searchMsgs: RingCentralMessage[] = data.messages || [];
        let firstIdx = -1;
        for (let i = searchMsgs.length - 1; i >= 0; i--) {
          if (normalize(searchMsgs[i].subject || "").includes(needle)) {
            firstIdx = i;
            break;
          }
        }
        setTimeout(() => {
          const matchElement = document.getElementById(`message-${firstIdx}`);
          const container = messagesContainerRef.current;
          if (matchElement && container) {
            const elementTop = matchElement.offsetTop;
            const containerHeight = container.clientHeight;
            const elementHeight = matchElement.offsetHeight;
            container.scrollTop =
              elementTop - containerHeight / 2 + elementHeight / 2;
          }
        }, 250);
      } else {
        setTimeout(scrollToBottom, 100);
      }
    } catch {
      alert("Failed to load conversation");
    } finally {
      setIsLoadingConversation(false);
    }
  };

  const markAsRead = async (conversationId: string) => {
    try {
      await fetch("/api/messages/mark-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });
    } catch {
      // Error handled silently
    }
  };

  const markAsUnread = async (conversationId: string) => {
    try {
      const response = await fetch(
        `/api/messages/conversation?conversationId=${encodeURIComponent(
          conversationId,
        )}&all=true`,
      );
      const data = await response.json();

      const inboundMessageIds = (data.messages || [])
        .filter(
          (m: StoredMessage) =>
            m.direction === "Inbound" && m.id && !/^(vm_|call_)/.test(m.id),
        )
        .map((m: StoredMessage) => m.id);

      console.log(
        `📬 Marking ${inboundMessageIds.length} messages as unread on RingCentral...`,
      );

      if (inboundMessageIds.length > 0) {
        await fetch("/api/messages/mark-unread-ringcentral", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageIds: inboundMessageIds }),
        });
      }

      await fetch("/api/messages/mark-unread", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });

      setConversations((prev) =>
        prev.map((conv) => {
          const key = conv.conversationId || conv.phoneNumber;
          if (key === conversationId) {
            const messageCount = conv.messageCount || 1;
            return { ...conv, unreadCount: messageCount };
          }
          return conv;
        }),
      );

      setOpenDropdown(null);

      console.log(`✅ Marked conversation as unread (RingCentral + local)`);
    } catch (error) {
      console.error("Failed to mark as unread:", error);
      alert("Failed to mark as unread");
    }
  };

  const markAllAsRead = async () => {
    const unreadConvs = conversations.filter(
      (c) =>
        (c.unreadCount ?? 0) > 0 ||
        (c.lastMessage?.direction === "Inbound" &&
          c.lastMessage?.readStatus === "Unread"),
    );

    if (unreadConvs.length === 0) return;

    try {
      // Step 1: Fetch all unread IDs in parallel (no RC calls yet)
      const allUnreadIds: string[] = [];

      await Promise.all(
        unreadConvs.map(async (conv) => {
          const convId = conv.conversationId || conv.phoneNumber;
          const res = await fetch(
            `/api/messages/conversation?conversationId=${encodeURIComponent(convId)}&all=true`,
          );
          const data = await res.json();
          const ids = (data.messages || [])
            .filter(
              (m: StoredMessage) =>
                m.direction === "Inbound" &&
                m.readStatus === "Unread" &&
                m.id &&
                !/^(vm_|call_)/.test(m.id),
            )
            .map((m: StoredMessage) => m.id as string);
          allUnreadIds.push(...ids);
        }),
      );

      // Step 2: Mark all read in MongoDB in parallel (fast, no rate limit)
      await Promise.all(
        unreadConvs.map((conv) =>
          fetch("/api/messages/mark-read", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              conversationId: conv.conversationId || conv.phoneNumber,
            }),
          }),
        ),
      );

      // Step 3: ONE batched call to RingCentral (API handles rate limiting internally)
      if (allUnreadIds.length > 0) {
        await fetch("/api/messages/mark-read-ringcentral", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageIds: allUnreadIds }),
        });
      }

      // Step 4: Update UI
      setConversations((prev) => prev.map((c) => ({ ...c, unreadCount: 0 })));

      if (filterType === "unread") {
        setConversations([]);
        setHasMore(true);
        fetchMessages(0, searchInput, "unread", false);
      }
    } catch (error) {
      console.error("Failed to mark all as read:", error);
      alert("Failed to mark all as read");
    }
  };

  const deleteConversation = async (
    conversationId: string,
    displayName: string,
  ) => {
    if (!confirm(`Delete entire conversation with ${displayName}?`)) {
      return;
    }

    try {
      const response = await fetch("/api/messages/delete-conversation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });

      // If 404, conversation doesn't exist - still remove from UI
      if (response.status === 404) {
        console.log(
          `⚠️ Conversation ${conversationId} not found - removing from list anyway`,
        );

        setConversations((prev) =>
          prev.filter(
            (conv) =>
              (conv.conversationId || conv.phoneNumber) !== conversationId,
          ),
        );

        if (selectedConversationId === conversationId) {
          setSelectedPhone(null);
          setSelectedConversationId(null);
          setSelectedParticipants([]);
          setConversation([]);
        }

        setOpenDropdown(null);
        return;
      }

      if (!response.ok) throw new Error("Failed to delete conversation");

      setConversations((prev) =>
        prev.filter(
          (conv) =>
            (conv.conversationId || conv.phoneNumber) !== conversationId,
        ),
      );

      if (selectedConversationId === conversationId) {
        setSelectedPhone(null);
        setSelectedConversationId(null);
        setSelectedParticipants([]);
        setConversation([]);
      }

      setOpenDropdown(null);
    } catch (error) {
      console.error("Failed to delete conversation:", error);
      alert("Failed to delete conversation");
    }
  };

  const startNewConversation = () => {
    const input = newPhoneNumber.trim();
    if (!input) return alert("Please enter at least one phone number");

    // Split by comma to support multiple numbers
    const phoneNumbers = input
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);

    // Format all phone numbers
    const formattedPhones: string[] = [];
    for (const phone of phoneNumbers) {
      const cleaned = phone.replace(/\D/g, "");
      if (cleaned.length < 10) {
        return alert(
          `Invalid phone number: ${phone}. Must be at least 10 digits.`,
        );
      }
      const formatted = cleaned.startsWith("1")
        ? `+${cleaned}`
        : `+1${cleaned}`;
      formattedPhones.push(formatted);
    }

    // Remove duplicates
    const uniquePhones = Array.from(new Set(formattedPhones));

    // Sort to create consistent conversationId
    const sortedPhones = uniquePhones.sort();
    const conversationId = sortedPhones.join(",");
    // const isGroup = uniquePhones.length > 1;

    // CRITICAL FIX: Only find conversations with EXACT same participants
    // Don't open group chat when trying to message someone individually
    const existing = conversations.find((c) => {
      const cId = c.conversationId || c.phoneNumber;
      return cId === conversationId;
    });

    setShowNewMessageModal(false);
    setNewPhoneNumber("");

    if (existing) {
      // Found exact match - open it
      viewConversation(existing);
    } else {
      // Create new conversation
      setSelectedPhone(formattedPhones[0]); // For backward compatibility
      setSelectedConversationId(conversationId);
      setSelectedParticipants(sortedPhones);
      setConversation([]);
      setMessageInput("");
      setSelectedFiles([]);
    }
  };

  const sendMessage = async (overrideText?: string) => {
    const effectiveInput =
      overrideText !== undefined ? overrideText : messageInput;
    if (
      !selectedConversationId ||
      (!effectiveInput.trim() && selectedFiles.length === 0) ||
      sending ||
      isSendingRef.current
    )
      return;

    isSendingRef.current = true;

    const text = effectiveInput.trim();
    setMessageInput("");
    if (selectedConversationId) {
      localStorage.removeItem(`draft_${selectedConversationId}`);
      setDrafts((prev) => {
        const n = { ...prev };
        delete n[selectedConversationId];
        return n;
      });
    }
    const filesToSend = [...selectedFiles];
    setSelectedFiles([]);
    setSending(true);

    // Declared out here so the catch block can revoke the blob URLs.
    let tempAttachments: Array<{
      id: string;
      type: string;
      filename: string;
      contentType: string;
      azureUrl: string;
      uri: string;
    }> = [];

    try {
      const hasFiles = filesToSend.length > 0;
      const now = new Date().toISOString();

      tempAttachments = filesToSend.map((file) => {
        // ONE object URL per file — calling createObjectURL twice makes two
        // separate blobs, and revoking one leaves the other leaked.
        const blobUrl = URL.createObjectURL(file);
        return {
          id: `local-${Date.now()}-${Math.random()}`,
          type: "MMS",
          filename: file.name,
          contentType: file.type,
          azureUrl: blobUrl,
          uri: blobUrl,
        };
      });

      const optimisticMsg: RingCentralMessage = {
        id: `optimistic-${Date.now()}`,
        direction: "Outbound",
        type: hasFiles ? "MMS" : "SMS",
        subject:
          text || (hasFiles ? `Sent ${filesToSend.length} attachment(s)` : ""),
        creationTime: now,
        lastModifiedTime: now,
        from: { phoneNumber: "+14697295185" },
        to: selectedParticipants.map((p) => ({ phoneNumber: p })), // NEW: Send to all participants
        readStatus: "Read",
        messageStatus: "Sending",
        attachments: tempAttachments as RingCentralMessage["attachments"],
        uri: "",
        conversationId: "",
      };

      setConversation((prev) => [...prev, optimisticMsg]);
      setShouldScrollToBottom(true);

      // Release UI immediately — optimistic message is already showing
      setSending(false);
      isSendingRef.current = false;

      setConversations((prev) =>
        prev.map((c) => {
          const key = c.conversationId || c.phoneNumber;
          return key === selectedConversationId
            ? {
                ...c,
                lastMessageTime: now,
                lastMessage: {
                  ...optimisticMsg,
                  subject: text || "Attachment",
                },
              }
            : c;
        }),
      );

      const formData = new FormData();

      // NEW: Send to all participants in group
      if (selectedParticipants.length > 1) {
        // Group message - send to all participants
        selectedParticipants.forEach((p) => {
          formData.append("to[]", p);
        });
      } else {
        // Single recipient
        formData.append("to", selectedParticipants[0] || selectedPhone || "");
      }

      formData.append("message", text);
      filesToSend.forEach((f) => formData.append("files", f));

      const res = await fetch("/api/send", {
        method: "POST",
        body: formData,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Send failed");
      }

      // Do NOT revoke here — the optimistic message is still rendering from
      // this blob until the poll swaps in the server copy. Revoking now
      // breaks the <img> and it falls back to showing just the filename.
      // Cleanup happens in mergeMessages when the real message replaces it.

      setTimeout(() => messageInputRef.current?.focus(), 100);
    } catch (e: any) {
      alert(`Failed to send: ${e?.message || "unknown error"}`);
      setMessageInput(text);
      setSelectedFiles(filesToSend);
      tempAttachments.forEach((a) => {
        if (a.azureUrl?.startsWith("blob:")) URL.revokeObjectURL(a.azureUrl);
      });
      setConversation((prev) =>
        prev.filter((m) => !m.id?.startsWith("optimistic-")),
      );
    }
  };

  const scheduleMessage = async () => {
    if (!selectedConversationId || !messageInput.trim() || !scheduledDateTime)
      return;
    if (isRecurring && !recurringExpirationDate) return;

    const textToSchedule =
      conversationLanguage === "es" && scheduleTranslatedText
        ? scheduleTranslatedText
        : messageInput.trim();

    const footer = conversationLanguage === "es" ? FOOTER_ES : FOOTER_EN;
    const finalMessage = textToSchedule + footer;

    setScheduling(true);
    try {
      if (isRecurring) {
        const dates = getMonthlyDates(
          scheduledDateTime,
          recurringExpirationDate,
        );
        // Firing every month at once exhausts the serverless Mongo pool, and
        // those failures return {} — no success, no error — which the old
        // check counted as a pass. Batch, and require explicit success.
        const results: Array<{ ok: boolean; date: string }> = [];
        const BATCH = 4;
        for (let i = 0; i < dates.length; i += BATCH) {
          const slice = dates.slice(i, i + BATCH);
          const settled = await Promise.all(
            slice.map(async (date) => {
              try {
                const r = await fetch("/api/messages/schedule", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    conversationId: selectedConversationId,
                    phoneNumbers: selectedParticipants,
                    message: finalMessage,
                    scheduledAt: date,
                    recurring: true,
                    expirationDate: recurringExpirationDate,
                  }),
                });
                if (!r.ok) return { ok: false, date };
                const d = await r.json();
                return { ok: d.success === true, date };
              } catch {
                return { ok: false, date };
              }
            }),
          );
          results.push(...settled);
        }

        const failed = results.filter((r) => !r.ok);
        if (failed.length > 0) {
          throw new Error(
            `Only ${results.length - failed.length} of ${dates.length} scheduled. Missing: ${failed
              .map((f) => new Date(f.date).toLocaleDateString())
              .join(", ")}`,
          );
        }
      } else {
        const response = await fetch("/api/messages/schedule", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: selectedConversationId,
            phoneNumbers: selectedParticipants,
            message: finalMessage,
            scheduledAt: new Date(scheduledDateTime).toISOString(),
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error);
      }

      setMessageInput("");
      setShowScheduleModal(false);
      setScheduledDateTime("");
      setIsRecurring(false);
      setRecurringExpirationDate("");

      // Clear draft so scheduled message doesn't reappear as a draft
      if (selectedConversationId) {
        localStorage.removeItem(`draft_${selectedConversationId}`);
        setDrafts((prev) => {
          const n = { ...prev };
          delete n[selectedConversationId];
          return n;
        });
        await fetchScheduledMessages(selectedConversationId);
      }
      setShowScheduledPanel(false);
    } catch (error: unknown) {
      const err = error as { message?: string };
      alert(`Failed to schedule: ${err.message}`);
    } finally {
      setScheduling(false);
    }
  };

  const fetchScheduledMessages = async (convId: string) => {
    try {
      const res = await fetch("/api/messages/schedule");
      const data = await res.json();
      if (data.success) {
        // Include failed — a job that gave up currently vanishes from the
        // banner entirely, which is why a missed reminder leaves no trace.
        const forThisConv = (data.scheduled as ScheduledMessage[]).filter(
          (s) =>
            s.conversationId === convId &&
            (s.status === "pending" || s.status === "failed"),
        );
        setScheduledMessages(forThisConv);
      }
    } catch (e) {
      console.error("Failed to fetch scheduled messages", e);
    }
  };

  const fetchAllScheduledConversations = async () => {
    try {
      const res = await fetch("/api/messages/schedule");
      const data = await res.json();
      if (data.success) {
        const pending = (data.scheduled as ScheduledMessage[]).filter(
          (s) => s.status === "pending",
        );

        // Group by conversationId
        const grouped = new Map<string, ScheduledConvSummary>();
        for (const s of pending) {
          if (!grouped.has(s.conversationId)) {
            grouped.set(s.conversationId, {
              conversationId: s.conversationId,
              phoneNumbers: s.phoneNumbers,
              scheduledCount: 0,
              nextScheduledAt: s.scheduledAt,
              messages: [],
            });
          }
          const entry = grouped.get(s.conversationId)!;
          entry.scheduledCount++;
          entry.messages.push(s);
          // Track earliest scheduled time
          if (new Date(s.scheduledAt) < new Date(entry.nextScheduledAt)) {
            entry.nextScheduledAt = s.scheduledAt;
          }
        }

        setScheduledConversations(Array.from(grouped.values()));
      }
    } catch (e) {
      console.error("Failed to fetch scheduled conversations", e);
    }
  };

  const deleteMessages = async (ids: string[]) => {
    if (!selectedConversationId || ids.length === 0) return;
    try {
      const res = await fetch("/api/messages/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messageIds: ids,
          conversationId: selectedConversationId,
        }),
      });
      if (!res.ok) throw new Error();
      setConversation((prev) => prev.filter((m) => !ids.includes(m.id!)));
      setSelectedMessageIds(new Set());
      setSelectMode(false);
    } catch {
      alert("Delete failed");
    }
  };

  const toggleSelect = (id: string) => {
    const set = new Set(selectedMessageIds);
    if (set.has(id)) {
      set.delete(id);
    } else {
      set.add(id);
    }
    setSelectedMessageIds(set);
  };

  const cancelScheduledMessage = async (id: string) => {
    if (!confirm("Cancel this scheduled message?")) return;
    try {
      await fetch("/api/messages/schedule", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      setScheduledMessages((prev) => prev.filter((s) => s._id !== id));
    } catch (e) {
      alert(`Failed to cancel scheduled message: ${e}`);
    }
  };

  const saveScheduledEdit = async () => {
    if (!editingScheduled || !editScheduledDateTime) return;
    setSavingScheduledEdit(true);
    try {
      const res = await fetch("/api/messages/schedule", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: editingScheduled._id,
          scheduledAt: new Date(editScheduledDateTime).toISOString(),
          message: editingScheduledMessage,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setScheduledMessages((prev) =>
        prev.map((s) =>
          s._id === editingScheduled._id
            ? {
                ...s,
                scheduledAt: new Date(editScheduledDateTime).toISOString(),
                message: editingScheduledMessage || s.message,
              }
            : s,
        ),
      );
      setEditingScheduled(null);
      setEditScheduledDateTime("");
      setEditingScheduledMessage("");
    } catch (error: unknown) {
      const err = error as { message?: string };
      alert(`Failed to update: ${err.message}`);
    } finally {
      setSavingScheduledEdit(false);
    }
  };

  const toggleLanguage = async () => {
    if (!selectedConversationId) return;
    const newLang = conversationLanguage === "en" ? "es" : "en";
    setTogglingLanguage(true);
    try {
      await fetch("/api/messages/set-language", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: selectedConversationId,
          language: newLang,
        }),
      });
      setConversationLanguage(newLang);
    } catch {
      alert("Failed to update language setting");
    } finally {
      setTogglingLanguage(false);
    }
  };

  // Translates the WHOLE message in one call (best quality — the model keeps
  // full sentence context), while protecting links and spacing by swapping
  // each link out for a placeholder before translating and restoring it after.
  const translatePreservingLinks = async (text: string): Promise<string> => {
    // Identical text → identical translation. Skip the API call entirely.
    const cached = translationCacheRef.current.get(text);
    if (cached) return cached;

    const urlRegex = /(?:https?:\/\/|www\.)[^\s]+/gi;

    // 1. Pull out every link, replace with a stable placeholder. Remember the
    //    line it sat on so we can restore it even if the model drops it.
    const links: { url: string; lineIndex: number; ownLine: boolean }[] = [];
    const originalLines = text.split("\n");
    const placeholdered = originalLines
      .map((line, lineIndex) => {
        // A line is "link-only" if stripping every URL leaves nothing behind
        const isLinkOnlyLine = line.replace(urlRegex, "").trim() === "";
        return line.replace(urlRegex, (match) => {
          links.push({
            url: match,
            lineIndex,
            ownLine: isLinkOnlyLine,
          });
          return `[[LINK_${links.length - 1}]]`;
        });
      })
      .join("\n");

    // Nothing with real words to translate → return original untouched
    if (!/[\p{L}\p{N}]/u.test(placeholdered.replace(/\[\[LINK_\d+\]\]/g, ""))) {
      return text;
    }

    const looksLikeRefusal = (out: string) =>
      /no hay texto para traducir|there is no text to translate|no text to translate/i.test(
        out,
      );

    try {
      const res = await fetch("/api/messages/translate-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: placeholdered, direction: "to-es" }),
      });
      const data = await res.json();
      let out: string = data.translated;

      if (!out || looksLikeRefusal(out)) return text;

      // 2. Restore the links. Handle minor placeholder mangling the model
      //    might introduce (spaces, lost brackets).
      links.forEach((link, i) => {
        const variants = [
          new RegExp(`\\[\\[LINK_${i}\\]\\]`, "g"),
          new RegExp(`\\[\\[\\s*LINK_${i}\\s*\\]\\]`, "gi"),
          new RegExp(`LINK_${i}`, "g"),
        ];
        for (const v of variants) {
          if (v.test(out)) {
            out = out.replace(v, link.url);
            break;
          }
        }
      });

      // 3. The model sometimes deletes the placeholder outright — most often
      //    when it opens the message. Put any missing link back on its line.
      const missing = links
        .filter((l) => !out.includes(l.url))
        .sort((a, b) => a.lineIndex - b.lineIndex);

      if (missing.length > 0) {
        const outLines = out.split("\n");
        for (const link of missing) {
          if (link.ownLine) {
            const idx = Math.min(link.lineIndex, outLines.length);
            outLines.splice(idx, 0, link.url);
          } else {
            const idx = Math.max(
              0,
              Math.min(link.lineIndex, outLines.length - 1),
            );
            outLines[idx] = `${outLines[idx]} ${link.url}`.trim();
          }
        }
        out = outLines.join("\n");
      }

      // The model sometimes hallucinates [[LINK_n]] tokens even when the input
      // had none — the system prompt primes it to expect them. Strip any
      // placeholder that doesn't correspond to a real extracted link.
      out = out.replace(/\[?\[?\s*LINK[\s_]*\d+\s*\]?\]?/gi, (m) => {
        const idx = parseInt(m.replace(/\D/g, ""), 10);
        return links[idx] ? m : "";
      });
      out = out
        .replace(/[ \t]{2,}/g, " ")
        .replace(/ +\n/g, "\n")
        .trim();

      translationCacheRef.current.set(text, out);
      return out;
    } catch {
      return text;
    }
  };

  // Inserts at the caret rather than appending, and mirrors the same draft
  // persistence the textarea's own onChange does.
  const insertEmoji = (emoji: string) => {
    const el = messageInputRef.current;
    const start = el?.selectionStart ?? messageInput.length;
    const end = el?.selectionEnd ?? messageInput.length;
    const next = messageInput.slice(0, start) + emoji + messageInput.slice(end);

    setMessageInput(next);

    if (selectedConversationId) {
      if (next.trim()) {
        localStorage.setItem(`draft_${selectedConversationId}`, next);
      } else {
        localStorage.removeItem(`draft_${selectedConversationId}`);
      }
    }

    requestAnimationFrame(() => {
      const caret = start + emoji.length;
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  };

  const handleSendWithTranslation = async () => {
    if (!messageInput.trim() && selectedFiles.length === 0) return;
    if (conversationLanguage === "es" && messageInput.trim()) {
      // If pre-translation matches current input, use it instantly — no wait
      if (
        pendingTranslation &&
        pendingTranslationInput === messageInput.trim()
      ) {
        setTranslatedText(pendingTranslation);
        setShowTranslatePreview(true);
        return;
      }
      // Otherwise translate now (fallback for fast typers)
      setTranslating(true);
      try {
        const translated = await translatePreservingLinks(messageInput.trim());
        if (!translated) throw new Error("Translation failed");
        setTranslatedText(translated);
        setShowTranslatePreview(true);
      } catch {
        alert("Translation failed — please try again");
      } finally {
        setTranslating(false);
      }
    } else {
      sendMessage();
    }
  };

  const confirmAndSendTranslated = async () => {
    const textToSend = translatedText;
    setShowTranslatePreview(false);
    setTranslatedText("");
    setMessageInput("");
    setPendingTranslation("");
    setPendingTranslationInput("");
    await sendMessage(textToSend);
  };

  // Render text with clickable links, emails, and phone numbers
  const renderTextWithLinks = (
    text: string,
    isOutbound: boolean,
  ): React.ReactNode => {
    if (!text) return null;

    const combinedRegex =
      /(https?:\/\/[^\s]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|\+?1?[-.\s]?\(?[0-9]{3}\)?[-.\s]?[0-9]{3}[-.\s]?[0-9]{4})/g;

    const matches = text.match(combinedRegex);

    if (!matches || matches.length === 0) return text;

    const result: React.ReactNode[] = [];
    let lastIndex = 0;

    matches.forEach((matchedText, i) => {
      const matchPosition = text.indexOf(matchedText, lastIndex);

      if (matchPosition > lastIndex) {
        result.push(
          <span key={`text-${i}`}>
            {text.substring(lastIndex, matchPosition)}
          </span>,
        );
      }

      const linkClass = `underline ${
        isOutbound
          ? "text-blue-200 hover:text-white"
          : "text-blue-600 hover:text-blue-800"
      }`;

      if (
        matchedText.startsWith("http://") ||
        matchedText.startsWith("https://")
      ) {
        result.push(
          <a
            key={`link-${i}`}
            href={matchedText}
            target="_blank"
            rel="noopener noreferrer"
            className={linkClass}
            onClick={(e) => e.stopPropagation()}
          >
            {matchedText}
          </a>,
        );
      } else if (matchedText.includes("@") && matchedText.includes(".")) {
        result.push(
          <a
            key={`email-${i}`}
            href={`mailto:${matchedText}`}
            className={linkClass}
            onClick={(e) => e.stopPropagation()}
          >
            {matchedText}
          </a>,
        );
      } else {
        const cleanPhone = matchedText.replace(/\D/g, "");
        result.push(
          <a
            key={`phone-${i}`}
            href={`tel:${cleanPhone}`}
            className={linkClass}
            onClick={(e) => e.stopPropagation()}
          >
            {matchedText}
          </a>,
        );
      }

      lastIndex = matchPosition + matchedText.length;
    });

    if (lastIndex < text.length) {
      result.push(<span key="text-end">{text.substring(lastIndex)}</span>);
    }

    return <>{result}</>;
  };

  // Lightbox open function
  const openLightbox = (
    url: string,
    filename: string,
    allImages: Array<{ url: string; filename: string }>,
  ) => {
    const currentIndex = allImages.findIndex((img) => img.url === url);
    let finalFilename = filename;
    if (!filename.includes(".")) {
      const urlPath = url.split("?")[0];
      const urlExt = urlPath.split(".").pop()?.toLowerCase();
      if (
        urlExt &&
        [
          "jpg",
          "jpeg",
          "png",
          "gif",
          "webp",
          "mp4",
          "mp3",
          "wav",
          "pdf",
        ].includes(urlExt)
      ) {
        finalFilename = `${filename}.${urlExt}`;
      } else {
        finalFilename = `${filename}.jpg`;
      }
    }
    setLightboxImage({ url, filename: finalFilename, allImages, currentIndex });
  };

  // Download function
  const downloadFile = async (url: string, filename: string) => {
    let finalFilename = filename;
    if (!filename.includes(".")) {
      const urlPath = url.split("?")[0];
      const urlExt = urlPath.split(".").pop()?.toLowerCase();
      const normalizedExt = urlExt === "jpeg" ? "jpg" : urlExt;
      if (
        normalizedExt &&
        ["jpg", "png", "gif", "webp", "mp4", "mp3", "wav", "pdf"].includes(
          normalizedExt,
        )
      ) {
        finalFilename = `${filename}.${normalizedExt}`;
      } else {
        finalFilename = `${filename}.jpg`;
      }
    }

    // Normalize .jpeg to .jpg
    finalFilename = finalFilename.replace(/\.jpeg$/i, ".jpg");

    try {
      const proxyUrl = `/api/download?url=${encodeURIComponent(
        url,
      )}&filename=${encodeURIComponent(finalFilename)}`;

      const response = await fetch(proxyUrl);

      if (!response.ok) {
        throw new Error("Download failed");
      }

      const blob = await response.blob();
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = finalFilename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(blobUrl);
    } catch (err) {
      console.error("Download failed:", err);
      const link = document.createElement("a");
      link.href = url;
      link.download = finalFilename;
      link.target = "_blank";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  // Date dividers must follow what's actually shown. Comparing against the
  // previous array entry broke when that entry was a hidden call: its
  // divider never rendered, so the next day's messages sat under the old date.
  const isHiddenRow = (m: RingCentralMessage) =>
    !showCalls && m.type === "AnsweredCall";
  const dateDividerIdx = new Set<number>();
  {
    let lastDay = "";
    conversation.forEach((m, i) => {
      if (isHiddenRow(m)) return;
      const day = new Date(m.creationTime).toDateString();
      if (day !== lastDay) dateDividerIdx.add(i);
      lastDay = day;
    });
  }

  if (!mounted || isInitialLoad)
    return (
      <div className="h-screen bg-gradient-to-br from-blue-50 to-purple-50 flex items-center justify-center">
        <div className="text-center">
          <div className="w-16 h-16 bg-gradient-to-r from-purple-600 to-blue-700 rounded-full flex items-center justify-center mx-auto mb-4">
            <svg
              className="w-8 h-8 text-white"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
              />
            </svg>
          </div>
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-purple-600 mx-auto"></div>
          <p className="text-gray-600 mt-4">Loading messages...</p>
        </div>
      </div>
    );

  return (
    <AdminShell activePath="/admin/message-stored">
      <div className="h-screen flex flex-col bg-gray-100">
        {/* Header */}
        <div
          className={`bg-white border-b border-gray-200 px-4 sm:px-6 py-4 ${
            selectedPhone ? "hidden md:block" : ""
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="flex flex-col">
              <button
                onClick={() => (window.location.href = "/admin")}
                className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-800 mb-1 transition-colors"
              >
                <svg
                  className="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M15 19l-7-7 7-7"
                  />
                </svg>
                Back to Admin
              </button>
              <h1 className="text-xl sm:text-2xl font-bold text-gray-900">
                Messages
              </h1>
            </div>
            <Image
              src="/logo.png"
              alt="Texas Premium Insurance Services"
              width={160}
              height={50}
              className="h-15 w-auto object-contain hidden sm:block"
            />
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  if (showCalls) {
                    // Turning off is free; only turning on needs the code.
                    setShowCalls(false);
                    localStorage.removeItem("show_calls");
                  } else {
                    setCallCode("");
                    setCallCodeError("");
                    setShowCallCodeModal(true);
                  }
                }}
                title={showCalls ? "Hide call history" : "Show call history"}
                className={`relative w-11 h-6 rounded-full transition-colors flex-shrink-0 ${
                  showCalls ? "bg-green-500" : "bg-gray-300"
                }`}
              >
                <span
                  className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-all ${
                    showCalls ? "left-[22px]" : "left-0.5"
                  }`}
                />
              </button>
              <button
                onClick={() => {
                  if (filterType === "scheduled") {
                    fetchAllScheduledConversations();
                  } else {
                    setConversations([]);
                    setHasMore(true);
                    fetchMessages(0, searchInput, filterType, false);
                  }
                }}
                className="bg-gray-100 text-gray-700 px-3 py-2 rounded-lg hover:bg-gray-200 transition-colors flex items-center gap-2"
                title="Refresh conversations"
              >
                <svg
                  className="w-5 h-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                  />
                </svg>
                <span className="hidden sm:inline">Refresh</span>
              </button>
              <button
                onClick={() => setShowNewMessageModal(true)}
                className="bg-blue-600 text-white px-3 sm:px-4 py-2 rounded-lg hover:bg-blue-700 transition-colors flex items-center gap-2"
              >
                <svg
                  className="w-5 h-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 4v16m8-8H4"
                  />
                </svg>
                <span className="hidden sm:inline">New Message</span>
              </button>
            </div>
          </div>
        </div>

        <div className="flex-1 flex overflow-hidden">
          {/* Sidebar */}
          <div
            className={`w-full md:w-96 bg-white border-r border-gray-200 flex flex-col ${
              selectedPhone ? "hidden md:flex" : "flex"
            }`}
          >
            <div className="px-3 py-2.5 border-b border-gray-200 space-y-2">
              <div className="relative">
                <input
                  type="text"
                  placeholder="Search phone or messages..."
                  value={searchInput}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  className="w-full pl-10 pr-10 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
                />
                <svg
                  className="w-5 h-5 text-gray-400 absolute left-3 top-2.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                  />
                </svg>
                {searchInput && (
                  <button
                    onClick={() => {
                      setSearchInput("");
                      if (filterType !== "scheduled") {
                        setConversations([]);
                        setHasMore(true);
                        fetchMessages(0, "", filterType, false);
                      }
                    }}
                    className="absolute right-3 top-2.5 text-gray-400 hover:text-gray-600"
                  >
                    <svg
                      className="w-5 h-5"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M6 18L18 6M6 6l12 12"
                      />
                    </svg>
                  </button>
                )}
              </div>
              {/* Filter Dropdown */}
              <div className="flex items-center gap-2">
                <svg
                  className="w-5 h-5 text-gray-500"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z"
                  />
                </svg>
                <select
                  value={filterType}
                  onChange={(e) => {
                    const newFilter = e.target.value as
                      | "all"
                      | "unread"
                      | "scheduled";
                    setFilterType(newFilter);
                    if (newFilter === "scheduled") {
                      fetchAllScheduledConversations();
                    } else {
                      setConversations([]);
                      setHasMore(true);
                      fetchMessages(0, searchInput, newFilter, false);
                    }
                  }}
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 bg-white text-gray-700 font-medium"
                >
                  <option value="all">All Messages</option>
                  <option value="unread">Unread Only</option>
                  <option value="scheduled">Scheduled</option>
                </select>
                {waitingConvs.length > 0 && filterType === "all" && (
                  <button
                    onClick={() =>
                      conversationsListRef.current?.scrollTo({
                        top: 0,
                        behavior: "smooth",
                      })
                    }
                    className="flex-shrink-0 px-2.5 py-2 rounded-lg bg-red-50 border border-red-200 text-red-600 text-xs font-bold hover:bg-red-100 transition-colors"
                    title={`${waitingConvs.length} conversation${waitingConvs.length > 1 ? "s" : ""} waiting for a reply`}
                  >
                    ⏱ {waitingConvs.length}
                  </button>
                )}
              </div>
              {/* Shift status */}
              {agentName && (
                <div className="rounded-xl border border-gray-200 bg-gradient-to-b from-white to-gray-50 overflow-hidden">
                  <div className="flex items-center gap-2.5 px-3 py-2.5">
                    <div className="w-7 h-7 rounded-full bg-gradient-to-br from-emerald-400 to-emerald-600 flex items-center justify-center flex-shrink-0 text-white text-xs font-bold">
                      {agentName.slice(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-[10px] text-gray-400 uppercase tracking-wide leading-none">
                        Signed in
                      </p>
                      <p className="text-sm font-semibold text-gray-900 truncate leading-tight mt-0.5">
                        {agentName}
                      </p>
                    </div>
                    <button
                      onClick={switchAgent}
                      className="text-xs text-gray-400 hover:text-blue-600 font-medium transition-colors flex-shrink-0"
                      title="Switch agent"
                    >
                      Switch
                    </button>
                  </div>

                  {Object.keys(claims).length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap px-3 py-2 border-t border-gray-100 bg-emerald-50/60">
                      {Object.entries(
                        Object.values(claims).reduce(
                          (acc, c) => {
                            acc[c.agentName] = (acc[c.agentName] || 0) + 1;
                            return acc;
                          },
                          {} as Record<string, number>,
                        ),
                      )
                        .sort((a, b) => b[1] - a[1])
                        .map(([name, count]) => (
                          <span
                            key={name}
                            title={`${name} is handling ${count} chat${count > 1 ? "s" : ""}`}
                            className={`inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-full text-xs border ${
                              name === agentName
                                ? "bg-emerald-600 border-emerald-600 text-white"
                                : "bg-white border-emerald-200 text-emerald-800"
                            }`}
                          >
                            <span className="font-medium">{name}</span>
                            <span
                              className={`min-w-[18px] text-center font-bold rounded-full px-1 ${
                                name === agentName
                                  ? "bg-emerald-700/60"
                                  : "bg-emerald-100 text-emerald-700"
                              }`}
                            >
                              {count}
                            </span>
                          </span>
                        ))}
                    </div>
                  )}
                </div>
              )}

              {/* Mark All Read button - shows when there are unread conversations */}
              {conversations.some(
                (c) =>
                  (c.unreadCount ?? 0) > 0 ||
                  (c.lastMessage?.direction === "Inbound" &&
                    c.lastMessage?.readStatus === "Unread"),
              ) && (
                <div className="flex items-center justify-end gap-2 min-h-[26px]">
                  {confirmMarkAll ? (
                    <>
                      <span className="text-xs text-gray-500 mr-auto">
                        Mark every conversation read?
                      </span>
                      <button
                        onClick={() => setConfirmMarkAll(false)}
                        className="text-xs px-2.5 py-1 rounded-lg text-gray-500 hover:bg-gray-100 font-medium transition-colors"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={() => {
                          setConfirmMarkAll(false);
                          markAllAsRead();
                        }}
                        className="text-xs px-2.5 py-1 rounded-lg bg-blue-600 text-white font-semibold hover:bg-blue-700 transition-colors"
                      >
                        Yes, mark all
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setConfirmMarkAll(true)}
                      className="inline-flex items-center gap-1.5 text-xs text-gray-400 hover:text-blue-600 font-medium transition-colors"
                    >
                      <svg
                        className="w-3.5 h-3.5"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
                        />
                      </svg>
                      Mark all as read
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Conversations list */}
            <div className="flex-1 overflow-y-auto" ref={conversationsListRef}>
              {filterType === "scheduled" ? (
                // ── SCHEDULED VIEW ──
                scheduledConversations.length === 0 ? (
                  <div className="flex flex-col items-center justify-center h-full text-gray-500 p-6">
                    <svg
                      className="w-16 h-16 mb-4 text-gray-300"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                      />
                    </svg>
                    <p className="text-center text-sm font-medium">
                      No scheduled messages
                    </p>
                    <p className="text-center text-xs text-gray-400 mt-1">
                      Schedule a message from any conversation
                    </p>
                  </div>
                ) : (
                  scheduledConversations.map((sc) => {
                    const convKey = sc.conversationId;
                    const isSelected = selectedConversationId === convKey;
                    const displayName = sc.phoneNumbers
                      .map((p) => formatPhoneNumber(p))
                      .join(", ");
                    const nextDate = new Date(sc.nextScheduledAt);

                    return (
                      <div
                        key={convKey}
                        onClick={() => {
                          // Find existing conversation or open by conversationId
                          const existing = conversations.find(
                            (c) =>
                              (c.conversationId || c.phoneNumber) === convKey,
                          );
                          if (existing) {
                            viewConversation(existing);
                          } else {
                            setSelectedPhone(sc.phoneNumbers[0]);
                            setSelectedConversationId(convKey);
                            setSelectedParticipants(sc.phoneNumbers);
                            setConversation([]);
                            setMessageInput("");
                            fetchScheduledMessages(convKey);
                            setShowScheduledPanel(false);
                          }
                        }}
                        className={`p-4 border-b border-gray-100 transition-colors cursor-pointer ${
                          isSelected
                            ? "bg-purple-50 border-l-4 border-l-purple-600"
                            : "hover:bg-gray-50"
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          {/* Avatar */}
                          <div className="flex-shrink-0 w-12 h-12 rounded-full bg-gradient-to-br from-purple-400 to-purple-600 flex items-center justify-center relative">
                            <svg
                              className="w-6 h-6 text-white"
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                              />
                            </svg>
                            {/* Count badge */}
                            {sc.scheduledCount > 1 && (
                              <div className="absolute -top-1 -right-1 w-5 h-5 bg-purple-700 rounded-full border-2 border-white flex items-center justify-center">
                                <span className="text-white text-[10px] font-bold">
                                  {sc.scheduledCount}
                                </span>
                              </div>
                            )}
                          </div>

                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between mb-1">
                              <h3
                                className="font-semibold text-gray-900 text-sm truncate"
                                title={displayName}
                              >
                                {displayName}
                              </h3>
                              <span className="text-xs text-purple-600 font-medium whitespace-nowrap ml-2">
                                {nextDate.toLocaleTimeString([], {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                })}
                              </span>
                            </div>

                            <p className="text-xs text-purple-600 font-medium mb-1">
                              📅 {sc.scheduledCount} scheduled · Next:{" "}
                              {nextDate.toLocaleDateString([], {
                                month: "short",
                                day: "numeric",
                              })}
                            </p>

                            {/* Preview of next message */}
                            <p className="text-sm text-gray-500 truncate">
                              {sc.messages[0]?.message?.split("\n\nNote:")[0] ||
                                "Scheduled message"}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )
              ) : loading ? (
                <div className="flex items-center justify-center h-full">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
                </div>
              ) : conversations.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full text-gray-500 p-6">
                  <svg
                    className="w-16 h-16 mb-4 text-gray-300"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                    />
                  </svg>
                  <p className="text-center text-sm">
                    {filterType === "unread"
                      ? "No unread messages"
                      : "No conversations yet"}
                  </p>
                  <p className="text-center text-xs text-gray-400 mt-1">
                    {filterType === "unread"
                      ? "All caught up!"
                      : "Start a new conversation to begin"}
                  </p>
                </div>
              ) : (
                orderedConversations.map((conv, index) => {
                  const convKey = conv.conversationId || conv.phoneNumber;
                  const isSelected = selectedConversationId === convKey;
                  const waiting = needsReply(conv, now, replyVerdicts);
                  const waitingReason = replyVerdicts[verdictKey(conv)]?.reason;
                  const lastMsg = conv.lastMessage;
                  const isUnread =
                    (conv.unreadCount ?? 0) > 0 ||
                    (lastMsg?.direction === "Inbound" &&
                      lastMsg?.readStatus === "Unread");
                  const displayName = getConversationName(conv);

                  return (
                    <div
                      key={`${convKey}-${index}`}
                      className={`px-3 py-2.5 border-b border-gray-100 transition-colors relative ${
                        isSelected
                          ? "bg-blue-50 border-l-4 border-l-blue-600"
                          : waiting
                            ? "bg-red-50/60 border-l-4 border-l-red-400 hover:bg-red-50"
                            : "hover:bg-gray-50 active:bg-gray-100"
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <div
                          onClick={() => {
                            const isContentSearch =
                              conv.matchingMessages &&
                              conv.matchingMessages.length > 0;
                            viewConversation(
                              conv,
                              isContentSearch ? searchInput : undefined,
                            );
                          }}
                          className="flex-shrink-0 w-10 h-10 rounded-full bg-gradient-to-br from-blue-400 to-blue-600 flex items-center justify-center cursor-pointer relative"
                        >
                          {/* Group indicator */}
                          {conv.isGroup && (
                            <div className="absolute -top-1 -right-1 w-4 h-4 bg-purple-500 rounded-full border-2 border-white flex items-center justify-center">
                              <svg
                                className="w-2.5 h-2.5 text-white"
                                fill="currentColor"
                                viewBox="0 0 20 20"
                              >
                                <path d="M9 6a3 3 0 11-6 0 3 3 0 016 0zM17 6a3 3 0 11-6 0 3 3 0 016 0zM12.93 17c.046-.327.07-.66.07-1a6.97 6.97 0 00-1.5-4.33A5 5 0 0119 16v1h-6.07zM6 11a5 5 0 015 5v1H1v-1a5 5 0 015-5z" />
                              </svg>
                            </div>
                          )}
                          <svg
                            className="w-8 h-8 text-white"
                            fill="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z" />
                          </svg>
                        </div>

                        <div
                          onClick={() => {
                            const isContentSearch =
                              conv.matchingMessages &&
                              conv.matchingMessages.length > 0;
                            viewConversation(
                              conv,
                              isContentSearch ? searchInput : undefined,
                            );
                          }}
                          className="flex-1 min-w-0 cursor-pointer"
                        >
                          <div className="flex items-center justify-between mb-1">
                            <div className="flex-1 min-w-0">
                              <h3
                                className={`${
                                  isUnread ? "font-bold" : "font-semibold"
                                } text-gray-900 text-sm sm:text-base truncate`}
                                title={displayName}
                              >
                                {displayName}
                              </h3>
                              {conv.isGroup &&
                                conv.participants &&
                                conv.participants.length > 1 && (
                                  <p className="text-xs text-gray-500">
                                    Group • {conv.participants.length}{" "}
                                    participants
                                  </p>
                                )}
                            </div>
                            <div className="flex items-center gap-2 flex-shrink-0">
                              <span className="text-xs text-gray-500 whitespace-nowrap">
                                {new Date(
                                  conv.lastMessageTime,
                                ).toLocaleTimeString([], {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                })}
                              </span>
                              {isUnread && (
                                <div className="w-3 h-3 bg-blue-500 rounded-full shadow-sm flex-shrink-0"></div>
                              )}
                            </div>
                          </div>
                          {waiting && (
                            <p className="text-xs text-red-600 mb-0.5 flex items-center gap-1 min-w-0">
                              <span className="font-semibold whitespace-nowrap flex-shrink-0">
                                ⏱{" "}
                                {formatWaiting(
                                  now -
                                    new Date(conv.lastMessageTime).getTime(),
                                )}
                              </span>
                              {waitingReason && (
                                <span
                                  className="truncate text-red-500"
                                  title={waitingReason}
                                >
                                  · {waitingReason}
                                </span>
                              )}
                            </p>
                          )}
                          {claims[convKey] && (
                            <p className="text-xs text-emerald-700 font-semibold mb-0.5 flex items-center gap-1">
                              <span className="w-1.5 h-1.5 bg-emerald-500 rounded-full" />
                              {claims[convKey].agentName} is handling this
                            </p>
                          )}
                          {drafts[convKey] ? (
                            <p className="text-sm text-amber-600 truncate flex items-center gap-1">
                              <span className="font-semibold">Draft:</span>
                              &nbsp;
                              {drafts[convKey]}
                            </p>
                          ) : (
                            <p
                              className={`text-sm truncate flex items-center gap-1 ${lastMsg?.type === "MissedCall" ? "text-red-500" : "text-gray-600"}`}
                            >
                              {lastMsg?.type === "Voicemail" ? (
                                <>
                                  <svg
                                    className="w-4 h-4 flex-shrink-0 text-purple-500"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
                                    />
                                  </svg>
                                  {lastMsg?.subject || "Voicemail"}
                                </>
                              ) : lastMsg?.type === "MissedCall" ? (
                                <>
                                  <svg
                                    className="w-4 h-4 flex-shrink-0"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
                                    />
                                  </svg>
                                  Missed call
                                </>
                              ) : lastMsg?.type === "AnsweredCall" ? (
                                <>
                                  <svg
                                    className="w-4 h-4 flex-shrink-0 text-green-400"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
                                    />
                                  </svg>
                                  {lastMsg?.direction === "Outbound"
                                    ? "Call placed"
                                    : "Call received"}
                                </>
                              ) : false ? (
                                <>
                                  <svg
                                    className="w-4 h-4 flex-shrink-0 text-green-400"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
                                    />
                                  </svg>
                                  Call received
                                </>
                              ) : (
                                <>
                                  {lastMsg?.direction === "Outbound" && (
                                    <svg
                                      className="w-4 h-4 text-gray-400 flex-shrink-0"
                                      fill="none"
                                      stroke="currentColor"
                                      viewBox="0 0 24 24"
                                    >
                                      <path
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        strokeWidth={2}
                                        d="M5 13l4 4L19 7"
                                      />
                                    </svg>
                                  )}
                                  {lastMsg?.subject || "No message"}
                                </>
                              )}
                            </p>
                          )}
                          {conv.matchingMessages &&
                            conv.matchingMessages.length > 0 &&
                            searchInput && (
                              <div className="mt-1 space-y-1">
                                {conv.matchingMessages
                                  .slice(0, 2)
                                  .map((msg, idx) => (
                                    <p
                                      key={idx}
                                      className="text-xs text-purple-600 bg-purple-50 px-2 py-1 rounded truncate"
                                    >
                                      <span className="font-medium">
                                        Match:
                                      </span>{" "}
                                      {msg}
                                    </p>
                                  ))}
                                {conv.matchingMessages.length > 2 && (
                                  <p className="text-xs text-purple-500">
                                    +{conv.matchingMessages.length - 2} more
                                    matches
                                  </p>
                                )}
                              </div>
                            )}
                        </div>

                        <div className="relative flex-shrink-0">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenDropdown(
                                openDropdown === convKey ? null : convKey,
                              );
                            }}
                            className="p-2 hover:bg-gray-200 rounded-full transition-colors"
                          >
                            <svg
                              className="w-5 h-5 text-gray-500"
                              fill="currentColor"
                              viewBox="0 0 20 20"
                            >
                              <path d="M10 6a2 2 0 110-4 2 2 0 010 4zM10 12a2 2 0 110-4 2 2 0 010 4zM10 18a2 2 0 110-4 2 2 0 010 4z" />
                            </svg>
                          </button>

                          {openDropdown === convKey && (
                            <div className="absolute right-0 mt-1 w-48 bg-white rounded-lg shadow-lg border border-gray-200 z-50">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  markAsUnread(convKey);
                                }}
                                className="w-full text-left px-4 py-3 text-sm text-gray-700 hover:bg-gray-100 flex items-center gap-2 border-b border-gray-100"
                              >
                                <svg
                                  className="w-4 h-4"
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2}
                                    d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                                  />
                                </svg>
                                Mark as Unread
                              </button>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  deleteConversation(convKey, displayName);
                                }}
                                className="w-full text-left px-4 py-3 text-sm text-red-600 hover:bg-red-50 flex items-center gap-2 rounded-b-lg"
                              >
                                <svg
                                  className="w-4 h-4"
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2}
                                    d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                                  />
                                </svg>
                                Delete Conversation
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
              {(isLoadingMore || hasMore) && conversations.length > 0 && (
                <div className="flex items-center justify-center p-4 text-gray-500">
                  <div className="flex items-center gap-2">
                    {isLoadingMore ? (
                      <>
                        <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-blue-600"></div>
                        <span className="text-sm">Loading more...</span>
                      </>
                    ) : hasMore ? (
                      <span className="text-sm text-gray-400">
                        {conversations.length} of {totalCount} conversations
                      </span>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* My queue — collapsible */}
          {agentName && myThreads.length > 0 && (
            <div
              className={`hidden lg:flex flex-col bg-white border-r border-gray-200 transition-all ${
                showMyQueue ? "w-72" : "w-10"
              }`}
            >
              <button
                onClick={() => setShowMyQueue((v) => !v)}
                className="flex items-center gap-2 px-3 py-3 border-b border-gray-200 hover:bg-gray-50 transition-colors"
                title={showMyQueue ? "Collapse" : "My queue"}
              >
                <svg
                  className={`w-4 h-4 text-gray-400 flex-shrink-0 transition-transform ${
                    showMyQueue ? "" : "rotate-180"
                  }`}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M15 19l-7-7 7-7"
                  />
                </svg>
                {showMyQueue ? (
                  <>
                    <span className="text-sm font-semibold text-gray-900">
                      My queue
                    </span>
                    <span className="ml-auto text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                      {myThreads.length}
                    </span>
                  </>
                ) : null}
              </button>

              {!showMyQueue && (
                <div className="flex justify-center pt-2">
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full w-6 h-6 flex items-center justify-center">
                    {myThreads.length}
                  </span>
                </div>
              )}

              {showMyQueue && (
                <div className="flex-1 overflow-y-auto">
                  {myThreads.map((t) => {
                    const isOpen = selectedConversationId === t.convId;
                    return (
                      <div
                        key={t.convId}
                        className={`px-3 py-2.5 border-b border-gray-100 transition-colors ${
                          isOpen
                            ? "bg-emerald-50 border-l-4 border-l-emerald-600"
                            : "hover:bg-gray-50"
                        }`}
                      >
                        <div
                          onClick={() => {
                            const existing = conversations.find(
                              (c) =>
                                (c.conversationId || c.phoneNumber) ===
                                t.convId,
                            );
                            if (existing) {
                              viewConversation(existing);
                            } else {
                              const phones = t.convId.split(",");
                              setSelectedPhone(phones[0]);
                              setSelectedConversationId(t.convId);
                              setSelectedParticipants(phones);
                              setConversation([]);
                              setMessageInput("");
                            }
                          }}
                          className="cursor-pointer"
                        >
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-sm truncate ${
                                t.unread
                                  ? "font-bold text-gray-900"
                                  : "font-medium text-gray-800"
                              }`}
                              title={t.displayName}
                            >
                              {t.displayName}
                            </span>
                            {t.unread && (
                              <span className="w-2 h-2 bg-blue-500 rounded-full flex-shrink-0" />
                            )}
                          </div>
                          {t.preview && (
                            <p className="text-xs text-gray-500 truncate mt-0.5">
                              {t.preview}
                            </p>
                          )}
                          {t.conv &&
                            needsReply(t.conv, now, replyVerdicts) &&
                            now - new Date(t.conv.lastMessageTime).getTime() >
                              24 * 60 * 60 * 1000 && (
                              <p className="text-[11px] font-semibold text-red-600 mt-1 leading-snug">
                                ⏱ Not answered for{" "}
                                {formatWaiting(
                                  now -
                                    new Date(t.conv.lastMessageTime).getTime(),
                                )}
                                . Reply, or Mark done if it&apos;s finished.
                              </p>
                            )}
                          {now - new Date(t.claimedAt).getTime() >
                            7 * 24 * 60 * 60 * 1000 && (
                            <p className="text-[11px] font-semibold text-amber-600 mt-0.5">
                              Claimed{" "}
                              {formatWaiting(
                                now - new Date(t.claimedAt).getTime(),
                              )}{" "}
                              ago. Still need it?
                            </p>
                          )}
                        </div>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            releaseThread(t.convId);
                          }}
                          disabled={claiming}
                          className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-gray-400 hover:text-emerald-700 transition-colors disabled:opacity-50"
                        >
                          <svg
                            className="w-3 h-3"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M5 13l4 4L19 7"
                            />
                          </svg>
                          Mark done
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Chat Area */}
          <div
            className={`flex-1 flex flex-col bg-gray-50 ${
              selectedPhone ? "flex" : "hidden md:flex"
            }`}
          >
            {!selectedPhone ? (
              <div className="flex-1 flex flex-col items-center justify-center text-gray-400">
                <svg
                  className="w-24 h-24 mb-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                  />
                </svg>
                <p className="text-xl font-medium">Select a conversation</p>
              </div>
            ) : (
              <>
                {/* Chat Header - STICKY */}
                <div className="bg-white border-b border-gray-200 px-3 sm:px-6 py-3 sm:py-4 sticky top-0 z-10">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 sm:gap-3">
                      <button
                        onClick={handleBack}
                        className="p-2 -ml-2 hover:bg-gray-100 rounded-full transition-colors flex items-center gap-1 text-gray-600"
                      >
                        <svg
                          className="w-6 h-6"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M15 19l-7-7 7-7"
                          />
                        </svg>
                        <span className="text-sm font-medium md:hidden">
                          Back
                        </span>
                      </button>

                      <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-gradient-to-br from-blue-400 to-blue-600 flex items-center justify-center flex-shrink-0 relative">
                        {selectedParticipants.length > 1 && (
                          <div className="absolute -top-1 -right-1 w-4 h-4 bg-purple-500 rounded-full border-2 border-white flex items-center justify-center">
                            <svg
                              className="w-2.5 h-2.5 text-white"
                              fill="currentColor"
                              viewBox="0 0 20 20"
                            >
                              <path d="M9 6a3 3 0 11-6 0 3 3 0 016 0zM17 6a3 3 0 11-6 0 3 3 0 016 0zM12.93 17c.046-.327.07-.66.07-1a6.97 6.97 0 00-1.5-4.33A5 5 0 0119 16v1h-6.07zM6 11a5 5 0 015 5v1H1v-1a5 5 0 015-5z" />
                            </svg>
                          </div>
                        )}
                        <svg
                          className="w-6 h-6 sm:w-8 sm:h-8 text-white"
                          fill="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z" />
                        </svg>
                      </div>
                      <div className="flex flex-col min-w-0">
                        <h2 className="font-semibold text-gray-900 text-sm sm:text-base truncate max-w-[150px] sm:max-w-none">
                          {selectedParticipants.length > 1
                            ? `${selectedParticipants
                                .map((p) => formatPhoneNumber(p))
                                .slice(0, 2)
                                .join(", ")}${
                                selectedParticipants.length > 2
                                  ? ` +${selectedParticipants.length - 2}`
                                  : ""
                              }`
                            : formatPhoneNumber(selectedPhone)}
                        </h2>
                        {selectedParticipants.length > 1 && (
                          <span className="text-xs text-gray-500">
                            Group • {selectedParticipants.length} participants
                          </span>
                        )}
                        {activeSearchText &&
                          matchingMessageIndices.length > 0 && (
                            <div className="flex items-center gap-2">
                              <span className="text-xs text-purple-600 bg-purple-50 px-2 py-0.5 rounded">
                                Search: &quot;{activeSearchText}&quot;
                              </span>
                              <button
                                onClick={() => {
                                  setActiveSearchText("");
                                  setMatchingMessageIndices([]);
                                  const currentConv = conversations.find(
                                    (c) =>
                                      (c.conversationId || c.phoneNumber) ===
                                      selectedConversationId,
                                  );
                                  if (currentConv)
                                    viewConversation(currentConv);
                                }}
                                className="text-xs text-gray-500 hover:text-gray-700 underline"
                              >
                                View all
                              </button>
                            </div>
                          )}
                      </div>
                    </div>

                    {/* Claim / release */}
                    {!selectMode && selectedConversationId && (
                      <div className="flex items-center gap-2">
                        {claims[selectedConversationId] ? (
                          claims[selectedConversationId].agentName ===
                          agentName ? (
                            <button
                              onClick={() =>
                                releaseThread(selectedConversationId)
                              }
                              disabled={claiming}
                              className="px-3 py-1.5 rounded-full text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 transition-colors disabled:opacity-50"
                              title="You're handling this — click to release"
                            >
                              ✓ You&apos;re handling this
                            </button>
                          ) : (
                            <span className="flex items-center gap-1.5">
                              <span
                                className="px-3 py-1.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800 border border-amber-300"
                                title={`Claimed ${new Date(claims[selectedConversationId].claimedAt).toLocaleString()}${
                                  claims[selectedConversationId].previousAgent
                                    ? ` (taken over from ${claims[selectedConversationId].previousAgent})`
                                    : ""
                                }`}
                              >
                                {claims[selectedConversationId].agentName} is
                                handling this
                              </span>
                              <button
                                onClick={() =>
                                  takeOverThread(selectedConversationId)
                                }
                                disabled={claiming}
                                className="px-2.5 py-1.5 rounded-full text-xs font-semibold bg-white text-gray-600 border border-gray-300 hover:bg-amber-50 hover:text-amber-800 hover:border-amber-300 transition-colors disabled:opacity-50"
                                title="Take this chat over (ask them first)"
                              >
                                Take over
                              </button>
                            </span>
                          )
                        ) : (
                          <button
                            onClick={() => claimThread(selectedConversationId)}
                            disabled={claiming}
                            className="px-3 py-1.5 rounded-full text-xs font-semibold bg-gray-100 text-gray-600 border border-gray-200 hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-300 transition-colors disabled:opacity-50"
                          >
                            Claim chat
                          </button>
                        )}
                      </div>
                    )}

                    {/* Language toggle */}
                    {!selectMode && (
                      <button
                        onClick={toggleLanguage}
                        disabled={togglingLanguage}
                        title={
                          conversationLanguage === "es"
                            ? "Spanish mode ON — click to disable"
                            : "Click to enable Spanish translation"
                        }
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all border ${
                          conversationLanguage === "es"
                            ? "bg-orange-500 text-white border-orange-500 shadow-sm"
                            : "bg-gray-100 text-gray-500 border-gray-200 hover:border-orange-300 hover:text-orange-500"
                        } ${togglingLanguage ? "opacity-50 cursor-not-allowed" : ""}`}
                      >
                        {togglingLanguage ? (
                          <div className="w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" />
                        ) : (
                          <span>🌐</span>
                        )}
                        {conversationLanguage === "es" ? "ES" : "EN"}
                      </button>
                    )}

                    {selectMode ? (
                      <div className="flex items-center gap-2 sm:gap-4">
                        <span className="text-xs sm:text-sm text-gray-600">
                          {selectedMessageIds.size}
                        </span>
                        <button
                          onClick={() =>
                            deleteMessages(Array.from(selectedMessageIds))
                          }
                          className="text-red-600 font-medium text-sm sm:text-base"
                        >
                          Delete
                        </button>
                        <button
                          onClick={() => {
                            setSelectMode(false);
                            setSelectedMessageIds(new Set());
                          }}
                          className="text-gray-500 text-sm sm:text-base"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="relative" ref={chatMenuRef}>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setShowChatMenu(!showChatMenu);
                          }}
                          className="text-gray-500 hover:text-gray-700 p-2 hover:bg-gray-100 rounded-full transition-colors"
                          title="More options"
                        >
                          <svg
                            className="w-6 h-6"
                            fill="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <circle cx="12" cy="5" r="2" />
                            <circle cx="12" cy="12" r="2" />
                            <circle cx="12" cy="19" r="2" />
                          </svg>
                        </button>

                        {showChatMenu && (
                          <div className="absolute right-0 top-12 w-48 bg-white rounded-lg shadow-lg border border-gray-200 py-1 z-50">
                            <button
                              onClick={() => {
                                setShowDetailsModal(true);
                                setShowChatMenu(false);
                              }}
                              className="w-full px-4 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                            >
                              <svg
                                className="w-4 h-4"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                                />
                              </svg>
                              Details
                            </button>
                            <button
                              onClick={() => {
                                setSelectMode(true);
                                setShowChatMenu(false);
                              }}
                              className="w-full px-4 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                            >
                              <svg
                                className="w-4 h-4"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
                                />
                              </svg>
                              Select
                            </button>
                            <button
                              onClick={() => {
                                setShowInlineSearch(true);
                                setShowChatMenu(false);
                                setTimeout(
                                  () => inlineSearchRef.current?.focus(),
                                  100,
                                );
                              }}
                              className="w-full px-4 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 flex items-center gap-2 rounded-b-lg"
                            >
                              <svg
                                className="w-4 h-4"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                                />
                              </svg>
                              Search
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Inline Search Bar */}
                {showInlineSearch && (
                  <div className="bg-white border-b border-gray-200 px-3 py-2 flex items-center gap-2">
                    <svg
                      className="w-4 h-4 text-gray-400 flex-shrink-0"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                      />
                    </svg>
                    <input
                      ref={inlineSearchRef}
                      type="text"
                      value={inlineSearchInput}
                      onChange={(e) => {
                        const val = e.target.value;
                        setInlineSearchInput(val);
                        if (!val.trim()) {
                          setMatchingMessageIndices([]);
                          setActiveSearchText("");
                          return;
                        }
                        // Normalize: lowercase, remove accents, collapse spaces
                        const normalize = (str: string) =>
                          str
                            .toLowerCase()
                            .normalize("NFD")
                            .replace(/[\u0300-\u036f]/g, "")
                            .replace(/\s+/g, " ")
                            .trim();

                        const normalizedSearch = normalize(val);
                        const indices = conversation
                          .map((msg, i) => {
                            const text = normalize(msg.subject || "");
                            // Match as exact phrase
                            return text.includes(normalizedSearch) ? i : -1;
                          })
                          .filter((i) => i !== -1);
                        setMatchingMessageIndices(indices);
                        setActiveSearchText(val);
                        // Scroll to first match instantly
                        if (indices.length > 0) {
                          const el = document.getElementById(
                            `message-${indices[indices.length - 1]}`,
                          );
                          const container = messagesContainerRef.current;
                          if (el && container) {
                            container.scrollTop =
                              el.offsetTop -
                              container.clientHeight / 2 +
                              el.offsetHeight / 2;
                          }
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setShowInlineSearch(false);
                          setInlineSearchInput("");
                          setActiveSearchText("");
                          setMatchingMessageIndices([]);
                        }
                      }}
                      placeholder="Search in conversation..."
                      className="flex-1 text-sm outline-none bg-transparent"
                    />
                    {matchingMessageIndices.length > 0 && (
                      <span className="text-xs text-purple-600 font-medium whitespace-nowrap">
                        {matchingMessageIndices.length} found
                      </span>
                    )}
                    <button
                      onClick={() => {
                        setShowInlineSearch(false);
                        setInlineSearchInput("");
                        setActiveSearchText("");
                        setMatchingMessageIndices([]);
                      }}
                      className="text-gray-400 hover:text-gray-600 p-1"
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M6 18L18 6M6 6l12 12"
                        />
                      </svg>
                    </button>
                  </div>
                )}

                {/* Messages */}
                <div
                  ref={messagesContainerRef}
                  className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-3 sm:space-y-4"
                >
                  {(isLoadingMoreMessages || hasMoreMessages) &&
                    conversation.length > 0 && (
                      <div className="flex items-center justify-center py-4">
                        {isLoadingMoreMessages ? (
                          <div className="flex items-center gap-2">
                            <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-purple-600"></div>
                            <span className="text-sm text-gray-500">
                              Loading older messages...
                            </span>
                          </div>
                        ) : hasMoreMessages ? (
                          <span className="text-sm text-gray-400">
                            Scroll up for older messages
                          </span>
                        ) : null}
                      </div>
                    )}

                  {isLoadingConversation && (
                    <div className="flex items-center justify-center h-full">
                      <div className="text-center">
                        <div className="w-12 h-12 bg-gradient-to-r from-purple-600 to-blue-700 rounded-full flex items-center justify-center mx-auto mb-3">
                          <svg
                            className="w-6 h-6 text-white"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                            />
                          </svg>
                        </div>
                        <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-purple-600 mx-auto"></div>
                        <p className="text-gray-500 mt-3 text-sm">
                          Loading messages...
                        </p>
                      </div>
                    </div>
                  )}

                  {!isLoadingConversation && conversation.length === 0 && (
                    <div className="flex items-center justify-center h-full">
                      <div className="text-center text-gray-500">
                        <svg
                          className="w-12 h-12 mx-auto mb-3 text-gray-300"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                          />
                        </svg>
                        <p className="text-sm">No messages yet</p>
                        <p className="text-xs text-gray-400 mt-1">
                          Start a conversation!
                        </p>
                      </div>
                    </div>
                  )}

                  {conversation.map((msg, index) => {
                    const isOutbound = msg.direction === "Outbound";
                    const showDate = dateDividerIdx.has(index);
                    const isSelected = selectedMessageIds.has(msg.id || "");
                    const isMatchingMessage =
                      matchingMessageIndices.includes(index);

                    // Skip at render rather than filtering the array — the
                    // inline search stores positions into `conversation`, so
                    // removing entries would misalign every highlight.
                    // Missed calls and voicemails always show so agents can
                    // call back; the toggle only hides answered calls.
                    if (isHiddenRow(msg)) {
                      return null;
                    }

                    return (
                      <div key={`${msg.id}-${index}`} id={`message-${index}`}>
                        {showDate && (
                          <div className="flex items-center justify-center my-4">
                            <div className="bg-gray-200 text-gray-600 text-xs px-3 py-1 rounded-full">
                              {new Date(msg.creationTime).toLocaleDateString(
                                "en-US",
                                {
                                  weekday: "short",
                                  year: "numeric",
                                  month: "short",
                                  day: "numeric",
                                },
                              )}
                            </div>
                          </div>
                        )}

                        <div
                          className={`flex ${
                            isOutbound ? "justify-end" : "justify-start"
                          }`}
                        >
                          <div className="flex items-start gap-2 sm:gap-3 max-w-[85%] sm:max-w-[75%]">
                            {selectMode && (
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleSelect(msg.id || "")}
                                className="mt-4 w-5 h-5 text-blue-600 bg-white border-2 border-gray-400 rounded focus:ring-2 focus:ring-blue-500 z-10 flex-shrink-0 cursor-pointer"
                                onClick={(e) => e.stopPropagation()}
                              />
                            )}

                            <div
                              className={`relative rounded-2xl px-3 sm:px-4 py-2 transition-all ${
                                selectMode
                                  ? isSelected
                                    ? "bg-blue-600 text-white ring-2 ring-blue-400"
                                    : "bg-gray-200 opacity-80 hover:opacity-100"
                                  : isOutbound
                                    ? "bg-blue-600 text-white"
                                    : "bg-white text-gray-900 border border-gray-200"
                              } ${selectMode ? "cursor-pointer" : ""} ${
                                isMatchingMessage
                                  ? "ring-2 ring-purple-500 ring-offset-2"
                                  : ""
                              }`}
                              onClick={() =>
                                selectMode && toggleSelect(msg.id || "")
                              }
                            >
                              {selectMode && isSelected && (
                                <div className="absolute inset-0 rounded-2xl ring-4 ring-blue-400 pointer-events-none opacity-30" />
                              )}

                              {isMatchingMessage && activeSearchText && (
                                <div className="flex items-center gap-1 mb-1">
                                  <span className="text-[10px] font-medium bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded">
                                    Match
                                  </span>
                                </div>
                              )}

                              {/* Inline translation for inbound messages */}
                              {!isOutbound &&
                                msg.subject &&
                                conversationLanguage === "es" && (
                                  <InlineTranslate
                                    text={msg.subject}
                                    direction="to-en"
                                    label="Translate"
                                  />
                                )}
                              {/* Show English original for outbound translated messages */}
                              {isOutbound &&
                                msg.subject &&
                                conversationLanguage === "es" && (
                                  <InlineTranslate
                                    text={msg.subject}
                                    direction="to-en"
                                    label="View in English"
                                  />
                                )}

                              {/* Show sender in group messages */}
                              {!isOutbound &&
                                selectedParticipants.length > 1 &&
                                msg.from?.phoneNumber && (
                                  <div className="text-xs font-semibold text-gray-500 mb-1">
                                    {formatPhoneNumber(msg.from.phoneNumber)}
                                  </div>
                                )}
                              {msg.type === "MissedCall" && (
                                <div className="flex items-center gap-2 py-1">
                                  <svg
                                    className="w-4 h-4 text-red-400 flex-shrink-0"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
                                    />
                                  </svg>
                                  <span className="text-sm font-medium text-red-400">
                                    {(msg as any).hasVoicemail
                                      ? "Missed call — left a voicemail"
                                      : "Missed call"}
                                  </span>
                                </div>
                              )}
                              {msg.type === "Voicemail" && (
                                <div className="py-1 space-y-2">
                                  <div className="flex items-center gap-2">
                                    <svg
                                      className="w-4 h-4 text-purple-500 flex-shrink-0"
                                      fill="none"
                                      stroke="currentColor"
                                      viewBox="0 0 24 24"
                                    >
                                      <path
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        strokeWidth={2}
                                        d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
                                      />
                                    </svg>
                                    <span className="text-sm font-semibold text-purple-600">
                                      Voicemail
                                    </span>
                                    {(msg as any).callDuration ? (
                                      <span className="text-xs text-gray-400">
                                        {Math.floor(
                                          ((msg as any)
                                            .callDuration as number) / 60,
                                        )}
                                        :
                                        {String(
                                          ((msg as any)
                                            .callDuration as number) % 60,
                                        ).padStart(2, "0")}
                                      </span>
                                    ) : null}
                                  </div>
                                  {msg.attachments
                                    ?.filter((a: MessageAttachment) =>
                                      a.contentType?.startsWith("audio/"),
                                    )
                                    .map((a: MessageAttachment, ai: number) => (
                                      <audio
                                        key={ai}
                                        controls
                                        preload="metadata"
                                        src={a.azureUrl || a.uri}
                                        className="w-full min-w-[280px]"
                                      />
                                    ))}
                                  {(msg as any).transcription ? (
                                    <div className="rounded-lg bg-purple-50 border border-purple-100 px-3 py-2 max-w-md">
                                      <p className="text-[10px] font-semibold uppercase tracking-wide text-purple-500 mb-0.5">
                                        What they said
                                      </p>
                                      <p className="text-sm text-gray-800 whitespace-pre-wrap">
                                        {(msg as any).transcription}
                                      </p>
                                    </div>
                                  ) : (msg as any).transcriptionStatus ===
                                    "pending" ? (
                                    <p className="text-xs italic text-gray-400">
                                      Transcribing…
                                    </p>
                                  ) : null}
                                </div>
                              )}
                              {msg.type === "AnsweredCall" && (
                                <div className="flex items-center gap-3 py-1 w-full">
                                  <div className="flex-1 h-px bg-gray-200" />
                                  <div className="flex items-center gap-1.5 text-gray-400">
                                    <svg
                                      className="w-3.5 h-3.5 text-green-400"
                                      fill="none"
                                      stroke="currentColor"
                                      viewBox="0 0 24 24"
                                    >
                                      <path
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        strokeWidth={2}
                                        d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
                                      />
                                    </svg>
                                    <span className="text-xs text-gray-400">
                                      {isOutbound
                                        ? "Call placed"
                                        : "Call received"}
                                      {(msg as any).handledBy
                                        ? ` · Ext ${(msg as any).handledBy}${(msg as any).handledByName ? ` (${(msg as any).handledByName})` : ""}`
                                        : ""}
                                      {(msg as any).callDuration
                                        ? ` · ${Math.floor(((msg as any).callDuration as number) / 60)}:${String(((msg as any).callDuration as number) % 60).padStart(2, "0")}`
                                        : ""}
                                    </span>
                                  </div>
                                  <div className="flex-1 h-px bg-gray-200" />
                                </div>
                              )}
                              {msg.type === "AnsweredCall" &&
                                msg.attachments
                                  ?.filter((a: MessageAttachment) =>
                                    a.contentType?.startsWith("audio/"),
                                  )
                                  .map(
                                    (
                                      a: MessageAttachment,
                                      ai: number,
                                      arr: MessageAttachment[],
                                    ) => (
                                      <div key={ai} className="pb-1">
                                        <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1">
                                          Call recording
                                          {arr.length > 1
                                            ? ` ${ai + 1} of ${arr.length}`
                                            : ""}
                                        </p>
                                        <audio
                                          controls
                                          src={a.azureUrl || a.uri}
                                          className="w-full min-w-[280px]"
                                        />
                                      </div>
                                    ),
                                  )}
                              {msg.subject && (
                                <p
                                  className={`break-words whitespace-pre-wrap text-sm sm:text-base ${msg.attachments?.length ? "mb-2" : ""}`}
                                >
                                  {isMatchingMessage && activeSearchText
                                    ? (() => {
                                        const text = msg.subject;
                                        const normalize = (s: string) =>
                                          s
                                            .toLowerCase()
                                            .normalize("NFD")
                                            .replace(/[\u0300-\u036f]/g, "");
                                        const normalize2 = (s: string) =>
                                          s
                                            .toLowerCase()
                                            .normalize("NFD")
                                            .replace(/[\u0300-\u036f]/g, "");
                                        const needle = normalize2(
                                          activeSearchText.trim(),
                                        );
                                        const parts: {
                                          text: string;
                                          highlight: boolean;
                                        }[] = [];
                                        let remaining = text;
                                        let remainingNorm = normalize2(text);

                                        while (remaining.length > 0) {
                                          const idx =
                                            remainingNorm.indexOf(needle);
                                          if (idx === -1) {
                                            parts.push({
                                              text: remaining,
                                              highlight: false,
                                            });
                                            break;
                                          }
                                          if (idx > 0) {
                                            parts.push({
                                              text: remaining.slice(0, idx),
                                              highlight: false,
                                            });
                                          }
                                          parts.push({
                                            text: remaining.slice(
                                              idx,
                                              idx + needle.length,
                                            ),
                                            highlight: true,
                                          });
                                          remaining = remaining.slice(
                                            idx + needle.length,
                                          );
                                          remainingNorm = remainingNorm.slice(
                                            idx + needle.length,
                                          );
                                        }
                                        return (
                                          <>
                                            {parts.map((part, pi) =>
                                              part.highlight ? (
                                                <mark
                                                  key={pi}
                                                  className={`${isOutbound ? "bg-yellow-200 text-gray-900" : "bg-yellow-200"} px-0.5 rounded`}
                                                >
                                                  {part.text}
                                                </mark>
                                              ) : (
                                                <span key={pi}>
                                                  {part.text}
                                                </span>
                                              ),
                                            )}
                                          </>
                                        );
                                      })()
                                    : renderTextWithLinks(
                                        msg.subject,
                                        isOutbound,
                                      )}
                                </p>
                              )}

                              {/* RC puts the real words of an inline reply in a
                                  text/plain part with no uri — the sync may not
                                  store it at all, so key off the placeholder
                                  subject and let the server resolve the part. */}
                              {msg.id &&
                                /^Replied to a message/i.test(
                                  msg.subject || "",
                                ) && (
                                  <InlineTextAttachment
                                    messageId={msg.id}
                                    isOutbound={isOutbound}
                                    cachedText={(msg as any).replyText}
                                  />
                                )}

                              {/* Attachments (continuing from previous section - keeping attachment rendering logic the same) */}
                              {msg.attachments?.length &&
                              msg.type !== "Voicemail" &&
                              msg.type !== "AnsweredCall" ? (
                                <div className="space-y-2 mt-2">
                                  {msg.attachments.map(
                                    (att: MessageAttachment, i: number) => {
                                      const url = att.azureUrl || att.uri;
                                      if (!url) return null;

                                      if (
                                        att.contentType?.startsWith("image/")
                                      ) {
                                        const allImages = conversation.flatMap(
                                          (m) =>
                                            (m.attachments || [])
                                              .filter(
                                                (a: MessageAttachment) =>
                                                  a.contentType?.startsWith(
                                                    "image/",
                                                  ) &&
                                                  (a.azureUrl || a.uri),
                                              )
                                              .map((a: MessageAttachment) => ({
                                                url: a.azureUrl || a.uri || "",
                                                filename: a.filename || "image",
                                              })),
                                        );

                                        return (
                                          <div
                                            key={i}
                                            className="relative group"
                                          >
                                            {/* eslint-disable-next-line @next/next/no-img-element */}
                                            <img
                                              src={url}
                                              alt={att.filename || "Image"}
                                              className="max-w-full h-auto rounded-lg cursor-pointer hover:opacity-90 transition-opacity"
                                              style={{ maxHeight: "250px" }}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                openLightbox(
                                                  url,
                                                  att.filename || "image",
                                                  allImages,
                                                );
                                              }}
                                              title="Click to view full size"
                                            />
                                            <button
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                downloadFile(
                                                  url,
                                                  att.filename || "image.png",
                                                );
                                              }}
                                              className="absolute top-2 right-2 bg-black/50 hover:bg-black/70 text-white p-2 rounded-full opacity-0 group-hover:opacity-100 transition-opacity"
                                              title="Download image"
                                            >
                                              <svg
                                                className="w-4 h-4"
                                                fill="none"
                                                stroke="currentColor"
                                                viewBox="0 0 24 24"
                                              >
                                                <path
                                                  strokeLinecap="round"
                                                  strokeLinejoin="round"
                                                  strokeWidth={2}
                                                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                                                />
                                              </svg>
                                            </button>
                                          </div>
                                        );
                                      }

                                      if (
                                        att.contentType?.startsWith("audio/")
                                      ) {
                                        return (
                                          <div
                                            key={i}
                                            className={`flex items-center justify-between gap-2 p-2 rounded ${
                                              isOutbound || isSelected
                                                ? "bg-blue-700 hover:bg-blue-800"
                                                : "bg-gray-100 hover:bg-gray-200"
                                            }`}
                                          >
                                            <a
                                              href={url}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="flex items-center gap-2 flex-1"
                                            >
                                              <svg
                                                className="w-5 h-5 flex-shrink-0"
                                                fill="currentColor"
                                                viewBox="0 0 20 20"
                                              >
                                                <path d="M18 3a1 1 0 00-1.196-.98l-10 2A1 1 0 006 5v9.114A4.369 4.369 0 005 14c-1.657 0-3 .895-3 2s1.343 2 3 2 3-.895 3-2V7.82l8-1.6v5.894A4.37 4.37 0 0015 12c-1.657 0-3 .895-3 2s1.343 2 3 2 3-.895 3-2V3z" />
                                              </svg>
                                              <span className="text-sm truncate">
                                                {att.filename || "Audio"}
                                              </span>
                                            </a>
                                            <button
                                              onClick={() =>
                                                downloadFile(
                                                  url,
                                                  att.filename || "audio.mp3",
                                                )
                                              }
                                              className={`p-1 rounded hover:bg-opacity-80 ${
                                                isOutbound || isSelected
                                                  ? "hover:bg-blue-600"
                                                  : "hover:bg-gray-300"
                                              }`}
                                              title="Download audio"
                                            >
                                              <svg
                                                className="w-4 h-4"
                                                fill="none"
                                                stroke="currentColor"
                                                viewBox="0 0 24 24"
                                              >
                                                <path
                                                  strokeLinecap="round"
                                                  strokeLinejoin="round"
                                                  strokeWidth={2}
                                                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                                                />
                                              </svg>
                                            </button>
                                          </div>
                                        );
                                      }

                                      if (
                                        att.contentType?.startsWith("video/")
                                      ) {
                                        return (
                                          <div
                                            key={i}
                                            className={`flex items-center justify-between gap-2 p-2 rounded ${
                                              isOutbound || isSelected
                                                ? "bg-blue-700 hover:bg-blue-800"
                                                : "bg-gray-100 hover:bg-gray-200"
                                            }`}
                                          >
                                            <a
                                              href={url}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="flex items-center gap-2 flex-1"
                                            >
                                              <svg
                                                className="w-5 h-5 flex-shrink-0"
                                                fill="currentColor"
                                                viewBox="0 0 20 20"
                                              >
                                                <path d="M2 6a2 2 0 012-2h6a2 2 0 012 2v8a2 2 0 01-2 2H4a2 2 0 01-2-2V6zM14.553 7.106A1 1 0 0014 8v4a1 1 0 00.553.894l2 1A1 1 0 0018 13V7a1 1 0 00-1.447-.894l-2 1z" />
                                              </svg>
                                              <span className="text-sm truncate">
                                                {att.filename || "Video"}
                                              </span>
                                            </a>
                                            <button
                                              onClick={() =>
                                                downloadFile(
                                                  url,
                                                  att.filename || "video.mp4",
                                                )
                                              }
                                              className={`p-1 rounded hover:bg-opacity-80 ${
                                                isOutbound || isSelected
                                                  ? "hover:bg-blue-600"
                                                  : "hover:bg-gray-300"
                                              }`}
                                              title="Download video"
                                            >
                                              <svg
                                                className="w-4 h-4"
                                                fill="none"
                                                stroke="currentColor"
                                                viewBox="0 0 24 24"
                                              >
                                                <path
                                                  strokeLinecap="round"
                                                  strokeLinejoin="round"
                                                  strokeWidth={2}
                                                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                                                />
                                              </svg>
                                            </button>
                                          </div>
                                        );
                                      }

                                      if (
                                        /vcard/i.test(att.contentType || "") ||
                                        /\.vcf$|\.vcard$/i.test(
                                          att.filename || "",
                                        )
                                      ) {
                                        return (
                                          <VCardAttachment
                                            key={i}
                                            url={url}
                                            filename={att.filename}
                                            isOutbound={isOutbound}
                                          />
                                        );
                                      }

                                      if (
                                        att.contentType === "application/pdf"
                                      ) {
                                        return (
                                          <div
                                            key={i}
                                            className={`flex items-center justify-between gap-2 p-2 rounded ${
                                              isOutbound || isSelected
                                                ? "bg-blue-700 hover:bg-blue-800"
                                                : "bg-gray-100 hover:bg-gray-200"
                                            }`}
                                          >
                                            <a
                                              href={url}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="flex items-center gap-2 flex-1"
                                            >
                                              <svg
                                                className="w-5 h-5 flex-shrink-0"
                                                fill="currentColor"
                                                viewBox="0 0 20 20"
                                              >
                                                <path
                                                  fillRule="evenodd"
                                                  d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h6a1 1 0 100-2H7z"
                                                  clipRule="evenodd"
                                                />
                                              </svg>
                                              <span className="text-sm truncate">
                                                {att.filename || "PDF Document"}
                                              </span>
                                            </a>
                                            <button
                                              onClick={() =>
                                                downloadFile(
                                                  url,
                                                  att.filename ||
                                                    "document.pdf",
                                                )
                                              }
                                              className={`p-1 rounded hover:bg-opacity-80 ${
                                                isOutbound || isSelected
                                                  ? "hover:bg-blue-600"
                                                  : "hover:bg-gray-300"
                                              }`}
                                              title="Download PDF"
                                            >
                                              <svg
                                                className="w-4 h-4"
                                                fill="none"
                                                stroke="currentColor"
                                                viewBox="0 0 24 24"
                                              >
                                                <path
                                                  strokeLinecap="round"
                                                  strokeLinejoin="round"
                                                  strokeWidth={2}
                                                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                                                />
                                              </svg>
                                            </button>
                                          </div>
                                        );
                                      }

                                      // Anything we don't render specially —
                                      // vCards, zips, docs — still gets a chip
                                      // instead of an empty bubble.
                                      return (
                                        <div
                                          key={i}
                                          className={`flex items-center justify-between gap-2 p-2 rounded ${
                                            isOutbound || isSelected
                                              ? "bg-blue-700 hover:bg-blue-800"
                                              : "bg-gray-100 hover:bg-gray-200"
                                          }`}
                                        >
                                          <a
                                            href={url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="flex items-center gap-2 flex-1 min-w-0"
                                          >
                                            <svg
                                              className="w-5 h-5 flex-shrink-0"
                                              fill="currentColor"
                                              viewBox="0 0 20 20"
                                            >
                                              <path
                                                fillRule="evenodd"
                                                d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z"
                                                clipRule="evenodd"
                                              />
                                            </svg>
                                            <span className="text-sm truncate">
                                              {att.filename || "Attachment"}
                                            </span>
                                          </a>
                                          <button
                                            onClick={() =>
                                              downloadFile(
                                                url,
                                                att.filename || "file",
                                              )
                                            }
                                            className={`p-1 rounded hover:bg-opacity-80 flex-shrink-0 ${
                                              isOutbound || isSelected
                                                ? "hover:bg-blue-600"
                                                : "hover:bg-gray-300"
                                            }`}
                                            title="Download"
                                          >
                                            <svg
                                              className="w-4 h-4"
                                              fill="none"
                                              stroke="currentColor"
                                              viewBox="0 0 24 24"
                                            >
                                              <path
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                                strokeWidth={2}
                                                d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                                              />
                                            </svg>
                                          </button>
                                        </div>
                                      );
                                    },
                                  )}
                                </div>
                              ) : null}

                              <div className="flex items-center gap-2 mt-2">
                                <span
                                  className={`text-xs ${
                                    isOutbound || isSelected
                                      ? "text-blue-100"
                                      : "text-gray-500"
                                  } opacity-70`}
                                >
                                  {new Date(
                                    msg.creationTime,
                                  ).toLocaleTimeString([], {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })}
                                </span>
                                {isOutbound && (
                                  <svg
                                    className="w-4 h-4 text-blue-200"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M5 13l4 4L19 7"
                                    />
                                  </svg>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  <div ref={messagesEndRef} />
                </div>

                {/* Input */}
                {!selectMode && (
                  <div className="bg-white border-t border-gray-200 p-2 sm:p-4 safe-area-bottom">
                    {/* Spanish mode indicator */}
                    {conversationLanguage === "es" && (
                      <div className="mb-2 flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                        <span className="text-sm">🌐</span>
                        <p className="text-xs text-orange-700 font-medium">
                          Spanish mode — messages will be translated before
                          sending
                        </p>
                      </div>
                    )}

                    {selectedFiles.length > 0 && (
                      <div className="mb-2 sm:mb-3 flex flex-wrap gap-2">
                        {selectedFiles.map((file, i) => {
                          const sizeMB = (file.size / 1024 / 1024).toFixed(2);
                          const isLarge = file.size > 1.5 * 1024 * 1024;
                          const isWarning = file.size > 1.2 * 1024 * 1024;

                          return (
                            <div
                              key={i}
                              className={`flex items-center gap-2 px-2 sm:px-3 py-1 sm:py-2 rounded-lg text-sm ${
                                isLarge
                                  ? "bg-red-100 border border-red-300"
                                  : isWarning
                                    ? "bg-yellow-100 border border-yellow-300"
                                    : "bg-gray-100"
                              }`}
                            >
                              <div className="flex flex-col">
                                <span className="text-xs sm:text-sm font-medium truncate max-w-[100px] sm:max-w-none">
                                  {file.name}
                                </span>
                                <span
                                  className={`text-xs ${
                                    isLarge
                                      ? "text-red-600 font-semibold"
                                      : isWarning
                                        ? "text-yellow-700"
                                        : "text-gray-500"
                                  }`}
                                >
                                  {sizeMB}MB {isLarge && "⚠️"}
                                </span>
                              </div>
                              <button
                                onClick={() =>
                                  setSelectedFiles((prev) =>
                                    prev.filter((_, j) => j !== i),
                                  )
                                }
                                className="text-red-600 hover:text-red-800 p-1"
                              >
                                <svg
                                  className="w-4 h-4"
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2}
                                    d="M6 18L18 6M6 6l12 12"
                                  />
                                </svg>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Scheduled Messages Banner */}
                    {scheduledMessages.length > 0 && (
                      <div className="flex items-center bg-purple-600 rounded-t-lg overflow-hidden">
                        <button
                          onClick={() => setShowScheduledPanel((v) => !v)}
                          className="flex items-center gap-2 flex-1 px-4 py-2.5 hover:bg-purple-700 transition-colors"
                        >
                          <svg
                            className="w-4 h-4 text-white"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                            />
                          </svg>
                          <span className="text-sm font-semibold text-white">
                            {scheduledMessages.length} Scheduled Message
                            {scheduledMessages.length > 1 ? "s" : ""}
                          </span>
                          <svg
                            className={`w-4 h-4 text-white transition-transform ml-auto ${showScheduledPanel ? "rotate-180" : ""}`}
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M19 9l-7 7-7-7"
                            />
                          </svg>
                        </button>
                        <button
                          onClick={async () => {
                            if (
                              !confirm(
                                `Cancel all ${scheduledMessages.length} scheduled message${scheduledMessages.length > 1 ? "s" : ""} for this conversation?`,
                              )
                            )
                              return;
                            try {
                              await Promise.all(
                                scheduledMessages.map((sm) =>
                                  fetch("/api/messages/schedule", {
                                    method: "DELETE",
                                    headers: {
                                      "Content-Type": "application/json",
                                    },
                                    body: JSON.stringify({ id: sm._id }),
                                  }),
                                ),
                              );
                              setScheduledMessages([]);
                              setShowScheduledPanel(false);
                            } catch {
                              alert("Failed to cancel scheduled messages");
                            }
                          }}
                          className="flex items-center gap-1.5 px-3 py-2.5 text-purple-200 hover:text-white hover:bg-purple-700 transition-colors text-xs font-medium whitespace-nowrap border-l border-purple-500"
                          title="Cancel all scheduled messages"
                        >
                          <svg
                            className="w-3.5 h-3.5"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M6 18L18 6M6 6l12 12"
                            />
                          </svg>
                          Cancel All
                        </button>
                      </div>
                    )}

                    {/* Scheduled Messages Panel */}
                    {showScheduledPanel && scheduledMessages.length > 0 && (
                      <div className="bg-white border border-purple-200 rounded-b-lg max-h-72 overflow-y-auto shadow-lg">
                        {scheduledMessages.map((sm) => (
                          <div
                            key={sm._id}
                            className="p-4 border-b border-gray-100 last:border-0 hover:bg-purple-50 transition-colors"
                          >
                            {/* Message bubble preview */}
                            <div className="flex items-start gap-3">
                              <div className="flex-shrink-0 mt-0.5">
                                <div className="w-8 h-8 bg-purple-100 rounded-full flex items-center justify-center">
                                  <svg
                                    className="w-4 h-4 text-purple-600"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                                    />
                                  </svg>
                                </div>
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-sm text-gray-800 break-words leading-relaxed whitespace-pre-wrap">
                                  {sm.message}
                                </p>
                                {sm.status === "failed" && (
                                  <p className="text-xs text-red-600 font-bold mt-1">
                                    ⚠️ Failed to send —{" "}
                                    {(sm as any).lastError || "unknown error"}
                                  </p>
                                )}
                                <p className="text-xs text-purple-600 font-medium mt-1">
                                  📅{" "}
                                  {new Date(sm.scheduledAt).toLocaleString([], {
                                    month: "short",
                                    day: "numeric",
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })}
                                </p>
                              </div>
                            </div>

                            {/* Action buttons - clearly visible */}
                            <div className="flex gap-2 mt-3">
                              <button
                                onClick={() => {
                                  setEditingScheduled(sm);
                                  setEditingScheduledMessage(sm.message);
                                  const dt = new Date(sm.scheduledAt);
                                  const local = new Date(
                                    dt.getTime() -
                                      dt.getTimezoneOffset() * 60000,
                                  )
                                    .toISOString()
                                    .slice(0, 16);
                                  setEditScheduledDateTime(local);
                                }}
                                className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold rounded-lg transition-colors"
                              >
                                <svg
                                  className="w-3.5 h-3.5"
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2}
                                    d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                                  />
                                </svg>
                                Edit
                              </button>
                              <button
                                onClick={() => cancelScheduledMessage(sm._id)}
                                className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 bg-red-50 hover:bg-red-100 border border-red-200 text-red-600 text-xs font-semibold rounded-lg transition-colors"
                              >
                                <svg
                                  className="w-3.5 h-3.5"
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2}
                                    d="M6 18L18 6M6 6l12 12"
                                  />
                                </svg>
                                Cancel
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Edit Scheduled Message Modal */}
                    {editingScheduled && (
                      <div className="fixed inset-0 backdrop-blur-sm bg-black/40 flex items-center justify-center p-4 z-50">
                        <div className="bg-white rounded-2xl max-w-sm w-full shadow-2xl overflow-hidden">
                          {/* Modal Header */}
                          <div className="bg-purple-600 px-6 py-4">
                            <h3 className="text-lg font-bold text-white">
                              Edit Scheduled Message
                            </h3>
                            <p className="text-purple-200 text-xs mt-0.5">
                              To:{" "}
                              {editingScheduled.phoneNumbers
                                .map((p) => formatPhoneNumber(p))
                                .join(", ")}
                            </p>
                          </div>

                          <div className="p-6 space-y-4">
                            {/* Edit message text */}
                            <div>
                              <label className="block text-sm font-semibold text-gray-700 mb-2">
                                Message
                              </label>
                              <textarea
                                value={editingScheduledMessage}
                                onChange={(e) =>
                                  setEditingScheduledMessage(e.target.value)
                                }
                                rows={3}
                                className="w-full px-4 py-3 border border-gray-300 rounded-xl focus:ring-2 focus:ring-purple-500 focus:border-purple-500 text-sm resize-none"
                                placeholder="Message text..."
                              />
                            </div>

                            {/* Edit scheduled time */}
                            <div>
                              <label className="block text-sm font-semibold text-gray-700 mb-2">
                                Send at
                              </label>
                              <input
                                type="datetime-local"
                                value={editScheduledDateTime}
                                min={new Date(Date.now() + 60000)
                                  .toISOString()
                                  .slice(0, 16)}
                                max="9999-12-31T23:59"
                                onChange={(e) =>
                                  setEditScheduledDateTime(e.target.value)
                                }
                                className="w-full px-4 py-3 border border-gray-300 rounded-xl focus:ring-2 focus:ring-purple-500 focus:border-purple-500 text-sm"
                              />
                              {editScheduledDateTime && (
                                <p className="text-xs text-purple-600 mt-1.5 flex items-center gap-1">
                                  <svg
                                    className="w-3 h-3"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                                    />
                                  </svg>
                                  Will send:{" "}
                                  {new Date(
                                    editScheduledDateTime,
                                  ).toLocaleString()}
                                </p>
                              )}
                            </div>

                            {/* Buttons */}
                            <div className="flex gap-3 pt-1">
                              <button
                                onClick={() => {
                                  setEditingScheduled(null);
                                  setEditScheduledDateTime("");
                                  setEditingScheduledMessage("");
                                }}
                                className="flex-1 py-3 border-2 border-gray-200 rounded-xl text-gray-700 hover:bg-gray-50 font-semibold text-sm transition-colors"
                              >
                                Cancel
                              </button>
                              <button
                                onClick={saveScheduledEdit}
                                disabled={
                                  !editScheduledDateTime ||
                                  !editingScheduledMessage.trim() ||
                                  savingScheduledEdit
                                }
                                className="flex-1 bg-purple-600 text-white py-3 rounded-xl hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
                              >
                                {savingScheduledEdit ? (
                                  <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                                ) : (
                                  <>
                                    <svg
                                      className="w-4 h-4"
                                      fill="none"
                                      stroke="currentColor"
                                      viewBox="0 0 24 24"
                                    >
                                      <path
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        strokeWidth={2}
                                        d="M5 13l4 4L19 7"
                                      />
                                    </svg>
                                    Save Changes
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="relative flex gap-2 sm:gap-3 items-end">
                      <div
                        className="relative flex-shrink-0"
                        ref={emojiPickerRef}
                      >
                        {showEmojiPicker && (
                          <EmojiPicker
                            onPick={insertEmoji}
                            onClose={() => setShowEmojiPicker(false)}
                          />
                        )}
                        <button
                          onClick={() => setShowEmojiPicker((v) => !v)}
                          className={`p-2 sm:px-3 sm:py-3 rounded-xl transition-colors ${
                            showEmojiPicker
                              ? "text-amber-500 bg-amber-50"
                              : "text-gray-600 hover:text-amber-500 hover:bg-amber-50"
                          }`}
                          title="Insert emoji"
                        >
                          <svg
                            className="w-6 h-6"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M14.828 14.828a4 4 0 01-5.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                            />
                          </svg>
                        </button>
                      </div>
                      <button
                        onClick={() => fileInputRef.current?.click()}
                        className="p-2 sm:px-3 sm:py-3 text-gray-600 hover:text-blue-600 hover:bg-blue-50 rounded-xl flex-shrink-0"
                      >
                        <svg
                          className="w-6 h-6"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"
                          />
                        </svg>
                      </button>
                      <button
                        onClick={async () => {
                          if (!messageInput.trim()) return;
                          if (conversationLanguage === "es") {
                            // Use pre-translation if available, otherwise fetch
                            if (
                              pendingTranslation &&
                              pendingTranslationInput === messageInput.trim()
                            ) {
                              setScheduleTranslatedText(pendingTranslation);
                            } else {
                              setTranslatingForSchedule(true);
                              try {
                                const translated =
                                  await translatePreservingLinks(
                                    messageInput.trim(),
                                  );
                                setScheduleTranslatedText(
                                  translated || messageInput.trim(),
                                );
                              } catch {
                                setScheduleTranslatedText(messageInput.trim());
                              } finally {
                                setTranslatingForSchedule(false);
                              }
                            }
                          } else {
                            setScheduleTranslatedText("");
                          }
                          setShowScheduleModal(true);
                        }}
                        disabled={
                          !messageInput.trim() || translatingForSchedule
                        }
                        className="p-2 sm:px-3 sm:py-3 text-gray-600 hover:text-purple-600 hover:bg-purple-50 rounded-xl flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                        title="Schedule message"
                      >
                        {translatingForSchedule ? (
                          <div className="w-5 h-5 border-2 border-purple-400 border-t-transparent rounded-full animate-spin" />
                        ) : (
                          <svg
                            className="w-6 h-6"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                            />
                          </svg>
                        )}
                      </button>
                      <input
                        type="file"
                        ref={fileInputRef}
                        onChange={(e) => {
                          const files = Array.from(e.target.files || []);
                          const MAX_FILE_SIZE = 1.5 * 1024 * 1024;
                          const validFiles: File[] = [];

                          files.forEach((f) => {
                            const isValidType =
                              f.type.startsWith("image/") ||
                              f.type.startsWith("audio/") ||
                              f.type.startsWith("video/");

                            if (!isValidType) {
                              alert(
                                `❌ ${f.name}\n\nFile type not supported.\n\nMMS supports: Images, Audio, and Video files only.`,
                              );
                              return;
                            }

                            if (f.size > MAX_FILE_SIZE) {
                              const sizeMB = (f.size / 1024 / 1024).toFixed(2);
                              alert(
                                `❌ ${f.name} is too large!\n\nFile size: ${sizeMB}MB\nMMS limit: 1.5MB\n\nPlease compress the file or choose a smaller one.`,
                              );
                              return;
                            }

                            validFiles.push(f);
                          });

                          setSelectedFiles((prev) => [...prev, ...validFiles]);
                        }}
                        accept="image/*,audio/*,video/*"
                        multiple
                        className="hidden"
                      />

                      <textarea
                        ref={messageInputRef}
                        value={messageInput}
                        onChange={(e) => {
                          const val = e.target.value;
                          setMessageInput(val);
                          if (selectedConversationId) {
                            if (val.trim()) {
                              localStorage.setItem(
                                `draft_${selectedConversationId}`,
                                val,
                              );
                            } else {
                              localStorage.removeItem(
                                `draft_${selectedConversationId}`,
                              );
                            }
                          }
                          // Pre-translate while typing if Spanish mode is on
                          if (conversationLanguage === "es" && val.trim()) {
                            if (translateDebounceRef.current)
                              clearTimeout(translateDebounceRef.current);
                            translateDebounceRef.current = setTimeout(
                              async () => {
                                try {
                                  const translated =
                                    await translatePreservingLinks(val.trim());
                                  if (translated) {
                                    setPendingTranslation(translated);
                                    setPendingTranslationInput(val.trim());
                                  }
                                } catch {
                                  /* silent — will fall back to on-send */
                                }
                              },
                              1200,
                            );
                          } else {
                            setPendingTranslation("");
                            setPendingTranslationInput("");
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            handleSendWithTranslation();
                          }
                        }}
                        rows={1}
                        onPaste={(e) => {
                          const items = e.clipboardData?.items;
                          if (!items) return;

                          const imageFiles: File[] = [];
                          for (let i = 0; i < items.length; i++) {
                            const item = items[i];
                            if (item.type.startsWith("image/")) {
                              const file = item.getAsFile();
                              if (file) {
                                if (file.size > 1.5 * 1024 * 1024) {
                                  alert(
                                    `Image is too large (${(
                                      file.size /
                                      1024 /
                                      1024
                                    ).toFixed(2)}MB). Max size is 1.5MB.`,
                                  );
                                  continue;
                                }
                                const newFile = new File(
                                  [file],
                                  `pasted-image-${Date.now()}.${
                                    file.type.split("/")[1]
                                  }`,
                                  {
                                    type: file.type,
                                  },
                                );
                                imageFiles.push(newFile);
                              }
                            }
                          }

                          if (imageFiles.length > 0) {
                            e.preventDefault();
                            setSelectedFiles((prev) => [
                              ...prev,
                              ...imageFiles,
                            ]);
                          }
                        }}
                        placeholder="Type a message..."
                        className="flex-1 px-3 sm:px-4 py-2 sm:py-3 border border-gray-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm sm:text-base resize-none max-h-40 overflow-y-auto"
                        disabled={false}
                      />
                      {messageInput.length > 0 &&
                        (() => {
                          const info = smsInfo(messageInput);
                          return (
                            <div
                              className="absolute bottom-1 right-28 sm:right-32 flex items-center gap-1.5 text-[10px] pointer-events-none"
                              title={`${info.encoding} encoding · ${info.segments} SMS segment${info.segments === 1 ? "" : "s"}`}
                            >
                              {info.encoding === "UCS-2" && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-semibold">
                                  UCS-2
                                </span>
                              )}
                              <span
                                className={
                                  info.segments > 1
                                    ? "text-amber-600 font-semibold"
                                    : "text-gray-400"
                                }
                              >
                                {info.remaining} · {info.segments} SMS
                              </span>
                            </div>
                          );
                        })()}

                      <button
                        onClick={handleSendWithTranslation}
                        className={`p-2 sm:px-6 sm:py-3 rounded-xl font-medium transition-all flex items-center justify-center flex-shrink-0 ${
                          (messageInput.trim() || selectedFiles.length > 0) &&
                          !sending &&
                          !translating
                            ? conversationLanguage === "es"
                              ? "bg-orange-500 text-white hover:bg-orange-600 shadow-md"
                              : "bg-blue-600 text-white hover:bg-blue-700 shadow-md"
                            : "bg-gray-300 text-gray-500 cursor-not-allowed"
                        }`}
                        disabled={
                          (!messageInput.trim() &&
                            selectedFiles.length === 0) ||
                          sending ||
                          translating
                        }
                      >
                        {sending || translating ? (
                          <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        ) : (
                          <>
                            <svg
                              className="w-5 h-5 sm:hidden"
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"
                              />
                            </svg>
                            <span className="hidden sm:inline">
                              {conversationLanguage === "es"
                                ? "🌐 Send"
                                : "Send"}
                            </span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {showScheduleModal && (
          <div className="fixed inset-0 backdrop-blur-sm bg-black/30 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-lg max-w-md w-full p-6 shadow-2xl border border-gray-200">
              <h3 className="text-xl font-bold text-gray-900 mb-1">
                Schedule Message
              </h3>
              <p className="text-sm text-gray-500 mb-4">
                To:{" "}
                {selectedParticipants
                  .map((p) => formatPhoneNumber(p))
                  .join(", ")}
              </p>

              {conversationLanguage === "es" && scheduleTranslatedText ? (
                <div className="space-y-2 mb-4">
                  <div className="bg-gray-50 rounded-lg p-3 border border-gray-200 max-h-28 overflow-y-auto">
                    <p className="text-xs font-semibold text-gray-400 mb-1">
                      Your message (English)
                    </p>
                    <p className="text-sm text-gray-500 break-words whitespace-pre-wrap">
                      {messageInput}
                    </p>
                  </div>
                  <div className="bg-orange-50 rounded-lg p-3 border border-orange-200 max-h-28 overflow-y-auto">
                    <p className="text-xs font-semibold text-orange-500 mb-1">
                      🌐 Will be sent in Spanish
                    </p>
                    <textarea
                      value={scheduleTranslatedText}
                      onChange={(e) =>
                        setScheduleTranslatedText(e.target.value)
                      }
                      rows={3}
                      className="w-full text-sm text-gray-700 bg-transparent outline-none resize-none"
                    />
                  </div>
                </div>
              ) : (
                <div className="bg-gray-50 rounded-lg p-3 mb-4 border border-gray-200 max-h-32 overflow-y-auto">
                  <p className="text-sm font-medium text-gray-700 mb-1">
                    Message preview:
                  </p>
                  <p className="text-sm text-gray-600 break-words whitespace-pre-wrap">
                    {messageInput + getFooter(messageInput)}
                  </p>
                </div>
              )}

              {/* Recurring toggle */}
              <div className="mb-4">
                <button
                  onClick={() => setIsRecurring((v) => !v)}
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${
                    isRecurring
                      ? "bg-purple-50 border-purple-300 text-purple-700"
                      : "bg-gray-50 border-gray-200 text-gray-600 hover:border-purple-200"
                  }`}
                >
                  <div
                    className={`w-4 h-4 rounded border-2 flex items-center justify-center ${isRecurring ? "bg-purple-600 border-purple-600" : "border-gray-400"}`}
                  >
                    {isRecurring && (
                      <svg
                        className="w-3 h-3 text-white"
                        fill="currentColor"
                        viewBox="0 0 20 20"
                      >
                        <path
                          fillRule="evenodd"
                          d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                          clipRule="evenodd"
                        />
                      </svg>
                    )}
                  </div>
                  🔁 Recurring monthly reminder
                </button>
              </div>

              {!isRecurring ? (
                <div className="mb-6">
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    Send at
                  </label>
                  <input
                    type="datetime-local"
                    value={scheduledDateTime}
                    min={new Date(Date.now() + 60000)
                      .toISOString()
                      .slice(0, 16)}
                    max="9999-12-31T23:59"
                    onChange={(e) => setScheduledDateTime(e.target.value)}
                    className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                  />
                  {scheduledDateTime && (
                    <p className="text-xs text-purple-600 mt-2">
                      📅 Will send:{" "}
                      {new Date(scheduledDateTime).toLocaleString()}
                    </p>
                  )}
                </div>
              ) : (
                <div className="mb-6 space-y-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      First send date
                    </label>
                    <input
                      type="datetime-local"
                      value={scheduledDateTime}
                      min={new Date(Date.now() + 60000)
                        .toISOString()
                        .slice(0, 16)}
                      max="9999-12-31T23:59"
                      onChange={(e) => setScheduledDateTime(e.target.value)}
                      className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Policy expiration date
                    </label>
                    <input
                      type="date"
                      value={recurringExpirationDate}
                      min={new Date().toISOString().slice(0, 10)}
                      onChange={(e) =>
                        setRecurringExpirationDate(e.target.value)
                      }
                      className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                    />
                  </div>
                  {scheduledDateTime &&
                    recurringExpirationDate &&
                    (() => {
                      const dates = getMonthlyDates(
                        scheduledDateTime,
                        recurringExpirationDate,
                      );
                      return (
                        <div className="bg-purple-50 border border-purple-200 rounded-lg p-3">
                          <p className="text-xs font-semibold text-purple-700 mb-1">
                            📅 {dates.length} reminders will be scheduled:
                          </p>
                          <div className="space-y-0.5 max-h-24 overflow-y-auto">
                            {dates.map((d, i) => (
                              <p key={i} className="text-xs text-purple-600">
                                •{" "}
                                {new Date(d).toLocaleDateString("en-US", {
                                  month: "short",
                                  day: "numeric",
                                  year: "numeric",
                                  hour: "2-digit",
                                  minute: "2-digit",
                                })}
                              </p>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                </div>
              )}

              <div className="flex gap-3">
                <button
                  onClick={() => {
                    setShowScheduleModal(false);
                    setScheduledDateTime("");
                    setScheduleTranslatedText("");
                    setIsRecurring(false);
                    setRecurringExpirationDate("");
                  }}
                  className="flex-1 py-3 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 font-medium"
                >
                  Cancel
                </button>
                <button
                  onClick={scheduleMessage}
                  disabled={
                    !scheduledDateTime ||
                    scheduling ||
                    (isRecurring && !recurringExpirationDate)
                  }
                  className="flex-1 bg-purple-600 text-white py-3 rounded-lg hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed font-medium flex items-center justify-center gap-2"
                >
                  {scheduling ? (
                    <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <>
                      <svg
                        className="w-5 h-5"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                        />
                      </svg>
                      {isRecurring ? "Schedule All" : "Schedule"}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Translation Preview Modal */}
        {showTranslatePreview && (
          <div className="fixed inset-0 backdrop-blur-sm bg-black/40 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden">
              <div className="bg-orange-500 px-6 py-4">
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  🌐 Translation Preview
                </h3>
                <p className="text-orange-100 text-xs mt-0.5">
                  Review before sending
                </p>
              </div>
              <div className="p-6 space-y-4">
                <div>
                  <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                    Your message (English)
                  </label>
                  <div className="mt-1.5 p-3 bg-gray-50 rounded-xl border border-gray-200 text-sm text-gray-700 whitespace-pre-wrap">
                    {messageInput}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="flex-1 h-px bg-orange-200" />
                  <span className="text-orange-500 text-sm font-semibold">
                    → translated to Spanish
                  </span>
                  <div className="flex-1 h-px bg-orange-200" />
                </div>
                <div>
                  <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                    Will be sent as (Spanish)
                  </label>
                  <textarea
                    value={translatedText}
                    onChange={(e) => setTranslatedText(e.target.value)}
                    rows={4}
                    className="mt-1.5 w-full p-3 bg-orange-50 rounded-xl border border-orange-200 text-sm text-gray-800 resize-none focus:ring-2 focus:ring-orange-400 focus:border-orange-400 outline-none"
                  />
                  <p className="text-xs text-gray-400 mt-1">
                    You can edit the translation above before sending.
                  </p>
                </div>
                <div
                  className="flex gap-3 pt-1"
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      translatedText.trim() &&
                      !sending
                    ) {
                      e.preventDefault();
                      confirmAndSendTranslated();
                    }
                  }}
                >
                  <button
                    onClick={() => {
                      setShowTranslatePreview(false);
                      setTranslatedText("");
                    }}
                    className="flex-1 py-3 border-2 border-gray-200 rounded-xl text-gray-700 hover:bg-gray-50 font-semibold text-sm"
                  >
                    Back to Edit
                  </button>
                  <button
                    onClick={confirmAndSendTranslated}
                    disabled={!translatedText.trim() || sending}
                    autoFocus
                    className="flex-1 bg-orange-500 text-white py-3 rounded-xl hover:bg-orange-600 disabled:opacity-50 font-semibold text-sm flex items-center justify-center gap-2"
                  >
                    {sending ? (
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <>🌐 Send in Spanish</>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Call visibility code modal */}
        {showCallCodeModal && (
          <div className="fixed inset-0 backdrop-blur-sm bg-black/40 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-2xl shadow-xl border border-gray-100 p-6 w-full max-w-sm">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-green-50 flex items-center justify-center flex-shrink-0">
                  <svg
                    className="w-5 h-5 text-green-600"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                    />
                  </svg>
                </div>
                <div>
                  <p className="text-sm font-semibold text-gray-900">
                    Show Call History
                  </p>
                  <p className="text-xs text-gray-500">
                    Enter the access code to reveal calls
                  </p>
                </div>
              </div>
              <input
                type="password"
                inputMode="numeric"
                value={callCode}
                onChange={(e) => {
                  setCallCode(e.target.value);
                  setCallCodeError("");
                }}
                onKeyDown={(e) =>
                  e.key === "Enter" && !verifyingCallCode && verifyCallCode()
                }
                placeholder="Enter code"
                autoFocus
                className="w-full px-3.5 py-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-green-500/20 focus:border-green-500 transition mb-2"
              />
              {callCodeError && (
                <p className="text-xs text-rose-600 mb-2">{callCodeError}</p>
              )}
              <div className="flex gap-2 mt-3">
                <button
                  onClick={() => {
                    setShowCallCodeModal(false);
                    setCallCode("");
                    setCallCodeError("");
                  }}
                  disabled={verifyingCallCode}
                  className="flex-1 text-xs px-4 py-2 rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 transition font-medium"
                >
                  Cancel
                </button>
                <button
                  onClick={verifyCallCode}
                  disabled={!callCode.trim() || verifyingCallCode}
                  className="flex-1 text-xs px-4 py-2 rounded-lg bg-green-600 text-white font-semibold hover:bg-green-700 transition disabled:opacity-50"
                >
                  {verifyingCallCode ? "Verifying…" : "Unlock"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Agent name prompt */}
        {showNamePrompt && (
          <div className="fixed inset-0 backdrop-blur-sm bg-black/40 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm">
              <h3 className="text-lg font-bold text-gray-900 mb-1">
                {agentName ? "Switch agent" : "Who are you?"}
              </h3>
              <p className="text-sm text-gray-500 mb-4">
                {agentName
                  ? "Taking over this station? Pick your name. Claims already made stay with whoever made them."
                  : "Pick your name. It's shown to other agents so nobody doubles up on the same chat."}
              </p>
              {/* Name picker — Admin sees × to remove and "+ Add agent" at the bottom */}
              <div className="relative mb-4">
                <button
                  type="button"
                  onClick={() => setPickerOpen((o) => !o)}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                >
                  <span
                    className={
                      nameInput ? "text-gray-900 font-medium" : "text-gray-400"
                    }
                  >
                    {nameInput || "Select your name…"}
                  </span>
                  <svg
                    className={`w-4 h-4 text-gray-400 transition-transform ${pickerOpen ? "rotate-180" : ""}`}
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M19 9l-7 7-7-7"
                    />
                  </svg>
                </button>

                {pickerOpen && (
                  <div className="absolute z-10 mt-1 w-full bg-white border border-gray-200 rounded-xl shadow-lg overflow-hidden">
                    <div className="max-h-64 overflow-y-auto py-1">
                      {agentList.map((a) =>
                        removeAgent === a ? (
                          <div
                            key={a}
                            className="px-3 py-2 bg-rose-50 space-y-1.5"
                          >
                            <p className="text-xs text-rose-700">
                              Remove <strong>{a}</strong>? Their open chats move
                              to Zayn.
                            </p>
                            <div className="flex gap-1.5">
                              <input
                                type="password"
                                autoFocus
                                autoComplete="off"
                                data-lpignore="true"
                                data-1p-ignore
                                value={removeCode}
                                onChange={(e) => {
                                  setRemoveCode(e.target.value);
                                  setRemoveError("");
                                }}
                                onKeyDown={(e) =>
                                  e.key === "Enter" && removeAgentNow()
                                }
                                placeholder="Admin code"
                                className="flex-1 min-w-0 px-2.5 py-1.5 text-sm bg-white border border-rose-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-500/20"
                              />
                              <button
                                type="button"
                                onClick={removeAgentNow}
                                disabled={!removeCode.trim()}
                                className="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-rose-600 text-white disabled:opacity-40"
                              >
                                Remove
                              </button>
                              <button
                                type="button"
                                onClick={() => setRemoveAgent(null)}
                                className="px-2 py-1.5 text-xs rounded-lg text-gray-500 hover:bg-white"
                                title="Cancel"
                              >
                                ✕
                              </button>
                            </div>
                            {removeError && (
                              <p className="text-[11px] text-rose-600">
                                {removeError}
                              </p>
                            )}
                          </div>
                        ) : (
                          <div
                            key={a}
                            className="flex items-center hover:bg-gray-50"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setNameInput(a);
                                setPickerOpen(false);
                              }}
                              className={`flex-1 text-left px-3.5 py-2 text-sm ${
                                nameInput === a
                                  ? "font-semibold text-emerald-700"
                                  : "text-gray-800"
                              }`}
                            >
                              {a} {nameInput === a && "✓"}
                            </button>
                            {isAdmin && a !== "Zayn" && (
                              <button
                                type="button"
                                onClick={() => {
                                  setRemoveAgent(a);
                                  setRemoveCode("");
                                  setRemoveError("");
                                  setAdding(false);
                                }}
                                className="px-3 py-2 text-gray-300 hover:text-rose-600 text-base leading-none"
                                title={`Remove ${a}`}
                              >
                                ×
                              </button>
                            )}
                          </div>
                        ),
                      )}
                    </div>

                    {isAdmin &&
                      (adding ? (
                        <div className="border-t border-gray-100 px-3 py-2 bg-gray-50 space-y-1.5">
                          <input
                            autoFocus
                            value={newAgent}
                            onChange={(e) => {
                              setNewAgent(e.target.value);
                              setNewAgentError("");
                            }}
                            placeholder="New agent's first name"
                            className="w-full px-2.5 py-1.5 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                          />
                          <div className="flex gap-1.5">
                            <input
                              type="password"
                              autoComplete="off"
                              data-lpignore="true"
                              data-1p-ignore
                              value={newAgentCode}
                              onChange={(e) => {
                                setNewAgentCode(e.target.value);
                                setNewAgentError("");
                              }}
                              onKeyDown={(e) =>
                                e.key === "Enter" && addAgentNow()
                              }
                              placeholder="Admin code"
                              className="flex-1 min-w-0 px-2.5 py-1.5 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                            />
                            <button
                              type="button"
                              onClick={addAgentNow}
                              disabled={
                                !newAgent.trim() || !newAgentCode.trim()
                              }
                              className="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 text-white disabled:opacity-40"
                            >
                              Add
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setAdding(false);
                                setNewAgent("");
                                setNewAgentCode("");
                                setNewAgentError("");
                              }}
                              className="px-2 py-1.5 text-xs rounded-lg text-gray-500 hover:bg-white"
                              title="Cancel"
                            >
                              ✕
                            </button>
                          </div>
                          {newAgentError && (
                            <p className="text-[11px] text-rose-600">
                              {newAgentError}
                            </p>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setAdding(true);
                            setRemoveAgent(null);
                          }}
                          className="w-full border-t border-gray-100 text-left px-3.5 py-2 text-sm font-semibold text-emerald-700 hover:bg-emerald-50"
                        >
                          + Add agent
                        </button>
                      ))}
                  </div>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    setShowNamePrompt(false);
                    setPickerOpen(false);
                    setAdding(false);
                    setRemoveAgent(null);
                  }}
                  className="flex-1 text-sm px-4 py-2.5 rounded-xl border border-gray-200 text-gray-500 hover:bg-gray-50 font-medium"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    const n = nameInput;
                    if (!n) return;
                    saveAgentName(n);
                    setShowNamePrompt(false);
                    if (
                      selectedConversationId &&
                      !claims[selectedConversationId]
                    ) {
                      const res = await fetch("/api/messages/claims", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          conversationId: selectedConversationId,
                          agentName: n,
                        }),
                      });
                      const d = await res.json().catch(() => ({}));
                      if (!res.ok && d.error) alert(d.error);
                      fetchClaims();
                    }
                  }}
                  disabled={!nameInput}
                  className="flex-1 text-sm px-4 py-2.5 rounded-xl bg-emerald-600 text-white font-semibold hover:bg-emerald-700 disabled:opacity-50"
                >
                  Save &amp; Claim
                </button>
              </div>
            </div>
          </div>
        )}

        {/* New Message Modal */}
        {showNewMessageModal && (
          <div className="fixed inset-0 backdrop-blur-sm bg-black/30 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-lg max-w-md w-full p-4 sm:p-6 shadow-2xl border border-gray-200">
              <h3 className="text-lg sm:text-xl font-bold text-gray-900 mb-2">
                New Message
              </h3>
              <p className="text-sm text-gray-600 mb-4">
                Enter one or multiple phone numbers separated by commas
              </p>
              <input
                type="tel"
                value={newPhoneNumber}
                onChange={(e) => setNewPhoneNumber(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && startNewConversation()}
                placeholder="+19724567890, +16824567890, ..."
                className="w-full px-4 py-3 border rounded-lg mb-4 text-base"
                autoFocus
              />
              <div className="flex gap-3">
                <button
                  onClick={() => {
                    setShowNewMessageModal(false);
                    setNewPhoneNumber("");
                  }}
                  className="flex-1 py-3 border rounded-lg text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  onClick={startNewConversation}
                  className="flex-1 bg-blue-600 text-white py-3 rounded-lg hover:bg-blue-700"
                >
                  Start Chat
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Image Lightbox Modal */}
        {lightboxImage && (
          <div
            className="fixed inset-0 z-50 bg-black/95 flex items-center justify-center"
            onClick={closeLightbox}
          >
            <div
              className="relative max-w-7xl max-h-screen p-2 sm:p-4 w-full"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                onClick={closeLightbox}
                className="absolute top-2 sm:top-4 right-2 sm:right-4 text-white bg-black/50 hover:bg-black/70 rounded-full p-2 z-10"
                title="Close (Esc)"
              >
                <svg
                  className="w-6 h-6"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>

              <button
                onClick={() =>
                  downloadFile(lightboxImage.url, lightboxImage.filename)
                }
                className="absolute top-2 sm:top-4 right-14 sm:right-20 text-white bg-black/50 hover:bg-black/70 rounded-full p-2 z-10"
                title="Download"
              >
                <svg
                  className="w-6 h-6"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                  />
                </svg>
              </button>

              {lightboxImage.currentIndex > 0 && (
                <button
                  onClick={() => navigateLightbox("prev")}
                  className="absolute left-2 sm:left-4 top-1/2 -translate-y-1/2 text-white bg-black/50 hover:bg-black/70 rounded-full p-2 sm:p-3 z-10"
                  title="Previous (←)"
                >
                  <svg
                    className="w-6 h-6 sm:w-8 sm:h-8"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M15 19l-7-7 7-7"
                    />
                  </svg>
                </button>
              )}

              {lightboxImage.currentIndex <
                lightboxImage.allImages.length - 1 && (
                <button
                  onClick={() => navigateLightbox("next")}
                  className="absolute right-2 sm:right-4 top-1/2 -translate-y-1/2 text-white bg-black/50 hover:bg-black/70 rounded-full p-2 sm:p-3 z-10"
                  title="Next (→)"
                >
                  <svg
                    className="w-6 h-6 sm:w-8 sm:h-8"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M9 5l7 7-7 7"
                    />
                  </svg>
                </button>
              )}

              <div className="flex items-center justify-center h-full">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={lightboxImage.url}
                  alt={lightboxImage.filename}
                  className="max-w-full max-h-[85vh] sm:max-h-[90vh] object-contain rounded-lg shadow-2xl"
                />
              </div>

              {lightboxImage.allImages.length > 1 && (
                <div className="absolute bottom-16 sm:bottom-4 left-1/2 -translate-x-1/2 text-white bg-black/50 px-4 py-2 rounded-full text-sm">
                  {lightboxImage.currentIndex + 1} /{" "}
                  {lightboxImage.allImages.length}
                </div>
              )}

              {/* Top-left, not centered — a centered pill lands on top of the
                  image itself on wide/short pictures. */}
              <div className="absolute top-2 sm:top-4 left-2 sm:left-4 text-white/90 bg-black/50 px-3 py-1.5 rounded-full text-xs max-w-[50%] sm:max-w-sm truncate pointer-events-none">
                {lightboxImage.filename}
              </div>
            </div>
          </div>
        )}

        {/* Details Modal */}
        {showDetailsModal && (
          <div
            className="fixed inset-0 backdrop-blur-sm bg-black/30 flex items-center justify-center p-4 z-50"
            onClick={() => setShowDetailsModal(false)}
          >
            <div
              className="bg-white rounded-lg max-w-md w-full p-6 shadow-2xl border border-gray-200"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-xl font-bold text-gray-900">
                  Conversation Details
                </h3>
                <button
                  onClick={() => setShowDetailsModal(false)}
                  className="text-gray-400 hover:text-gray-600 p-1 rounded-full hover:bg-gray-100"
                >
                  <svg
                    className="w-6 h-6"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M6 18L18 6M6 6l12 12"
                    />
                  </svg>
                </button>
              </div>

              <div className="space-y-4">
                {/* Conversation Type */}
                <div>
                  <label className="text-sm font-medium text-gray-500">
                    Type
                  </label>
                  <div className="mt-1 flex items-center gap-2">
                    {selectedParticipants.length > 1 ? (
                      <>
                        <div className="w-8 h-8 bg-purple-500 rounded-full flex items-center justify-center">
                          <svg
                            className="w-5 h-5 text-white"
                            fill="currentColor"
                            viewBox="0 0 20 20"
                          >
                            <path d="M9 6a3 3 0 11-6 0 3 3 0 016 0zM17 6a3 3 0 11-6 0 3 3 0 016 0zM12.93 17c.046-.327.07-.66.07-1a6.97 6.97 0 00-1.5-4.33A5 5 0 0119 16v1h-6.07zM6 11a5 5 0 015 5v1H1v-1a5 5 0 015-5z" />
                          </svg>
                        </div>
                        <span className="text-gray-900 font-medium">
                          Group Conversation
                        </span>
                      </>
                    ) : (
                      <>
                        <div className="w-8 h-8 bg-blue-500 rounded-full flex items-center justify-center">
                          <svg
                            className="w-5 h-5 text-white"
                            fill="currentColor"
                            viewBox="0 0 20 20"
                          >
                            <path
                              fillRule="evenodd"
                              d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z"
                              clipRule="evenodd"
                            />
                          </svg>
                        </div>
                        <span className="text-gray-900 font-medium">
                          Direct Message
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* Participants */}
                <div>
                  <label className="text-sm font-medium text-gray-500">
                    {selectedParticipants.length > 1
                      ? "Participants"
                      : "Phone Number"}
                    {selectedParticipants.length > 1 && (
                      <span className="ml-1 text-gray-400">
                        ({selectedParticipants.length})
                      </span>
                    )}
                  </label>
                  <div className="mt-2 space-y-2">
                    {selectedParticipants.map((participant, index) => (
                      <div
                        key={participant}
                        className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors"
                      >
                        <div
                          className={`w-10 h-10 rounded-full flex items-center justify-center text-white font-semibold ${
                            selectedParticipants.length > 1
                              ? "bg-gradient-to-br from-purple-400 to-purple-600"
                              : "bg-gradient-to-br from-blue-400 to-blue-600"
                          }`}
                        >
                          {selectedParticipants.length > 1 ? (
                            index + 1
                          ) : (
                            <svg
                              className="w-5 h-5"
                              fill="currentColor"
                              viewBox="0 0 20 20"
                            >
                              <path
                                fillRule="evenodd"
                                d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z"
                                clipRule="evenodd"
                              />
                            </svg>
                          )}
                        </div>
                        <div className="flex-1">
                          <div className="font-medium text-gray-900">
                            {formatPhoneNumber(participant)}
                          </div>
                          <div className="text-xs text-gray-500">
                            {participant}
                          </div>
                        </div>
                        <button
                          onClick={() => {
                            navigator.clipboard.writeText(participant);
                            // Could add a toast notification here
                          }}
                          className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-200 rounded-full transition-colors"
                          title="Copy phone number"
                        >
                          <svg
                            className="w-4 h-4"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                            />
                          </svg>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Message Count */}
                <div>
                  <label className="text-sm font-medium text-gray-500">
                    Messages
                  </label>
                  <div className="mt-1 text-gray-900 font-medium">
                    {conversation.length} total
                  </div>
                </div>

                {/* Conversation ID (for debugging) */}
                {selectedConversationId && (
                  <div>
                    <label className="text-sm font-medium text-gray-500">
                      Conversation ID
                    </label>
                    <div className="mt-1 text-xs text-gray-600 font-mono bg-gray-50 p-2 rounded break-all">
                      {selectedConversationId}
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-6 flex gap-3">
                <button
                  onClick={() => setShowDetailsModal(false)}
                  className="flex-1 bg-blue-600 text-white py-3 rounded-lg hover:bg-blue-700 font-medium transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </AdminShell>
  );
}
