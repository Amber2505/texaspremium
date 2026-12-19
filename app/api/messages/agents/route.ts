// app/api/messages/agents/route.ts
/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import { ObjectId } from "mongodb";

// The list everyone picks from. Seeded once; Admin adds/removes names with the admin code.
const DEFAULT_AGENTS = ["Janette", "Paola", "Sarim", "Viviana", "Zayn"];
const nice = (s: string) =>
  String(s || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HAND_OFF_TO = "Zayn"; // an ex-employee's open chats go here

async function agentsCollection() {
  const client = await clientPromise;
  return client.db("db").collection("message_agents"); // just the dropdown names — NOT the claims
}

// Same admin code as Guides / deleting a document request (data_login → "guides")
async function codeOk(code: unknown) {
  const c = String(code || "").trim();
  if (!c) return false;
  const client = await clientPromise;
  const creds = await client
    .db("db")
    .collection("data_login")
    .findOne({ _id: new ObjectId("6a295793d14cfdba53c65fa0") });
  return !!creds && String(creds.guides).trim() === c;
}

export async function GET() {
  const col = await agentsCollection();
  if ((await col.countDocuments()) === 0) {
    const now = new Date();
    await col.insertMany(DEFAULT_AGENTS.map((name) => ({ name, key: name.toLowerCase(), active: true, createdAt: now })));
  }
  const rows = await col.find({ active: { $ne: false } }).sort({ name: 1 }).toArray();
  return NextResponse.json({ agents: rows.map((r) => r.name) });
}

// Add (or bring back) an agent
export async function POST(req: NextRequest) {
  const { name, code } = await req.json().catch(() => ({}));
  if (!(await codeOk(code))) return NextResponse.json({ error: "Incorrect code" }, { status: 403 });

  const n = nice(name);
  if (!/^[A-Za-z][A-Za-z .'-]{1,29}$/.test(n)) {
    return NextResponse.json({ error: "Enter a first name (letters only)" }, { status: 400 });
  }
  const col = await agentsCollection();
  const r = await col.updateOne(
    { key: n.toLowerCase() },
    { $setOnInsert: { name: n, key: n.toLowerCase(), createdAt: new Date() }, $set: { active: true } },
    { upsert: true },
  );
  return NextResponse.json({ success: true, name: n, added: !!r.upsertedId });
}

// Remove an ex-employee from the list (hidden, not erased; their claims stay)
export async function DELETE(req: NextRequest) {
  const { name, code } = await req.json().catch(() => ({}));
  if (!(await codeOk(code))) return NextResponse.json({ error: "Incorrect code" }, { status: 403 });

  const n = nice(name);
  if (n === HAND_OFF_TO) {
    return NextResponse.json({ error: `${HAND_OFF_TO} can't be removed (chats are handed to ${HAND_OFF_TO})` }, { status: 400 });
  }

  const col = await agentsCollection();
  const r = await col.updateOne(
    { key: n.toLowerCase() },
    { $set: { active: false, removedAt: new Date() } },
  );
  if (!r.matchedCount) return NextResponse.json({ error: "Not on the list" }, { status: 404 });

  // Their open chats go to Zayn, with a record of who had them
  const now = new Date();
  const client = await clientPromise;
  const moved = await client
    .db("db")
    .collection("message_agent_claim")
    .updateMany({ agentName: { $regex: `^\\s*${esc(n)}\\s*$`, $options: "i" } }, {
      $set: { agentName: HAND_OFF_TO, previousAgent: n, takenOverAt: now },
      $push: { history: { from: n, to: HAND_OFF_TO, at: now, reason: "agent removed" } },
    } as any);

  return NextResponse.json({ success: true, movedTo: HAND_OFF_TO, moved: moved.modifiedCount });
}