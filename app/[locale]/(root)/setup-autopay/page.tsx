// app/[locale]/(root)/setup-autopay/page.tsx
import { Suspense } from "react";
import Image from "next/image";
import SetupAutopayContent from "./SetupAutopayContent";

// Same full-screen white loading screen as the other steps (no site footer peeking in)
function Loading() {
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-white">
      <Image
        src="/logo.png"
        alt="Texas Premium Insurance Services"
        width={160}
        height={64}
        className="mb-8"
      />
      <div className="relative w-10 h-10">
        <div className="absolute inset-0 rounded-full border-4 border-gray-200"></div>
        <div
          className="absolute inset-0 rounded-full border-4 border-t-transparent animate-spin"
          style={{ borderColor: "#1E3A5F", borderTopColor: "transparent" }}
        ></div>
      </div>
    </div>
  );
}

export default function SetupAutopayPage() {
  return (
    <Suspense fallback={<Loading />}>
      <SetupAutopayContent />
    </Suspense>
  );
}
