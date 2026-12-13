// app/api/accounting/deposit-notes/route.ts
// Carrier deposits the page isn't sure are commission (no "commission" wording,
// not a refund): accounting marks each one commission / not commission, with a note.
import { NextRequest, NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";
import { requireAdmin } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

type NoteDoc = {
  _id: string; // bank transaction id
  date: string;
  amount: number;
  name: string;
  decision: "commission" | "not";
  note: string;
  updatedAt: Date;
};

const coll = async () =>
  (await clientPromise).db("db").collection<NoteDoc>("accounting_deposit_notes");

export async function GET(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const notes = await (await coll()).find({}).toArray();
  return NextResponse.json({ notes });
}

export async function POST(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const b = (await req.json().catch(() => ({}))) as Partial<NoteDoc> & { id?: string };
  const note = String(b.note || "").trim().slice(0, 300);
  if (!b.id || (b.decision !== "commission" && b.decision !== "not") || !note)
    return NextResponse.json(
      { error: "id, decision and a note are required" },
      { status: 400 },
    );
  await (await coll()).updateOne(
    { _id: String(b.id) },
    {
      $set: {
        date: String(b.date || ""),
        amount: Number(b.amount) || 0,
        name: String(b.name || "").slice(0, 300),
        decision: b.decision,
        note,
        updatedAt: new Date(),
      },
    },
    { upsert: true },
  );
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest) {
  const denied = requireAdmin(req);
  if (denied) return denied;
  const { id } = (await req.json().catch(() => ({}))) as { id?: string };
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  await (await coll()).deleteOne({ _id: String(id) });
  return NextResponse.json({ ok: true });
}