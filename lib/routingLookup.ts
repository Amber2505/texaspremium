// lib/routingLookup.ts
// Routing number -> bank name from the local FedACH directory (no outside service)
import directory from "@/lib/data/routingDirectory.json";

const dir = directory as { names: string[]; r: Record<string, number> };

export function bankNameFor(routingNumber: string): string | null {
  const rn = String(routingNumber || "").replace(/\D/g, "");
  const i = dir.r[rn];
  return i === undefined ? null : dir.names[i];
}