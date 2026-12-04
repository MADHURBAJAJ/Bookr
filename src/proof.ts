// Payment proof (approved 30 Nov 2026). The screens are in the XOXO Staff app (design "Payment proof · Staff app"); Bookr
// does the work behind them and the POS server calls it with its key, saying which staff member is using it. The Owner
// and Accountant see the same in Bookr and close what staff explained.
//
// Reception and desk staff: the UPI bills and UPI receipts of the shift that have no proof yet, latest first. They tick
// what one payment covers (the total shows on top) and add one screenshot. Bookr reads it in the background and compares
// it with what was ticked: the same is matched, within ₹50 is a round-off, anything more asks staff why (tip, discount,
// part cash, another receipt to take in the POS, or the wrong screenshot).
// - Only what is in the list can be ticked; nothing else is entered. A screenshot is linked only to what staff ticked:
//   Bookr never works out which credit or room bill a receipt pays.
// - Cash needs no proof; credit and room bills take no proof (their money comes in on a receipt, which is in the list).
// - Card (1 Dec 2026): card bills and card receipts are listed too, and take a photo of the card slip, matched the same
//   way. A photo is either a UPI screenshot or a card slip, so what is ticked together is all UPI or all card. A bill
//   paid part UPI, part card is listed once for each part. The card machine report still confirms each slip later.
// - The home list is this shift only. Search (a name, phone, room, bill or receipt number) also finds items of the
//   last 7 shifts still without proof, and shows each guest's credit and room bills, greyed, for information.
//
// The booking team (Varun): the Djubo booking advances the POS sent (pos_booking_advances). He adds the UPI screenshot or
// bank transfer slip; only an exact match is confirmed. Any difference waits ("pending") until the amount is corrected in
// Djubo and the POS sends it again; it is then checked against the same screenshot. The POS asks for the confirmed
// advances and issues each receipt; the receipt carries the advance id and never shows on the desk's list.

import { z } from 'zod';
import type { Env } from './types';
import { all, newId, now, one, stmt, type DB } from './db';
import { OcrError, readWithClaude, type PageImage } from './claude';
import { WaReading, settle } from './waRead';
import { addDays, istDay, istToMs, shiftDayOf } from './time';
import { threadCounts, type Reader } from './proofThreads';

export const ROUND_OFF_PAISE = 5000;
export const SEARCH_DAYS = 7;
export const MAX_ITEMS = 20;

export type ProofMode = 'upi' | 'card';

export interface ProofItem {
  kind: 'bill' | 'receipt';
  mode: ProofMode;           // 1 Dec 2026: the UPI or the card part
  key: string;               // what to send in items= to tick it: b:/r: (UPI), cb:/cr: (card)
  id: string;                // pos_bills.id, or the receipt's POS payment id
  no: string | null;         // bill number, or receipt number (RCPT/26-27/0076); null for an old receipt
  label: string | null;      // a bill's table or guest; a receipt's account (guest, room or credit account). Kept for older screens.
  place: string | null;      // 1 Dec 2026: a bill's table or room; a receipt's room when it is on a room account
  guest: string | null;      // 1 Dec 2026: a bill's guest name; a receipt's guest or credit account name
  phone: string | null;
  amountPaise: number;       // a bill's UPI (or card) part, or the receipt's UPI (or card) amount
  at: number;
  shiftDay: string;
  wrongBy?: string;          // 3 Dec 2026: back in the list because a screenshot was marked wrong: who marked it, and when
  wrongAt?: number;
}

export interface OweLine { info: true; tickable: false; id: string; no: string; name: string; phone: string | null; mode: 'credit' | 'room'; amountPaise: number; shiftDay: string }

/** Who added a screenshot: a Bookr login, or a Staff app user (by their POS name and mobile). */
export type Adder = { userId: string } | { staff: string; staffPhone: string | null };

const days = (from: string, n: number) => Array.from({ length: n }, (_, k) => addDays(from, -k));
const marks = (xs: unknown[]) => xs.map(() => '?').join(',');
const LINKED = (kind: 'bill' | 'receipt' | 'advance', key: string, mode: ProofMode = 'upi') => `EXISTS (SELECT 1 FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id
  WHERE k.business_id = ? AND k.target_kind = '${kind}' AND k.target_key = ${key} AND k.mode = '${mode}' AND u.status != 'removed')`;
/** The latest screenshot of this item marked wrong (and so removed), as JSON {by, at}; null when none. */
const WRONG = (kind: 'bill' | 'receipt', key: string, bidCol: string, mode: ProofMode) => `(SELECT json_object('by', u.reason_by, 'at', u.reason_at)
  FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id
  WHERE k.business_id = ${bidCol} AND k.target_kind = '${kind}' AND k.target_key = ${key} AND k.mode = '${mode}'
    AND u.status = 'removed' AND u.reason = 'wrong' AND u.reason_by IS NOT NULL ORDER BY u.reason_at DESC LIMIT 1)`;
const wrongOf = (w: string | null): { wrongBy?: string; wrongAt?: number } => {
  if (!w) return {};
  const x = JSON.parse(w) as { by: string; at: number | null };
  return { wrongBy: x.by, ...(x.at != null ? { wrongAt: x.at } : {}) };
};
const keyOf = (kind: 'bill' | 'receipt', mode: ProofMode, id: string) => `${mode === 'card' ? 'c' : ''}${kind === 'bill' ? 'b' : 'r'}:${id}`;

/** UPI and card bills and receipts of these shifts with no proof yet. A booking advance's receipt is proved by its advance. */
export async function openItems(db: DB, bid: string, shiftDays: string[]): Promise<ProofItem[]> {
  if (!shiftDays.length) return [];
  const out: ProofItem[] = [];
  for (const mode of ['upi', 'card'] as const) {
    const bills = await all<{ id: string; bill_no: string; place: string | null; guest: string | null; at: number; shift_day: string; paid: number; wrong: string | null }>(db,
      `SELECT b.id, b.bill_no, b.place, b.guest_name AS guest, b.settled_at AS at, b.shift_day, sum(l.amount_paise) AS paid,
         ${WRONG('bill', 'b.id', 'b.business_id', mode)} AS wrong
       FROM pos_bills b JOIN pos_payment_lines l ON l.bill_id = b.id AND l.mode = ?
       WHERE b.business_id = ? AND b.shift_day IN (${marks(shiftDays)}) AND NOT ${LINKED('bill', 'b.id', mode)}
       GROUP BY b.id`, mode, bid, ...shiftDays, bid);
    const receipts = await all<{ payment_id: string; amount: number; at: number; shift_day: string; name: string | null; phone: string | null; receipt_no: string | null;
        account_kind: string | null; wrong: string | null }>(db,
      `SELECT l.payment_id, ${WRONG('receipt', 'l.payment_id', 'l.business_id', mode)} AS wrong, sum(l.amount_paise) AS amount, min(l.paid_at) AS at, min(l.shift_day) AS shift_day, max(l.debtor_name) AS name,
         max(l.debtor_phone) AS phone, max(json_extract(m.body, '$.receiptNo')) AS receipt_no, max(json_extract(m.body, '$.account.kind')) AS account_kind
       FROM pos_payment_lines l LEFT JOIN pos_messages m ON m.id = l.message_id
       WHERE l.business_id = ? AND l.bill_id IS NULL AND l.mode = ? AND l.kind IN ('receipt', 'advance') AND l.advance_id IS NULL
         AND l.shift_day IN (${marks(shiftDays)}) AND NOT ${LINKED('receipt', 'l.payment_id', mode)}
       GROUP BY l.payment_id`, bid, mode, ...shiftDays, bid);
    out.push(
      ...bills.map((b): ProofItem => ({ kind: 'bill', mode, key: keyOf('bill', mode, b.id), id: b.id, no: b.bill_no, label: b.place ?? b.guest, place: b.place, guest: b.guest,
        phone: null, amountPaise: b.paid, at: b.at, shiftDay: b.shift_day, ...wrongOf(b.wrong) })),
      ...receipts.map((r): ProofItem => ({ kind: 'receipt', mode, key: keyOf('receipt', mode, r.payment_id), id: r.payment_id, no: r.receipt_no, label: r.name,
        ...roomOf(r.account_kind, r.name), phone: r.phone, amountPaise: r.amount, at: r.at, shiftDay: r.shift_day, ...wrongOf(r.wrong) })),
    );
  }
  return out.sort((a, b) => b.at - a.at);
}

/** A receipt's room and guest. The POS names a room account "<room> · <guest>"; other accounts are the guest or credit account. */
function roomOf(accountKind: string | null, name: string | null): { place: string | null; guest: string | null } {
  const cut = name ? name.indexOf(' · ') : -1;
  if (accountKind === 'room' && name && cut > 0) return { place: name.slice(0, cut).trim(), guest: name.slice(cut + 3).trim() || null };
  return { place: null, guest: name };
}

/** Rupees typed as on the screenshot ("1020", "1,020", "₹1020", "1020.00"), in paise; null when it is not an amount. */
export function amountQuery(q: string): number | null {
  const t = q.replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(t);
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : null;
}

/** Credit and room bills of the last shifts (no proof; their money comes in on a receipt), to show a guest's dues. */
async function oweLines(db: DB, bid: string, shiftDays: string[]): Promise<OweLine[]> {
  const rows = await all<{ bill_id: string; bill_no: string; name: string | null; phone: string | null; mode: 'credit' | 'room'; amount: number; shift_day: string }>(db,
    `SELECT b.id AS bill_id, b.bill_no, l.debtor_name AS name, l.debtor_phone AS phone, l.mode, l.amount_paise AS amount, b.shift_day
     FROM pos_payment_lines l JOIN pos_bills b ON b.id = l.bill_id
     WHERE l.business_id = ? AND l.mode IN ('credit', 'room') AND l.shift_day IN (${marks(shiftDays)}) ORDER BY l.paid_at DESC`, bid, ...shiftDays);
  return rows.filter((r) => r.name).map((r) => ({ info: true, tickable: false, id: r.bill_id, no: r.bill_no, name: r.name!, phone: r.phone, mode: r.mode,
    amountPaise: r.amount, shiftDay: r.shift_day }));
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const digitsOf = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

/** A bill or receipt that already has a screenshot, as search shows it. */
export interface ProvedItem { kind: 'bill' | 'receipt'; no: string | null; place: string | null; guest: string | null; amountPaise: number; shiftDay: string | null }
export interface Proved { uploadId: string; status: string; diffPaise: number | null; note: string | null; by: string | null; at: number; amountPaise: number | null; items: ProvedItem[] }

/** Screenshots (not removed, not booking advances) of the bills and receipts of these shifts, with what each covers. */
async function provedOf(db: DB, bid: string, shiftDays: string[]) {
  const rows = await all<{ upload_id: string; status: string; diff_paise: number | null; read_note: string | null; by_name: string | null; created_at: number; total: number | null;
    kind: 'bill' | 'receipt'; amount_paise: number; bill_no: string | null; place: string | null; guest: string | null; shift_day: string | null; r_name: string | null; r_phone: string | null;
    r_no: string | null; r_kind: string | null; r_day: string | null }>(db,
    `SELECT u.id AS upload_id, u.status, u.diff_paise, u.read_note, coalesce(cu.name, u.staff_name) AS by_name, u.created_at, u.amount_paise AS total,
       k.target_kind AS kind, k.amount_paise, b.bill_no, b.place, b.guest_name AS guest, b.shift_day,
       (SELECT max(l.debtor_name) FROM pos_payment_lines l WHERE k.target_kind = 'receipt' AND l.business_id = k.business_id AND l.payment_id = k.target_key) AS r_name,
       (SELECT max(l.debtor_phone) FROM pos_payment_lines l WHERE k.target_kind = 'receipt' AND l.business_id = k.business_id AND l.payment_id = k.target_key) AS r_phone,
       (SELECT min(l.shift_day) FROM pos_payment_lines l WHERE k.target_kind = 'receipt' AND l.business_id = k.business_id AND l.payment_id = k.target_key) AS r_day,
       (SELECT json_extract(m.body, '$.receiptNo') FROM pos_payment_lines l JOIN pos_messages m ON m.id = l.message_id
          WHERE k.target_kind = 'receipt' AND l.business_id = k.business_id AND l.payment_id = k.target_key LIMIT 1) AS r_no,
       (SELECT json_extract(m.body, '$.account.kind') FROM pos_payment_lines l JOIN pos_messages m ON m.id = l.message_id
          WHERE k.target_kind = 'receipt' AND l.business_id = k.business_id AND l.payment_id = k.target_key LIMIT 1) AS r_kind
     FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id AND u.status != 'removed'
     LEFT JOIN users cu ON cu.id = u.created_by
     LEFT JOIN pos_bills b ON k.target_kind = 'bill' AND b.id = k.target_key
     WHERE k.business_id = ? AND k.target_kind IN ('bill', 'receipt') AND u.created_at >= ?
       AND NOT EXISTS (SELECT 1 FROM proof_links a WHERE a.upload_id = u.id AND a.target_kind = 'advance')
     ORDER BY u.created_at DESC LIMIT 2000`, bid, Date.parse(`${shiftDays[shiftDays.length - 1]}T00:00:00+05:30`) - 86_400_000);
  const inWindow = new Set(shiftDays);
  const ups = new Map<string, Proved & { phones: (string | null)[] }>();
  for (const r of rows) {
    const day = r.kind === 'bill' ? r.shift_day : r.r_day;
    if (!day || !inWindow.has(day)) continue;
    const who = r.kind === 'bill' ? { place: r.place, guest: r.guest } : roomOf(r.r_kind, r.r_name);
    const u = ups.get(r.upload_id) ?? { uploadId: r.upload_id, status: r.status, diffPaise: r.diff_paise, note: r.read_note, by: r.by_name, at: r.created_at,
      amountPaise: r.total, items: [], phones: [] };
    u.items.push({ kind: r.kind, no: r.kind === 'bill' ? r.bill_no : r.r_no, ...who, amountPaise: r.amount_paise, shiftDay: day });
    u.phones.push(r.kind === 'receipt' ? r.r_phone : null);
    ups.set(r.upload_id, u);
  }
  return [...ups.values()];
}

/** Search: a name, phone, room, bill or receipt number, or the amount (1 Dec 2026). Guest-wise: what can be ticked, and the guest's dues.
 *  Each group also carries proved (4 Dec 2026): screenshots already added for the guest's bills and receipts, read only. */
export async function search(db: DB, bid: string, q: string, today: string) {
  const query = norm(q);
  const qd = digitsOf(q);
  if (query.length < 2) return { groups: [] };
  const shifts = days(today, SEARCH_DAYS);
  const items = await openItems(db, bid, shifts);
  const owe = await oweLines(db, bid, shifts);
  const proved = await provedOf(db, bid, shifts);
  const amount = amountQuery(q);
  const hit = (...xs: (string | null | undefined)[]) => xs.some((x) => norm(x).includes(query)) || (qd.length >= 4 && xs.some((x) => digitsOf(x).includes(qd)));
  const groups = new Map<string, { name: string; phone: string | null; items: ProofItem[]; owe: OweLine[]; proved: Proved[] }>();
  const g = (name: string | null, phone: string | null) => {
    const k = norm(name) || phone || '—';
    const x = groups.get(k) ?? { name: name ?? '—', phone, items: [], owe: [], proved: [] };
    if (!x.phone && phone) x.phone = phone;
    groups.set(k, x);
    return x;
  };
  for (const i of items) if (hit(i.no, i.label, i.place, i.guest, i.phone) || (amount != null && i.amountPaise === amount)) g(i.guest ?? i.label, i.phone).items.push(i);
  for (const o of owe) if (hit(o.no, o.name, o.phone)) g(o.name, o.phone).owe.push(o);
  // A screenshot is found by any item on it, or by an item's own amount or the screenshot's total.
  const outOf = ({ phones: _p, ...u }: Proved & { phones: unknown[] }): Proved => u;
  for (const u of proved) {
    const at = u.items.findIndex((i, n) => hit(i.no, i.place, i.guest, u.phones[n] as string | null) || (amount != null && i.amountPaise === amount));
    if (at < 0 && !(amount != null && u.amountPaise === amount)) continue;
    const i = u.items[Math.max(at, 0)];
    const x = g(i.guest ?? i.place, (u.phones[Math.max(at, 0)] as string | null) ?? null);
    if (!x.proved.some((p) => p.uploadId === u.uploadId)) x.proved.push(outOf(u));
  }
  // A guest found by a due also shows their open receipts and screenshots, and the other way round.
  for (const x of groups.values()) {
    for (const i of items) if (!x.items.includes(i) && (norm(i.guest ?? i.label) === norm(x.name))) x.items.push(i);
    for (const o of owe) if (!x.owe.includes(o) && norm(o.name) === norm(x.name)) x.owe.push(o);
    for (const u of proved) if (!x.proved.some((p) => p.uploadId === u.uploadId) && u.items.some((i) => norm(i.guest ?? i.place) === norm(x.name))) x.proved.push(outOf(u));
  }
  return { groups: [...groups.values()].slice(0, 20) };
}

// ----- uploads

interface UploadRow {
  id: string; by_name: string | null; created_at: number; how: string; shift_day: string; ticked_paise: number; read_status: string;
  amount_paise: number | null; transfer: string | null; payee: string | null; utr: string | null; doc_at: number | null; read_note: string | null; status: string;
  diff_paise: number | null; reason: string | null; reason_at: number | null; closed_at: number | null; close_note: string | null; closed_by_name: string | null;
  links: string | null; advance: number; mode: ProofMode; card_approval: string | null; card_last4: string | null; staff_note: string | null; remark: string | null;
  first_paise: number | null; first_note: string | null; shots: string | null;
}
type ShotOut = { amountPaise: number | null; at: number; status: 'reading' | 'read' | 'unreadable'; note: string | null };
const shotStatus = (readStatus: string, amount: number | null): ShotOut['status'] =>
  readStatus === 'waiting' || readStatus === 'reading' ? 'reading' : readStatus === 'failed' || amount == null ? 'unreadable' : 'read';

export type Upload = Awaited<ReturnType<typeof uploadsOf>>[number];

export async function uploadsOf(db: DB, bid: string, where: string, ...args: unknown[]) {
  const rows = await all<UploadRow>(db, `SELECT u.id, coalesce(cu.name, u.staff_name) AS by_name, u.created_at, u.how, u.shift_day, u.ticked_paise, u.read_status,
      u.amount_paise, u.transfer, u.payee, u.utr, u.doc_at, u.read_note, u.status, u.diff_paise, u.reason, u.reason_at, u.closed_at, u.close_note, xu.name AS closed_by_name,
      u.mode, u.card_approval, u.card_last4, u.staff_note, u.remark, u.first_paise, u.first_note,
      (SELECT json_group_array(json_object('amountPaise', x.amount_paise, 'at', x.created_at, 'readStatus', x.read_status, 'note', x.read_note))
         FROM (SELECT * FROM proof_shots x WHERE x.upload_id = u.id ORDER BY x.n) x) AS shots,
      EXISTS (SELECT 1 FROM proof_links a WHERE a.upload_id = u.id AND a.target_kind = 'advance') AS advance,
      (SELECT json_group_array(json_object('kind', k.target_kind, 'mode', k.mode, 'id', k.target_key, 'amountPaise', k.amount_paise,
          'no', CASE k.target_kind WHEN 'bill' THEN (SELECT b.bill_no FROM pos_bills b WHERE b.id = k.target_key)
                     WHEN 'advance' THEN (SELECT x.booking_no FROM pos_booking_advances x WHERE x.business_id = k.business_id AND x.advance_id = k.target_key)
                     ELSE (SELECT json_extract(m.body, '$.receiptNo') FROM pos_payment_lines l JOIN pos_messages m ON m.id = l.message_id WHERE l.payment_id = k.target_key AND l.business_id = k.business_id LIMIT 1) END,
          'label', CASE k.target_kind WHEN 'bill' THEN (SELECT coalesce(b.place, b.guest_name) FROM pos_bills b WHERE b.id = k.target_key)
                     WHEN 'advance' THEN (SELECT x.guest_name FROM pos_booking_advances x WHERE x.business_id = k.business_id AND x.advance_id = k.target_key)
                     ELSE (SELECT l.debtor_name FROM pos_payment_lines l WHERE l.payment_id = k.target_key AND l.business_id = k.business_id LIMIT 1) END,
          'guest', CASE k.target_kind WHEN 'bill' THEN (SELECT b.guest_name FROM pos_bills b WHERE b.id = k.target_key) END,
          'place', CASE k.target_kind WHEN 'bill' THEN (SELECT b.place FROM pos_bills b WHERE b.id = k.target_key) END))
       FROM proof_links k WHERE k.upload_id = u.id) AS links
     FROM proof_uploads u LEFT JOIN users cu ON cu.id = u.created_by LEFT JOIN users xu ON xu.id = u.closed_by
     WHERE u.business_id = ? AND ${where} ORDER BY u.created_at DESC LIMIT 200`, bid, ...args);
  return rows.map((r) => ({ id: r.id, by: r.by_name, at: r.created_at, how: r.how, shiftDay: r.shift_day, tickedPaise: r.ticked_paise,
    // mode: card for a card slip; else how the money came (upi or bank).
    readStatus: r.read_status, amountPaise: r.amount_paise, mode: r.mode === 'card' ? 'card' : r.transfer, cardLast4: r.card_last4, cardApproval: r.card_approval, payee: r.payee, utr: r.utr, docAt: r.doc_at, note: r.read_note, status: r.status,
    diffPaise: r.diff_paise, reason: r.reason, reasonAt: r.reason_at, closedAt: r.closed_at, closeNote: r.close_note, closedBy: r.closed_by_name, advance: !!r.advance,
    staffNote: r.staff_note, remark: r.remark,
    // Screenshots in the order sent (2 Dec 2026); amountPaise above is their sum.
    shots: shotsOut(r),
    // A bill's guest and table or room apart (3 Dec 2026, for the Staff app); receipts and advances keep their label only.
    items: (JSON.parse(r.links ?? '[]') as { kind: string; mode: ProofMode; id: string; amountPaise: number; no: string | null; label: string | null; guest: string | null; place: string | null }[])
      .map(({ guest, place, ...i }) => (i.kind === 'bill' ? { ...i, guest, place } : i)) }));
}

type ShotRow = Pick<UploadRow, 'read_status' | 'amount_paise' | 'first_paise' | 'first_note' | 'read_note' | 'created_at' | 'shots'>;
function shotsOut(r: ShotRow): ShotOut[] {
  const extra = JSON.parse(r.shots ?? '[]') as { amountPaise: number | null; at: number; readStatus: string; note: string | null }[];
  const firstPaise = extra.length ? r.first_paise : r.amount_paise;
  const firstNote = extra.length ? r.first_note : r.read_note;
  return [{ amountPaise: firstPaise, at: r.created_at, status: shotStatus(r.read_status, firstPaise), note: firstNote },
    ...extra.map((x) => ({ amountPaise: x.amountPaise, at: x.at, status: shotStatus(x.readStatus, x.amountPaise), note: x.note }))];
}

/** What staff see: this shift's open items and screenshots (booking advances are listed apart). */
export async function deskView(db: DB, bid: string, shiftDay: string, reviewer: boolean, reader?: Reader) {
  const waiting = await openItems(db, bid, [shiftDay]);
  // The Owner and Accountant also see what is still open from the last week.
  const listed = (await uploadsOf(db, bid, `(u.shift_day = ? OR (? AND u.shift_day >= ? AND u.status IN ('needs', 'explained')))`,
    shiftDay, reviewer ? 1 : 0, addDays(shiftDay, -(SEARCH_DAYS - 1)))).filter((u) => reviewer || !u.advance);
  // Threads (1 Dec 2026): how many messages, and how many this reader has not seen.
  const counts = reader ? await threadCounts(db, bid, 'upload', listed.map((u) => u.id), reader) : null;
  const uploads = listed.map((u) => (counts ? { ...u, ...counts(u.id) } : u));
  return {
    shiftDay,
    waiting,
    reading: uploads.filter((u) => u.status === 'reading'),
    needs: uploads.filter((u) => u.status === 'needs' || (reviewer && u.status === 'explained')),
    done: uploads.filter((u) => ['matched', 'roundoff', 'closed'].includes(u.status) || (!reviewer && u.status === 'explained')),
  };
}

export const djuboNote = (readPaise: number) => `Correct the amount in Djubo to ${rupees(readPaise)}.`;
/** Several bookings on one screenshot (4 Dec 2026): the total against the bookings' sum. */
export const bookingsNote = (readPaise: number, bookingsPaise: number) =>
  `Screenshot ${rupees(readPaise)}, bookings ${rupees(bookingsPaise)}. Correct an amount in Djubo or add another screenshot.`;
const advNote = (readPaise: number, bookingsPaise: number, n: number) => (n > 1 ? bookingsNote(readPaise, bookingsPaise) : djuboNote(readPaise));
/** The booking advances on an upload still to be paid for (not cancelled, an amount), with their sum. */
async function linkedAdvances(db: DB, uploadId: string) {
  const rows = await all<{ advance_id: string; amount_paise: number; receipt_payment_id: string | null }>(db,
    `SELECT a.advance_id, a.amount_paise, a.receipt_payment_id FROM proof_links k JOIN pos_booking_advances a ON a.business_id = k.business_id AND a.advance_id = k.target_key
     WHERE k.upload_id = ? AND k.target_kind = 'advance' AND a.cancelled = 0 AND a.amount_paise > 0`, uploadId);
  return { rows, n: rows.length, sum: rows.reduce((t, r) => t + r.amount_paise, 0) };
}
const rupees = (p: number) => `₹${Math.trunc(p / 100).toLocaleString('en-IN')}${p % 100 ? `.${String(p % 100).padStart(2, '0')}` : ''}`;

/** The booking team's list: each advance with where it stands. Confirmed ones stay a week after their receipt. */
export async function advancesView(db: DB, bid: string, reader?: Reader) {
  const t = now();
  const rows = await all<{ advance_id: string; booking_no: string; guest_name: string; guest_phone: string | null; room: string | null; stay_from: string | null;
    stay_to: string | null; adv_paise: number; entered_at: number; receipt_at: number | null; up_id: string | null; up_status: string | null; up_note: string | null;
    up_transfer: string | null; up_amount: number | null; up_staff_note: string | null } & ShotRow>(db,
    `SELECT a.advance_id, a.booking_no, a.guest_name, a.guest_phone, a.room, a.stay_from, a.stay_to, a.amount_paise AS adv_paise, a.entered_at, a.receipt_at,
       u.id AS up_id, u.status AS up_status, u.read_note AS up_note, u.transfer AS up_transfer, u.amount_paise AS up_amount, u.staff_note AS up_staff_note,
       u.read_status, u.amount_paise, u.first_paise, u.first_note, u.read_note, u.created_at,
       (SELECT json_group_array(json_object('amountPaise', x.amount_paise, 'at', x.created_at, 'readStatus', x.read_status, 'note', x.read_note))
          FROM (SELECT * FROM proof_shots x WHERE x.upload_id = u.id ORDER BY x.n) x) AS shots
     FROM pos_booking_advances a
     LEFT JOIN proof_uploads u ON u.id = (SELECT k.upload_id FROM proof_links k JOIN proof_uploads x ON x.id = k.upload_id
       WHERE k.business_id = a.business_id AND k.target_kind = 'advance' AND k.target_key = a.advance_id AND x.status != 'removed' ORDER BY x.created_at DESC LIMIT 1)
     WHERE a.business_id = ? AND a.cancelled = 0 AND a.amount_paise > 0 AND (a.receipt_at IS NULL OR a.receipt_at >= ?)
     ORDER BY a.entered_at DESC LIMIT 200`, bid, t - SEARCH_DAYS * 86_400_000);
  const counts = reader ? await threadCounts(db, bid, 'advance', rows.map((r) => r.advance_id), reader) : null;
  return rows.map((r) => {
    const status = !r.up_id ? 'waiting' : r.up_status === 'reading' ? 'reading' : r.up_status === 'pending' ? 'pending'
      : r.up_status === 'matched' || r.up_status === 'closed' ? 'confirmed' : 'needs';
    return { kind: 'advance' as const, id: r.advance_id, bookingNo: r.booking_no, guestName: r.guest_name, phone: r.guest_phone, room: r.room,
      stayFrom: r.stay_from, stayTo: r.stay_to, amountPaise: r.adv_paise, at: r.entered_at, status,
      // The note staff wrote on the advance's latest screenshot (1 Dec 2026).
      staffNote: r.up_staff_note, ...(counts ? counts(r.advance_id) : {}),
      // readPaise is the upload's total (the sum of its screenshots); shots as on the desk (4 Dec 2026). Advances on one
      // screenshot share its uploadId.
      ...(status === 'pending' || status === 'needs' ? { note: r.up_note, uploadId: r.up_id, readPaise: r.up_amount, shots: shotsOut(r) } : {}),
      // The screenshot of a confirmed or still-reading advance too, so the Staff app's Done tab can open it (2 Dec 2026).
      ...(status === 'confirmed' || status === 'reading' ? { uploadId: r.up_id } : {}),
      ...(status === 'confirmed' ? { mode: r.up_transfer ?? 'upi' } : {}) };
  });
}

/** Advances Bookr confirmed whose receipt the POS has not sent yet: it issues one for each. Several bookings on one screenshot
 *  are confirmed when its total equals their sum, each with its own amount (same UTR and payee on each). */
export async function confirmedAdvances(db: DB, bid: string) {
  const rows = await all<{ advance_id: string; amount_paise: number; transfer: string | null; payee: string | null; utr: string | null; read_at: number | null }>(db,
    `SELECT a.advance_id, a.amount_paise, u.transfer, u.payee, u.utr, coalesce(u.closed_at, u.read_at) AS read_at
     FROM pos_booking_advances a
     JOIN proof_links k ON k.business_id = a.business_id AND k.target_kind = 'advance' AND k.target_key = a.advance_id
     JOIN proof_uploads u ON u.id = k.upload_id AND u.status IN ('matched', 'closed')
       AND u.amount_paise = (SELECT sum(b.amount_paise) FROM proof_links k2 JOIN pos_booking_advances b ON b.business_id = k2.business_id AND b.advance_id = k2.target_key
         WHERE k2.upload_id = u.id AND k2.target_kind = 'advance' AND b.cancelled = 0 AND b.amount_paise > 0)
     WHERE a.business_id = ? AND a.cancelled = 0 AND a.receipt_payment_id IS NULL
     ORDER BY a.entered_at`, bid);
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.advance_id) && seen.add(r.advance_id)).map((r) => ({ advanceId: r.advance_id, amountPaise: r.amount_paise,
    mode: (r.transfer ?? 'upi') as 'upi' | 'bank', payee: r.payee, utr: r.utr, confirmedAt: r.read_at }));
}

export class ProofError extends Error {
  constructor(public status: 400 | 404 | 409, message: string) { super(message); }
}

/** Parses "b:<billId>,r:<paymentId>,cb:<billId>,cr:<paymentId>,a:<advanceId>" (cb/cr: the card part). */
export function parseItems(raw: string) {
  const wanted = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!wanted.length) throw new ProofError(400, 'Tick what this payment is for.');
  if (wanted.length > MAX_ITEMS) throw new ProofError(400, `Up to ${MAX_ITEMS} can be ticked for one screenshot.`);
  return wanted;
}

/** Checks what was ticked is in the list, stores the file, links it, and queues it for reading. */
export async function addUpload(env: Env, bid: string, by: Adder, wanted: string[], how: 'camera' | 'upload', bytes: Uint8Array, type: string) {
  const db = env.DB;
  const today = shiftDayOf(now());
  let links: { kind: 'bill' | 'receipt' | 'advance'; id: string; amountPaise: number }[];
  let mode: ProofMode = 'upi';
  const advances = wanted.filter((w) => w.startsWith('a:'));
  if (advances.length) {
    // Booking advances go on their own screenshot; several bookings paid in one transfer go together (4 Dec 2026).
    if (advances.length !== wanted.length) throw new ProofError(400, 'Tick booking advances apart from bills and receipts.');
    links = [];
    for (const w of advances) {
      const id = w.slice(2);
      const a = await one<{ amount_paise: number }>(db, `SELECT amount_paise FROM pos_booking_advances WHERE business_id = ? AND advance_id = ? AND cancelled = 0
        AND amount_paise > 0 AND receipt_payment_id IS NULL AND NOT ${LINKED('advance', 'advance_id')}`, bid, id, bid);
      if (!a) throw new ProofError(409, advances.length > 1 ? 'A booking ticked already has a screenshot or is not in the list any more. Refresh.'
        : 'This booking already has a screenshot or is not in the list any more. Refresh.');
      links.push({ kind: 'advance', id, amountPaise: a.amount_paise });
    }
  } else {
    // Only what is in the list can be ticked: a UPI or card bill or receipt of the last week, without proof.
    const open = await openItems(db, bid, days(today, SEARCH_DAYS));
    const byKey = new Map(open.map((i) => [i.key, i]));
    const items = wanted.map((w) => byKey.get(w));
    if (items.some((i) => !i)) throw new ProofError(409, 'Something ticked already has proof or is not in the list any more. Refresh and tick again.');
    // One photo is either a UPI screenshot or a card slip.
    if (new Set(items.map((i) => i!.mode)).size > 1) throw new ProofError(400, 'Tick UPI and card apart: one photo is a UPI screenshot or a card slip.');
    mode = items[0]!.mode;
    links = items.map((i) => ({ kind: i!.kind, id: i!.id, amountPaise: i!.amountPaise }));
  }
  const ticked = links.reduce((s, l) => s + l.amountPaise, 0);
  const id = newId();
  const key = `${bid}/proof-${id}`;
  await env.UPLOADS.put(key, bytes, { httpMetadata: { contentType: type } });
  const t = now();
  const userId = 'userId' in by ? by.userId : null;
  const staff = 'staff' in by ? by.staff : null;
  const staffPhone = 'staff' in by ? by.staffPhone : null;
  try {
    await db.batch([
      stmt(db, `INSERT INTO proof_uploads (id, business_id, created_by, staff_name, staff_phone, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, bid, userId, staff, staffPhone, t, how, key, type, bytes.length, today, ticked, mode),
      ...links.map((l) => stmt(db, `INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (?, ?, ?, ?, ?, ?)`,
        id, bid, l.kind, l.id, l.amountPaise, mode)),
      stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.add', 'proof_uploads', ?, NULL, ?, ?)`,
        bid, userId, id, JSON.stringify({ how, mode, tickedPaise: ticked, items: wanted, ...(staff ? { by: `Staff app · ${staff}` } : {}) }), t),
    ]);
  } catch (err) {
    await env.UPLOADS.delete(key);
    throw err;
  }
  // Two people ticking the same thing at the same moment: the later one gives way.
  const clash = await one<{ x: number }>(db, `SELECT 1 AS x FROM proof_links k JOIN proof_links o ON o.business_id = k.business_id AND o.target_kind = k.target_kind
      AND o.target_key = k.target_key AND o.mode = k.mode AND o.upload_id != k.upload_id
    JOIN proof_uploads ou ON ou.id = o.upload_id AND ou.status != 'removed' AND ou.created_at <= ?
    WHERE k.upload_id = ? LIMIT 1`, t, id);
  if (clash) {
    await stmt(db, 'DELETE FROM proof_uploads WHERE id = ?', id).run();
    await env.UPLOADS.delete(key);
    throw new ProofError(409, 'Someone else just added proof for one of these. Refresh and tick again.');
  }
  return { id, tickedPaise: ticked };
}

export const REASONS = {
  tip: 'Tip',
  other_receipt: 'Also pays something else: a receipt is being taken in the POS',
  discount: 'Discount',
  part_cash: 'Part paid in cash',
  other_slip: 'Rest paid on another slip or screenshot',
  wrong: 'Wrong screenshot',
} as const;
export type Reason = keyof typeof REASONS;

/** Staff say why a screenshot differs. Wrong screenshot puts its ticks back in the list; a booking advance takes no other reason. */
export async function giveReason(db: DB, bid: string, uploadId: string, reason: string, by: { userId: string | null; name: string }, note: string | null,
  remark: string | null = null) {
  if (!(reason in REASONS)) throw new ProofError(400, 'Choose why.');
  const u = await one<{ status: string; advance: number }>(db, `SELECT status, EXISTS (SELECT 1 FROM proof_links k WHERE k.upload_id = u.id AND k.target_kind = 'advance') AS advance
    FROM proof_uploads u WHERE id = ? AND business_id = ?`, uploadId, bid);
  if (!u) throw new ProofError(404, 'Screenshot not found.');
  if (u.advance && reason !== 'wrong') throw new ProofError(400, 'For a booking advance, correct the amount in Djubo, or mark the wrong screenshot.');
  if (!(u.status === 'needs' || (u.advance && u.status === 'pending'))) throw new ProofError(409, 'This screenshot does not need a reason now. Refresh.');
  const status = reason === 'wrong' ? 'removed' : 'explained';
  const t = now();
  await db.batch([
    stmt(db, `UPDATE proof_uploads SET status = ?, reason = ?, reason_by = ?, reason_at = ?, close_note = coalesce(?, close_note), remark = ? WHERE id = ? AND status = ?`,
      status, reason, by.name, t, note, remark, uploadId, u.status),
    stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.reason', 'proof_uploads', ?, ?, ?, ?)`,
      bid, by.userId, uploadId, JSON.stringify({ status: u.status }), JSON.stringify({ status, reason, note, remark, by: by.name }), t),
  ]);
  return { status };
}

/** Decides a desk screenshot once read: what was read against what was ticked. */
export function decide(read: { amountPaise: number | null; failed: boolean; kind: string; notes: string[] }, tickedPaise: number, sameUtr: boolean,
  mode: ProofMode = 'upi'): { status: 'matched' | 'roundoff' | 'needs'; diff: number | null; note: string | null } {
  const bad = problem(read, sameUtr, mode);
  if (bad) return { status: 'needs', diff: read.amountPaise == null || bad.diffless ? null : read.amountPaise - tickedPaise, note: bad.note };
  const diff = read.amountPaise! - tickedPaise;
  if (diff === 0) return { status: 'matched', diff, note: read.notes.join(' ') || null };
  if (Math.abs(diff) <= ROUND_OFF_PAISE) return { status: 'roundoff', diff, note: read.notes.join(' ') || null };
  return { status: 'needs', diff, note: read.notes.join(' ') || null };
}

/** Decides a booking advance: only an exact match is confirmed; any difference waits for Djubo to be corrected. */
export function decideAdvance(read: { amountPaise: number | null; failed: boolean; kind: string; notes: string[] }, advancePaise: number, sameUtr: boolean, n = 1):
  { status: 'matched' | 'pending' | 'needs'; diff: number | null; note: string | null } {
  const bad = problem(read, sameUtr);
  if (bad) return { status: 'needs', diff: null, note: bad.note };
  const diff = read.amountPaise! - advancePaise;
  return diff === 0 ? { status: 'matched', diff, note: null } : { status: 'pending', diff, note: advNote(read.amountPaise!, advancePaise, n) };
}

function problem(read: { amountPaise: number | null; failed: boolean; kind: string }, sameUtr: boolean, mode?: ProofMode): { note: string; diffless?: boolean } | null {
  if (mode === 'card') {
    if (read.kind === 'upi') return { note: 'This is a UPI screenshot, not a card slip.', diffless: true };
    if (read.kind !== 'card') return { note: 'This does not look like a card slip.', diffless: true };
    if (read.failed) return { note: 'The slip shows a declined charge. Take the payment again.', diffless: true };
    if (!read.amountPaise) return { note: 'The amount could not be read.', diffless: true };
    if (sameUtr) return { note: 'The same approval code and amount are on an earlier slip.', diffless: true };
    return null;
  }
  if (read.failed) return { note: 'The screenshot shows a failed or pending payment.', diffless: true };
  if (mode === 'upi' && read.kind === 'card') return { note: 'This is a card slip, not a UPI screenshot.', diffless: true };
  if (read.kind !== 'upi' && read.kind !== 'card') return { note: 'This does not look like a payment screenshot.', diffless: true };
  if (!read.amountPaise) return { note: 'The amount could not be read.', diffless: true };
  if (sameUtr) return { note: 'The same UPI reference is on an earlier screenshot.' };
  return null;
}

/** A booking advance changed (amount corrected in Djubo, or cancelled): check its screenshot again, against the sum of every
 *  booking on it still open (a cancelled one drops out). Nothing changes once a receipt was issued for any of them. */
export async function recheckAdvance(db: DB, bid: string, advanceId: string) {
  const ups = await all<{ id: string; status: string; amount_paise: number; shots: number }>(db, `SELECT u.id, u.status, u.amount_paise,
      (SELECT count(*) FROM proof_shots x WHERE x.upload_id = u.id) AS shots FROM proof_uploads u
    JOIN proof_links k ON k.upload_id = u.id AND k.target_kind = 'advance' AND k.target_key = ?
    WHERE u.business_id = ? AND u.status IN ('matched', 'pending') AND u.amount_paise IS NOT NULL`, advanceId, bid);
  for (const u of ups) {
    const adv = await linkedAdvances(db, u.id);
    if (!adv.n || adv.rows.some((r) => r.receipt_payment_id)) continue;
    const diff = u.amount_paise - adv.sum;
    const status = diff === 0 ? 'matched' : 'pending';
    if (status === u.status && u.status === 'matched') continue;
    await db.batch([
      stmt(db, `UPDATE proof_uploads SET status = ?, diff_paise = ?, ticked_paise = ?, read_note = ? WHERE id = ?`,
        status, diff, adv.sum, diff === 0 ? null : advNote(u.amount_paise, adv.sum, adv.n), u.id),
      ...adv.rows.map((r) => stmt(db, `UPDATE proof_links SET amount_paise = ? WHERE upload_id = ? AND target_kind = 'advance' AND target_key = ?`, r.amount_paise, u.id, r.advance_id)),
    ]);
  }
}

// ----- reading queue

const STALE_MS = 5 * 60_000;
const MAX_TRIES = 3;
const PARALLEL = 3;
const DAILY = 300;

/** The WhatsApp reading, plus whether the money came by UPI or by bank transfer. */
const ProofReading = WaReading.extend({
  transfer: z.enum(['upi', 'bank']).nullable().describe('upi: a UPI payment. bank: a bank transfer by NEFT, IMPS or RTGS (a bank\'s transfer confirmation or slip). null if not a payment.'),
});
type ProofReading = z.infer<typeof ProofReading>;

const instructions = (createdAt: number, mode: ProofMode = 'upi') => [
  ...(mode === 'card' ? ['Staff say this is a card machine charge slip (or a photo of the card machine\'s screen). Read it as kind card: the amount, APPROVED or DECLINED, the approval code, the card\'s last 4 digits, the date and time.'] : []),
  'This image is a payment screenshot added by hotel staff in Goa, India, as proof that a guest paid: usually a UPI payment screen (Paytm, Google Pay, PhonePe, a bank app, or a photo of a phone showing one), sometimes a bank transfer confirmation (NEFT, IMPS or RTGS) or a card machine slip.',
  'Read a bank transfer confirmation as kind upi: its amount, date, time, the bank reference (UTR) in utr, the bank in app, the receiving account (name, and account number or its last digits) in payee_name and payee_vpa, and set transfer to bank.',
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
  const waiting = await all<{ id: string; business_id: string; file_key: string; media_type: PageImage['mediaType']; created_at: number; ticked_paise: number; read_tries: number;
      mode: ProofMode }>(db,
    `SELECT id, business_id, file_key, media_type, created_at, ticked_paise, read_tries, mode FROM proof_uploads WHERE read_status = 'waiting' ORDER BY created_at LIMIT ?`, take);
  let read = 0, failed = 0;
  const got: { u: (typeof waiting)[number]; r: { data: ProofReading; model: string } }[] = [];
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
      got.push({ u, r: await readWithClaude(env, { bytes: new Uint8Array(await obj.arrayBuffer()), mediaType: u.media_type }, instructions(u.created_at, u.mode), ProofReading) });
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
  // Then one at a time, oldest first, so a UPI reference (or a card slip's approval code) on two photos is caught even when both were read together.
  for (const { u, r } of got.sort((a, b) => a.u.created_at - b.u.created_at)) {
    const s = settle(r.data, u.created_at);
    const card = s.kind === 'card';
    const same = card
      ? (s.cardApproval && s.amountPaise ? await one(db, `SELECT 1 AS x FROM proof_uploads WHERE business_id = ? AND id != ? AND card_approval = ? AND amount_paise = ? AND status != 'removed'`,
        u.business_id, u.id, s.cardApproval, s.amountPaise) : null)
      : s.utr ? await one(db, `SELECT 1 AS x FROM proof_uploads WHERE business_id = ? AND id != ? AND utr = ? AND status != 'removed'
          UNION ALL SELECT 1 FROM proof_shots x JOIN proof_uploads p ON p.id = x.upload_id AND p.status != 'removed' WHERE x.business_id = ? AND x.upload_id != ? AND x.utr = ? LIMIT 1`,
        u.business_id, u.id, s.utr, u.business_id, u.id, s.utr) : null;
    const read1 = { amountPaise: s.amountPaise, failed: s.failed, kind: s.kind, notes: s.notes };
    const linked = await linkedAdvances(db, u.id);
    const adv = linked.n ? { amount_paise: linked.sum } : null;
    const out = adv ? decideAdvance(read1, adv.amount_paise, !!same, linked.n) : decide(read1, u.ticked_paise, !!same, u.mode);
    const transfer = card ? null : r.data.transfer ?? (s.kind === 'upi' ? 'upi' : null);
    // More screenshots were added while this one was being read: the total decides, below.
    const more = !!(await one(db, 'SELECT 1 AS x FROM proof_shots WHERE upload_id = ? LIMIT 1', u.id));
    const payee = card ? null : r.data.upi?.payee_vpa?.trim() || r.data.upi?.payee_name?.trim() || null;
    await stmt(db, `UPDATE proof_uploads SET read_status = 'read', read_at = ?, read_json = ?, amount_paise = ?, transfer = ?, payee = ?, utr = ?, doc_at = ?, read_note = ?,
      card_approval = ?, card_last4 = ?, status = CASE WHEN status = 'reading' THEN ? ELSE status END, diff_paise = ?, ticked_paise = ?, first_paise = ?, first_note = ? WHERE id = ?`,
      now(), JSON.stringify({ model: r.model, reading: r.data }), s.amountPaise, transfer, payee, card ? null : s.utr, s.docAt, out.note,
      card ? s.cardApproval : null, card ? s.cardLast4 : null, more ? 'reading' : out.status, more ? null : out.diff, adv ? adv.amount_paise : u.ticked_paise,
      s.amountPaise, problem(read1, !!same, u.mode)?.note ?? null, u.id).run();
    if (more) await rematch(db, u.id);
    read += 1;
  }
  const shots = await runShotQueue(env, DAILY - done - read - failed);
  return { read: read + shots.read, failed: failed + shots.failed };
}

// ----- more than one screenshot for one payment (2 Dec 2026; POS side fa5cb26)

export const MAX_SHOTS = 6;

/** Adds screenshot 2..6 to an upload that is still being read or needs staff. It is read in the background like the first. */
export async function addShot(env: Env, bid: string, uploadId: string, by: Adder, how: 'camera' | 'upload', bytes: Uint8Array, type: string) {
  const db = env.DB;
  const u = await one<{ status: string; advance: number; n: number }>(db, `SELECT u.status,
      EXISTS (SELECT 1 FROM proof_links k WHERE k.upload_id = u.id AND k.target_kind = 'advance') AS advance,
      (SELECT count(*) FROM proof_shots x WHERE x.upload_id = u.id) AS n
    FROM proof_uploads u WHERE u.id = ? AND u.business_id = ?`, uploadId, bid);
  if (!u) throw new ProofError(404, 'Screenshot not found.');
  // A booking advance takes more screenshots while it is still pending too (4 Dec 2026).
  if (!(u.status === 'reading' || u.status === 'needs' || (u.advance && u.status === 'pending'))) throw new ProofError(409, 'This payment is already settled. Refresh.');
  if (u.n + 1 >= MAX_SHOTS) throw new ProofError(409, `At most ${MAX_SHOTS} screenshots for one payment.`);
  const id = newId();
  const n = u.n + 2;
  const key = `${bid}/proof-${uploadId}-${n}`;
  await env.UPLOADS.put(key, bytes, { httpMetadata: { contentType: type } });
  const t = now();
  const userId = 'userId' in by ? by.userId : null;
  const staff = 'staff' in by ? by.staff : null;
  try {
    await db.batch([
      stmt(db, `INSERT INTO proof_shots (id, upload_id, business_id, n, created_by, staff_name, staff_phone, created_at, how, file_key, media_type, size_bytes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, uploadId, bid, n, userId, staff, 'staff' in by ? by.staffPhone : null, t, how, key, type, bytes.length),
      // Back to reading until every screenshot is read; the total is matched then.
      stmt(db, `UPDATE proof_uploads SET status = 'reading', diff_paise = NULL WHERE id = ? AND status IN ('reading', 'needs', 'pending')`, uploadId),
      stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.shot', 'proof_uploads', ?, ?, ?, ?)`,
        bid, userId, uploadId, JSON.stringify({ status: u.status }), JSON.stringify({ shot: n, how, ...(staff ? { by: `Staff app · ${staff}` } : {}) }), t),
    ]);
  } catch (err) {
    await env.UPLOADS.delete(key);
    if (String(err).includes('UNIQUE')) throw new ProofError(409, 'Another screenshot was just added. Refresh.');
    throw err;
  }
  return (await uploadsOf(db, bid, 'u.id = ?', uploadId))[0];
}

/** The file of screenshot n (1 = the upload's own). */
export async function shotFile(db: DB, bid: string, uploadId: string, n: number): Promise<string | null> {
  if (n <= 1) return (await one<{ file_key: string }>(db, 'SELECT file_key FROM proof_uploads WHERE id = ? AND business_id = ?', uploadId, bid))?.file_key ?? null;
  return (await one<{ file_key: string }>(db, 'SELECT file_key FROM proof_shots WHERE upload_id = ? AND business_id = ? AND n = ?', uploadId, bid, n))?.file_key ?? null;
}

/** Reads waiting extra screenshots, then matches each upload whose screenshots are all read. */
async function runShotQueue(env: Env, room: number): Promise<{ read: number; failed: number }> {
  const db = env.DB;
  await stmt(db, `UPDATE proof_shots SET read_status = 'waiting' WHERE read_status = 'reading' AND read_started_at < ?`, now() - STALE_MS).run();
  const take = Math.min(room, PARALLEL);
  if (take <= 0) return { read: 0, failed: 0 };
  const waiting = await all<{ id: string; upload_id: string; file_key: string; media_type: PageImage['mediaType']; created_at: number; read_tries: number; mode: ProofMode }>(db,
    `SELECT x.id, x.upload_id, x.file_key, x.media_type, x.created_at, x.read_tries, u.mode FROM proof_shots x JOIN proof_uploads u ON u.id = x.upload_id
     WHERE x.read_status = 'waiting' ORDER BY x.created_at LIMIT ?`, take);
  let read = 0, failed = 0;
  const touched = new Set<string>();
  await Promise.all(waiting.map(async (x) => {
    const claim = await stmt(db, `UPDATE proof_shots SET read_status = 'reading', read_started_at = ? WHERE id = ? AND read_status = 'waiting'`, now(), x.id).run();
    if (!claim.meta.changes) return;
    touched.add(x.upload_id);
    const obj = await env.UPLOADS.get(x.file_key);
    if (!obj) {
      failed += 1;
      await stmt(db, `UPDATE proof_shots SET read_status = 'failed', read_at = ?, read_note = 'The file is missing from storage.' WHERE id = ?`, now(), x.id).run();
      return;
    }
    try {
      const r = await readWithClaude(env, { bytes: new Uint8Array(await obj.arrayBuffer()), mediaType: x.media_type }, instructions(x.created_at, x.mode), ProofReading);
      const s = settle(r.data, x.created_at);
      const card = s.kind === 'card';
      await stmt(db, `UPDATE proof_shots SET read_status = 'read', read_at = ?, read_json = ?, amount_paise = ?, transfer = ?, payee = ?, utr = ?, doc_at = ?,
          card_approval = ?, card_last4 = ? WHERE id = ?`,
        now(), JSON.stringify({ model: r.model, reading: r.data }), s.amountPaise, card ? null : r.data.transfer ?? (s.kind === 'upi' ? 'upi' : null),
        card ? null : r.data.upi?.payee_vpa?.trim() || r.data.upi?.payee_name?.trim() || null, card ? null : s.utr, s.docAt,
        card ? s.cardApproval : null, card ? s.cardLast4 : null, x.id).run();
      read += 1;
    } catch (e) {
      failed += 1;
      const err = e instanceof OcrError ? e : new OcrError(502, 'Reading failed unexpectedly.');
      if (!(e instanceof OcrError)) console.error('proof shot read', e);
      const tries = x.read_tries + (err.free ? 0 : 1);
      const last = !err.free && (tries >= MAX_TRIES || err.status === 400);
      await stmt(db, `UPDATE proof_shots SET read_status = ?, read_tries = ?, read_at = ?, read_note = ? WHERE id = ?`,
        last ? 'failed' : 'waiting', tries, last ? now() : null, `Could not read the screenshot: ${err.message.slice(0, 200)}`, x.id).run();
    }
  }));
  for (const id of touched) await rematch(db, id);
  return { read, failed };
}

/**
 * Matches an upload with more than one screenshot, once all are read: each must be a good payment (as one screenshot
 * is checked), with no UPI reference or card approval used elsewhere or twice in it; then their sum is matched against
 * what was ticked, as before (equal: matched; within ₹50: round-off; else Needs you).
 */
export async function rematch(db: DB, uploadId: string) {
  const u = await one<{ business_id: string; status: string; read_status: string; read_json: string | null; created_at: number; ticked_paise: number; mode: ProofMode;
      utr: string | null; card_approval: string | null; amount_paise: number | null; first_paise: number | null }>(db,
    `SELECT business_id, status, read_status, read_json, created_at, ticked_paise, mode, utr, card_approval, amount_paise, first_paise FROM proof_uploads WHERE id = ?`, uploadId);
  if (!u || !['reading', 'needs', 'pending'].includes(u.status)) return;
  const extra = await all<{ id: string; n: number; read_status: string; read_json: string | null; created_at: number; utr: string | null; card_approval: string | null;
    amount_paise: number | null; read_note: string | null }>(db,
    'SELECT id, n, read_status, read_json, created_at, utr, card_approval, amount_paise, read_note FROM proof_shots WHERE upload_id = ? ORDER BY n', uploadId);
  const all1 = [{ id: uploadId, n: 1, read_status: u.read_status, read_json: u.read_json, created_at: u.created_at, utr: u.utr, card_approval: u.card_approval,
    amount_paise: u.first_paise ?? u.amount_paise, read_note: null as string | null }, ...extra];
  if (all1.some((x) => x.read_status === 'waiting' || x.read_status === 'reading')) {
    await stmt(db, `UPDATE proof_uploads SET status = 'reading' WHERE id = ? AND status IN ('reading', 'needs', 'pending')`, uploadId).run();
    return;
  }
  const notes: string[] = [];
  let sum = 0;
  const seen = new Set<string>();
  for (const x of all1) {
    let note: string | null = null;
    if (x.read_status === 'failed' || !x.read_json) note = x.read_note ?? 'Could not read the screenshot.';
    else {
      const s = settle((JSON.parse(x.read_json) as { reading: ProofReading }).reading, x.created_at);
      const card = u.mode === 'card';
      const ref = card ? (s.cardApproval && s.amountPaise ? `${s.cardApproval}:${s.amountPaise}` : null) : s.utr;
      let same = !!ref && seen.has(ref);
      if (ref && !same) {
        same = card
          // Only an earlier screenshot counts: the first to show a reference keeps it.
          ? !!(await one(db, `SELECT 1 AS x FROM proof_uploads WHERE business_id = ? AND id != ? AND card_approval = ? AND amount_paise = ? AND status != 'removed' AND created_at < ?
              UNION ALL SELECT 1 FROM proof_shots s JOIN proof_uploads p ON p.id = s.upload_id AND p.status != 'removed'
              WHERE s.business_id = ? AND s.upload_id != ? AND s.card_approval = ? AND s.amount_paise = ? AND s.created_at < ? LIMIT 1`,
              u.business_id, uploadId, s.cardApproval, s.amountPaise, x.created_at, u.business_id, uploadId, s.cardApproval, s.amountPaise, x.created_at))
          : !!(await one(db, `SELECT 1 AS x FROM proof_uploads WHERE business_id = ? AND id != ? AND utr = ? AND status != 'removed' AND created_at < ?
              UNION ALL SELECT 1 FROM proof_shots s JOIN proof_uploads p ON p.id = s.upload_id AND p.status != 'removed'
              WHERE s.business_id = ? AND s.upload_id != ? AND s.utr = ? AND s.created_at < ? LIMIT 1`, u.business_id, uploadId, s.utr, x.created_at, u.business_id, uploadId, s.utr, x.created_at));
      }
      if (ref) seen.add(ref);
      note = problem({ amountPaise: s.amountPaise, failed: s.failed, kind: s.kind }, same, u.mode)?.note ?? null;
      if (!note) sum += s.amountPaise ?? 0;
    }
    if (x.n === 1) await stmt(db, 'UPDATE proof_uploads SET first_paise = coalesce(first_paise, amount_paise), first_note = ? WHERE id = ?', note, uploadId).run();
    else await stmt(db, 'UPDATE proof_shots SET read_note = ? WHERE id = ?', note, x.id).run();
    if (note) notes.push(`Screenshot ${x.n}: ${note}`);
  }
  // Booking advances: the total against the sum of the bookings still open, exactly (no round-off).
  const adv = await linkedAdvances(db, uploadId);
  const total = { amountPaise: sum, failed: false, kind: u.mode === 'card' ? 'card' : 'upi', notes: [] };
  const out = notes.length ? { status: 'needs' as const, diff: null, note: notes.join(' ') }
    : adv.n ? decideAdvance(total, adv.sum, false, adv.n) : decide(total, u.ticked_paise, false, u.mode);
  await stmt(db, `UPDATE proof_uploads SET status = ?, amount_paise = ?, diff_paise = ?, read_note = ?, ticked_paise = ? WHERE id = ? AND status IN ('reading', 'needs', 'pending')`,
    out.status, sum, out.diff, out.note, adv.n ? adv.sum : u.ticked_paise, uploadId).run();
}

// ----- a payment's method changed (4 Dec 2026)

/**
 * A bill's or receipt's payment changed away from UPI or card: its screenshot no longer proves it. The link comes off
 * (or, for a bill still paid partly that way, shrinks to what is left), and the screenshot is checked again against what
 * it still covers. With nothing left it is removed, and the note says why. A payment changed to UPI or card needs nothing
 * here: openItems lists it as soon as its line says so.
 */
export async function unlinkChanged(db: DB, bid: string, kind: 'bill' | 'receipt', key: string, mode: ProofMode, why: string) {
  const ups = await all<{ id: string; status: string; amount_paise: number | null; diff_paise: number | null }>(db,
    `SELECT u.id, u.status, u.amount_paise, u.diff_paise FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id
     WHERE k.business_id = ? AND k.target_kind = ? AND k.target_key = ? AND k.mode = ? AND u.status != 'removed'`, bid, kind, key, mode);
  if (!ups.length) return;
  const left = kind === 'bill'
    ? (await one<{ p: number | null }>(db, 'SELECT sum(amount_paise) AS p FROM pos_payment_lines WHERE business_id = ? AND bill_id = ? AND mode = ?', bid, key, mode))?.p ?? 0
    : (await one<{ p: number | null }>(db, 'SELECT sum(amount_paise) AS p FROM pos_payment_lines WHERE business_id = ? AND payment_id = ? AND bill_id IS NULL AND mode = ?', bid, key, mode))?.p ?? 0;
  for (const u of ups) {
    await stmt(db, left > 0
      ? 'UPDATE proof_links SET amount_paise = ? WHERE upload_id = ? AND target_kind = ? AND target_key = ? AND mode = ?'
      : 'DELETE FROM proof_links WHERE upload_id = ? AND target_kind = ? AND target_key = ? AND mode = ?', ...(left > 0 ? [left] : []), u.id, kind, key, mode).run();
    const t = (await one<{ p: number | null; n: number }>(db, 'SELECT sum(amount_paise) AS p, count(*) AS n FROM proof_links WHERE upload_id = ?', u.id))!;
    if (!t.n) {
      await stmt(db, `UPDATE proof_uploads SET status = 'removed', ticked_paise = 0, close_note = ?, reason_at = ? WHERE id = ?`, why, now(), u.id).run();
      continue;
    }
    const ticked = t.p ?? 0;
    // A screenshot read without a problem is decided again on the new total; one still reading or with a read problem waits as it is.
    const readOk = u.amount_paise != null && !(u.status === 'needs' && u.diff_paise == null) && ['matched', 'roundoff', 'needs', 'explained'].includes(u.status);
    if (!readOk) { await stmt(db, 'UPDATE proof_uploads SET ticked_paise = ? WHERE id = ?', ticked, u.id).run(); continue; }
    const out = decide({ amountPaise: u.amount_paise, failed: false, kind: mode === 'card' ? 'card' : 'upi', notes: [] }, ticked, false, mode);
    await stmt(db, 'UPDATE proof_uploads SET ticked_paise = ?, status = ?, diff_paise = ?, read_note = ? WHERE id = ?',
      ticked, out.status, out.diff, out.status === 'matched' ? null : why, u.id).run();
  }
}
