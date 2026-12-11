// app/api/accounting/carrier-verified/route.ts
/* eslint-disable @typescript-eslint/no-explicit-any */
// Carrier checks staff marked "verified" (checked in the company's system), with a note
import { NextResponse } from "next/server";
import clientPromise from "@/lib/mongodb";

const col = async () =>
  (await clientPromise).db("db").collection<any>("accounting_carrier_verified");

export async function GET(request: Request) {
  try {
    const month = new URL(request.url).searchParams.get("month") || "";
    const filter = /^\d{4}-\d{2}$/.test(month)
      ? { dateKey: { $regex: `^${month}` } }
      : {};
    const verified = await (await col()).find(filter).toArray();
    return NextResponse.json({ verified });
  } catch (err) {
    console.error("carrier-verified read error:", err);
    return NextResponse.json({ verified: [] });
  }
}

export async function POST(request: Request) {
  try {
    const { receiptNo, dateKey, customer, carrier, note } = await request.json();
    if (!receiptNo || !dateKey || !carrier || !String(note || "").trim())
      return NextResponse.json({ error: "receiptNo, dateKey, carrier and note are required" }, { status: 400 });
    const _id = `${receiptNo}_${dateKey}_${carrier}`;
    await (await col()).updateOne(
      { _id },
      {
        $set: {
          receiptNo: String(receiptNo),
          dateKey: String(dateKey),
          customer: String(customer || ""),
          carrier: String(carrier),
          note: String(note).trim().slice(0, 500),
          verifiedAt: new Date(),
        },
      },
      { upsert: true },
    );
    return NextResponse.json({ ok: true, _id });
  } catch (err) {
    console.error("carrier-verified save error:", err);
    return NextResponse.json({ error: "Couldn't save" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const { id } = await request.json();
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
    await (await col()).deleteOne({ _id: id });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("carrier-verified delete error:", err);
    return NextResponse.json({ error: "Couldn't delete" }, { status: 500 });
  }
}