// The restaurant POS's messages (approved 14 Nov 2026). The POS sends each settled bill with its payment lines, money
// received on folios and credit accounts, voids and shift closes; Bookr stores each message once (its id is the POS's) and
// files it into pos_bills, pos_payment_lines, pos_voids and pos_shift_closes. Nothing is booked as income here yet.
//
// The POS proves which business it is with a key the Owner made here (shown once; only its hash is kept). The key travels
// server to server as a Worker secret on the POS, never through a browser.
import { ROOM_KINDS, fileRoomMessage, postRoomCreditNote, postRoomInvoice } from '../roomSales';
import { fileCardReport, readPosCardFiles } from '../cardPos';
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../auth';
import { all, newId, now, one, stmt, type DB } from '../db';
import { randomToken, sha256 } from '../crypto';
import { fail, isUuid } from '../http';
import { IST_OFFSET_MS, shiftDayOf } from '../time';
import { addGroup, editGroup, groupsView, InboxError } from '../waInbox';
import { askLink, LinkError, linkView } from '../waLink';
import { recheckAdvance } from '../proof';
import { changePayMethod, changesOf, PayChangeError, posDayClosed } from '../payChange';
import { loadShiftBills, type PosMode, type ProofBill } from '../posProof';
import { appProofAnswer } from '../appProof';
import { postBill, postReceipt } from '../ledger';
import { postPurchase } from '../purchases';

export const posRoutes = new Hono<AppEnv>();

// ---------- the Owner connects a POS

posRoutes.post('/businesses/:businessId/pos/link', requireRole('pos.link'), async (c) => {
  const key = `bookr-pos-${randomToken()}`;
  const bid = c.get('businessId');
  await c.env.DB.batch([
    stmt(c.env.DB, 'DELETE FROM pos_links WHERE business_id = ?', bid),
    stmt(c.env.DB, 'INSERT INTO pos_links (business_id, key_hash, created_by, created_at) VALUES (?, ?, ?, ?)', bid, await sha256(key), c.get('user').id, now()),
    stmt(c.env.DB, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'pos.link', 'pos_links', ?, NULL, '{"connected":true}', ?)`,
      bid, c.get('user').id, bid, now()),
  ]);
  // Shown once. A new key replaces the old one, so a lost key is fixed by connecting again.
  return c.json({ key }, 201);
});

posRoutes.post('/businesses/:businessId/pos/unlink', requireRole('pos.link'), async (c) => {
  const bid = c.get('businessId');
  await c.env.DB.batch([
    stmt(c.env.DB, 'DELETE FROM pos_links WHERE business_id = ?', bid),
    stmt(c.env.DB, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'pos.unlink', 'pos_links', ?, '{"connected":true}', NULL, ?)`,
      bid, c.get('user').id, bid, now()),
  ]);
  return c.json({ ok: true });
});

// ---------- receiving

type Obj = Record<string, unknown>;
class Bad extends Error {}
const obj = (v: unknown, what: string): Obj => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Bad(`${what} is missing.`); return v as Obj; };
const str = (o: Obj, k: string, opt = false): string | null => {
  const v = o[k];
  if (v === undefined || v === null || v === '') { if (opt) return null; throw new Bad(`${k} is missing.`); }
  if (typeof v !== 'string' || v.length > 300) throw new Bad(`${k} must be text.`);
  return v;
};
const int = (o: Obj, k: string, opt = false): number | null => {
  const v = o[k];
  if (v === undefined || v === null) { if (opt) return null; throw new Bad(`${k} is missing.`); }
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new Bad(`${k} must be a whole number.`);
  return v;
};
const rs = (p: number) => `₹${Math.trunc(p / 100).toLocaleString('en-IN')}${p % 100 ? `.${String(p % 100).padStart(2, '0')}` : ''}`;
const MODES = ['cash', 'upi', 'card', 'room', 'credit', 'comp', 'advance'];

async function bookrAccount(db: DB, bid: string, id: string | null): Promise<string | null> {
  if (!id) return null;
  return (await one<{ id: string }>(db, 'SELECT id FROM accounts WHERE id = ? AND business_id = ?', id, bid))?.id ?? null;
}

/** The statements that file one message. Throws Bad when it does not have what it should. */
async function file(db: DB, bid: string, id: string, kind: string, body: Obj): Promise<D1PreparedStatement[]> {
  if (kind === 'bill_settled') {
    const bill = obj(body.bill, 'bill');
    const billId = str(body, 'billId')!;
    if (str(bill, 'id') !== billId) throw new Bad('billId does not match the bill.');
    const settledAt = int(body, 'settledAt')!;
    const day = shiftDayOf(settledAt);
    const pays = body.payments;
    if (!Array.isArray(pays) || !pays.length) throw new Bad('payments are missing.');
    const lines = [];
    let sum = 0;
    for (const raw of pays) {
      const p = obj(raw, 'payment');
      const mode = str(p, 'mode')!;
      if (!MODES.includes(mode)) throw new Bad(`mode ${mode} is not known.`);
      const amount = int(p, 'amountPaise')!;
      if (amount <= 0) throw new Bad('A payment amount is not above zero.');
      sum += amount;
      lines.push({ p, mode, amount, account: await bookrAccount(db, bid, str(p, 'bookrAccountId', true)) });
    }
    const total = int(bill, 'totalPaise')!;
    const settleDiscount = int(body, 'discountAtPaymentPaise', true) ?? 0;
    if (settleDiscount < 0 || sum + settleDiscount !== total) throw new Bad(`Payments (${sum}) and discount at payment (${settleDiscount}) do not add up to the bill (${total}).`);
    const tips = Array.isArray(body.tips) ? body.tips.map((x) => int(obj(x, 'tip'), 'amountPaise')!) : [];
    if (tips.some((x) => x <= 0)) throw new Bad('A tip is not above zero.');
    const together = Array.isArray(body.paidTogetherWith) ? body.paidTogetherWith.filter((x) => typeof x === 'string') : [];
    return [
      stmt(db, `INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, guest_name, printed_at, settled_at, shift_day,
          gross_paise, discount_paise, discount_reason, cgst_paise, sgst_paise, round_off_paise, total_paise, paid_together, settle_discount_paise, settle_discount_reason, tip_paise)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        billId, bid, id, str(bill, 'billNo'), str(bill, 'entityName'), bill.gstRegistered ? 1 : 0, str(bill, 'place', true), str(bill, 'guestName', true),
        int(bill, 'printedAt'), settledAt, day, int(bill, 'grossPaise'), int(bill, 'discountPaise'), str(bill, 'discountReason', true),
        int(bill, 'cgstPaise'), int(bill, 'sgstPaise'), int(bill, 'roundOffPaise'), total, JSON.stringify(together), settleDiscount,
        str(body, 'discountAtPaymentReason', true), tips.reduce((a, b) => a + b, 0)),
      ...lines.map(({ p, mode, amount, account }) => stmt(db, `INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise,
          payment_total_paise, account_id, pay_account, card_approval, card_last4, debtor_name, debtor_phone, comp_guest, comp_reason, paid_at, shift_day)
        VALUES (?, ?, ?, ?, ?, 'bill', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId(), bid, id, billId, str(p, 'paymentId'), mode, amount, int(p, 'paymentTotalPaise', true) ?? amount, account, str(p, 'payAccountName', true),
        str(p, 'cardApproval', true), str(p, 'cardLast4', true), str(p, 'debtorName', true), phoneOf(str(p, 'debtorPhone', true)), str(p, 'compGuest', true), str(p, 'compReason', true), settledAt, day)),
    ];
  }
  if (kind === 'receipt') {
    const at = int(body, 'at')!;
    const k = str(body, 'kind')!;
    // A receipt cancelled at the POS (27 Nov 2026, managers only, the same open day): its lines leave the day's payments here.
    if (k === 'cancel') {
      const ids = Array.isArray(body.paymentIds) ? body.paymentIds.filter((x): x is string => typeof x === 'string') : [];
      if (!ids.length) throw new Bad('paymentIds are missing.');
      return [stmt(db, 'DELETE FROM pos_payment_lines WHERE business_id = ? AND payment_id IN (SELECT value FROM json_each(?))', bid, JSON.stringify(ids))];
    }
    if (k !== 'receipt' && k !== 'advance') throw new Bad('kind must be receipt or advance.');
    const acc = obj(body.account, 'account');
    // 30 Nov 2026: the receipt the POS issues once Bookr confirmed a Djubo booking advance.
    const advanceId = str(body, 'advanceId', true);
    const pays = body.payments;
    if (!Array.isArray(pays) || !pays.length) throw new Bad('payments are missing.');
    const out = [];
    for (const raw of pays) {
      const p = obj(raw, 'payment');
      const mode = str(p, 'mode')!;
      if (!['cash', 'upi', 'card', 'bank'].includes(mode)) throw new Bad('A receipt is paid by cash, UPI, card or bank transfer.');
      const amount = int(p, 'amountPaise')!;
      if (amount <= 0) throw new Bad('A payment amount is not above zero.');
      // 30 Nov 2026: the guest's phone (on the payment or the account), and a receipt the POS issued by itself for a
      // Djubo advance (source "djubo", takenBy the booking person) for the proof app.
      out.push(stmt(db, `INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, account_id,
          pay_account, card_approval, card_last4, debtor_name, debtor_phone, source, taken_by, advance_id, utr, paid_at, shift_day)
          VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId(), bid, id, str(p, 'paymentId'), k, mode, amount, amount, await bookrAccount(db, bid, str(p, 'bookrAccountId', true)), str(p, 'payAccountName', true),
        str(p, 'cardApproval', true), str(p, 'cardLast4', true), str(acc, 'name'), phoneOf(str(p, 'debtorPhone', true) ?? str(acc, 'phone', true)),
        str(body, 'source', true), str(body, 'takenBy', true), advanceId, str(p, 'utr', true), at, shiftDayOf(at)));
    }
    // The receipt for a booking advance Bookr confirmed: it leaves the confirmed list the POS asks for.
    if (advanceId) {
      out.push(stmt(db, `UPDATE pos_booking_advances SET receipt_payment_id = ?, receipt_no = ?, receipt_at = ? WHERE business_id = ? AND advance_id = ?`,
        str(obj(pays[0], 'payment'), 'paymentId'), str(body, 'receiptNo', true), at, bid, advanceId));
    }
    return out;
  }
  if (kind === 'bill_void') {
    const at = int(body, 'voidedAt')!;
    return [stmt(db, 'INSERT INTO pos_voids (bill_no, business_id, message_id, total_paise, reason, voided_at, shift_day) VALUES (?, ?, ?, ?, ?, ?, ?)',
      str(body, 'billNo'), bid, id, int(body, 'totalPaise'), str(body, 'reason'), at, shiftDayOf(at))];
  }
  if (kind === 'shift_closed') {
    const day = str(body, 'shiftDay')!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Bad('shiftDay must be a date.');
    // 29 Nov 2026: a close with no drawer count (drawerCounted false) has no counted amount; the reconciliation fields
    // (bills printed, settled, voided, totals per mode, open bills) are kept as sent.
    const counted = body.drawerCounted !== false;
    const recon: Obj = {};
    for (const k of ['billsPrinted', 'billsSettled', 'settledBillNos', 'billsVoided', 'voidedBillNos', 'modeTotalsPaise', 'openBills', 'expectedCashPaise']) if (body[k] !== undefined) recon[k] = body[k];
    const vals = [counted ? int(body, 'countedPaise') : null, counted ? int(body, 'expectedPaise') : int(body, 'expectedCashPaise', true),
      counted ? int(body, 'differencePaise') : null, str(body, 'differenceReason', true), int(body, 'closedAt'), str(body, 'closedBy', true),
      counted ? 1 : 0, body.auto === true ? 1 : 0, Object.keys(recon).length ? JSON.stringify(recon) : null] as const;
    const insert = `INSERT INTO pos_shift_closes (business_id, shift_day, message_id, counted_paise, expected_paise, difference_paise, difference_reason, closed_at, closed_by,
        drawer_counted, auto, recon_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    if (body.correction !== true) return [stmt(db, insert, bid, day, id, ...vals)];
    // A corrected Day close (owner, 2 Dec 2026): replaces Bookr's close for that day; before and after go to the audit log.
    const why = str(body, 'correctionReason')!;
    const before = await one<Record<string, unknown>>(db, `SELECT message_id, counted_paise, expected_paise, difference_paise, difference_reason, closed_at, closed_by,
      drawer_counted, auto FROM pos_shift_closes WHERE business_id = ? AND shift_day = ?`, bid, day);
    const after = { message_id: id, counted_paise: vals[0], expected_paise: vals[1], difference_paise: vals[2], difference_reason: vals[3], closed_at: vals[4],
      closed_by: vals[5], drawer_counted: vals[6], auto: vals[7], why };
    return [
      stmt(db, `${insert} ON CONFLICT (business_id, shift_day) DO UPDATE SET message_id = excluded.message_id, counted_paise = excluded.counted_paise,
          expected_paise = excluded.expected_paise, difference_paise = excluded.difference_paise, difference_reason = excluded.difference_reason,
          closed_at = excluded.closed_at, closed_by = excluded.closed_by, drawer_counted = excluded.drawer_counted, auto = excluded.auto, recon_json = excluded.recon_json`,
        bid, day, id, ...vals),
      stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, NULL, 'pos.close_corrected', 'pos_shift_closes', ?, ?, ?, ?)`,
        bid, day, before ? JSON.stringify(before) : null, JSON.stringify(after), now()),
      ...(before ? [stmt(db, `UPDATE pos_messages SET note = ? WHERE business_id = ? AND id = ?`, `Replaced by a corrected Day close: ${why}`.slice(0, 300), bid, before.message_id)] : []),
    ];
  }
  if (kind === 'bill_open') {
    // A bill printed but not paid when a shift closed (29 Nov 2026).
    const at = int(body, 'asOf')!;
    return [stmt(db, `INSERT INTO pos_bill_events (id, business_id, message_id, kind, change, bill_id, bill_no, before_bill_no, before_paise, after_paise, reason, by_name, place, at, shift_day, body)
      VALUES (?, ?, ?, 'open', NULL, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?)`, newId(), bid, id, str(body, 'billId'), str(body, 'billNo'), int(body, 'totalPaise'),
      str(body, 'place', true), at, str(body, 'asOfShiftDay', true) ?? shiftDayOf(at), JSON.stringify(body))];
  }
  if (kind === 'bill_changed') {
    // A bill changed after it was printed (29 Nov 2026): rebilled (void and printed again), reprinted, or another change.
    const change = str(body, 'change')!;
    const at = int(body, 'rebilledAt', true) ?? int(body, 'at')!;
    return [stmt(db, `INSERT INTO pos_bill_events (id, business_id, message_id, kind, change, bill_id, bill_no, before_bill_no, before_paise, after_paise, reason, by_name, place, at, shift_day, body)
      VALUES (?, ?, ?, 'changed', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`, newId(), bid, id, change, str(body, 'billId', true), str(body, 'billNo', true),
      str(body, 'beforeBillNo', true), int(body, 'beforePaise', true), int(body, 'afterPaise', true), str(body, 'reason', true),
      str(body, 'rebilledBy', true) ?? str(body, 'by', true), at, str(body, 'shiftDay', true) ?? shiftDayOf(at), JSON.stringify(body))];
  }
  if (kind === 'drawer_out') {
    const at = int(body, 'at')!;
    const k = str(body, 'kind')!;
    const mode = str(body, 'mode')!;
    if (k !== 'paid_out' && k !== 'refund') throw new Bad('kind must be paid_out or refund.');
    if (mode !== 'cash' && mode !== 'upi') throw new Bad('mode must be cash or upi.');
    const amount = int(body, 'amountPaise')!;
    if (amount <= 0) throw new Bad('amountPaise must be above zero.');
    const acc = body.account && typeof body.account === 'object' ? (body.account as Obj) : null;
    return [stmt(db, 'INSERT INTO pos_drawer_outs (id, business_id, message_id, kind, mode, amount_paise, note, debtor_name, at, shift_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      str(body, 'drawerOutId'), bid, id, k, mode, amount, str(body, 'note'), acc ? str(acc, 'name', true) : null, at, shiftDayOf(at))];
  }
  if (kind === 'credit_note') {
    const at = int(body, 'at')!;
    const mode = str(body, 'refundMode')!;
    if (!['cash', 'upi', 'card', 'account', 'none'].includes(mode)) throw new Bad('refundMode is not known.');
    return [stmt(db, `INSERT INTO pos_credit_notes (id, business_id, message_id, cn_no, bill_no, reason, taxable_paise, cgst_paise, sgst_paise, total_paise, refund_mode,
        account_id, debtor_name, at, shift_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      str(body, 'creditNoteId'), bid, id, str(body, 'cnNo'), str(body, 'billNo'), str(body, 'reason'), int(body, 'taxablePaise'), int(body, 'cgstPaise'),
      int(body, 'sgstPaise'), int(body, 'totalPaise'), mode, await bookrAccount(db, bid, str(body, 'bookrAccountId', true)), str(body, 'debtorName', true), at, shiftDayOf(at))];
  }
  throw new Bad(`kind ${kind} is not known.`);
}

// POST /api/pos/messages  Authorization: Bearer <key>  { businessId, messages: [{ id, kind, body }] } (up to 50)
// Answers each message: stored, duplicate (already here) or rejected (with why). The POS stops resending all three.
/** A phone number as digits only (the last 10 for an Indian mobile with +91 or 0 in front), or null. */
export const phoneOf = (v: string | null | undefined) => {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d.length >= 6 ? d : null;
};

/** Files one booking_advance message: the advance as the POS now has it, and the message itself. A changed amount is
 *  checked again against the screenshot already added (see src/proof.ts). */
async function fileAdvance(db: DB, bid: string, id: string, body: Obj | null, t: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const keep = (outcome: 'stored' | 'rejected', advanceId: string | null, note: string | null) => stmt(db,
    'INSERT INTO pos_advance_messages (id, business_id, advance_id, body, outcome, note, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, bid, advanceId, JSON.stringify(body ?? {}), outcome, note, t);
  try {
    if (!body) throw new Bad('body is missing.');
    const advanceId = str(body, 'advanceId')!;
    const amount = int(body, 'amountPaise')!;
    const cancelled = body.cancelled === true || amount <= 0;
    if (amount < 0) throw new Bad('amountPaise is below zero.');
    const day = (k: string) => { const v = str(body, k, true); if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Bad(`${k} must be a date.`); return v; };
    const row = [str(body, 'bookingNo'), str(body, 'guestName'), phoneOf(str(body, 'guestPhone', true)), str(body, 'room', true), day('stayFrom'), day('stayTo'),
      amount, str(body, 'takenBy'), phoneOf(str(body, 'takenByPhone', true)), int(body, 'enteredAt'), cancelled ? 1 : 0, id, t];
    await db.batch([
      keep('stored', advanceId, null),
      stmt(db, `INSERT INTO pos_booking_advances (business_id, advance_id, booking_no, guest_name, guest_phone, room, stay_from, stay_to, amount_paise, taken_by,
          taken_by_phone, entered_at, cancelled, message_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, advance_id) DO UPDATE SET booking_no = excluded.booking_no, guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
          room = excluded.room, stay_from = excluded.stay_from, stay_to = excluded.stay_to, amount_paise = excluded.amount_paise, taken_by = excluded.taken_by,
          taken_by_phone = excluded.taken_by_phone, entered_at = excluded.entered_at, cancelled = excluded.cancelled, message_id = excluded.message_id,
          updated_at = excluded.updated_at`, bid, advanceId, ...row),
    ]);
    await recheckAdvance(db, bid, advanceId);
    return { ok: true };
  } catch (e) {
    if (!(e instanceof Bad)) throw e;
    await keep('rejected', null, e.message).run();
    return { ok: false, error: e.message };
  }
}

const CASH_KINDS = ['money_added', 'other_income', 'staff_back', 'deposit', 'expense', 'staff_advance', 'deposit_back', 'deposit_used', 'taken_out'];
/** Files one cash_entry message (POS Cash book, 2 Dec 2026): the entry as the POS now has it, and the message itself. */
async function fileCashEntry(db: DB, bid: string, id: string, body: Obj | null, t: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const keep = (outcome: 'stored' | 'rejected', entryId: string | null, note: string | null) => stmt(db,
    'INSERT INTO pos_cash_messages (id, business_id, entry_id, body, outcome, note, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, bid, entryId, JSON.stringify(body ?? {}), outcome, note, t);
  try {
    if (!body) throw new Bad('body is missing.');
    const entryId = str(body, 'entryId')!;
    const day = str(body, 'shiftDay')!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Bad('shiftDay must be a date.');
    const dir = str(body, 'dir')!;
    if (!['in', 'out', 'none'].includes(dir)) throw new Bad('dir must be in, out or none.');
    const kind = str(body, 'kind')!;
    if (!CASH_KINDS.includes(kind)) throw new Bad(`kind must be one of ${CASH_KINDS.join(', ')}.`);
    const amount = int(body, 'amountPaise')!;
    if (amount <= 0) throw new Bad('amountPaise must be above zero.');
    const row = [day, int(body, 'at'), dir, kind, str(body, 'head', true), str(body, 'person', true), amount, str(body, 'note', true), str(body, 'refId', true),
      str(body, 'by'), str(body, 'approvedBy', true), id, t];
    await db.batch([
      keep('stored', entryId, null),
      stmt(db, `INSERT INTO pos_cash_entries (business_id, entry_id, shift_day, at, dir, kind, head, person, amount_paise, note, ref_id, by_name, approved_by, message_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, entry_id) DO UPDATE SET shift_day = excluded.shift_day, at = excluded.at, dir = excluded.dir, kind = excluded.kind, head = excluded.head,
          person = excluded.person, amount_paise = excluded.amount_paise, note = excluded.note, ref_id = excluded.ref_id, by_name = excluded.by_name,
          approved_by = excluded.approved_by, message_id = excluded.message_id, updated_at = excluded.updated_at`, bid, entryId, ...row),
    ]);
    return { ok: true };
  } catch (e) {
    if (!(e instanceof Bad)) throw e;
    await keep('rejected', null, e.message).run();
    return { ok: false, error: e.message };
  }
}

/** A supplier bill from the POS: { billId, status: approved | cancelled, vendor, invoiceNo?, billDate, totalPaise, lines?, approvedBy?, approvedAt? }. */
async function filePurchase(db: DB, bid: string, id: string, body: Obj | null, t: number): Promise<{ ok: true; billId: string } | { ok: false; error: string }> {
  const keep = (outcome: 'stored' | 'rejected', billId: string | null, note: string | null) => stmt(db,
    'INSERT INTO pos_purchase_messages (id, business_id, bill_id, body, outcome, note, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, bid, billId, JSON.stringify(body ?? {}), outcome, note, t);
  try {
    if (!body) throw new Bad('body is missing.');
    const billId = str(body, 'billId')!;
    const status = str(body, 'status')!;
    if (status !== 'approved' && status !== 'cancelled') throw new Bad('status must be approved or cancelled.');
    const day = str(body, 'billDate')!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Bad('billDate must be a date.');
    const total = int(body, 'totalPaise')!;
    if (total <= 0) throw new Bad('totalPaise must be above zero.');
    const vendor = str(body, 'vendor')!;
    if (!vendor.trim()) throw new Bad('vendor is missing.');
    const lines = Array.isArray(body.lines) ? (body.lines as unknown[]).slice(0, 200) : [];
    await db.batch([
      keep('stored', billId, null),
      stmt(db, `INSERT INTO pos_purchases (business_id, bill_id, status, vendor, invoice_no, bill_day, total_paise, lines, approved_by, approved_at, message_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, bill_id) DO UPDATE SET status = excluded.status, vendor = excluded.vendor, invoice_no = excluded.invoice_no, bill_day = excluded.bill_day,
          total_paise = excluded.total_paise, lines = excluded.lines, approved_by = excluded.approved_by, approved_at = excluded.approved_at,
          message_id = excluded.message_id, updated_at = excluded.updated_at`,
        bid, billId, status, vendor.trim().slice(0, 120), str(body, 'invoiceNo', true)?.slice(0, 60) ?? null, day, total, JSON.stringify(lines),
        str(body, 'approvedBy', true)?.slice(0, 80) ?? null, typeof body.approvedAt === 'number' ? body.approvedAt : null, id, t),
    ]);
    return { ok: true, billId };
  } catch (e) {
    if (!(e instanceof Bad)) throw e;
    await keep('rejected', null, e.message).run();
    return { ok: false, error: e.message };
  }
}

/** Files one payment_method_changed message. A refused one is kept too, with why. */
async function filePayChange(db: DB, bid: string, id: string, body: Obj | null, t: number): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (!body) throw new Bad('body is missing.');
    const reason = str(body, 'reason')!.trim();
    if (!reason) throw new Bad('reason is missing.');
    const card = (k: string) => str(body, k, true)?.slice(0, 20) ?? null;
    await changePayMethod(db, bid, {
      paymentId: str(body, 'paymentId')!, fromMode: str(body, 'fromMode')!, toMode: str(body, 'toMode')!, amountPaise: int(body, 'amountPaise')!,
      bookrAccountId: await bookrAccount(db, bid, str(body, 'bookrAccountId', true)), payAccountName: str(body, 'payAccountName', true)?.slice(0, 80) ?? null,
      cardApproval: card('cardApproval'), cardLast4: card('cardLast4'), reason: reason.slice(0, 300), changedBy: str(body, 'changedBy')!.slice(0, 80), at: int(body, 'at')!,
    }, { source: 'pos', id, userId: null, body: JSON.stringify(body) });
    return { ok: true };
  } catch (e) {
    if (!(e instanceof Bad) && !(e instanceof PayChangeError)) throw e;
    await stmt(db, `INSERT INTO pos_payment_changes (id, business_id, payment_id, source, outcome, body, note, received_at) VALUES (?, ?, ?, 'pos', 'rejected', ?, ?, ?)`,
      id, bid, typeof body?.paymentId === 'string' ? body.paymentId : null, JSON.stringify(body ?? {}), e.message, t).run();
    return { ok: false, error: e.message };
  }
}

/** Full accounts (3 Dec 2026): what a filed message changes in the books. Never stops the POS message being filed. */
async function toBooks(db: DB, bid: string, kind: string, body: Obj) {
  try {
    if (kind === 'bill_settled' && typeof body.billId === 'string') await postBill(db, bid, body.billId);
    else if (kind === 'receipt') {
      // A receipt or advance names its payments; a cancel names the payment ids it takes back.
      const ids = [...(Array.isArray(body.payments) ? (body.payments as Obj[]).map((p) => p?.paymentId) : []), ...(Array.isArray(body.paymentIds) ? body.paymentIds : [])];
      for (const pid of new Set(ids)) if (typeof pid === 'string') await postReceipt(db, bid, pid);
    } else if (kind === 'bill_void' && typeof body.billNo === 'string') {
      const b = await one<{ id: string }>(db, 'SELECT id FROM pos_bills WHERE business_id = ? AND bill_no = ?', bid, body.billNo);
      if (b) await postBill(db, bid, b.id);
    }
  } catch (e) {
    console.error('ledger posting', e);
  }
}

posRoutes.post('/pos/messages', async (c) => {
  const auth = c.req.header('Authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  let data: Obj;
  try { data = obj(await c.req.json(), 'body'); } catch { fail(400, 'Send JSON.'); }
  const bid = typeof data.businessId === 'string' ? data.businessId : '';
  if (!key || !isUuid(bid) || !(await one(c.env.DB, 'SELECT 1 AS ok FROM pos_links WHERE business_id = ? AND key_hash = ?', bid, await sha256(key)))) {
    fail(401, 'This POS is not connected to that business.');
  }
  const messages = data.messages;
  if (!Array.isArray(messages) || messages.length > 50) fail(400, 'messages must be a list of up to 50.');
  const db = c.env.DB;
  const results: { id: string; result: 'stored' | 'duplicate' | 'rejected'; error?: string }[] = [];
  for (const raw of messages) {
    const m = raw && typeof raw === 'object' ? (raw as Obj) : {};
    const id = typeof m.id === 'string' && isUuid(m.id) ? m.id : null;
    if (!id) { results.push({ id: String(m.id ?? ''), result: 'rejected', error: 'Message id must be a UUID.' }); continue; }
    const have = await one<{ business_id: string }>(db, 'SELECT business_id FROM pos_messages WHERE id = ? UNION ALL SELECT business_id FROM pos_event_messages WHERE id = ? UNION ALL SELECT business_id FROM pos_advance_messages WHERE id = ? UNION ALL SELECT business_id FROM pos_cash_messages WHERE id = ? UNION ALL SELECT business_id FROM pos_purchase_messages WHERE id = ?', id, id, id, id, id)
      // D1 allows at most 5 terms in one compound SELECT.
      ?? await one<{ business_id: string }>(db, 'SELECT business_id FROM pos_payment_changes WHERE id = ? UNION ALL SELECT business_id FROM pos_room_messages WHERE id = ?', id, id);
    if (have) { results.push({ id, result: have.business_id === bid ? 'duplicate' : 'rejected', ...(have.business_id === bid ? {} : { error: 'Message id already used.' }) }); continue; }
    const kind = typeof m.kind === 'string' ? m.kind : '';
    const body = m.body && typeof m.body === 'object' ? (m.body as Obj) : null;
    const t = now();
    // A Djubo booking advance (30 Nov 2026): kept in pos_advance_messages and pos_booking_advances.
    if (kind === 'booking_advance') {
      const r = await fileAdvance(db, bid, id, body, t);
      results.push(r.ok ? { id, result: 'stored' } : { id, result: 'rejected', error: r.error });
      continue;
    }
    // A POS Cash book entry (2 Dec 2026): kept in pos_cash_messages and pos_cash_entries.
    if (kind === 'cash_entry') {
      const r = await fileCashEntry(db, bid, id, body, t);
      results.push(r.ok ? { id, result: 'stored' } : { id, result: 'rejected', error: r.error });
      continue;
    }
    // A supplier bill approved (or cancelled) by the admin in the POS (3 Dec 2026): kept in pos_purchases, booked as a Purchase.
    if (kind === 'purchase_bill') {
      const r = await filePurchase(db, bid, id, body, t);
      if (r.ok) { try { await postPurchase(db, bid, r.billId); } catch (e) { console.error('purchase to books', e); } }
      results.push(r.ok ? { id, result: 'stored' } : { id, result: 'rejected', error: r.error });
      continue;
    }
    // A payment's method changed in the POS while its day was open (4 Dec 2026): kept in pos_payment_changes.
    if (kind === 'payment_method_changed') {
      const r = await filePayChange(db, bid, id, body, t);
      results.push(r.ok ? { id, result: 'stored' } : { id, result: 'rejected', error: r.error });
      continue;
    }
    // An ICICI card report mail the POS read in xoxohostel (5 Dec 2026): its files kept like a report mail; read after the
    // answer (a PDF goes to Claude), and at the next sync if not then.
    if (kind === 'card_report') {
      const r = await fileCardReport(c.env, bid, body, t);
      if (r.ok && r.ids.length) {
        const reading = readPosCardFiles(c.env, bid, r.ids).catch((e) => console.error('card report', e));
        try { c.executionCtx.waitUntil(reading); } catch { await reading; }
      }
      results.push(r.ok ? { id, result: r.duplicate ? 'duplicate' : 'stored' } : { id, result: 'rejected', error: r.error });
      continue;
    }
    // Room invoices, room credit notes, check-outs with no invoice and OTA payouts (4 Dec 2026): kept in pos_room_messages
    // and their own tables; invoices and credit notes from 1 Dec are booked as they come.
    if ((ROOM_KINDS as readonly string[]).includes(kind)) {
      const r = await fileRoomMessage(db, bid, id, kind, body, t);
      if (r.ok && r.post) {
        try { await (r.post.kind === 'invoice' ? postRoomInvoice(db, bid, r.post.id) : postRoomCreditNote(db, bid, r.post.id)); } catch (e) { console.error('room to books', e); }
      }
      results.push(r.ok ? { id, result: 'stored' } : { id, result: 'rejected', error: r.error });
      continue;
    }
    // bill_open and bill_changed (29 Nov 2026) are kept in pos_event_messages; everything else in pos_messages.
    const event = kind === 'bill_open' || kind === 'bill_changed';
    const save = (outcome: 'stored' | 'rejected', note: string | null) => stmt(db,
      `INSERT INTO ${event ? 'pos_event_messages' : 'pos_messages'} (id, business_id, kind, body, outcome, note, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, bid, event || ['bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note'].includes(kind) ? kind : 'bill_settled', JSON.stringify(body ?? {}), outcome, note, t);
    // A bill the POS sends again (resend: true, 3 Dec 2026), to bring in what Bookr did not have (the menu section of each
    // item): the bill already filed now reads this message. The amounts must be the same; a new bill is filed as usual.
    if (kind === 'bill_settled' && body?.resend === true && typeof body.billId === 'string') {
      const was = await one<{ total_paise: number }>(db, 'SELECT total_paise FROM pos_bills WHERE business_id = ? AND id = ?', bid, body.billId);
      if (was) {
        const bill = body.bill && typeof body.bill === 'object' ? (body.bill as Obj) : {};
        if (bill.totalPaise !== was.total_paise) {
          await save('rejected', 'A resent bill has a different total from the one Bookr has.').run();
          results.push({ id, result: 'rejected', error: 'A resent bill has a different total from the one Bookr has.' });
          continue;
        }
        await db.batch([save('stored', null), stmt(db, 'UPDATE pos_bills SET message_id = ? WHERE business_id = ? AND id = ?', id, bid, body.billId)]);
        await toBooks(db, bid, kind, body);
        results.push({ id, result: 'stored' });
        continue;
      }
    }
    try {
      if (!body) throw new Bad('body is missing.');
      await db.batch([save('stored', null), ...(await file(db, bid, id, kind, body))]);
      await toBooks(db, bid, kind, body);
      results.push({ id, result: 'stored' });
    } catch (e) {
      const why = e instanceof Bad ? e.message
        : String((e as Error)?.message ?? '').includes('UNIQUE') ? 'Already have this bill, void or shift close under another message.' : null;
      if (why === null) throw e;
      // Kept, so a person can see what the POS sent and why it was not filed.
      await save('rejected', why).run();
      results.push({ id, result: 'rejected', error: why });
    }
  }
  return c.json({ results });
});

// ---------- Bookr's own change of a payment's method, once the POS day is closed (owner approved 4 Dec 2026, mock
// "Change a payment's method"). The owner or accountant only. The POS is not told: Bookr keeps it from then on.
posRoutes.post('/businesses/:businessId/pos/payments/:paymentId/method', requireRole('ledger.post'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const paymentId = c.req.param('paymentId');
  let body: Obj;
  try { body = obj(await c.req.json(), 'body'); } catch { fail(400, 'Send JSON.'); }
  const line = await one<{ mode: string; shift_day: string; payment_total_paise: number }>(db,
    'SELECT mode, shift_day, payment_total_paise FROM pos_payment_lines WHERE business_id = ? AND payment_id = ? LIMIT 1', bid, paymentId);
  if (!line) fail(404, 'Payment not found.');
  if (!(await posDayClosed(db, bid, line.shift_day))) fail(409, `The ${line.shift_day} POS day is still open. Change it in the POS.`);
  const toMode = typeof body.toMode === 'string' ? body.toMode : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
  if (!reason) fail(400, 'Say why the method changes.');
  const accountId = typeof body.accountId === 'string' && body.accountId ? body.accountId : null;
  const account = accountId ? await one<{ id: string; name: string }>(db, "SELECT id, name FROM accounts WHERE id = ? AND business_id = ? AND kind = 'bank'", accountId, bid) : null;
  if (accountId && !account) fail(400, 'Choose a bank account of this business.');
  if ((toMode === 'upi' || toMode === 'bank') && !account) fail(400, 'Choose the account the money went into.');
  const card = (k: string) => (typeof body[k] === 'string' && body[k] ? String(body[k]).trim().slice(0, 20) : null);
  const user = c.get('user');
  try {
    const r = await changePayMethod(db, bid, { paymentId, fromMode: line.mode, toMode, amountPaise: line.payment_total_paise, bookrAccountId: account?.id ?? null,
      payAccountName: account?.name ?? null, cardApproval: card('cardApproval'), cardLast4: card('cardLast4'), reason, changedBy: user.name, at: now() },
      { source: 'bookr', id: newId(), userId: user.id, body: null });
    return c.json({ result: r, from: line.mode, to: toMode });
  } catch (e) {
    if (e instanceof PayChangeError) fail(400, e.message);
    throw e;
  }
});

// ---------- one shift's POS bills, with the evidence Bookr already holds for each payment

posRoutes.get('/businesses/:businessId/pos', requireRole('sales.view'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const day = c.req.query('day') ?? shiftDayOf(now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(400, 'day must be a date.');
  const link = await one<{ created_at: number }>(db, 'SELECT created_at FROM pos_links WHERE business_id = ?', bid);
  const last = await one<{ at: number | null }>(db, 'SELECT max(at) AS at FROM (SELECT max(received_at) AS at FROM pos_messages WHERE business_id = ? UNION ALL SELECT max(received_at) FROM pos_event_messages WHERE business_id = ?)', bid, bid);
  const rejected = await all(db, `SELECT id, kind, note, received_at AS receivedAt FROM pos_messages WHERE business_id = ? AND outcome = 'rejected'
    UNION ALL SELECT id, kind, note, received_at FROM pos_event_messages WHERE business_id = ? AND outcome = 'rejected' ORDER BY receivedAt DESC LIMIT 20`, bid, bid);
  const bills = await all<Record<string, unknown> & { id: string }>(db, `SELECT id, bill_no AS billNo, entity_name AS entityName, gst_registered AS gstRegistered, place,
      guest_name AS guestName, settled_at AS settledAt, gross_paise AS grossPaise, discount_paise AS discountPaise, discount_reason AS discountReason,
      cgst_paise + sgst_paise AS gstPaise, total_paise AS totalPaise, paid_together AS paidTogether,
      settle_discount_paise AS settleDiscountPaise, settle_discount_reason AS settleDiscountReason, tip_paise AS tipPaise
    FROM pos_bills WHERE business_id = ? AND shift_day = ? ORDER BY settled_at, bill_no`, bid, day);
  const lines = await all<{ id: string; bill_id: string | null; payment_id: string; kind: string; mode: string; amount_paise: number; payment_total_paise: number;
    account_id: string | null; account_name: string | null; pay_account: string | null; card_approval: string | null; card_last4: string | null;
    debtor_name: string | null; comp_guest: string | null; comp_reason: string | null; paid_at: number }>(db, `SELECT l.*, a.name AS account_name
    FROM pos_payment_lines l LEFT JOIN accounts a ON a.id = l.account_id WHERE l.business_id = ? AND l.shift_day = ? ORDER BY l.paid_at`, bid, day);

  // Evidence, read only. A card payment: the card machine's payment with the slip's approval code and last 4.
  // A UPI payment: credits of the whole tender's amount into its account within two hours.
  const evidence: Record<string, string> = {};
  for (const l of lines) {
    if (evidence[l.payment_id] !== undefined) continue;
    if (l.mode === 'card' && l.card_approval && l.card_last4) {
      const s = await one<{ settled_on: string; amount_paise: number }>(db, `SELECT settled_on, amount_paise FROM card_settlements
        WHERE business_id = ? AND upper(auth_code) = ? AND card_last4 = ? ORDER BY abs(paid_at - ?) LIMIT 1`, bid, l.card_approval.toUpperCase(), l.card_last4, l.paid_at);
      evidence[l.payment_id] = s ? `Card machine payment of ${rs(s.amount_paise)}, settled ${s.settled_on}` : 'Card report not in yet';
    }
    if (l.mode === 'upi') {
      const n = l.account_id ? (await one<{ n: number }>(db, `SELECT count(*) AS n FROM bank_rows WHERE business_id = ? AND account_id = ? AND kind = 'upi_in'
        AND amount_paise = ? AND posted_at BETWEEN ? AND ?`, bid, l.account_id, l.payment_total_paise, l.paid_at - 7200000, l.paid_at + 7200000))!.n : 0;
      evidence[l.payment_id] = !l.account_id ? 'No Bookr account set for this QR in the POS' : n === 1 ? 'One bank credit of this amount' : n ? `${n} bank credits of this amount` : 'No bank credit yet';
    }
  }
  // A payment's method changes, newest first (4 Dec 2026).
  const changes = await changesOf(db, bid, [...new Set(lines.map((l) => l.payment_id))]);
  const lineOut = (l: (typeof lines)[number]) => ({
    paymentId: l.payment_id, changes: changes.get(l.payment_id) ?? [], accountId: l.account_id,
    kind: l.kind, mode: l.mode, amountPaise: l.amount_paise, paymentTotalPaise: l.payment_total_paise, account: l.account_name ?? l.pay_account,
    cardApproval: l.card_approval, cardLast4: l.card_last4, debtor: l.debtor_name, compGuest: l.comp_guest, compReason: l.comp_reason, paidAt: l.paid_at,
    evidence: evidence[l.payment_id] ?? null,
  });
  const byMode: Record<string, number> = {};
  for (const l of lines.filter((x) => x.kind === 'bill')) byMode[l.mode] = (byMode[l.mode] ?? 0) + l.amount_paise;
  return c.json({
    day,
    link: link ? { connectedAt: link.created_at, lastMessageAt: last?.at ?? null } : null,
    bills: bills.map((b) => ({ ...b, paidTogether: JSON.parse(String(b.paidTogether)), payments: lines.filter((l) => l.bill_id === b.id).map(lineOut) })),
    receipts: lines.filter((l) => l.kind !== 'bill').map(lineOut),
    byMode,
    creditNotes: await all(db, 'SELECT cn_no AS cnNo, bill_no AS billNo, reason, total_paise AS totalPaise, refund_mode AS refundMode, at FROM pos_credit_notes WHERE business_id = ? AND shift_day = ? ORDER BY at', bid, day),
    drawerOuts: await all(db, 'SELECT kind, mode, amount_paise AS amountPaise, note, debtor_name AS debtor, at FROM pos_drawer_outs WHERE business_id = ? AND shift_day = ? ORDER BY at', bid, day),
    voids: await all(db, 'SELECT bill_no AS billNo, total_paise AS totalPaise, reason, voided_at AS voidedAt FROM pos_voids WHERE business_id = ? AND shift_day = ?', bid, day),
    shiftClose: await one(db, `SELECT counted_paise AS countedPaise, expected_paise AS expectedPaise, difference_paise AS differencePaise, difference_reason AS differenceReason,
      closed_at AS closedAt, closed_by AS closedBy, drawer_counted AS drawerCounted, auto FROM pos_shift_closes WHERE business_id = ? AND shift_day = ?`, bid, day),
    rejected,
    // For Change method (4 Dec 2026): the bank accounts money can go into.
    payAccounts: await all(db, "SELECT id, name FROM accounts WHERE business_id = ? AND kind = 'bank' AND closed_at IS NULL ORDER BY name", bid),
  });
});

// ---------- the payment proof list (approved 24 Nov 2026)

const PROOF_MODES: PosMode[] = ['cash', 'upi', 'card', 'room', 'credit', 'comp', 'advance'];

/** One bill or receipt as the POS sends it for the list (printed bills too, which Bookr has not been sent). */
function proofBill(raw: unknown): ProofBill {
  const b = obj(raw, 'bill');
  const kind = str(b, 'kind');
  const state = str(b, 'state');
  if (kind !== 'bill' && kind !== 'receipt') throw new Bad('kind must be bill or receipt.');
  if (state !== 'printed' && state !== 'settled') throw new Bad('state must be printed or settled.');
  const tenders = b.tenders ?? [];
  if (!Array.isArray(tenders) || tenders.length > 20) throw new Bad('tenders must be a list.');
  return {
    key: str(b, 'key')!, billNo: str(b, 'billNo', true), receiptNo: str(b, 'receiptNo', true), kind, state, totalPaise: int(b, 'totalPaise')!, discountPaise: int(b, 'discountPaise', true) ?? 0,
    at: int(b, 'at')!, label: str(b, 'label', true),
    tenders: tenders.map((r) => {
      const t = obj(r, 'tender');
      const mode = str(t, 'mode') as PosMode;
      if (!PROOF_MODES.includes(mode)) throw new Bad(`mode ${mode} is not known.`);
      return { paymentId: str(t, 'paymentId')!, mode, amountPaise: int(t, 'amountPaise')!, totalPaise: int(t, 'totalPaise')!,
        cardApproval: str(t, 'cardApproval', true), cardLast4: str(t, 'cardLast4', true), paidAt: int(t, 'paidAt')! };
    }),
  };
}

// From 1 Dec 2026 the answer comes from Staff app proof only (src/appProof.ts); the Guest payment WhatsApp group is not
// matched any more. matchProof / loadProof stay for the WhatsApp screens.
async function proofAnswer(db: DB, bid: string, day: string, _startHour: number, bills: ProofBill[]) {
  return appProofAnswer(db, bid, day, bills);
}

// POST /api/pos/proof  Authorization: Bearer <key>  { businessId, shiftDay, startHour, bills: [...] } (up to 600)
// The POS asks every 10-15 s with its own bills of the shift (printed and settled); Bookr answers each bill's proof from
// the Staff app (source 'app'; each proof entry carries uploadId, by and status, for See the screenshot). Reads only.
posRoutes.post('/pos/proof', async (c) => {
  const auth = c.req.header('Authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  let data: Obj;
  try { data = obj(await c.req.json(), 'body'); } catch { fail(400, 'Send JSON.'); }
  const bid = typeof data.businessId === 'string' ? data.businessId : '';
  if (!key || !isUuid(bid) || !(await one(c.env.DB, 'SELECT 1 AS ok FROM pos_links WHERE business_id = ? AND key_hash = ?', bid, await sha256(key)))) {
    fail(401, 'This POS is not connected to that business.');
  }
  const day = typeof data.shiftDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.shiftDay) ? data.shiftDay : fail(400, 'shiftDay must be a date.');
  const startHour = data.startHour === undefined ? 8 : Number.isInteger(data.startHour) && (data.startHour as number) >= 0 && (data.startHour as number) <= 23
    ? (data.startHour as number) : fail(400, 'startHour must be 0 to 23.');
  if (!Array.isArray(data.bills) || data.bills.length > 600) fail(400, 'bills must be a list of up to 600.');
  let bills: ProofBill[];
  try { bills = (data.bills as unknown[]).map(proofBill); } catch (e) { if (e instanceof Bad) fail(400, e.message); throw e; }
  return c.json(await proofAnswer(c.env.DB, bid, day, startHour, bills));
});

// GET /api/businesses/:id/pos/proof?day=  The same list from the bills the POS has sent Bookr (settled only), for
// reconciling in Bookr.
posRoutes.get('/businesses/:businessId/pos/proof', requireRole('sales.view'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const day = c.req.query('day') ?? shiftDayOf(now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(400, 'day must be a date.');
  return c.json(await proofAnswer(db, bid, day, 8, await loadShiftBills(db, bid, day)));
});

// ---------- WhatsApp reading, from the POS's Settings › WhatsApp (approved 27 Nov 2026)
// The POS checks its own staff's role on every request (owner or manager to switch a group, owner only to start a new
// one) and says who it is in `by`; Bookr checks the POS key, keeps the role rule too, and writes the name in the history
// (user_id empty, "by" in the change). Groups read for another business are never shown or changed.

/** The business the POS key proves, or a 401. */
async function posBusiness(c: { req: { header: (n: string) => string | undefined }; env: AppEnv['Bindings'] }, data: Obj): Promise<string> {
  const auth = c.req.header('Authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const bid = typeof data.businessId === 'string' ? data.businessId : '';
  if (!key || !isUuid(bid) || !(await one(c.env.DB, 'SELECT 1 AS ok FROM pos_links WHERE business_id = ? AND key_hash = ?', bid, await sha256(key)))) {
    fail(401, 'This POS is not connected to that business.');
  }
  return bid;
}
async function posBody(c: { req: { json: () => Promise<unknown> } }): Promise<Obj> {
  try { return obj(await c.req.json(), 'body'); } catch { fail(400, 'Send JSON.'); }
}
const WA_ROLES = ['owner', 'manager'] as const;
/** "POS · Ravi (manager)", from { name, role }. */
function posBy(data: Obj, roles: readonly string[] = WA_ROLES, refusal?: string): string {
  const by = data.by && typeof data.by === 'object' ? data.by as Obj : {};
  const name = typeof by.name === 'string' ? by.name.trim().slice(0, 60) : '';
  const role = typeof by.role === 'string' ? by.role : '';
  if (!name) fail(400, 'by.name is missing.');
  if (!roles.includes(role)) fail(403, refusal ?? (roles.length === 1 ? 'Only the Owner can start reading a new group.' : 'Only an owner or manager can change WhatsApp reading.'));
  return `POS · ${name} (${role})`;
}
const waAct = async <T>(fn: () => Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) { if (e instanceof InboxError) fail(e.status, e.message); throw e; }
};

async function waStatus(db: DB, bid: string) {
  const day = 86_400_000;
  const t = now();
  const todayFrom = Math.floor((t + IST_OFFSET_MS) / day) * day - IST_OFFSET_MS;
  const [view, listener, today, link] = await Promise.all([
    groupsView(db, bid),
    one<{ last_heartbeat_at: number | null; last_message_at: number | null; state: string | null }>(db,
      'SELECT last_heartbeat_at, last_message_at, state FROM wa_listener_status WHERE id = 1'),
    all<{ group_id: string; n: number }>(db, 'SELECT group_id, count(*) AS n FROM wa_items WHERE business_id = ? AND sent_at >= ? GROUP BY group_id', bid, todayFrom),
    linkView(db),
  ]);
  const byGroup = new Map(today.map((r) => [r.group_id, r.n]));
  return {
    listener: { lastSeenAt: listener?.last_heartbeat_at ?? null, lastMessageAt: listener?.last_message_at ?? null, state: listener?.state ?? null },
    groups: view.groups.map((g) => ({ id: g.id, name: g.name, department: g.department, active: g.active, posProof: g.posProof, lastAt: g.lastAt,
      today: byGroup.get(g.id) ?? 0 })),
    seen: view.seen,
    departments: view.departments,
    link,
    at: t,
  };
}

// POST /api/pos/wa  { businessId }  The listener's state and this business's groups.
posRoutes.post('/pos/wa', async (c) => {
  const data = await posBody(c);
  const bid = await posBusiness(c, data);
  return c.json(await waStatus(c.env.DB, bid));
});

// POST /api/pos/wa/edit  { businessId, groupId, active?, posProof?, by: { name, role } }  Owner or manager.
posRoutes.post('/pos/wa/edit', async (c) => {
  const data = await posBody(c);
  const bid = await posBusiness(c, data);
  const by = posBy(data);
  const id = typeof data.groupId === 'string' && isUuid(data.groupId) ? data.groupId : fail(404, 'Group not found.');
  for (const k of ['active', 'posProof']) if (data[k] !== undefined && typeof data[k] !== 'boolean') fail(400, `${k} must be true or false.`);
  if (data.active === undefined && data.posProof === undefined) fail(400, 'Nothing to change.');
  await waAct(() => editGroup(c.env.DB, bid, null, id, { active: data.active as boolean | undefined, posProof: data.posProof as boolean | undefined }, by));
  return c.json(await waStatus(c.env.DB, bid));
});

// POST /api/pos/wa/add  { businessId, waGroupId, department?, posProof?, by: { name, role } }  Owner only.
posRoutes.post('/pos/wa/add', async (c) => {
  const data = await posBody(c);
  const bid = await posBusiness(c, data);
  const by = posBy(data, ['owner']);
  const waGroupId = typeof data.waGroupId === 'string' && /^[0-9-]+@g\.us$/.test(data.waGroupId.trim()) ? data.waGroupId.trim() : fail(400, 'Choose a group the reception phone is in.');
  // Only a group the listener has seen: the POS picks from that list, never types an id.
  if (!await one(c.env.DB, 'SELECT 1 AS ok FROM wa_seen_groups WHERE wa_group_id = ?', waGroupId)) fail(400, 'The reception phone is not in that group.');
  const dep = data.department === undefined || data.department === null ? null : typeof data.department === 'string' && data.department.trim().length <= 80
    ? data.department.trim() || null : fail(400, 'Department must be short text.');
  if (data.posProof !== undefined && typeof data.posProof !== 'boolean') fail(400, 'posProof must be true or false.');
  await waAct(() => addGroup(c.env.DB, bid, null, { waGroupId, department: dep, posProof: data.posProof as boolean | undefined }, by));
  return c.json(await waStatus(c.env.DB, bid), 201);
});

// POST /api/pos/wa/link  { businessId, action: link | unlink | cancel, by: { name, role } }  Owner only (27 Nov 2026).
// Link: the PC logs out of any number and shows a QR here to scan, for 3 minutes. Unlink: it logs out and stops reading.
posRoutes.post('/pos/wa/link', async (c) => {
  const data = await posBody(c);
  const bid = await posBusiness(c, data);
  const by = posBy(data, ['owner'], 'Only the Owner can link, switch or unlink the WhatsApp number.');
  const action = data.action === 'link' || data.action === 'unlink' || data.action === 'cancel' ? data.action : fail(400, 'action is link, unlink or cancel.');
  try { await askLink(c.env.DB, bid, action, by); } catch (e) { if (e instanceof LinkError) fail(e.status, e.message); throw e; }
  return c.json(await waStatus(c.env.DB, bid));
});
