// app/[locale]/autopay/[linkId]/page.tsx
// "Autopay Setup Only" link: checks the link (7 PM cutoff, disabled, already
// used), then opens the autopay form. Same look as the payment link page.
"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { AlertCircle, CheckCircle } from "lucide-react";
import Image from "next/image";

type State =
  | "loading"
  | "redirecting"
  | "expired"
  | "disabled"
  | "used"
  | "notfound"
  | "error";

const TEXT = {
  en: {
    loading: "Checking your link…",
    redirecting: "Opening autopay setup…",
    expired: {
      title: "This link has expired",
      desc: "Autopay links work until 7 PM on the day they're sent. Please call or text us for a new link.",
    },
    disabled: {
      title: "This link is no longer active",
      desc: "Please call or text us and we'll send you a new link.",
    },
    used: {
      title: "Autopay is already set up",
      desc: "We already received your autopay information. Thank you!",
    },
    notfound: {
      title: "Link not found",
      desc: "Please check the link or contact us for a new one.",
    },
    error: {
      title: "Something went wrong",
      desc: "Please try again in a moment.",
    },
    tryAgain: "Try again",
    contact: "Contact us",
  },
  es: {
    loading: "Verificando su enlace…",
    redirecting: "Abriendo la configuración de pago automático…",
    expired: {
      title: "Este enlace ha vencido",
      desc: "Los enlaces de pago automático funcionan hasta las 7 PM del día en que se envían. Llámenos o envíenos un mensaje para recibir un enlace nuevo.",
    },
    disabled: {
      title: "Este enlace ya no está activo",
      desc: "Llámenos o envíenos un mensaje y le enviaremos un enlace nuevo.",
    },
    used: {
      title: "El pago automático ya está configurado",
      desc: "Ya recibimos su información de pago automático. ¡Gracias!",
    },
    notfound: {
      title: "Enlace no encontrado",
      desc: "Revise el enlace o comuníquese con nosotros para recibir uno nuevo.",
    },
    error: {
      title: "Algo salió mal",
      desc: "Inténtelo de nuevo en un momento.",
    },
    tryAgain: "Intentar de nuevo",
    contact: "Contáctenos",
  },
};

export default function AutopayLinkPage() {
  const params = useParams();
  const urlLang =
    (params.locale as string) === "es" || (params.lang as string) === "es"
      ? "es"
      : "en";
  const [lang, setLang] = useState<"en" | "es">(urlLang);
  const [state, setState] = useState<State>("loading");
  const linkId = params.linkId as string;
  const t = TEXT[lang];

  useEffect(() => {
    if (!linkId) return;
    (async () => {
      try {
        const res = await fetch(
          `/api/autopay-link?linkId=${encodeURIComponent(linkId)}`,
          { cache: "no-store" },
        );
        const data = await res.json().catch(() => ({}));
        if (data.language === "es" || data.language === "en")
          setLang(data.language);
        if (!data.success) {
          setState(data.state === "notfound" ? "notfound" : "error");
          return;
        }
        if (data.state === "ok" && data.redirectTo) {
          setState("redirecting");
          window.location.href = data.redirectTo;
          return;
        }
        setState(
          (["expired", "disabled", "used"] as const).includes(data.state)
            ? data.state
            : "error",
        );
      } catch {
        setState("error");
      }
    })();
  }, [linkId]);

  if (state === "loading" || state === "redirecting") {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-white">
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
          {state === "loading" ? t.loading : t.redirecting}
        </p>
      </div>
    );
  }

  const msg = t[state];
  const good = state === "used";
  return (
    <div
      className={`min-h-screen flex items-center justify-center p-6 bg-gradient-to-br ${good ? "from-green-50 to-emerald-50" : "from-red-50 to-orange-50"}`}
    >
      <div className="max-w-md w-full bg-white rounded-xl shadow-lg p-8 text-center">
        {good ? (
          <CheckCircle className="w-16 h-16 text-green-600 mx-auto mb-4" />
        ) : (
          <AlertCircle className="w-16 h-16 text-red-600 mx-auto mb-4" />
        )}
        <h1 className="text-2xl font-bold text-gray-900 mb-2">{msg.title}</h1>
        <p className="text-gray-600 mb-6">{msg.desc}</p>
        <div className="space-y-3">
          {state === "error" && (
            <button
              onClick={() => window.location.reload()}
              className="w-full px-6 py-3 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 transition"
            >
              {t.tryAgain}
            </button>
          )}
          {!good && (
            <a
              href={`/${lang}#contact`}
              className="block w-full px-6 py-3 bg-gray-100 text-gray-700 rounded-lg font-medium hover:bg-gray-200 transition"
            >
              {t.contact}
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
