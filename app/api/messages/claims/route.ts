// app/api/messages/claims/route.ts
/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb"; // your existing helper
import type { Document, UpdateFilter } from "mongodb";

const MAX_CLAIMS = 10; // new claims only; chats already claimed are never touched

// "janette " / "JANETTE" -> "Janette", so one person is one name
const nice = (s: string) =>
  String(s || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function db() {
  const client = await clientPromise;
  return client.db("db"); // main database: cluster0.p8aou, db, message_agent_claim
}

// GET — every active claim, for the sidebar counts
export async function GET() {
  const col = (await db()).collection("message_agent_claim");
  const claims = await col.find({}).toArray();
  return NextResponse.json({
    claims: claims.map((c) => ({
      conversationId: c.conversationId,
      agentName: nice(c.agentName),
      claimedAt: c.claimedAt,
      previousAgent: c.previousAgent || null,
      takenOverAt: c.takenOverAt || null,
    })),
  });
}

// POST — claim a thread, or take it over from another agent (takeover: true)
export async function POST(req: NextRequest) {
  const { conversationId, agentName, takeover } = await req.json();
  const name = nice(agentName);
  if (!conversationId || !name) {
    return NextResponse.json({ error: "Missing fields" }, { status: 400 });
  }

  const d = await db();
  // Only names on the agent list (Admin adds new ones)
  const agents = d.collection("message_agents");
  if ((await agents.countDocuments()) > 0 &&
      !(await agents.findOne({ key: name.toLowerCase(), active: { $ne: false } }))) {
    return NextResponse.json({ error: "Pick your name from the list (Switch)" }, { status: 400 });
  }

  const col = d.collection("message_agent_claim");
  const existing = await col.findOne({ conversationId });
  if (existing && nice(existing.agentName) === name) {
    return NextResponse.json({ success: true }); // already yours
  }
  if (existing && !takeover) {
    return NextResponse.json(
      { error: `Already claimed by ${nice(existing.agentName)}`, claimedBy: nice(existing.agentName) },
      { status: 409 },
    );
  }

  const open = await col.countDocuments({
    agentName: { $regex: `^\\s*${esc(name)}\\s*$`, $options: "i" },
    conversationId: { $ne: conversationId },
  });
  if (open >= MAX_CLAIMS) {
    return NextResponse.json(
      { error: `You already have ${open} open chats (max ${MAX_CLAIMS}). Mark one done first.` },
      { status: 409 },
    );
  }

  const now = new Date();
  const update: UpdateFilter<Document> = {
    $set: {
      conversationId,
      agentName: name,
      claimedAt: now,
      previousAgent: existing ? nice(existing.agentName) : null,
      takenOverAt: existing ? now : null,
    },
  };
  if (existing) {
    // keep a record of every handoff
    update.$push = { history: { from: nice(existing.agentName), to: name, at: now } } as any;
  }
  await col.updateOne({ conversationId }, update, { upsert: true });
  return NextResponse.json({ success: true });
}

// DELETE — release
export async function DELETE(req: NextRequest) {
  const { conversationId } = await req.json();
  const col = (await db()).collection("message_agent_claim");
  await col.deleteOne({ conversationId });
  return NextResponse.json({ success: true });
}