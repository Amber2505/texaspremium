// app/api/fax/file/route.ts
// Shows a fax document inside the page. Some files are stored in Azure as
// "application/octet-stream" (e.g. a scanned .PDF whose type the browser didn't know),
// and the browser downloads those instead of showing them, so the preview stays blank.
// This serves the same file as a PDF/image, "inline", from our own site.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  tif: "image/tiff",
  tiff: "image/tiff",
  txt: "text/plain; charset=utf-8",
};

// Only our own storage account, so this can't be used to fetch other sites
function ourBlobHost() {
  const cs = process.env.AZURE_STORAGE_CONNECTION_STRING || "";
  const account = /AccountName=([^;]+)/i.exec(cs)?.[1];
  return account ? `${account.toLowerCase()}.blob.core.windows.net` : null;
}

export async function GET(req: Request) {
  const denied = requireAdmin(req);
  if (denied) return denied;

  const raw = new URL(req.url).searchParams.get("url") || "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return NextResponse.json({ error: "Bad link" }, { status: 400 });
  }
  const host = ourBlobHost();
  if (url.protocol !== "https:" || !host || url.hostname.toLowerCase() !== host) {
    return NextResponse.json({ error: "Not our storage" }, { status: 400 });
  }

  const res = await fetch(url.toString(), { cache: "no-store" });
  if (!res.ok || !res.body) {
    console.error(`fax file: Azure ${res.status} for ${url.pathname}`);
    return NextResponse.json({ error: "Couldn't load the document" }, { status: 502 });
  }

  const name = decodeURIComponent(url.pathname.split("/").pop() || "fax.pdf");
  const ext = (name.split(".").pop() || "").toLowerCase();
  const stored = res.headers.get("content-type") || "";
  const type =
    TYPES[ext] ||
    (stored && stored !== "application/octet-stream" ? stored : "application/pdf");

  return new NextResponse(res.body, {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `inline; filename="${name.replace(/"/g, "")}"`,
      "Cache-Control": "private, max-age=300",
    },
  });
}