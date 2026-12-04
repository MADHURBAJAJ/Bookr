// Room invoices to Bookr (owner, 4 Dec 2026). Bookr books room sales at invoice time (Dr guest advance + Dr room debtor,
// Cr room sales + CGST + SGST), so the POS sends:
//   room_invoice      each room tax invoice, with the stay's bookings and its room account line by line;
//   room_credit_note  each room credit note;
//   room_no_invoice   each stay checked out with no invoice (no rent from Djubo), for Bookr to list and check.
// Invoices and credit notes never change once made (the database refuses it), so each is sent once. Messages are queued by
// a sweep (after a check-out or a credit note, and every 5 minutes), which also queued the ones made before this (the
// backfill). They wait in the outbox until Bookr stores them (BOOKR_ROOMS = '1').
//
// Room account lines: amountPaise as on the room account, positive adds to what the guest owes, negative takes off.
//   rent                 room rent (bookingNo when from a booking; else byHand: true, note, enteredBy (staff name, or null when
//                        the POS wrote it itself) and at)
//   bill                 a food or bar bill charged to the room (Bookr has it as bill_settled, mode room)
//   bill_credit_note     a credit note on such a bill
//   paid_to_ota          one net line per booking: what the OTA (ota) was paid before arrival
//   booking_team_before  one net line per booking: booking team advance taken before 1 Dec 2026 (no POS receipt)
//   booking_team_pending booking team advances from 1 Dec waiting for Bookr's confirmation (advances: their ids)
//   booking_team_advance a confirmed booking team advance (advanceId, paymentId, receiptNo)
//   advance              an advance taken at the hotel (paymentId, receiptNo)
//   receipt              a payment taken at the hotel (paymentId, receiptNo)
//   deposit              a refundable deposit taken at the hotel (paymentId, receiptNo)
//   refund               money given back
//   advance_used         a credit account's advance used on the room
//   moved                moved to (negative) or from (positive) another account (account: {id, name, kind credit|room})
//   other                anything else (kind: the POS's own word)
// A line from a cancelled receipt, and the line that undoes it, carry cancelled: true.
import { all, newId, now, one, stmt, type DB } from '../../src/db';
import { shiftDayAt } from './billing';
import type { Env } from './types';

export const ROOM_KINDS = ['room_invoice', 'room_credit_note', 'room_no_invoice'] as const;
/** The room messages' version: 2 added who entered rent by hand (4 Dec 2026). */
export const ROOM_V = 3;
export const roomsOn = (env: Env) => env.BOOKR_ROOMS === '1';

const PENDING_NOTE = 'Advance (booking team), pending confirmation';
const BEFORE_NOTE = 'Advance paid before arrival (booking team)';

type Entry = { id: string; kind: string; amount_paise: number; at: number; note: string | null; bill_id: string | null; bill_no: string | null; bill_day: string | null;
  payment_id: string | null; mode: string | null; via: string | null; receipt_no: string | null; advance_id: string | null; booking_id: string | null;
  booking_no: string | null; room: string; cancelled: number; other_id: string | null; other_name: string | null; other_kind: string | null; by_name: string | null };

/** Which OTA sold a booking, from Djubo's channel or the MakeMyTrip / Goibibo copy's id (NH… is MakeMyTrip, GH… Goibibo). */
export function otaOf(channel: string | null, otaId: string | null): 'MakeMyTrip' | 'Goibibo' | 'Cleartrip' | null {
  const c = (channel ?? '').toUpperCase().replace(/\s+/g, '');
  if (c.includes('GOIBIBO')) return 'Goibibo';
  if (c.includes('MAKEMYTRIP') || c.includes('MYBIZ')) return 'MakeMyTrip';
  if (c.includes('CLEARTRIP')) return 'Cleartrip';
  if (otaId?.startsWith('GH')) return 'Goibibo';
  if (otaId?.startsWith('NH')) return 'MakeMyTrip';
  return null;
}

/** The stay's bookings (and its group's), as Bookr knows them: number, source, channel, the OTA and its booking id. */
export async function stayBookingsOf(db: DB, stayId: string) {
  const rows = await all<{ ext_ref: string; source: string; channel: string | null; status: string; check_in: string | null; check_out: string | null;
    ota_id: string | null; ota_channel: string | null }>(db,
    `SELECT DISTINCT k.ext_ref, k.source, k.channel, k.status, k.check_in, k.check_out,
       CASE WHEN k.source = 'mmt' THEN coalesce(k.ota_ref, k.ext_ref) ELSE coalesce(k.ota_ref,
         (SELECT coalesce(m.ota_ref, m.ext_ref) FROM bookings m WHERE m.source = 'mmt' AND (m.id = k.match_id OR m.match_id = k.id) LIMIT 1),
         (SELECT coalesce(m.ota_ref, m.ext_ref) FROM bookings m WHERE m.source = 'mmt' AND m.business_id = k.business_id AND m.pnr = k.pnr AND k.pnr IS NOT NULL LIMIT 1)) END AS ota_id,
       (SELECT m.channel FROM bookings m WHERE m.source = 'mmt' AND (m.id = k.match_id OR m.match_id = k.id) LIMIT 1) AS ota_channel
     FROM bookings k
     WHERE k.stay_id IN (SELECT id FROM stays WHERE id = ?1 OR group_stay_id = ?1) ORDER BY k.check_in, k.source, k.ext_ref`, stayId);
  const bookings = rows.map((r) => {
    const ota = otaOf(r.channel, r.ota_id) ?? otaOf(r.ota_channel, null);
    return { bookingNo: r.ext_ref, source: r.source === 'mmt' ? 'makemytrip' : r.source, channel: r.channel, status: r.status,
      checkIn: r.check_in, checkOut: r.check_out, ota, otaBookingId: ota ? r.ota_id : null };
  });
  const live = bookings.filter((b) => b.status !== 'cancelled');
  const pick = live.length ? live : bookings;
  // Djubo's booking first (it has the advance and the GST); a stay with neither is the desk's (a walk-in or a reservation here).
  const main = pick.find((b) => b.source === 'djubo') ?? pick.find((b) => b.source === 'makemytrip') ?? null;
  return { bookings, source: main ? main.source : 'desk', channel: main?.channel ?? null };
}

/** The room account line by line (the stay's and its group's), in the order it was written. */
export async function roomAccountLines(db: DB, stayId: string) {
  const es = await all<Entry>(db, `SELECT e.id, e.kind, e.amount_paise, e.at, e.note, e.bill_id, b.bill_no, b.shift_day AS bill_day, e.payment_id, p.mode, p.via,
      st.receipt_no, st.advance_id, e.booking_id, k.ext_ref AS booking_no, s.room,
      EXISTS (SELECT 1 FROM receipt_cancels rc WHERE rc.settlement_id = st.id) AS cancelled,
      o.id AS other_id, o.name AS other_name, o.kind AS other_kind, sf.name AS by_name
    FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id JOIN stays s ON s.id = d.stay_id
    LEFT JOIN bills b ON b.id = e.bill_id LEFT JOIN payments p ON p.id = e.payment_id LEFT JOIN settlements st ON st.id = p.settlement_id
    LEFT JOIN bookings k ON k.id = e.booking_id LEFT JOIN staff sf ON sf.id = e.by_staff
    -- A move's other side: the same moment, the opposite amount, on another account.
    LEFT JOIN debtor_accounts o ON e.kind = 'transfer' AND o.id = (SELECT x.account_id FROM debtor_entries x WHERE x.business_id = e.business_id AND x.kind = 'transfer'
      AND x.at = e.at AND x.amount_paise = -e.amount_paise AND x.account_id <> e.account_id LIMIT 1)
    WHERE s.id = ?1 OR s.group_stay_id = ?1 ORDER BY e.at, e.kind <> 'room_rent', e.id`, stayId);
  const lines: Record<string, unknown>[] = [];
  // Paid before arrival: one net line per booking (and one for pending booking team advances), where its first entry was.
  const net = new Map<string, Record<string, unknown>>();
  for (const e of es) {
    const base = { room: e.room, at: e.at, amountPaise: e.amount_paise };
    if (e.kind === 'prepaid') {
      const pending = !e.booking_id && e.note === PENDING_NOTE;
      const ota = /^Paid to (.+)$/.exec(e.note ?? '')?.[1] ?? null;
      const key = pending ? 'pending' : `${e.booking_id ?? ''}|${e.note ?? ''}`;
      const x = net.get(key);
      if (x) { x.amountPaise = (x.amountPaise as number) + e.amount_paise; continue; }
      const line: Record<string, unknown> = pending ? { kind: 'booking_team_pending', ...base }
        : ota ? { kind: 'paid_to_ota', ota, bookingNo: e.booking_no, ...base }
        : { kind: e.note === BEFORE_NOTE || e.booking_id ? 'booking_team_before' : 'other', posKind: 'prepaid', bookingNo: e.booking_no, note: e.note, ...base };
      net.set(key, line);
      lines.push(line);
      continue;
    }
    const pay = e.payment_id ? { paymentId: e.payment_id, receiptNo: e.receipt_no, mode: e.via === 'bank' ? 'bank' : e.mode, ...(e.cancelled ? { cancelled: true } : {}) } : {};
    switch (e.kind) {
      // Rent not from a booking (4 Dec 2026, for Bookr to list): added or taken off by hand, with who did it (null when the POS
      // wrote it itself, e.g. rent moved between bills) and when (at).
      case 'room_rent': lines.push({ kind: 'rent', ...base, ...(e.booking_no ? { bookingNo: e.booking_no } : { note: e.note, byHand: true, enteredBy: e.by_name }) }); break;
      case 'charge': lines.push({ kind: 'bill', ...base, billId: e.bill_id, billNo: e.bill_no, billDay: e.bill_day }); break;
      case 'credit_note': lines.push({ kind: e.bill_id ? 'bill_credit_note' : 'other', posKind: e.kind, ...base, billId: e.bill_id, billNo: e.bill_no, note: e.note }); break;
      case 'advance': lines.push({ kind: e.advance_id ? 'booking_team_advance' : 'advance', ...base, ...(e.advance_id ? { advanceId: e.advance_id } : {}), ...pay, note: e.note }); break;
      case 'receipt': lines.push({ kind: 'receipt', ...base, ...pay, note: e.note }); break;
      case 'deposit': lines.push({ kind: 'deposit', ...base, ...pay, note: e.note }); break;
      case 'refund': lines.push({ kind: 'refund', ...base, ...pay, note: e.note }); break;
      case 'advance_used': lines.push({ kind: 'advance_used', ...base, ...pay, note: e.note }); break;
      case 'transfer': lines.push({ kind: 'moved', ...base, account: e.other_id ? { id: e.other_id, name: e.other_name, kind: e.other_kind } : null, note: e.note }); break;
      default: lines.push({ kind: 'other', posKind: e.kind, ...base, ...pay, note: e.note });
    }
  }
  // The pending line names the booking team advances it stands for (as the room account had them).
  const pendingLine = net.get('pending');
  if (pendingLine) {
    pendingLine.advances = (await all<{ id: string; ext_ref: string; amount_paise: number }>(db, `SELECT a.id, k.ext_ref, a.amount_paise FROM booking_advances a
      JOIN bookings k ON k.id = a.booking_id WHERE a.cancelled = 0 AND a.settlement_id IS NULL AND k.status <> 'cancelled'
        AND (k.stay_id IN (SELECT id FROM stays WHERE id = ?1 OR group_stay_id = ?1) OR k.match_id IN (SELECT id FROM bookings WHERE stay_id IN (SELECT id FROM stays WHERE id = ?1 OR group_stay_id = ?1)))
      ORDER BY a.entered_at`, stayId)).map((a) => ({ advanceId: a.id, bookingNo: a.ext_ref, amountPaise: a.amount_paise }));
  }
  const kept = lines.filter((l) => l.amountPaise !== 0);
  return { lines: kept, balancePaise: es.reduce((t, e) => t + e.amount_paise, 0) };
}

/**
 * Where a room credit note's amount went (Bookr, 4 Dec 2026). The stay is settled when its invoice is made, and the POS puts
 * the credit note on no account: with refundMode cash or upi it was paid back to the guest from the drawer; with 'none'
 * nobody was given anything (the invoice is only reduced). movedTo names the credit accounts the stay's bill was moved to
 * (e.g. a company), which the POS did not credit.
 */
async function creditGoesTo(db: DB, stayId: string, mode: string) {
  const moved = (await roomAccountLines(db, stayId)).lines.filter((l) => l.kind === 'moved' && (l.amountPaise as number) < 0 && (l.account as { kind?: string } | null)?.kind === 'credit');
  return {
    creditTo: mode === 'cash' || mode === 'upi' ? 'guest_refund' : 'nobody',
    movedTo: moved.map((l) => ({ ...(l.account as object), amountPaise: -(l.amountPaise as number) })),
  };
}

type Inv = { id: string; invoice_no: string; shift_day: string; at: number; stay_id: string; entity_id: string; guest_name: string; phone: string | null; room: string;
  check_in: string; check_out: string; nights: number; lines: string; gst_rate_bp: number; taxable_paise: number; cgst_paise: number; sgst_paise: number; total_paise: number;
  bill_to_name: string | null; bill_to_gstin: string | null; bill_to_address: string | null; entity_name: string; gstin: string | null };

/** The room_invoice message for one invoice. */
export async function invoiceMessage(db: DB, inv: Inv) {
  const bk = await stayBookingsOf(db, inv.stay_id);
  const account = await roomAccountLines(db, inv.stay_id);
  return {
    v: ROOM_V, ref: inv.id, invoiceId: inv.id, invoiceNo: inv.invoice_no, shiftDay: inv.shift_day, at: inv.at, stayId: inv.stay_id,
    billingName: { id: inv.entity_id, name: inv.entity_name, gstin: inv.gstin },
    bookingNos: bk.bookings.filter((b) => b.status !== 'cancelled').map((b) => b.bookingNo), bookings: bk.bookings, source: bk.source, channel: bk.channel,
    guestName: inv.guest_name, phone: inv.phone, room: inv.room, checkIn: inv.check_in, checkOut: inv.check_out, nights: inv.nights,
    lines: JSON.parse(inv.lines), gstRateBp: inv.gst_rate_bp, taxablePaise: inv.taxable_paise, cgstPaise: inv.cgst_paise, sgstPaise: inv.sgst_paise, totalPaise: inv.total_paise,
    billTo: inv.bill_to_name || inv.bill_to_gstin ? { name: inv.bill_to_name, gstin: inv.bill_to_gstin, address: inv.bill_to_address } : null,
    account,
  };
}

const INV_SQL = `SELECT i.id, i.invoice_no, i.shift_day, i.at, i.stay_id, i.entity_id, i.guest_name, i.phone, i.room, i.check_in, i.check_out, i.nights, i.lines, i.gst_rate_bp,
    i.taxable_paise, i.cgst_paise, i.sgst_paise, i.total_paise, i.bill_to_name, i.bill_to_gstin, i.bill_to_address, e.name AS entity_name, e.gstin
  FROM room_invoices i JOIN billing_entities e ON e.id = i.entity_id`;

const queued = async (db: DB, bid: string, kind: string) => new Set((await all<{ r: string }>(db,
  `SELECT json_extract(body, '$.ref') AS r FROM outbox WHERE business_id = ? AND kind = ?`, bid, kind)).map((x) => x.r));

const put = (db: DB, bid: string, kind: string, body: unknown, t: number) =>
  stmt(db, `INSERT INTO outbox (id, business_id, kind, body, created_at) SELECT ?1, ?2, ?3, ?4, ?5
    WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE business_id = ?2 AND kind = ?3 AND json_extract(body, '$.ref') = json_extract(?4, '$.ref'))`, newId(), bid, kind, JSON.stringify(body), t);

/**
 * Queues every room invoice, room credit note and no-invoice check-out not yet in the outbox (oldest first, up to `limit`
 * of each), and rebuilds held ones from an older version. Returns how many were queued or rebuilt.
 */
export async function queueRoomMessages(db: DB, bid: string, limit = 50): Promise<number> {
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  // Held messages from before a change to the room account lines (v < ROOM_V) are rebuilt once, before Bookr sees them.
  const stale = await all<{ id: string; kind: string; ref: string }>(db, `SELECT id, kind, json_extract(body, '$.ref') AS ref FROM outbox WHERE business_id = ? AND sent_at IS NULL
    AND kind IN ('room_invoice', 'room_no_invoice') AND coalesce(json_extract(body, '$.v'), 1) < ? LIMIT ?`, bid, ROOM_V, limit);
  for (const m of stale) {
    const body = m.kind === 'room_invoice' ? await one<Inv>(db, `${INV_SQL} WHERE i.id = ?`, m.ref).then((inv) => inv && invoiceMessage(db, inv))
      : await one<Record<string, unknown>>(db, 'SELECT body FROM outbox WHERE id = ?', m.id).then(async (r) => {
          const b = JSON.parse(String(r!.body)); return { ...b, v: ROOM_V, account: await roomAccountLines(db, String(b.stayId)) }; });
    if (body) stmts.push(stmt(db, 'UPDATE outbox SET body = ? WHERE id = ? AND sent_at IS NULL', JSON.stringify(body), m.id));
  }
  const invDone = await queued(db, bid, 'room_invoice');
  const invs = (await all<Inv>(db, `${INV_SQL} WHERE i.business_id = ? ORDER BY i.at, i.seq`, bid)).filter((i) => !invDone.has(i.id)).slice(0, limit);
  for (const inv of invs) stmts.push(put(db, bid, 'room_invoice', await invoiceMessage(db, inv), t));

  const cnDone = await queued(db, bid, 'room_credit_note');
  const cns = (await all<{ id: string; cn_no: string; shift_day: string; at: number; reason: string; taxable_paise: number; cgst_paise: number; sgst_paise: number; total_paise: number;
    refund_mode: string; invoice_id: string; invoice_no: string; stay_id: string; gst_rate_bp: number }>(db,
    `SELECT n.id, n.cn_no, n.shift_day, n.at, n.reason, n.taxable_paise, n.cgst_paise, n.sgst_paise, n.total_paise, n.refund_mode, i.id AS invoice_id, i.invoice_no, i.stay_id, i.gst_rate_bp
     FROM room_credit_notes n JOIN room_invoices i ON i.id = n.invoice_id WHERE n.business_id = ? ORDER BY n.at, n.seq`, bid)).filter((n) => !cnDone.has(n.id)).slice(0, limit);
  for (const n of cns) stmts.push(put(db, bid, 'room_credit_note', { ...await creditGoesTo(db, n.stay_id, n.refund_mode), ref: n.id, cnId: n.id, cnNo: n.cn_no, invoiceId: n.invoice_id, invoiceNo: n.invoice_no, stayId: n.stay_id,
    shiftDay: n.shift_day, at: n.at, reason: n.reason, gstRateBp: n.gst_rate_bp, taxablePaise: n.taxable_paise, cgstPaise: n.cgst_paise, sgstPaise: n.sgst_paise, totalPaise: n.total_paise,
    refundMode: n.refund_mode }, t));

  const noDone = await queued(db, bid, 'room_no_invoice');
  const h = (await one<{ h: number }>(db, 'SELECT shift_start_hour AS h FROM businesses WHERE id = ?', bid))?.h ?? 8;
  const stays = (await all<{ id: string; room: string; guest_name: string; phone: string | null; check_in: string; check_out_plan: string | null; checked_out_at: number;
    rent_unknown: number; approved_by: string | null; by_name: string | null }>(db,
    `SELECT s.id, s.room, s.guest_name, s.phone, s.check_in, s.check_out_plan, s.checked_out_at,
       EXISTS (SELECT 1 FROM bookings k WHERE k.stay_id = s.id AND k.from_report = 1 AND k.amount_paise IS NULL) AS rent_unknown,
       (SELECT json_extract(a.after, '$.approvedBy') FROM audit_log a WHERE a.row_table = 'stays' AND a.row_id = s.id AND a.action = 'stay.check_out' ORDER BY a.id DESC LIMIT 1) AS approved_by,
       (SELECT st.name FROM audit_log a JOIN staff st ON st.id = a.staff_id WHERE a.row_table = 'stays' AND a.row_id = s.id AND a.action = 'stay.check_out' ORDER BY a.id DESC LIMIT 1) AS by_name
     FROM stays s WHERE s.business_id = ? AND s.group_stay_id IS NULL AND s.checked_out_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM room_invoices i WHERE i.stay_id = s.id) ORDER BY s.checked_out_at`, bid)).filter((s) => !noDone.has(s.id)).slice(0, limit);
  for (const s of stays) {
    const bk = await stayBookingsOf(db, s.id);
    const live = bk.bookings.filter((b) => b.status !== 'cancelled');
    const outs = live.map((b) => b.checkOut).filter((x): x is string => !!x).sort();
    stmts.push(put(db, bid, 'room_no_invoice', {
      v: ROOM_V, ref: s.id, stayId: s.id, shiftDay: shiftDayAt(s.checked_out_at, h), checkedOutAt: s.checked_out_at, checkedOutBy: s.by_name, approvedBy: s.approved_by,
      why: s.rent_unknown ? 'rent_unknown' : 'no_rent',   // rent_unknown: a booking from Djubo's daily report with no total; no_rent: no room rent on the bill
      bookingNos: live.map((b) => b.bookingNo), bookings: bk.bookings, source: bk.source, channel: bk.channel,
      guestName: s.guest_name, phone: s.phone, room: s.room, checkIn: s.check_in, checkOut: outs[outs.length - 1] ?? s.check_out_plan ?? shiftDayAt(s.checked_out_at, h),
      account: await roomAccountLines(db, s.id),
    }, t));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return stmts.length;
}

/** Every business (the cron). */
export async function roomMessagesAll(env: Env): Promise<void> {
  const bs = await all<{ id: string }>(env.DB, "SELECT id FROM businesses WHERE status = 'active'");
  for (const b of bs) await queueRoomMessages(env.DB, b.id).catch((e) => console.error('room messages', b.id, e));
}
