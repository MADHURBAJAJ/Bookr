// Payment proof app (approved 30 Nov 2026; mock "Payment proof: every case", reviewed case by case with the owner).
//
// Staff see the UPI bills and UPI receipts of the shift that have no proof yet, latest first. They tick what one
// payment covers (the total shows on top) and add one screenshot, by camera or upload. Bookr reads the amount in the
// background and compares it with what was ticked: the same is matched, within ₹50 is a round-off, anything more asks
// staff why (tip, discount, part cash, another receipt to take in the POS, or the wrong screenshot). The Owner or
// Accountant closes what was explained.
//
// Rules the owner set:
// - Only what is in the list can be ticked; nothing else is entered. A screenshot is linked only to what staff ticked:
//   Bookr never works out which credit or room bill a receipt pays.
// - Cash needs no proof; card is covered by the card machine report; credit and room bills take no proof (their money
//   comes in on a receipt, which is in the list).
// - The home list is this shift only. Search (a name, phone, room, bill or receipt number) also finds items of the
//   last 7 shifts still without proof, and shows each guest's credit and room bills, greyed, for information.
// - A receipt the POS issued for a Djubo advance taken by a booking person (taken_by, e.g. "Varun") is in that person's
//   list only: their Bookr login carries the same POS name (memberships.pos_name).

import type { Env } from './types';
import { all, now, one, stmt, type DB } from './db';
import { OcrError, readWithClaude, type PageImage } from './claude';
import { WaReading, settle } from './waRead';
import { addDays, istDay, istToMs, shiftDayOf } from './time';

export const ROUND_OFF_PAISE = 5000;
export const SEARCH_DAYS = 7;

export interface ProofItem {
  kind: 'bill' | 'receipt';
  key: string;               // pos_bills.id, or the receipt's POS payment id
  no: string | null;         // bill number, or receipt number (RCPT/26-27/0076); null for an old receipt
  label: string | null;      // a bill's table or guest; a receipt's account (guest, room or credit account)
  phone: string | null;
  amountPaise: number;       // a bill's UPI part, or the receipt's UPI amount
  at: number;
  shiftDay: string;
  takenBy: string | null;    // a receipt the POS issued for a booking person
}

export interface OweLine { billNo: string; name: string; phone: string | null; mode: 'credit' | 'room'; amountPaise: number; shiftDay: string }

const days = (from: string, n: number) => Array.from({ length: n }, (_, k) => addDays(from, -k));
const marks = (xs: unknown[]) => xs.map(() => '?').join(',');
const LINKED = (kind: 'bill' | 'receipt', key: string) => `EXISTS (SELECT 1 FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id
  WHERE k.business_id = ? AND k.target_kind = '${kind}' AND k.target_key = ${key} AND u.status != 'removed')`;

/** The POS names of this business's logins (lower case): receipts taken by these are their own list. */
export async function posNames(db: DB, bid: string): Promise<string[]> {
  const rows = await all<{ n: string }>(db, `SELECT lower(trim(pos_name)) AS n FROM memberships WHERE business_id = ? AND pos_name IS NOT NULL AND trim(pos_name) != ''`, bid);
  return rows.map((r) => r.n);
}

/** UPI bills and UPI receipts of these shifts with no proof yet. */
export async function openItems(db: DB, bid: string, shiftDays: string[]): Promise<ProofItem[]> {
  if (!shiftDays.length) return [];
  const bills = await all<{ id: string; bill_no: string; label: string | null; at: number; shift_day: string; upi: number }>(db,
    `SELECT b.id, b.bill_no, coalesce(b.place, b.guest_name) AS label, b.settled_at AS at, b.shift_day, sum(l.amount_paise) AS upi
     FROM pos_bills b JOIN pos_payment_lines l ON l.bill_id = b.id AND l.mode = 'upi'
     WHERE b.business_id = ? AND b.shift_day IN (${marks(shiftDays)}) AND NOT ${LINKED('bill', 'b.id')}
     GROUP BY b.id`, bid, ...shiftDays, bid);
  const receipts = await all<{ payment_id: string; amount: number; at: number; shift_day: string; name: string | null; phone: string | null; taken_by: string | null; receipt_no: string | null }>(db,
    `SELECT l.payment_id, sum(l.amount_paise) AS amount, min(l.paid_at) AS at, min(l.shift_day) AS shift_day, max(l.debtor_name) AS name,
       max(l.debtor_phone) AS phone, max(l.taken_by) AS taken_by, max(json_extract(m.body, '$.receiptNo')) AS receipt_no
     FROM pos_payment_lines l LEFT JOIN pos_messages m ON m.id = l.message_id
     WHERE l.business_id = ? AND l.bill_id IS NULL AND l.mode = 'upi' AND l.kind IN ('receipt', 'advance') AND l.shift_day IN (${marks(shiftDays)})
       AND NOT ${LINKED('receipt', 'l.payment_id')}
     GROUP BY l.payment_id`, bid, ...shiftDays, bid);
  return [
    ...bills.map((b): ProofItem => ({ kind: 'bill', key: b.id, no: b.bill_no, label: b.label, phone: null, amountPaise: b.upi, at: b.at, shiftDay: b.shift_day, takenBy: null })),
    ...receipts.map((r): ProofItem => ({ kind: 'receipt', key: r.payment_id, no: r.receipt_no, label: r.name, phone: r.phone, amountPaise: r.amount, at: r.at,
      shiftDay: r.shift_day, takenBy: r.taken_by })),
  ].sort((a, b) => b.at - a.at);
}

/** Who sees an item: a booking person's receipts are theirs alone; everyone else sees the rest. */
export function forViewer(items: ProofItem[], myPosName: string | null, names: string[]) {
  const mine = myPosName?.trim().toLowerCase() || null;
  return items.filter((i) => {
    const by = i.takenBy?.trim().toLowerCase() || null;
    if (mine) return by === mine;
    return !by || !names.includes(by);
  });
}

/** Credit and room bills of the last shifts (no proof; their money comes in on a receipt), to show a guest's dues. */
async function oweLines(db: DB, bid: string, shiftDays: string[]): Promise<OweLine[]> {
  const rows = await all<{ bill_no: string; name: string | null; phone: string | null; mode: 'credit' | 'room'; amount: number; shift_day: string }>(db,
    `SELECT b.bill_no, l.debtor_name AS name, l.debtor_phone AS phone, l.mode, l.amount_paise AS amount, b.shift_day
     FROM pos_payment_lines l JOIN pos_bills b ON b.id = l.bill_id
     WHERE l.business_id = ? AND l.mode IN ('credit', 'room') AND l.shift_day IN (${marks(shiftDays)}) ORDER BY l.paid_at DESC`, bid, ...shiftDays);
  return rows.filter((r) => r.name).map((r) => ({ billNo: r.bill_no, name: r.name!, phone: r.phone, mode: r.mode, amountPaise: r.amount, shiftDay: r.shift_day }));
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const digitsOf = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

/** Search: a name, phone, room, bill or receipt number. Guest-wise: what can be ticked, and the guest's dues. */
export async function search(db: DB, bid: string, q: string, today: string, myPosName: string | null) {
  const query = norm(q);
  const qd = digitsOf(q);
  if (query.length < 2) return { groups: [] };
  const shifts = days(today, SEARCH_DAYS);
  const items = forViewer(await openItems(db, bid, shifts), myPosName, await posNames(db, bid));
  const owe = myPosName ? [] : await oweLines(db, bid, shifts);
  const hit = (...xs: (string | null | undefined)[]) => xs.some((x) => norm(x).includes(query)) || (qd.length >= 4 && xs.some((x) => digitsOf(x).includes(qd)));
  const groups = new Map<string, { name: string; phone: string | null; items: ProofItem[]; owe: OweLine[] }>();
  const g = (name: string | null, phone: string | null) => {
    const k = norm(name) || phone || '—';
    const x = groups.get(k) ?? { name: name ?? '—', phone, items: [], owe: [] };
    if (!x.phone && phone) x.phone = phone;
    groups.set(k, x);
    return x;
  };
  for (const i of items) if (hit(i.no, i.label, i.phone)) g(i.label, i.phone).items.push(i);
  for (const o of owe) if (hit(o.billNo, o.name, o.phone)) g(o.name, o.phone).owe.push(o);
  // A guest found by a due also shows their open receipts, and the other way round.
  for (const x of groups.values()) {
    for (const i of items) if (!x.items.includes(i) && norm(i.label) === norm(x.name)) x.items.push(i);
    for (const o of owe) if (!x.owe.includes(o) && norm(o.name) === norm(x.name)) x.owe.push(o);
  }
  return { groups: [...groups.values()].slice(0, 20) };
}

// ----- uploads

export interface UploadRow {
  id: string; created_by: string; by_name: string | null; created_at: number; how: string; shift_day: string; ticked_paise: number; read_status: string;
  amount_paise: number | null; utr: string | null; doc_at: number | null; read_note: string | null; status: string; diff_paise: number | null;
  reason: string | null; reason_at: number | null; closed_at: number | null; close_note: string | null; closed_by_name: string | null; links: string | null;
}

export async function uploadsOf(db: DB, bid: string, where: string, ...args: unknown[]) {
  const rows = await all<UploadRow>(db, `SELECT u.id, u.created_by, cu.name AS by_name, u.created_at, u.how, u.shift_day, u.ticked_paise, u.read_status, u.amount_paise, u.utr,
      u.doc_at, u.read_note, u.status, u.diff_paise, u.reason, u.reason_at, u.closed_at, u.close_note, xu.name AS closed_by_name,
      (SELECT json_group_array(json_object('kind', k.target_kind, 'key', k.target_key, 'amountPaise', k.amount_paise,
          'no', CASE WHEN k.target_kind = 'bill' THEN (SELECT b.bill_no FROM pos_bills b WHERE b.id = k.target_key)
                     ELSE (SELECT json_extract(m.body, '$.receiptNo') FROM pos_payment_lines l JOIN pos_messages m ON m.id = l.message_id WHERE l.payment_id = k.target_key AND l.business_id = k.business_id LIMIT 1) END,
          'label', CASE WHEN k.target_kind = 'bill' THEN (SELECT coalesce(b.place, b.guest_name) FROM pos_bills b WHERE b.id = k.target_key)
                     ELSE (SELECT l.debtor_name FROM pos_payment_lines l WHERE l.payment_id = k.target_key AND l.business_id = k.business_id LIMIT 1) END))
       FROM proof_links k WHERE k.upload_id = u.id) AS links
     FROM proof_uploads u JOIN users cu ON cu.id = u.created_by LEFT JOIN users xu ON xu.id = u.closed_by
     WHERE u.business_id = ? AND ${where} ORDER BY u.created_at DESC LIMIT 200`, bid, ...args);
  return rows.map((r) => ({ id: r.id, by: r.by_name, byId: r.created_by, at: r.created_at, how: r.how, shiftDay: r.shift_day, tickedPaise: r.ticked_paise,
    readStatus: r.read_status, amountPaise: r.amount_paise, utr: r.utr, docAt: r.doc_at, note: r.read_note, status: r.status, diffPaise: r.diff_paise,
    reason: r.reason, reasonAt: r.reason_at, closedAt: r.closed_at, closeNote: r.close_note, closedBy: r.closed_by_name,
    items: (JSON.parse(r.links ?? '[]') as { kind: string; key: string; amountPaise: number; no: string | null; label: string | null }[]) }));
}

/** Decides an upload once read: what was read against what was ticked. */
export function decide(read: { amountPaise: number | null; failed: boolean; kind: string; notes: string[] }, tickedPaise: number, sameUtr: boolean):
  { status: 'matched' | 'roundoff' | 'needs'; diff: number | null; note: string | null } {
  if (read.failed) return { status: 'needs', diff: null, note: 'The screenshot shows a failed or pending payment.' };
  if (read.kind !== 'upi' && read.kind !== 'card') return { status: 'needs', diff: null, note: 'This does not look like a payment screenshot.' };
  if (!read.amountPaise) return { status: 'needs', diff: null, note: 'The amount could not be read.' };
  if (sameUtr) return { status: 'needs', diff: read.amountPaise - tickedPaise, note: 'The same UPI reference is on an earlier screenshot.' };
  const diff = read.amountPaise - tickedPaise;
  if (diff === 0) return { status: 'matched', diff, note: read.notes.join(' ') || null };
  if (Math.abs(diff) <= ROUND_OFF_PAISE) return { status: 'roundoff', diff, note: read.notes.join(' ') || null };
  return { status: 'needs', diff, note: read.notes.join(' ') || null };
}

export const REASONS = {
  tip: 'Tip',
  other_receipt: 'Also pays something else: a receipt is being taken in the POS',
  discount: 'Discount',
  part_cash: 'Part paid in cash',
  wrong: 'Wrong screenshot',
} as const;
export type Reason = keyof typeof REASONS;

// ----- reading queue

const STALE_MS = 5 * 60_000;
const MAX_TRIES = 3;
const PARALLEL = 3;
const DAILY = 300;

const instructions = (createdAt: number) => [
  'This image is a payment screenshot added by hotel staff in Goa, India, as proof that a guest paid: usually a UPI payment screen (Paytm, Google Pay, PhonePe, a bank app, or a photo of a phone showing one), sometimes a card machine slip.',
  `It was added at ${new Date(createdAt + 5.5 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')} India time.`,
  'Read only what the image shows. Never guess a value: give null and name the field in unclear instead.',
  'Ignore adverts, offers, scratch cards and rewards on payment screens.',
].join('\n');

/** One step of the reading queue: read waiting uploads, a few at a time, within the daily limit. */
export async function runProofQueue(env: Env): Promise<{ read: number; failed: number }> {
  const db = env.DB;
  const t = now();
  if (!env.ANTHROPIC_API_KEY) return { read: 0, failed: 0 };
  await stmt(db, `UPDATE proof_uploads SET read_status = 'waiting' WHERE read_status = 'reading' AND read_started_at < ?`, t - STALE_MS).run();
  const [y, m, d] = istDay(t).split('-').map(Number);
  const done = (await one<{ n: number }>(db, `SELECT count(*) AS n FROM proof_uploads WHERE read_at >= ?`, istToMs(y, m, d)))?.n ?? 0;
  const running = (await one<{ n: number }>(db, `SELECT count(*) AS n FROM proof_uploads WHERE read_status = 'reading'`))?.n ?? 0;
  const take = Math.min(DAILY - done, PARALLEL - running);
  if (take <= 0) return { read: 0, failed: 0 };
  const waiting = await all<{ id: string; business_id: string; file_key: string; media_type: PageImage['mediaType']; created_at: number; ticked_paise: number; read_tries: number }>(db,
    `SELECT id, business_id, file_key, media_type, created_at, ticked_paise, read_tries FROM proof_uploads WHERE read_status = 'waiting' ORDER BY created_at LIMIT ?`, take);
  let read = 0, failed = 0;
  const got: { u: (typeof waiting)[number]; r: { data: WaReading; model: string } }[] = [];
  await Promise.all(waiting.map(async (u) => {
    const claim = await stmt(db, `UPDATE proof_uploads SET read_status = 'reading', read_started_at = ? WHERE id = ? AND read_status = 'waiting'`, now(), u.id).run();
    if (!claim.meta.changes) return;
    const obj = await env.UPLOADS.get(u.file_key);
    if (!obj) {
      failed += 1;
      await stmt(db, `UPDATE proof_uploads SET read_status = 'failed', read_at = ?, read_note = 'The file is missing from storage.', status = 'needs'
        WHERE id = ? AND status = 'reading'`, now(), u.id).run();
      return;
    }
    try {
      got.push({ u, r: await readWithClaude(env, { bytes: new Uint8Array(await obj.arrayBuffer()), mediaType: u.media_type }, instructions(u.created_at), WaReading) });
    } catch (e) {
      failed += 1;
      const err = e instanceof OcrError ? e : new OcrError(502, 'Reading failed unexpectedly.');
      if (!(e instanceof OcrError)) console.error('proof read', e);
      // A try Claude never did (busy, not set up) does not count.
      const tries = u.read_tries + (err.free ? 0 : 1);
      const last = !err.free && (tries >= MAX_TRIES || err.status === 400);
      await stmt(db, last
        ? `UPDATE proof_uploads SET read_status = 'failed', read_tries = ?, read_at = ?, read_note = ?, status = CASE WHEN status = 'reading' THEN 'needs' ELSE status END WHERE id = ?`
        : `UPDATE proof_uploads SET read_status = 'waiting', read_tries = ?, read_at = ?, read_note = ? WHERE id = ?`,
        tries, last ? now() : null, `Could not read the screenshot: ${err.message.slice(0, 200)}`, u.id).run();
    }
  }));
  // Then one at a time, oldest first, so a UPI reference on two screenshots is caught even when both were read together.
  for (const { u, r } of got.sort((a, b) => a.u.created_at - b.u.created_at)) {
    const s = settle(r.data, u.created_at);
    const same = s.utr ? await one(db, `SELECT 1 AS x FROM proof_uploads WHERE business_id = ? AND id != ? AND utr = ? AND status != 'removed'`, u.business_id, u.id, s.utr) : null;
    const out = decide({ amountPaise: s.amountPaise, failed: s.failed, kind: s.kind, notes: s.notes }, u.ticked_paise, !!same);
    await stmt(db, `UPDATE proof_uploads SET read_status = 'read', read_at = ?, read_json = ?, amount_paise = ?, utr = ?, doc_at = ?, read_note = ?,
      status = CASE WHEN status = 'reading' THEN ? ELSE status END, diff_paise = ? WHERE id = ?`,
      now(), JSON.stringify({ model: r.model, reading: r.data }), s.amountPaise, s.utr, s.docAt, out.note, out.status, out.diff, u.id).run();
    read += 1;
  }
  return { read, failed };
}

export const thisShift = () => shiftDayOf(now());
