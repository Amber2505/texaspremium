// app/api/routing-lookup/route.ts
// Routing number -> bank name for the autopay page ("111000614" -> "Chase").
// No AI and no outside service: a local copy of the Federal Reserve FedACH
// participant directory (lib/data/routingDirectory.json, ~18,000 routing numbers).
// The name is a hint for the customer; the checksum is what blocks a typo.
import { NextResponse } from "next/server";
import directory from "@/lib/data/routingDirectory.json";

export const dynamic = "force-dynamic";

const dir = directory as { names: string[]; r: Record<string, number> };

// ABA checksum: 3·(d1+d4+d7) + 7·(d2+d5+d8) + (d3+d6+d9) must end in 0
function validAba(rn: string) {
  if (!/^\d{9}$/.test(rn)) return false;
  const d = rn.split("").map(Number);
  const sum =
    3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8]);
  return sum % 10 === 0 && rn !== "000000000";
}

export async function GET(req: Request) {
  const rn = (new URL(req.url).searchParams.get("rn") || "").replace(/\D/g, "");
  if (!validAba(rn)) {
    return NextResponse.json({ valid: false, bank: null });
  }
  const i = dir.r[rn];
  return NextResponse.json(
    { valid: true, bank: i === undefined ? null : dir.names[i] },
    { headers: { "Cache-Control": "public, max-age=86400" } },
  );
}