/**
 * Room sales (owner, 4 Dec 2026, mock approved): the POS's room tax invoices, room credit notes, check-outs with no
 * invoice and OTA payouts. The sale is booked when the invoice is made (at check-out), from 1 Dec 2026 (LEDGER_START):
 *
 * - Invoice: Dr Room accounts (the stay) the total; Cr Sales: Rooms (taxable), Output CGST and SGST, any paise to Round off.
 * - Then each line of the room bill that settled it: paid to an OTA → Dr that OTA's debtor; an advance, deposit or
 *   booking-team money → Dr Advances from guests (Bookr booked it Cr Advances when it came, or it is an opening line);
 *   moved to a credit account → Dr Guest credit accounts; anything else → Suspense (Ask). Each Cr Room accounts.
 *   Food bills, receipts and refunds on the room bill were booked from the POS already: only checked, never again.
 * - Credit note: Dr Sales: Rooms, CGST, SGST; Cr Cash or UPI to clear (refunded), the credit accounts the bill went to,
 *   or Room accounts (credit on no account: Ask).
 * - Check-out with no invoice: not booked; rent with no invoice is Ask.
 * - OTA payout: booked from Book bank · Money in (otaPayoutLines): Dr bank (net), OTA commission, GST on OTA commission
 *   (not claimed), TCS and TDS receivable, Round off; Cr the OTA's debtor at gross, a line per booking.
 *
 * - Opening per booking (room_opening): kept as the message only; the Opening screen offers its totals and, when the owner
 *   saves, writes one line per booking (Advances, Room accounts, the OTA debtors) so each invoice or payout clears its own line.
 *
 * Vouchers use the source 'pos_bill' with source_id 'room:<invoiceId>' or 'roomcn:<cnId>' (rewritten from the POS, never moved).
 */
import { all, now, one, stmt, type DB } from './db';
import { addDays } from './time';
import { LEDGER_START, books, crLine as cr, drLine as dr, settleLines, writeVoucher, type Books, type Line } from './ledger';

type Obj = Record<string, unknown>;
export class RoomMsgError extends Error {}

const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const s = (o: Obj, k: string, opt = false): string | null => {
  const v = o[k];
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200);
  if (opt && (v === undefined || v === null || v === '')) return null;
  throw new RoomMsgError(`${k} is missing.`);
};
const n = (o: Obj, k: string, opt = false): number | null => {
  const v = o[k];
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (opt && (v === undefined || v === null)) return null;
  throw new RoomMsgError(`${k} must be a whole number of paise.`);
};
const arr = (o: Obj, k: string): Obj[] => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is Obj => !!x && typeof x === 'object').slice(0, 500) : []);

/** The OTA's debtor for a channel or OTA name, or null. */
export function otaKey(name: string | null | undefined): string | null {
  const t = String(name ?? '');
  if (/goibibo|ibibo/i.test(t)) return 'ota_goibibo';
  if (/clear\s*trip/i.test(t)) return 'ota_cleartrip';
  if (/make\s*my\s*trip|\bmmt\b|go-?mmt/i.test(t)) return 'ota_makemytrip';
  return null;
}
const OTA_NAME: Record<string, string> = { ota_makemytrip: 'MakeMyTrip', ota_goibibo: 'Goibibo', ota_cleartrip: 'Cleartrip' };

export const ROOM_KINDS = ['room_invoice', 'room_credit_note', 'room_no_invoice', 'ota_payout', 'room_opening'] as const;
const OPEN_KINDS: Record<string, string> = { booking_team: 'Booking team before 1 Dec', advance: 'Advance', deposit: 'Deposit', room_balance: 'Room bill at 30 Nov', ota_due: 'OTA' };

/** Files one of the four messages: the message itself (stored or refused, with why) and its row. */
export async function fileRoomMessage(db: DB, bid: string, id: string, kind: string, body: Obj | null, t: number):
  Promise<{ ok: true; post: { kind: 'invoice' | 'cn'; id: string } | null } | { ok: false; error: string }> {
  const keep = (outcome: 'stored' | 'rejected', note: string | null) => stmt(db,
    'INSERT INTO pos_room_messages (id, business_id, kind, ref, body, outcome, note, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id, bid, kind, typeof body?.ref === 'string' ? body.ref.slice(0, 120) : null, JSON.stringify(body ?? {}), outcome, note, t);
  try {
    if (!body) throw new RoomMsgError('body is missing.');
    const raw = JSON.stringify(body);
    if (raw.length > 200_000) throw new RoomMsgError('The message is too long.');
    if (kind === 'room_invoice') {
      const invoiceId = s(body, 'invoiceId')!, day = s(body, 'shiftDay')!;
      if (!isDay(day)) throw new RoomMsgError('shiftDay must be a date.');
      const total = n(body, 'totalPaise')!;
      if (total <= 0) throw new RoomMsgError('totalPaise must be above zero.');
      const acct = body.account && typeof body.account === 'object' ? (body.account as Obj) : null;
      if (!acct || !Array.isArray(acct.lines)) throw new RoomMsgError('account.lines is missing.');
      await db.batch([keep('stored', null), stmt(db, `INSERT INTO pos_room_invoices (business_id, invoice_id, invoice_no, shift_day, stay_id, room, guest_name, check_in, check_out,
          nights, gst_rate_bp, taxable_paise, cgst_paise, sgst_paise, total_paise, body, message_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, invoice_id) DO UPDATE SET invoice_no = excluded.invoice_no, shift_day = excluded.shift_day, stay_id = excluded.stay_id, room = excluded.room,
          guest_name = excluded.guest_name, check_in = excluded.check_in, check_out = excluded.check_out, nights = excluded.nights, gst_rate_bp = excluded.gst_rate_bp,
          taxable_paise = excluded.taxable_paise, cgst_paise = excluded.cgst_paise, sgst_paise = excluded.sgst_paise, total_paise = excluded.total_paise,
          body = excluded.body, message_id = excluded.message_id, received_at = excluded.received_at`,
        bid, invoiceId, s(body, 'invoiceNo')!, day, s(body, 'stayId')!, s(body, 'room')!, s(body, 'guestName', true), s(body, 'checkIn', true), s(body, 'checkOut', true),
        n(body, 'nights', true), n(body, 'gstRateBp')!, n(body, 'taxablePaise')!, n(body, 'cgstPaise')!, n(body, 'sgstPaise')!, total, raw, id, t)]);
      return { ok: true, post: { kind: 'invoice', id: invoiceId } };
    }
    if (kind === 'room_credit_note') {
      const cnId = s(body, 'cnId')!, day = s(body, 'shiftDay')!;
      if (!isDay(day)) throw new RoomMsgError('shiftDay must be a date.');
      const total = n(body, 'totalPaise')!;
      if (total <= 0) throw new RoomMsgError('totalPaise must be above zero.');
      await db.batch([keep('stored', null), stmt(db, `INSERT INTO pos_room_credit_notes (business_id, cn_id, cn_no, invoice_id, invoice_no, shift_day, reason, taxable_paise,
          cgst_paise, sgst_paise, total_paise, refund_mode, credit_to, body, message_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, cn_id) DO UPDATE SET cn_no = excluded.cn_no, invoice_id = excluded.invoice_id, invoice_no = excluded.invoice_no, shift_day = excluded.shift_day,
          reason = excluded.reason, taxable_paise = excluded.taxable_paise, cgst_paise = excluded.cgst_paise, sgst_paise = excluded.sgst_paise, total_paise = excluded.total_paise,
          refund_mode = excluded.refund_mode, credit_to = excluded.credit_to, body = excluded.body, message_id = excluded.message_id, received_at = excluded.received_at`,
        bid, cnId, s(body, 'cnNo')!, s(body, 'invoiceId', true), s(body, 'invoiceNo', true), day, s(body, 'reason', true), n(body, 'taxablePaise')!, n(body, 'cgstPaise')!,
        n(body, 'sgstPaise')!, total, s(body, 'refundMode', true), s(body, 'creditTo', true), raw, id, t)]);
      return { ok: true, post: { kind: 'cn', id: cnId } };
    }
    if (kind === 'room_no_invoice') {
      const stayId = s(body, 'stayId')!, day = s(body, 'shiftDay')!;
      if (!isDay(day)) throw new RoomMsgError('shiftDay must be a date.');
      await db.batch([keep('stored', null), stmt(db, `INSERT INTO pos_room_no_invoice (business_id, stay_id, shift_day, room, why, body, message_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, stay_id) DO UPDATE SET shift_day = excluded.shift_day, room = excluded.room, why = excluded.why, body = excluded.body,
          message_id = excluded.message_id, received_at = excluded.received_at`, bid, stayId, day, s(body, 'room', true), s(body, 'why', true), raw, id, t)]);
      return { ok: true, post: null };
    }
    if (kind === 'ota_payout') {
      const ref = s(body, 'ref')!, day = s(body, body.payoutDay !== undefined ? 'payoutDay' : 'payoutDate')!;
      if (!isDay(day)) throw new RoomMsgError('payoutDay must be a date.');
      const amount = n(body, 'amountPaise')!;
      if (amount <= 0) throw new RoomMsgError('amountPaise must be above zero.');
      const ota = s(body, 'ota')!;
      if (!otaKey(ota)) throw new RoomMsgError('ota must be MakeMyTrip, Goibibo or Cleartrip.');
      if (!arr(body, 'lines').length) throw new RoomMsgError('lines is missing.');
      const booked = await one(db, 'SELECT 1 FROM pos_ota_payouts WHERE business_id = ? AND ref = ? AND voucher_id IS NOT NULL', bid, ref);
      if (booked) throw new RoomMsgError('This payout is booked in Bookr already; undo it there first.');
      await db.batch([keep('stored', null), stmt(db, `INSERT INTO pos_ota_payouts (business_id, ref, ota, payout_day, utr, amount_paise, body, message_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, ref) DO UPDATE SET ota = excluded.ota, payout_day = excluded.payout_day, utr = excluded.utr, amount_paise = excluded.amount_paise,
          body = excluded.body, message_id = excluded.message_id, received_at = excluded.received_at`, bid, ref, ota, day, s(body, 'utr', true), amount, raw, id, t)]);
      return { ok: true, post: null };
    }
    if (kind === 'room_opening') {
      if (s(body, 'asOf') !== addDays(LEDGER_START, -1)) throw new RoomMsgError(`asOf must be ${addDays(LEDGER_START, -1)}.`);
      const ls = Array.isArray(body.lines) ? (body.lines as unknown[]) : [];
      if (!ls.length || ls.length > 2000) throw new RoomMsgError('lines is missing.');
      ls.forEach((x, i) => {
        const l = (x && typeof x === 'object' ? x : {}) as Obj;
        const k = String(l.kind ?? '');
        if (!OPEN_KINDS[k]) throw new RoomMsgError(`lines[${i}].kind must be booking_team, advance, deposit, room_balance or ota_due.`);
        if (!(typeof l.amountPaise === 'number' && Number.isSafeInteger(l.amountPaise) && l.amountPaise !== 0)) throw new RoomMsgError(`lines[${i}].amountPaise must be whole paise, not 0.`);
        if (typeof l.bookingNo !== 'string' || !l.bookingNo.trim()) throw new RoomMsgError(`lines[${i}].bookingNo is missing.`);
        if (k === 'room_balance' && (typeof l.room !== 'string' || !l.room.trim())) throw new RoomMsgError(`lines[${i}].room is missing.`);
        if (k === 'ota_due' && !otaKey(String(l.ota ?? ''))) throw new RoomMsgError(`lines[${i}].ota must be MakeMyTrip, Goibibo or Cleartrip.`);
      });
      await keep('stored', `${ls.length} lines`).run();
      return { ok: true, post: null };
    }
    throw new RoomMsgError('Unknown kind.');
  } catch (e) {
    if (!(e instanceof RoomMsgError)) throw e;
    await keep('rejected', e.message).run();
    return { ok: false, error: e.message };
  }
}

type AcctLine = Obj & { kind?: string; amountPaise?: number };
type Part = { role: 'ota' | 'team' | 'adv' | 'desk' | 'food' | 'moved' | 'other'; label: string; paise: number; ledger: string | null; party: string | null };

/** How a room bill was settled, line by line, and where each line books (null: booked from the POS already). */
async function settleParts(db: DB, bid: string, lines: AcctLine[], bk: Books, bookings: Obj[] = []): Promise<Part[]> {
  const sys = bk.sys;
  // v 3: each booking names its OTA and the OTA's booking id (NH…/GH…), the party the OTA payout clears.
  const byNo = new Map(bookings.filter((b) => typeof b.bookingNo === 'string').map((b) => [b.bookingNo as string, b]));
  const pids = lines.map((l) => l.paymentId).filter((x): x is string => typeof x === 'string');
  const kinds = new Map((pids.length ? await all<{ payment_id: string; kind: string }>(db,
    `SELECT payment_id, min(kind) AS kind FROM pos_payment_lines WHERE business_id = ? AND bill_id IS NULL AND payment_id IN (SELECT value FROM json_each(?)) GROUP BY payment_id`,
    bid, JSON.stringify(pids)) : []).map((r) => [r.payment_id, r.kind]));
  const out: Part[] = [];
  for (const l of lines) {
    const a = typeof l.amountPaise === 'number' && Number.isSafeInteger(l.amountPaise) ? l.amountPaise : 0;
    const k = String(l.kind ?? 'other');
    if (l.cancelled === true || (!a && k !== 'booking_team_pending')) continue;
    const bookingNo = typeof l.bookingNo === 'string' ? l.bookingNo : null;
    if (k === 'rent') continue;
    if (k === 'bill' || k === 'bill_credit_note') { out.push({ role: 'food', label: 'Food bills on the room', paise: a, ledger: null, party: null }); continue; }
    if (k === 'receipt' || k === 'refund' || k === 'advance_used') { out.push({ role: 'desk', label: 'Paid at the desk', paise: -a, ledger: null, party: null }); continue; }
    if (k === 'paid_to_ota') {
      const b = bookingNo ? byNo.get(bookingNo) : undefined;
      const name = l.ota ?? b?.ota;
      const key = otaKey(String(name ?? ''));
      const otaId = typeof b?.otaBookingId === 'string' && b.otaBookingId ? b.otaBookingId : null;
      out.push({ role: 'ota', label: key ? OTA_NAME[key] : `Paid to ${String(name ?? 'an OTA')}`, paise: -a, ledger: key ? sys[key] : sys.suspense, party: otaId ?? bookingNo });
      continue;
    }
    if (k === 'booking_team_before') { out.push({ role: 'team', label: 'Booking team · before 1 Dec', paise: -a, ledger: sys.advances, party: bookingNo }); continue; }
    if (k === 'booking_team_pending') {
      for (const x of arr(l, 'advances')) {
        const p = typeof x.amountPaise === 'number' ? x.amountPaise : 0;
        if (p) out.push({ role: 'adv', label: 'Booking team · waiting for Bookr', paise: p, ledger: sys.advances, party: typeof x.bookingNo === 'string' ? x.bookingNo : bookingNo });
      }
      continue;
    }
    if (k === 'booking_team_advance' || k === 'advance' || k === 'deposit') {
      // Booked Cr Advances when it came; a payment Bookr has as a receipt on the room account was booked there already.
      const bk2 = typeof l.paymentId === 'string' ? kinds.get(l.paymentId) : undefined;
      if (bk2 === 'receipt') { out.push({ role: 'desk', label: 'Paid at the desk', paise: -a, ledger: null, party: null }); continue; }
      out.push({ role: 'adv', label: k === 'deposit' ? 'Deposit' : k === 'booking_team_advance' ? 'Booking team advance' : 'Advance', paise: -a, ledger: sys.advances, party: bookingNo });
      continue;
    }
    if (k === 'moved') {
      const acc = l.account && typeof l.account === 'object' ? (l.account as Obj) : {};
      const credit = acc.kind === 'credit';
      out.push({ role: credit ? 'moved' : 'other', label: credit ? `Moved to ${String(acc.name ?? 'a credit account')}` : 'Moved (account unknown)', paise: -a,
        ledger: credit ? sys.debtors_credit : sys.suspense, party: typeof acc.name === 'string' ? acc.name : null });
      continue;
    }
    out.push({ role: 'other', label: `Room bill line: ${String(l.posKind ?? k)}`, paise: -a, ledger: sys.suspense, party: bookingNo });
  }
  return out;
}

type InvRow = { invoice_id: string; invoice_no: string; shift_day: string; stay_id: string; room: string; guest_name: string | null; nights: number | null; gst_rate_bp: number;
  taxable_paise: number; cgst_paise: number; sgst_paise: number; total_paise: number; body: string; seen_at: number | null };

/** Posts (or re-posts) one room invoice; one before the books start has no voucher. */
export async function postRoomInvoice(db: DB, bid: string, invoiceId: string, bk0?: Books) {
  const r = await one<InvRow>(db, 'SELECT * FROM pos_room_invoices WHERE business_id = ? AND invoice_id = ?', bid, invoiceId);
  if (!r || r.shift_day < LEDGER_START) {
    await stmt(db, "DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_bill' AND source_id = ?", bid, `room:${invoiceId}`).run();
    return null;
  }
  const bk = bk0 ?? await books(db, bid);
  const sys = bk.sys;
  const body = JSON.parse(r.body) as Obj;
  const party = r.room;
  const L: Line[] = [dr(sys.debtors_room, r.total_paise, { party }), cr(sys.sales_rooms, r.taxable_paise), cr(sys.cgst_out, r.cgst_paise), cr(sys.sgst_out, r.sgst_paise)];
  const odd = r.total_paise - r.taxable_paise - r.cgst_paise - r.sgst_paise;
  if (odd) L.push(cr(sys.round_off, odd));
  const acct = (body.account && typeof body.account === 'object' ? body.account : {}) as Obj;
  for (const p of await settleParts(db, bid, arr(acct, 'lines') as AcctLine[], bk, arr(body, 'bookings'))) {
    if (!p.ledger || !p.paise) continue;
    L.push(dr(p.ledger, p.paise, { party: p.party, ...(p.role === 'other' ? { note: p.label } : {}) }), cr(sys.debtors_room, p.paise, { party, note: 'settled on the invoice' }));
  }
  return writeVoucher(db, bid, { day: r.shift_day, type: 'sales', ref: r.invoice_no, narration: [`Room ${r.room}`, r.guest_name].filter(Boolean).join(' · ').slice(0, 200),
    sourceKind: 'pos_bill', sourceId: `room:${invoiceId}` }, settleLines(L, sys.suspense, 'Room invoice does not add up'));
}

type CnRow = { cn_id: string; cn_no: string; invoice_id: string | null; invoice_no: string | null; shift_day: string; reason: string | null; taxable_paise: number; cgst_paise: number;
  sgst_paise: number; total_paise: number; refund_mode: string | null; credit_to: string | null; body: string; seen_at: number | null };

/** Where a credit note's money went: refunded, to credit accounts, or left on the room (Ask). */
function cnCredit(c: CnRow): { refund: number; moved: { name: string; paise: number }[]; left: number } {
  const body = JSON.parse(c.body) as Obj;
  const moved = arr(body, 'movedTo').map((m) => ({ name: String(m.name ?? 'Credit account'), paise: typeof m.amountPaise === 'number' ? m.amountPaise : 0 })).filter((m) => m.paise > 0);
  const refund = c.credit_to === 'guest_refund' && (c.refund_mode === 'cash' || c.refund_mode === 'upi') ? c.total_paise : 0;
  const left = Math.max(c.total_paise - refund - moved.reduce((a, m) => a + m.paise, 0), 0);
  return { refund, moved, left };
}

/** Posts (or re-posts) one room credit note. */
export async function postRoomCreditNote(db: DB, bid: string, cnId: string, bk0?: Books) {
  const c = await one<CnRow>(db, 'SELECT * FROM pos_room_credit_notes WHERE business_id = ? AND cn_id = ?', bid, cnId);
  if (!c || c.shift_day < LEDGER_START) {
    await stmt(db, "DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_bill' AND source_id = ?", bid, `roomcn:${cnId}`).run();
    return null;
  }
  const bk = bk0 ?? await books(db, bid);
  const sys = bk.sys;
  const inv = c.invoice_id ? await one<{ room: string }>(db, 'SELECT room FROM pos_room_invoices WHERE business_id = ? AND invoice_id = ?', bid, c.invoice_id) : null;
  const L: Line[] = [dr(sys.sales_rooms, c.taxable_paise), dr(sys.cgst_out, c.cgst_paise), dr(sys.sgst_out, c.sgst_paise)];
  const odd = c.total_paise - c.taxable_paise - c.cgst_paise - c.sgst_paise;
  if (odd) L.push(dr(sys.round_off, odd));
  const w = cnCredit(c);
  if (w.refund) L.push(cr(c.refund_mode === 'cash' ? sys.cash_counter : sys.upi_clear, w.refund));
  for (const m of w.moved) L.push(cr(sys.debtors_credit, m.paise, { party: m.name }));
  if (w.left) L.push(cr(sys.debtors_room, w.left, { party: inv?.room ?? null }));
  return writeVoucher(db, bid, { day: c.shift_day, type: 'sales', ref: c.cn_no, narration: [`Room credit note on ${c.invoice_no ?? '?'}`, c.reason].filter(Boolean).join(' · ').slice(0, 200),
    sourceKind: 'pos_bill', sourceId: `roomcn:${cnId}` }, settleLines(L, sys.suspense, 'Room credit note does not add up'));
}

/** Room invoices and credit notes of a day with no voucher yet (at most `max`). Returns how many are left. */
export async function catchUpRooms(db: DB, bid: string, day: string, bk: Books, max: number): Promise<number> {
  if (day < LEDGER_START) return 0;
  const inv = await all<{ id: string }>(db, `SELECT invoice_id AS id FROM pos_room_invoices i WHERE business_id = ? AND shift_day = ?
    AND NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.business_id = i.business_id AND v.source_kind = 'pos_bill' AND v.source_id = 'room:' || i.invoice_id)`, bid, day);
  const cns = await all<{ id: string }>(db, `SELECT cn_id AS id FROM pos_room_credit_notes c WHERE business_id = ? AND shift_day = ?
    AND NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.business_id = c.business_id AND v.source_kind = 'pos_bill' AND v.source_id = 'roomcn:' || c.cn_id)`, bid, day);
  let left = max;
  for (const r of inv.slice(0, left)) await postRoomInvoice(db, bid, r.id, bk);
  left -= Math.min(inv.length, left);
  for (const r of cns.slice(0, left)) await postRoomCreditNote(db, bid, r.id, bk);
  return Math.max(inv.length + cns.length - max, 0);
}

const rentOf = (body: Obj) => {
  const acct = (body.account && typeof body.account === 'object' ? body.account : {}) as Obj;
  return arr(acct, 'lines').filter((l) => l.kind === 'rent').reduce((a, l) => a + (typeof l.amountPaise === 'number' ? l.amountPaise : 0), 0);
};
const handOf = (body: Obj) => {
  const acct = (body.account && typeof body.account === 'object' ? body.account : {}) as Obj;
  return arr(acct, 'lines').filter((l) => l.kind === 'rent' && l.byHand === true && l.enteredBy)
    .map((l) => ({ note: String(l.note ?? 'Rent changed'), paise: typeof l.amountPaise === 'number' ? l.amountPaise : 0, by: String(l.enteredBy), at: typeof l.at === 'number' ? l.at : null }));
};

/** The Room sales page for one day: invoices with how each was paid, what is left to look at, and the day's figures. */
export async function roomDay(db: DB, bid: string, day: string) {
  const bk = await books(db, bid);
  await catchUpRooms(db, bid, day, bk, 50);
  const invs = await all<InvRow>(db, 'SELECT * FROM pos_room_invoices WHERE business_id = ? AND shift_day = ? ORDER BY invoice_no', bid, day);
  const vids = new Map((await all<{ source_id: string; id: string }>(db, `SELECT source_id, id FROM vouchers WHERE business_id = ? AND source_kind = 'pos_bill' AND day = ?
    AND (source_id LIKE 'room:%' OR source_id LIKE 'roomcn:%')`, bid, day)).map((v) => [v.source_id, v.id]));
  type InvView = { invoiceId: string; invoiceNo: string; room: string; guest: string | null; nights: number | null; totalPaise: number; taxablePaise: number; gstPaise: number;
    parts: { role: string; label: string; paise: number }[]; other: boolean; team: boolean; hand: ReturnType<typeof handOf>; seen: boolean; voucherId: string | null };
  const invoices: InvView[] = [];
  for (const r of invs) {
    const body = JSON.parse(r.body) as Obj;
    const acct = (body.account && typeof body.account === 'object' ? body.account : {}) as Obj;
    const parts = await settleParts(db, bid, arr(acct, 'lines') as AcctLine[], bk, arr(body, 'bookings'));
    const join = new Map<string, { role: string; label: string; paise: number }>();
    for (const p of parts) { const k = `${p.role}|${p.label}`; const j = join.get(k); if (j) j.paise += p.paise; else join.set(k, { role: p.role, label: p.label, paise: p.paise }); }
    const hand = handOf(body);
    invoices.push({ invoiceId: r.invoice_id, invoiceNo: r.invoice_no, room: r.room, guest: r.guest_name, nights: r.nights, totalPaise: r.total_paise, taxablePaise: r.taxable_paise,
      gstPaise: r.cgst_paise + r.sgst_paise, parts: [...join.values()].filter((p) => p.paise), other: parts.some((p) => p.role === 'other'),
      team: parts.some((p) => p.role === 'team'), hand, seen: r.seen_at != null, voucherId: vids.get(`room:${r.invoice_id}`) ?? null });
  }
  const noInv = (await all<{ stay_id: string; room: string | null; why: string | null; body: string; seen_at: number | null }>(db,
    'SELECT stay_id, room, why, body, seen_at FROM pos_room_no_invoice WHERE business_id = ? AND shift_day = ? ORDER BY room', bid, day))
    .map((x) => { const b = JSON.parse(x.body) as Obj; const rent = rentOf(b);
      return { stayId: x.stay_id, room: x.room, why: x.why, checkIn: typeof b.checkIn === 'string' ? b.checkIn : null, rentPaise: rent, ask: rent > 0, seen: x.seen_at != null }; });
  const cns = (await all<CnRow>(db, 'SELECT * FROM pos_room_credit_notes WHERE business_id = ? AND shift_day = ? ORDER BY cn_no', bid, day)).map((c) => {
    const w = cnCredit(c);
    return { cnId: c.cn_id, cnNo: c.cn_no, invoiceNo: c.invoice_no, reason: c.reason, totalPaise: c.total_paise, refundPaise: w.refund, moved: w.moved, leftPaise: w.left,
      ask: w.left > 0, seen: c.seen_at != null, voucherId: vids.get(`roomcn:${c.cn_id}`) ?? null };
  });
  // Each voucher's lines, to show the entry under its invoice or credit note.
  const ids = [...vids.values()];
  const vl = ids.length ? await all<{ voucher_id: string; ledger: string; dr: number; cr: number; party: string | null; note: string | null }>(db,
    `SELECT l.voucher_id, g.name AS ledger, l.dr_paise AS dr, l.cr_paise AS cr, l.party, l.note FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
     WHERE l.voucher_id IN (SELECT value FROM json_each(?)) ORDER BY l.voucher_id, l.cr_paise > 0, l.rowid`, JSON.stringify(ids)) : [];
  const entry = (vid: string | null) => vl.filter((l) => l.voucher_id === vid).map((l) => ({ ledger: l.ledger, drPaise: l.dr, crPaise: l.cr, party: l.party, note: l.note }));
  const sum = (f: (i: InvView) => number) => invoices.reduce((a, i) => a + f(i), 0);
  const part = (role: string) => sum((i) => i.parts.filter((p) => p.role === role).reduce((a, p) => a + p.paise, 0));
  const asks = noInv.filter((x) => x.ask && !x.seen).length + cns.filter((c) => c.ask && !c.seen).length
    + invoices.filter((i) => (i.other || i.hand.length) && !i.seen).length;
  return {
    day, start: LEDGER_START, asks, noInvoice: noInv,
    invoices: invoices.map((i) => ({ ...i, entry: entry(i.voucherId) })), creditNotes: cns.map((c) => ({ ...c, entry: entry(c.voucherId) })),
    figures: { count: invoices.length, totalPaise: sum((i) => i.totalPaise), taxablePaise: sum((i) => i.taxablePaise), gstPaise: sum((i) => i.gstPaise),
      otaPaise: part('ota'), advancesPaise: part('adv') + part('team'), deskPaise: part('desk'), creditNotesPaise: cns.reduce((a, c) => a + c.totalPaise, 0) },
  };
}

/** Marks an Ask or Check on Room sales as looked at. */
export async function seenRoom(db: DB, bid: string, userId: string, what: { kind: string; id: string }) {
  const t = now();
  const sql = what.kind === 'invoice' ? 'UPDATE pos_room_invoices SET seen_by = ?, seen_at = ? WHERE business_id = ? AND invoice_id = ?'
    : what.kind === 'cn' ? 'UPDATE pos_room_credit_notes SET seen_by = ?, seen_at = ? WHERE business_id = ? AND cn_id = ?'
      : what.kind === 'noinv' ? 'UPDATE pos_room_no_invoice SET seen_by = ?, seen_at = ? WHERE business_id = ? AND stay_id = ?' : null;
  if (!sql) throw new RoomMsgError('Choose what was looked at.');
  const r = await stmt(db, sql, userId, t, bid, what.id).run();
  if (!r.meta.changes) throw new RoomMsgError('Not found.');
}

/** Today's room figures for a day: invoices, total, and what is left to look at. */
export async function roomCounts(db: DB, bid: string, day: string) {
  const r = await one<{ n: number; p: number | null }>(db, 'SELECT count(*) AS n, sum(total_paise) AS p FROM pos_room_invoices WHERE business_id = ? AND shift_day = ?', bid, day);
  const noInv = await all<{ body: string }>(db, 'SELECT body FROM pos_room_no_invoice WHERE business_id = ? AND shift_day = ? AND seen_at IS NULL', bid, day);
  const cn = await all<CnRow>(db, 'SELECT * FROM pos_room_credit_notes WHERE business_id = ? AND shift_day = ? AND seen_at IS NULL', bid, day);
  const inv = await all<{ body: string }>(db, 'SELECT body FROM pos_room_invoices WHERE business_id = ? AND shift_day = ? AND seen_at IS NULL', bid, day);
  const odd = (b: Obj) => {
    const acct = (b.account && typeof b.account === 'object' ? b.account : {}) as Obj;
    const known = new Set(['rent', 'bill', 'bill_credit_note', 'receipt', 'refund', 'advance_used', 'paid_to_ota', 'booking_team_before', 'booking_team_pending',
      'booking_team_advance', 'advance', 'deposit']);
    return arr(acct, 'lines').some((l) => (l.kind === 'moved' && (l.account as Obj | undefined)?.kind !== 'credit') || !known.has(String(l.kind)) && l.kind !== 'moved') || handOf(b).length > 0;
  };
  const ask = noInv.filter((x) => rentOf(JSON.parse(x.body)) > 0).length + cn.filter((c) => cnCredit(c).left > 0).length + inv.filter((x) => odd(JSON.parse(x.body))).length;
  return { count: r?.n ?? 0, totalPaise: r?.p ?? 0, ask };
}

type PayoutLine = Obj & { otaBookingId?: string | null; grossPaise?: number; commissionPaise?: number; gstOnCommissionPaise?: number; tcsPaise?: number; tdsPaise?: number;
  otherPaise?: number; otherLabel?: string; netPaise?: number };

type PayoutRow = { ref: string; ota: string; utr: string | null; amount_paise: number; payout_day: string; body: string; voucher_id: string | null };
const vi = (x: unknown) => (typeof x === 'number' && Number.isSafeInteger(x) ? x : 0);
/** What reached the bank for this payout: the whole credit when the mail says it (a mail can carry two brands), else its own amount. */
const bankOf = (ps: PayoutRow[]) => {
  const b = ps.map((p) => (JSON.parse(p.body) as Obj).bankAmountPaise).find((x) => typeof x === 'number' && Number.isSafeInteger(x)) as number | undefined;
  return b ?? ps.reduce((a, p) => a + p.amount_paise, 0);
};
/** The payout and the others of its mail (same UTR, other brand), not booked yet. */
async function payoutGroup(db: DB, bid: string, ref: string): Promise<PayoutRow[]> {
  const p = await one<PayoutRow>(db, 'SELECT ref, ota, utr, amount_paise, payout_day, body, voucher_id FROM pos_ota_payouts WHERE business_id = ? AND ref = ?', bid, ref);
  if (!p) throw new RoomMsgError('No such OTA payout from the POS.');
  if (p.voucher_id) throw new RoomMsgError('This payout is booked already.');
  if (!p.utr) return [p];
  return all<PayoutRow>(db, 'SELECT ref, ota, utr, amount_paise, payout_day, body, voucher_id FROM pos_ota_payouts WHERE business_id = ? AND utr = ? AND voucher_id IS NULL ORDER BY ref', bid, p.utr);
}
/** A payout needs a closer look: no breakdown in the mail, or a line that is not for a booking. */
const payoutOdd = (ps: PayoutRow[]) => ps.some((p) => {
  const b = JSON.parse(p.body) as Obj;
  return b.breakdown === 'missing' || arr(b, 'lines').some((l) => !(typeof l.otaBookingId === 'string' && l.otaBookingId));
});

/**
 * An OTA payout's voucher lines besides the bank (Dr deductions, Cr the OTA's debtor per booking), with the other brand on
 * the same mail (same UTR) in the same voucher. A mail with no breakdown: Cr the OTA's debtor its amount, one line. A line
 * not for a booking (otaBookingId null): its gross to Suspense with its label. Rupee rounding to Round off; more to Suspense.
 */
export async function otaPayoutLines(db: DB, bid: string, ref: string, bankPaise: number, bk: Books): Promise<{ lines: Line[]; ota: string; n: number; refs: string[] }> {
  const ps = await payoutGroup(db, bid, ref);
  const sys = bk.sys;
  const L: Line[] = [];
  let n = 0;
  for (const p of ps) {
    const key = otaKey(p.ota)!;
    const b = JSON.parse(p.body) as Obj;
    const ls = arr(b, 'lines') as PayoutLine[];
    if (b.breakdown === 'missing' || !ls.some((l) => vi(l.grossPaise))) {
      L.push(cr(sys[key], p.amount_paise, { note: 'no breakdown in the payout mail' }));
      n += ls.length;
      continue;
    }
    for (const l of ls) {
      const gross = vi(l.grossPaise);
      const id = typeof l.otaBookingId === 'string' && l.otaBookingId ? l.otaBookingId : null;
      if (gross) {
        if (id) { L.push(cr(sys[key], gross, { party: id })); n++; }
        else L.push(cr(sys.suspense, gross, { note: String(l.label ?? 'OTA line, not a booking').slice(0, 120) }));
      }
      L.push(dr(sys.ota_commission, vi(l.commissionPaise)), dr(sys.ota_commission_gst, vi(l.gstOnCommissionPaise)), dr(sys.tcs_receivable, vi(l.tcsPaise)), dr(sys.tds_receivable, vi(l.tdsPaise)));
      if (vi(l.otherPaise)) L.push(dr(sys.suspense, vi(l.otherPaise), { note: String(l.otherLabel ?? 'OTA deduction').slice(0, 120) }));
    }
  }
  const lines = ps.reduce((a, p) => a + arr(JSON.parse(p.body) as Obj, 'lines').length, 0);
  const want = bankOf(ps);
  if (Math.abs(want - bankPaise) > Math.max(100, lines * 100)) throw new RoomMsgError('The payout amount differs from the bank line.');
  const join = (x: Line[]) => settleLines(x, sys.suspense, 'OTA payout does not add up');
  // What the bank got against gross less deductions: the rupee rounding of each booking, else Suspense.
  const diff = bankPaise + L.reduce((a, l) => a + l.dr - l.cr, 0);
  if (diff && Math.abs(diff) <= Math.max(100, lines * 100)) L.push(diff > 0 ? cr(sys.round_off, diff) : dr(sys.round_off, -diff));
  return { lines: join([dr('__bank__', bankPaise), ...L]).filter((l) => l.ledger !== '__bank__'), ota: ps.map((p) => OTA_NAME[otaKey(p.ota)!]).join(' + '), n, refs: ps.map((p) => p.ref) };
}

/** An OTA payout from the POS that fits a bank line: its UTR in the line, else the same amount within 3 days. Brands of one mail together. */
export async function payoutFor(db: DB, bid: string, row: { description: string; amount_paise: number; day: string }) {
  const ps = await all<PayoutRow>(db, 'SELECT ref, ota, utr, amount_paise, payout_day, body, voucher_id FROM pos_ota_payouts WHERE business_id = ? AND voucher_id IS NULL ORDER BY ref', bid);
  const d = row.description.toUpperCase();
  const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
  const group = (p: PayoutRow) => (p.utr ? ps.filter((x) => x.utr === p.utr) : [p]);
  const utrHit = ps.find((p) => p.utr && p.utr.length >= 8 && d.includes(p.utr.toUpperCase()));
  const hit = utrHit ?? ps.find((p) => bankOf(group(p)) === row.amount_paise && days(p.payout_day, row.day) <= 3);
  if (!hit) return null;
  const g = group(hit);
  return { ref: hit.ref, ota: g.map((p) => OTA_NAME[otaKey(p.ota)!]).join(' + '), utrMatch: !!utrHit, sameAmount: bankOf(g) === row.amount_paise, odd: payoutOdd(g),
    bookings: g.reduce((a, p) => a + arr(JSON.parse(p.body) as Obj, 'lines').filter((l) => typeof l.otaBookingId === 'string' && l.otaBookingId).length, 0) };
}

/** One opening line per booking from the POS's last room_opening message: signed + Dr / − Cr. */
export type OpenLine = { ledgerId: string; party: string; signed: number; label: string; note: string | null };
export async function roomOpening(db: DB, bid: string, bk: Books): Promise<{ at: number; lines: OpenLine[] } | null> {
  const m = await one<{ body: string; received_at: number }>(db,
    "SELECT body, received_at FROM pos_room_messages WHERE business_id = ? AND kind = 'room_opening' AND outcome = 'stored' ORDER BY received_at DESC, rowid DESC LIMIT 1", bid);
  if (!m) return null;
  const sys = bk.sys;
  const lines: OpenLine[] = [];
  for (const x of (JSON.parse(m.body) as Obj).lines as Obj[]) {
    const k = String(x.kind), a = x.amountPaise as number, no = String(x.bookingNo).trim();
    const room = typeof x.room === 'string' && x.room.trim() ? x.room.trim() : null;
    const note = [room, typeof x.note === 'string' && x.note.trim() ? x.note.trim().slice(0, 120) : null].filter(Boolean).join(' · ') || null;
    if (k === 'room_balance') lines.push({ ledgerId: sys.debtors_room, party: room!, signed: a, label: OPEN_KINDS[k], note: no });
    else if (k === 'ota_due') {
      const key = otaKey(String(x.ota))!;
      const id = typeof x.otaBookingId === 'string' && x.otaBookingId.trim() ? x.otaBookingId.trim() : no;
      lines.push({ ledgerId: sys[key], party: id, signed: a, label: OTA_NAME[key], note });
    } else lines.push({ ledgerId: sys.advances, party: no, signed: -a, label: OPEN_KINDS[k], note });
  }
  return { at: m.received_at, lines };
}
