// app/api/verify-security-code/route.ts
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import { setAdminSession } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

// A 4-digit code can be guessed in minutes by a script, so after 5 wrong tries
// from the same address it stops checking for 15 minutes
const MAX_TRIES = 5;
const LOCK_MINUTES = 15;
let ttlReady = false;

export async function POST(request: NextRequest) {
  try {
    const { code, username } = await request.json();

    if (!code) {
      return NextResponse.json({ valid: false, error: "No code provided" });
    }

    // Shared connection (reused between requests) instead of a new one every time
    const db = (await clientPromise).db("db");
    const attempts = db.collection<{ _id: string; count: number; first: Date }>(
      "texas_autopay_security_attempts",
    );
    if (!ttlReady) {
      ttlReady = true;
      attempts
        .createIndex({ first: 1 }, { expireAfterSeconds: LOCK_MINUTES * 60 })
        .catch(() => (ttlReady = false));
    }

    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
      request.headers.get("x-real-ip") ||
      "unknown";
    const since = new Date(Date.now() - LOCK_MINUTES * 60 * 1000);

    const [tries, activeCode] = await Promise.all([
      attempts.findOne({ _id: ip, first: { $gte: since } }),
      db
        .collection("texas_autopay_security")
        .findOne({ type: "daily_code" }, { sort: { generatedAt: -1 } }),
    ]);

    if (tries && tries.count >= MAX_TRIES) {
      return NextResponse.json(
        {
          valid: false,
          error: `Too many wrong codes. Try again in ${LOCK_MINUTES} minutes.`,
        },
        { status: 429 },
      );
    }

    if (!activeCode) {
      return NextResponse.json({ valid: false, error: "No active code found" });
    }

    if (activeCode.code !== String(code)) {
      // Count the wrong try (a fresh count once the last one is over 15 minutes old)
      if (tries)
        await attempts.updateOne({ _id: ip }, { $inc: { count: 1 } });
      else
        await attempts.replaceOne(
          { _id: ip },
          { count: 1, first: new Date() },
          { upsert: true },
        );
      return NextResponse.json({ valid: false });
    }

    if (tries) await attempts.deleteOne({ _id: ip });

    // ✅ Code verified — signed httpOnly cookie until 11:59 PM Central
    return setAdminSession(
      NextResponse.json({ valid: true }),
      String(username || "admin").trim(),
    );
  } catch (error) {
    console.error("Error verifying security code:", error);
    return NextResponse.json(
      { valid: false, error: "Verification failed" },
      { status: 500 },
    );
  }
}