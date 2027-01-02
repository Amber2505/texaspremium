//app/[locale]/(root)/setup-autopay/SetupAutopayContent.tsx
"use client";

import { useState, useEffect, useRef } from "react";
import { useSearchParams, useRouter, useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { motion } from "framer-motion";
import { Lock, ShieldCheck, Landmark, CreditCard, Loader2 } from "lucide-react";
import Image from "next/image";
import {
  AUTH_VERSION,
  autopayAuthText,
  sameName,
  type AuthorizationPayload,
} from "@/lib/autopayAuthorization";

type TabType = "card" | "bank";
type CardType = "visa" | "mastercard" | "discover" | "amex" | null;

// Card type detection
const detectCardType = (number: string): CardType => {
  const cleaned = number.replace(/\s/g, "");
  if (/^4/.test(cleaned)) return "visa";
  if (/^5[1-5]/.test(cleaned)) return "mastercard";
  if (/^2(?:2(?:2[1-9]|[3-9])|[3-6]|7(?:[01]|20))/.test(cleaned))
    return "mastercard"; // Mastercard 2-series
  if (/^6(?:011|5)/.test(cleaned)) return "discover";
  if (/^3[47]/.test(cleaned)) return "amex";
  return null;
};

// "28" → 2028, "2028" → 2028, anything else → null
const normalizeYear = (raw: string): number | null => {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 2) return 2000 + parseInt(digits, 10);
  if (digits.length === 4) return parseInt(digits, 10);
  return null;
};

// Card brand colors (for styling)
const cardBrandColors: Record<string, string> = {
  visa: "#1434CB",
  mastercard: "#EB001B",
  discover: "#FF6000",
  amex: "#006FCF",
};

// Simple card brand icons (you can replace these with actual logo images)
const CardBrandIcon = ({ type }: { type: CardType }) => {
  if (!type) return null;

  const color = cardBrandColors[type];

  return (
    <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center gap-1">
      <div
        className="px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider"
        style={{ backgroundColor: `${color}15`, color }}
      >
        {type}
      </div>
    </div>
  );
};

// Pay ✓ → Sign ✓ → Autopay: so it's clear this is the last step, not an extra
export function FlowSteps({
  current,
  es,
}: {
  current: 1 | 2 | 3;
  es: boolean;
}) {
  const steps = es
    ? ["Pago", "Firma", "Pago automático"]
    : ["Pay", "Sign", "Autopay"];
  return (
    <div className="mt-4 px-6">
      <div className="flex items-center justify-center gap-2">
        {steps.map((label, i) => {
          const n = i + 1;
          const done = n < current;
          const now = n === current;
          return (
            <div key={label} className="flex items-center gap-2">
              <span
                className={`flex items-center gap-1.5 text-xs font-semibold ${
                  done
                    ? "text-emerald-300"
                    : now
                      ? "text-white"
                      : "text-blue-300/70"
                }`}
              >
                <span
                  className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold ${
                    done
                      ? "bg-emerald-400 text-[#102a56]"
                      : now
                        ? "bg-white text-[#102a56]"
                        : "border border-blue-300/60"
                  }`}
                >
                  {done ? "✓" : n}
                </span>
                {label}
              </span>
              {n < steps.length && <span className="w-5 h-px bg-blue-300/50" />}
            </div>
          );
        })}
      </div>
      {current === 3 && (
        <p className="mt-2 text-[11px] text-amber-200 font-semibold">
          {es
            ? "Último paso: necesario para terminar"
            : "Last step: required to finish"}
        </p>
      )}
    </div>
  );
}

export default function SetupAutopayContent() {
  const t = useTranslations("autopay");
  const searchParams = useSearchParams();
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [isCheckingProgress, setIsCheckingProgress] = useState(true); // ✅ NEW
  // Opened without the link we send (e.g. typed /setup-autopay): no form
  const [noLink, setNoLink] = useState(false);
  const isEs = useParams()?.locale === "es";

  const hasAutopayCard = searchParams.has("card");
  const hasBankAdded = searchParams.has("bank");

  const initialTab: TabType = hasBankAdded ? "bank" : "card";
  const [activeTab, setActiveTab] = useState<TabType>(initialTab);

  const isLocked = hasAutopayCard || hasBankAdded;

  const transactionId = searchParams.get("transactionId") || "Unknown";
  const customerName = searchParams.get("name") || "";
  const customerEmail = searchParams.get("email") || "";
  const customerPhone = searchParams.get("phone") || "";

  const redirectTo = searchParams.get("redirect") || "autopay";
  const linkId = searchParams.get("linkId") || ""; // ✅ Track payment link

  const [agreed, setAgreed] = useState(false);
  const [cardType, setCardType] = useState<CardType>(null);
  const isSubmittingRef = useRef(false);
  // Autopay authorization: who signed the payment authorization on this link (if the
  // card / account owner is that same person, they sign with one tap)
  const [consentSigner, setConsentSigner] = useState<{
    name: string;
    canReuse: boolean;
  } | null>(null);
  const [typedSignature, setTypedSignature] = useState("");
  const openedAtRef = useRef<Date | null>(null);

  useEffect(() => {
    if (!linkId) return;
    fetch(`/api/autopay-consent?linkId=${encodeURIComponent(linkId)}`, {
      cache: "no-store",
    })
      .then((r) => r.json())
      .then((d) =>
        d?.signerName
          ? setConsentSigner({
              name: d.signerName,
              canReuse: !!d.canReuseSignature,
            })
          : null,
      )
      .catch(() => {});
  }, [linkId]);

  // ✅ CHECK IF AUTOPAY IS ALREADY COMPLETE ON PAGE LOAD
  useEffect(() => {
    const checkAutopayStatus = async () => {
      if (!linkId) {
        setNoLink(true);
        setIsCheckingProgress(false);
        return;
      }
      // "Autopay Setup Only" link: still open? (7 PM cutoff, used, disabled)
      // If not, the link page explains why.
      if (redirectTo !== "payment") {
        try {
          const r = await fetch(
            `/api/autopay-link?linkId=${encodeURIComponent(linkId)}`,
            { cache: "no-store" },
          );
          const d = await r.json().catch(() => ({}));
          if (d.state !== "ok") {
            window.location.href = `/${d.language || (isEs ? "es" : "en")}/autopay/${linkId}`;
            return;
          }
          // The agent switched card <-> bank after this page was opened
          const want = /\?(card|bank)\b/.exec(d.redirectTo || "")?.[1];
          if (want && !searchParams.has(want)) {
            window.location.href = d.redirectTo;
            return;
          }
        } catch {
          /* the save still checks the link */
        }
        setIsCheckingProgress(false);
        return;
      }

      try {
        // ✅ Use MongoDB-based progress check
        const response = await fetch(`/api/check-progress?linkId=${linkId}`);
        const data = await response.json();

        if (data.success) {
          const { progress, nextStep, redirectTo: nextUrl } = data;

          // If autopay is already done, redirect to next step
          if (progress.autopay) {
            console.log(
              "✅ Autopay already complete, redirecting to:",
              nextStep,
            );
            router.push(nextUrl);
            return;
          }
          // The agent switched card <-> bank after this page was opened
          if (
            (data.paymentMethod === "card" || data.paymentMethod === "bank") &&
            !searchParams.has(data.paymentMethod) &&
            nextStep === "autopay"
          ) {
            // A full load: same page with a new method, so it has to start fresh
            window.location.replace(nextUrl);
            return;
          }
        }

        // Autopay not done yet, show the form
        setIsCheckingProgress(false);
      } catch (error) {
        console.error("Error checking autopay status:", error);
        setIsCheckingProgress(false);
      }
    };

    checkAutopayStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkId, redirectTo, router]);
  const [formData, setFormData] = useState({
    cardholderName: customerName,
    cardNumber: "",
    expiryMonth: "",
    expiryYear: "",
    cvv: "",
    zipCode: "",
    country: "United States",

    fullName: customerName,
    accountType: "checking",
    accountHolderType: "personal",
    routingNumber: "",
    accountNumber: "",
    confirmAccountNumber: "",
  });

  const expiryError = (() => {
    if (activeTab !== "card") return "";
    const { expiryMonth, expiryYear } = formData;
    if (!expiryMonth || !expiryYear) return "";

    const m = parseInt(expiryMonth, 10);
    if (!m || m < 1 || m > 12) return t("errors.invalidMonth");

    // Wait until they've typed a full 2- or 4-digit year
    const y = normalizeYear(expiryYear);
    if (y === null) return "";

    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth() + 1;

    if (y < curYear || (y === curYear && m < curMonth))
      return t("errors.cardExpired");
    if (y > curYear + 25) return t("errors.invalidYear");
    return "";
  })();

  // Routing number -> bank name ("111000614" -> "Chase"), checked once all 9 digits are in
  const [routingBank, setRoutingBank] = useState<{
    rn: string;
    valid: boolean;
    bank: string | null;
  } | null>(null);
  useEffect(() => {
    const rn = formData.routingNumber;
    if (rn.length !== 9) {
      setRoutingBank(null);
      return;
    }
    let live = true;
    fetch(`/api/routing-lookup?rn=${rn}`)
      .then((r) => r.json())
      .then((d) => {
        if (live)
          setRoutingBank({ rn, valid: !!d.valid, bank: d.bank || null });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [formData.routingNumber]);
  const routingInvalid =
    activeTab === "bank" &&
    routingBank?.rn === formData.routingNumber &&
    !routingBank.valid;

  // The form is on screen: the authorization's "opened" time
  useEffect(() => {
    if (!isCheckingProgress && !noLink && !openedAtRef.current)
      openedAtRef.current = new Date();
  }, [isCheckingProgress, noLink]);

  // The authorization text, built from what they typed (same words the PDF uses)
  const holderName = (
    activeTab === "card" ? formData.cardholderName : formData.fullName
  ).trim();
  const last4 = (
    activeTab === "card" ? formData.cardNumber : formData.accountNumber
  )
    .replace(/\D/g, "")
    .slice(-4);
  const authText = autopayAuthText(
    {
      method: activeTab,
      holderName,
      last4,
      cardBrand: cardType,
      accountType: formData.accountType,
      accountHolderType: formData.accountHolderType,
    },
    isEs,
  );
  // Same person as the payment authorization: reuse that signature
  const sameSigner =
    !!consentSigner?.canReuse && sameName(holderName, consentSigner.name);
  const signed =
    !!holderName && (sameSigner || sameName(typedSignature, holderName));

  const requiredCvvLength = cardType === "amex" ? 4 : 3;
  const cvvError =
    activeTab === "card" &&
    formData.cvv.length > 0 &&
    formData.cvv.length !== requiredCvvLength
      ? t("errors.invalidCvv", { count: requiredCvvLength })
      : "";

  // ✅ ENHANCED CARD NUMBER HANDLING (supports Amex 15 digits)
  const handleCardNumberChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value.replace(/\s/g, "");
    const detectedType = detectCardType(value);
    setCardType(detectedType);

    // Amex CVV is 4 digits; every other brand is 3. If the brand changes
    // after they've typed a CVV, trim it so a stale 4th digit can't linger.
    if (detectedType !== "amex" && formData.cvv.length > 3) {
      setFormData((prev) => ({ ...prev, cvv: prev.cvv.slice(0, 3) }));
    }

    // Amex: 15 digits (format: 4-6-5)
    // Others: 16 digits (format: 4-4-4-4)
    const maxLength = detectedType === "amex" ? 15 : 16;
    const trimmed = value.slice(0, maxLength);

    let formatted = "";
    if (detectedType === "amex") {
      // Amex formatting: 3782 822463 10005
      formatted =
        trimmed
          .match(/(\d{1,4})(\d{1,6})?(\d{1,5})?/)
          ?.slice(1)
          .filter(Boolean)
          .join(" ") || trimmed;
    } else {
      // Standard formatting: 1234 5678 9012 3456
      formatted = trimmed.match(/.{1,4}/g)?.join(" ") || trimmed;
    }

    setFormData({ ...formData, cardNumber: formatted });

    // Auto-advance when complete
    if (trimmed.length === maxLength) {
      document.getElementById("expiry-month")?.focus();
    }
  };

  const handleExpiryMonthChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const digits = e.target.value.replace(/\D/g, "");

    // Autofill / paste of a full expiry: "12/28", "12/2028", "1228", "122028"
    if (digits.length > 2) {
      setFormData({
        ...formData,
        expiryMonth: digits.slice(0, 2),
        expiryYear: digits.slice(2, 6),
      });
      document.getElementById("cvv")?.focus();
      return;
    }

    setFormData({ ...formData, expiryMonth: digits });
    if (digits.length === 2) document.getElementById("expiry-year")?.focus();
  };

  // Pad "3" → "03" once they leave the field
  const handleExpiryMonthBlur = () => {
    setFormData((prev) =>
      prev.expiryMonth.length === 1
        ? { ...prev, expiryMonth: `0${prev.expiryMonth}` }
        : prev,
    );
  };

  const handleExpiryYearChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Accept both MM/YY and MM/YYYY — 2 or 4 digits
    const value = e.target.value.replace(/\D/g, "").slice(0, 4);
    setFormData({ ...formData, expiryYear: value });
    if (value.length === 4) document.getElementById("cvv")?.focus();
  };

  // ✅ ENHANCED CVV HANDLING (Amex uses 4 digits, others use 3)
  const handleCvvChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const maxCvvLength = cardType === "amex" ? 4 : 3;
    const value = e.target.value.replace(/\D/g, "").slice(0, maxCvvLength);
    setFormData({ ...formData, cvv: value });
    if (value.length === maxCvvLength) {
      document.getElementById("zip-code")?.focus();
    }
  };

  const handleRoutingNumberChange = (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const value = e.target.value.replace(/\D/g, "").slice(0, 9);
    setFormData({ ...formData, routingNumber: value });
    if (value.length === 9) document.getElementById("account-number")?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Synchronous guard — `loading` state can't stop a fast double-tap
    if (isSubmittingRef.current) return;
    if (!agreed) {
      setError(t("errors.agreeToTerms"));
      return;
    }
    if (!signed) {
      setError(t("authorization.errorSign"));
      return;
    }
    if (routingInvalid) {
      setError(
        isEs
          ? "El número de ruta no es válido. Revíselo en su cheque o en la app de su banco."
          : "That routing number isn't valid. Please check it on your check or your bank's app.",
      );
      return;
    }
    if (
      activeTab === "bank" &&
      formData.accountNumber !== formData.confirmAccountNumber
    ) {
      setError(t("errors.accountMismatch"));
      return;
    }
    if (activeTab === "card") {
      if (expiryError) {
        setError(expiryError);
        return;
      }
      if (normalizeYear(formData.expiryYear) === null) {
        setError(t("errors.invalidYear"));
        return;
      }
      if (formData.cvv.length !== requiredCvvLength) {
        setError(t("errors.invalidCvv", { count: requiredCvvLength }));
        return;
      }
    }

    isSubmittingRef.current = true;
    setLoading(true);
    setError("");

    try {
      const response = await fetch("/api/save-autopay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: activeTab,
          transactionId,
          linkId,
          customerName:
            activeTab === "card" ? formData.cardholderName : formData.fullName,
          customerEmail,
          customerPhone,
          authorization: {
            version: AUTH_VERSION,
            signerName: holderName,
            signatureMethod: sameSigner ? "consent-signature" : "typed",
            typedSignature: sameSigner ? undefined : typedSignature.trim(),
            agreed: true,
            openedAt: (openedAtRef.current || new Date()).toISOString(),
            timeOnPageSeconds: Math.round(
              (Date.now() - (openedAtRef.current || new Date()).getTime()) /
                1000,
            ),
            device: {
              userAgent: navigator.userAgent,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
              language: navigator.language || "",
              screen: `${window.screen.width}x${window.screen.height}`,
              viewport: `${window.innerWidth}x${window.innerHeight}`,
              platform:
                (
                  navigator as Navigator & {
                    userAgentData?: { platform?: string };
                  }
                ).userAgentData?.platform ||
                navigator.platform ||
                "",
            },
          } satisfies AuthorizationPayload,
          ...(activeTab === "card"
            ? {
                cardNumber: formData.cardNumber,
                expiryMonth: formData.expiryMonth.padStart(2, "0"),
                // Always send 4 digits regardless of what they typed
                expiryYear: String(normalizeYear(formData.expiryYear)),
                cvv: formData.cvv,
                zipCode: formData.zipCode,
                cardholderName: formData.cardholderName,
                cardType: cardType, // Include detected card type
              }
            : {
                accountNumber: formData.accountNumber,
                routingNumber: formData.routingNumber,
                accountHolderName: formData.fullName,
                accountType: formData.accountType,
                accountHolderType: formData.accountHolderType,
              }),
        }),
      });

      const data = await response.json();
      if (data.success) {
        // ✅ Mark autopay setup as complete in MongoDB
        if (linkId && redirectTo === "payment") {
          await fetch("/api/update-progress", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              linkId,
              step: "autopay",
            }),
          });
        }

        if (redirectTo === "payment") {
          // Back through the link so the upload-documents step can come next
          router.push(linkId ? `/pay/${linkId}` : `/payment-thankyou`);
        } else {
          router.push(`/autopay-success`);
        }
      } else {
        setError(data.error || t("errors.setupFailed"));
      }
    } catch (err) {
      console.log(err);
      setError(t("errors.setupFailed"));
    } finally {
      setLoading(false);
      isSubmittingRef.current = false;
    }
  };

  if (noLink) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4 sm:px-6 lg:px-8">
        <div className="max-w-md w-full bg-white rounded-2xl shadow-xl p-8 text-center">
          <Lock className="w-12 h-12 text-[#102a56] mx-auto mb-4" />
          <h2 className="text-xl font-bold text-gray-900 mb-2">
            {isEs
              ? "Use el enlace que le enviamos"
              : "Please use the link we sent you"}
          </h2>
          <p className="text-gray-600 text-sm mb-6">
            {isEs
              ? "Para configurar el pago automático, abra el enlace que le enviamos por mensaje. Si no lo tiene, comuníquese con nosotros."
              : "To set up autopay, open the link we texted you. If you don't have it, please contact us."}
          </p>
          <a
            href={`/${isEs ? "es" : "en"}#contact`}
            className="inline-block px-6 py-3 bg-[#A0103D] text-white rounded-xl font-bold hover:bg-[#800d31] transition"
          >
            {isEs ? "Contáctenos" : "Contact us"}
          </a>
        </div>
      </div>
    );
  }

  // Same loading screen as the payment link and consent pages, so moving from
  // one step to the next looks like one flow
  if (isCheckingProgress) {
    return (
      <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-white">
        <Image
          src="/logo.png"
          alt="Texas Premium Insurance Services"
          width={160}
          height={64}
          className="mb-8"
        />
        <div className="relative w-10 h-10 mb-4">
          <div className="absolute inset-0 rounded-full border-4 border-gray-200"></div>
          <div
            className="absolute inset-0 rounded-full border-4 border-t-transparent animate-spin"
            style={{ borderColor: "#1E3A5F", borderTopColor: "transparent" }}
          ></div>
        </div>
        <p className="text-gray-500 text-sm font-medium">
          {isEs ? "Abriendo el pago automático…" : "Opening autopay setup…"}
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-xl w-full">
        <motion.div
          className="bg-white rounded-2xl shadow-2xl overflow-hidden border border-gray-100"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
        >
          {/* Header */}
          <div className="bg-[#102a56] py-8 text-center border-b border-gray-200">
            <h2 className="text-xl font-bold text-white">{t("title")}</h2>
            <p className="text-blue-200 text-sm mt-1">{t("subtitle")}</p>
            {redirectTo === "payment" && <FlowSteps current={3} es={isEs} />}
          </div>

          {/* Navigation Tabs */}
          {!isLocked && (
            <div className="flex p-1 bg-gray-50 border-b border-gray-100">
              <button
                type="button"
                onClick={() => setActiveTab("card")}
                className={`flex-1 flex items-center justify-center py-4 text-sm font-bold rounded-lg transition-all ${
                  activeTab === "card"
                    ? "bg-white shadow text-[#A0103D]"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                <CreditCard className="w-4 h-4 mr-2" /> {t("tabs.card")}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("bank")}
                className={`flex-1 flex items-center justify-center py-4 text-sm font-bold rounded-lg transition-all ${
                  activeTab === "bank"
                    ? "bg-white shadow text-[#A0103D]"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                <Landmark className="w-4 h-4 mr-2" /> {t("tabs.bank")}
              </button>
            </div>
          )}

          {error && (
            <div className="mx-8 mt-6 bg-red-50 border-l-4 border-red-500 text-red-700 p-4 rounded text-sm font-medium">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="p-8 space-y-5">
            {activeTab === "card" ? (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("card.nameOnCard")}
                  </label>
                  <input
                    type="text"
                    required
                    name="cc-name"
                    autoComplete="cc-name"
                    value={formData.cardholderName}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        cardholderName: e.target.value,
                      })
                    }
                    className="w-full px-4 py-3 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all"
                    placeholder={t("card.namePlaceholder")}
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("card.cardNumber")}
                  </label>
                  <div className="relative">
                    <input
                      type="text"
                      required
                      maxLength={cardType === "amex" ? 17 : 19} // Amex: 15 digits + 2 spaces, Others: 16 + 3 spaces
                      name="cc-number"
                      autoComplete="cc-number"
                      inputMode="numeric"
                      value={formData.cardNumber}
                      onChange={handleCardNumberChange}
                      className="w-full px-4 py-3 pr-20 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all"
                      placeholder={t("card.cardNumberPlaceholder")}
                    />
                    <CardBrandIcon type={cardType} />
                  </div>

                  {cardType === "amex" && (
                    <div className="mt-2 flex items-start gap-2.5 px-3 py-2.5 bg-amber-50 border border-amber-200 rounded-xl">
                      <svg
                        className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
                        />
                      </svg>
                      <p className="text-xs text-amber-800 leading-relaxed">
                        {t("card.amexNotice")}
                      </p>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                      {t("card.expiration")}
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="expiry-month"
                        name="cc-exp-month"
                        autoComplete="cc-exp-month"
                        inputMode="numeric"
                        type="text"
                        required
                        maxLength={7}
                        placeholder={t("card.monthPlaceholder")}
                        value={formData.expiryMonth}
                        onChange={handleExpiryMonthChange}
                        onBlur={handleExpiryMonthBlur}
                        className={`w-1/2 px-4 py-3 border rounded-xl outline-none transition ${
                          expiryError
                            ? "border-red-400 bg-red-50/40"
                            : "border-gray-200"
                        }`}
                      />
                      <input
                        id="expiry-year"
                        name="cc-exp-year"
                        autoComplete="cc-exp-year"
                        inputMode="numeric"
                        type="text"
                        required
                        maxLength={4}
                        placeholder={t("card.yearPlaceholder")}
                        value={formData.expiryYear}
                        onChange={handleExpiryYearChange}
                        className={`w-1/2 px-4 py-3 border rounded-xl outline-none transition ${
                          expiryError
                            ? "border-red-400 bg-red-50/40"
                            : "border-gray-200"
                        }`}
                      />
                    </div>
                    {expiryError && (
                      <p className="mt-1.5 text-xs text-red-600 font-medium">
                        {expiryError}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                      {t("card.cvv")} {cardType === "amex" && "(4 digits)"}
                    </label>
                    <input
                      id="cvv"
                      type="text"
                      required
                      maxLength={cardType === "amex" ? 4 : 3}
                      name="cc-csc"
                      autoComplete="cc-csc"
                      inputMode="numeric"
                      value={formData.cvv}
                      onChange={handleCvvChange}
                      placeholder={
                        cardType === "amex" ? "1234" : t("card.cvvPlaceholder")
                      }
                      className={`w-full px-4 py-3 border rounded-xl outline-none transition ${
                        cvvError
                          ? "border-red-400 bg-red-50/40"
                          : "border-gray-200"
                      }`}
                    />
                    {cvvError && (
                      <p className="mt-1.5 text-xs text-red-600 font-medium">
                        {cvvError}
                      </p>
                    )}
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("card.zipCode")}
                  </label>
                  <input
                    id="zip-code"
                    type="text"
                    required
                    maxLength={5}
                    value={formData.zipCode}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        zipCode: e.target.value.replace(/\D/g, ""),
                      })
                    }
                    className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none"
                    placeholder={t("card.zipCodePlaceholder")}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("bank.fullName")}
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.fullName}
                    onChange={(e) =>
                      setFormData({ ...formData, fullName: e.target.value })
                    }
                    className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none"
                    placeholder={t("bank.fullNamePlaceholder")}
                  />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                      {t("bank.accountType")}
                    </label>
                    <select
                      value={formData.accountType}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          accountType: e.target.value,
                        })
                      }
                      className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none bg-white font-medium"
                    >
                      <option value="checking">{t("bank.checking")}</option>
                      <option value="savings">{t("bank.savings")}</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                      {t("bank.holderType")}
                    </label>
                    <select
                      value={formData.accountHolderType}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          accountHolderType: e.target.value,
                        })
                      }
                      className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none bg-white font-medium"
                    >
                      <option value="personal">{t("bank.personal")}</option>
                      <option value="business">{t("bank.business")}</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("bank.routingNumber")}
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={9}
                    value={formData.routingNumber}
                    onChange={handleRoutingNumberChange}
                    className={`w-full px-4 py-3 border rounded-xl outline-none ${
                      routingInvalid
                        ? "border-red-400 bg-red-50/40"
                        : "border-gray-200"
                    }`}
                    placeholder={t("bank.routingNumberPlaceholder")}
                  />
                  {routingBank?.rn === formData.routingNumber &&
                    (!routingBank.valid ? (
                      <p className="mt-1.5 text-xs text-red-600 font-medium">
                        {isEs
                          ? "Este número de ruta no es válido. Revíselo en su cheque o en la app de su banco."
                          : "This routing number isn't valid. Please check it on your check or your bank's app."}
                      </p>
                    ) : routingBank.bank ? (
                      <p className="mt-1.5 text-xs text-emerald-700 font-semibold flex items-center gap-1">
                        <Landmark className="w-3.5 h-3.5" /> {routingBank.bank}
                      </p>
                    ) : (
                      <p className="mt-1.5 text-xs text-amber-700">
                        {isEs
                          ? "No encontramos el nombre de este banco. Confirme que el número coincida con su cheque."
                          : "We couldn't find this bank's name. Please make sure it matches your check."}
                      </p>
                    ))}
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("bank.accountNumber")}
                  </label>
                  <input
                    id="account-number"
                    type="text"
                    required
                    value={formData.accountNumber}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        accountNumber: e.target.value,
                      })
                    }
                    className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t("bank.confirmAccountNumber")}
                  </label>
                  <input
                    type="text"
                    required
                    value={formData.confirmAccountNumber}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        confirmAccountNumber: e.target.value,
                      })
                    }
                    className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none"
                  />
                </div>
              </div>
            )}

            {/* ── Autopay authorization: read and sign ── */}
            <div className="pt-4 space-y-3">
              <div className="rounded-xl border border-gray-200 bg-gray-50 p-4">
                <p className="text-xs font-bold text-[#102a56] uppercase tracking-wider mb-2">
                  {authText.title}
                </p>
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {authText.paragraphs.map((p, i) => (
                    <p
                      key={i}
                      className="text-xs text-gray-700 leading-relaxed"
                    >
                      {i > 0 && <b>{i}. </b>}
                      {p}
                    </p>
                  ))}
                </div>
              </div>

              {sameSigner ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3">
                  <p className="text-xs text-emerald-900">
                    {t("authorization.signingAs")} <b>{holderName}</b>
                  </p>
                  <p className="text-[11px] text-emerald-800 mt-0.5">
                    {t("authorization.sameSignature")}
                  </p>
                </div>
              ) : (
                <div className="rounded-xl border border-gray-200 bg-white p-4">
                  <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                    {t(
                      activeTab === "card"
                        ? "authorization.ownerSignsCard"
                        : "authorization.ownerSignsBank",
                    )}
                  </label>
                  <input
                    type="text"
                    value={typedSignature}
                    onChange={(e) => setTypedSignature(e.target.value)}
                    placeholder={
                      holderName || t("authorization.typePlaceholder")
                    }
                    autoComplete="off"
                    className="w-full px-4 py-3 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  {typedSignature.trim() && (
                    <p
                      className="mt-2 text-2xl text-[#102a56] truncate"
                      style={{
                        fontFamily:
                          "'Brush Script MT', 'Segoe Script', cursive",
                      }}
                    >
                      {typedSignature}
                    </p>
                  )}
                  <p
                    className={`mt-1 text-[11px] ${
                      typedSignature.trim() &&
                      !sameName(typedSignature, holderName)
                        ? "text-red-600 font-medium"
                        : "text-gray-400"
                    }`}
                  >
                    {t(
                      activeTab === "card"
                        ? "authorization.mustMatchCard"
                        : "authorization.mustMatchBank",
                    )}
                  </p>
                </div>
              )}

              <label className="flex items-start gap-3 cursor-pointer group">
                <input
                  type="checkbox"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                  className="mt-1 w-5 h-5 text-[#A0103D] border-gray-300 rounded-md focus:ring-[#A0103D]"
                />
                <span className="text-xs text-gray-600 leading-relaxed">
                  {t(
                    activeTab === "card"
                      ? "authorization.agreeCard"
                      : "authorization.agreeBank",
                  )}{" "}
                  <a
                    href="/terms#purchases-and-payment"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 underline font-bold"
                  >
                    {t("authorization.termsLink")}
                  </a>
                  .
                </span>
              </label>
            </div>

            <button
              type="submit"
              disabled={
                loading ||
                !agreed ||
                !signed ||
                !!expiryError ||
                !!cvvError ||
                routingInvalid
              }
              className="w-full py-4 bg-[#A0103D] hover:bg-[#800d31] text-white font-bold rounded-xl shadow-lg transition-all transform hover:scale-[1.01] disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {loading ? (
                <Loader2 className="animate-spin w-5 h-5" />
              ) : (
                t("authorization.signButton")
              )}
            </button>

            <div className="pt-8 border-t border-gray-100">
              <div className="flex flex-col items-center">
                <div className="flex items-center gap-2 mb-4 text-emerald-600">
                  <ShieldCheck className="w-5 h-5" />
                  <span className="font-bold text-[10px] uppercase tracking-[0.2em]">
                    {t("security.bankLevel")}
                  </span>
                </div>

                <div className="flex justify-between w-full max-w-sm px-4 py-3 bg-gray-50 rounded-xl border border-gray-100">
                  <div className="flex flex-col items-center flex-1">
                    <Lock className="w-5 h-5 text-gray-400 mb-1" />
                    <span className="text-[9px] font-bold text-gray-500 uppercase">
                      {t("security.ssl")}
                    </span>
                  </div>
                  <div className="w-[1px] bg-gray-200 h-6 self-center" />
                  <div className="flex flex-col items-center flex-1">
                    <span className="text-sm font-black text-gray-700 leading-none">
                      {t("security.pci")}
                    </span>
                    <span className="text-[9px] font-bold text-gray-500 uppercase">
                      {t("security.compliant")}
                    </span>
                  </div>
                  <div className="w-[1px] bg-gray-200 h-6 self-center" />
                  <div className="flex flex-col items-center flex-1">
                    <ShieldCheck className="w-5 h-5 text-gray-400 mb-1" />
                    <span className="text-[9px] font-bold text-gray-500 uppercase">
                      {t("security.encrypted")}
                    </span>
                  </div>
                </div>
                <p className="text-[10px] text-gray-400 mt-4 text-center leading-relaxed">
                  {t("security.description")}
                </p>
              </div>
            </div>
          </form>
        </motion.div>
      </div>
    </div>
  );
}
