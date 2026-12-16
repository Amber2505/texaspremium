// app/api/messages/agents/route.ts
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";

// The list everyone picks from. Seeded once; Admin adds new names from the Messages page.
const DEFAULT_AGENTS = ["Janette", "Paola", "Sarim", "Viviana", "Zayn"];
const nice = (s: string) =>
  String(s || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

async function agentsCollection() {
  const client = await clientPromise;
  return client.db("db").collection("message_agents"); // just the dropdown names — NOT the claims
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

export async function POST(req: NextRequest) {
  const { name } = await req.json().catch(() => ({}));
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