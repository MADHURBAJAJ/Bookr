// Rooms, after the hotel manager's audit (25 Nov 2026): moving a room's balance to a company or another room, room credit
// notes, no-shows, the night audit, extending a stay, Form C, the guest register and past stays, housekeeping, and room
// moves. All check the role per business on the server; ID numbers are only ever kept as their last 4 characters.
import { Hono, type Context } from 'hono';
import { all, isUniqueViolation, newId, now, one, stmt, type DB } from '../../../src/db';
import { body, fail, isUuid, paise, text } from '../../../src/http';
import { approval, isManager, requireAction, requireStaff } from '../auth';
import { audit, bizOf, clock, isTrigger, tableLayout } from '../util';
import { phoneKey, openStay, isWaiting, LEFT_ROOM, PAST_STAY, stayBill, EXTRA_PLACE, realRoom } from './settings';
import { notInDjubo, addDays } from './frontdesk';
import { sendSoon } from '../sync';
import { queueRoomMessages } from '../room-messages';
import type { AppEnv } from '../types';
import { cashGuard } from './drawers';
import { continuesOf, leadIntoStay, linkStay } from '../rooms';

export const roomDeskRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
roomDeskRoutes.use(`${B}/*`, requireStaff);

const rupeesText = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const balanceOf = async (db: DB, accountId: string) => (await one<{ s: number }>(db, 'SELECT coalesce(sum(amount_paise), 0) AS s FROM debtor_entries WHERE account_id = ?', accountId))!.s;
const dirtyUpsert = (db: DB, bid: string, room: string, status: string, staffId: string, t: number, note: string | null = null) => stmt(db,
  `INSERT INTO room_status (business_id, room, status, note, by_staff, at) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT (business_id, room) DO UPDATE SET status = excluded.status, note = excluded.note, by_staff = excluded.by_staff, at = excluded.at`, bid, room, status, note, staffId, t);

// ---------- 2, 14: a room's balance moved to a company's credit account, or to another room (a group paying together)

roomDeskRoutes.post(`${B}/stays/:id/transfer`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const s = await openStay(c, c.req.param('id'));
  if (s.checked_out_at) fail(409, 'This guest has checked out.');
  const data = await body(c);
  const bal = await balanceOf(db, s.account_id);
  if (bal <= 0) fail(409, 'Nothing is owed on this room.');
  const amount = data.amount === undefined || data.amount === '' ? bal : paise(data, 'amount', 'Amount');
  if (amount <= 0 || amount > bal) fail(400, `Move up to ${rupeesText(bal)}.`);
  const staff = c.get('staff');
  const t = now();
  const from = `Room ${s.room} · ${s.guest_name}`;
  let target: { id: string; name: string } | null = null;
  const pre = [];
  let approvedBy = '';
  if (data.to === 'room') {
    // To a bed of a group: its bill is the group's first room (24 Nov 2026).
    const other = await one<{ account_id: string; room: string; guest_name: string }>(db, `SELECT d.id AS account_id, s.room, s.guest_name FROM stays s JOIN debtor_accounts d ON d.stay_id = s.id
      WHERE s.id = (SELECT coalesce(x.group_stay_id, x.id) FROM stays x WHERE x.id = ?) AND s.business_id = ? AND s.checked_out_at IS NULL`, typeof data.stayId === 'string' && isUuid(data.stayId) ? data.stayId : null, bid);
    if (!other || other.account_id === s.account_id) fail(400, 'Choose another room that is checked in.');
    target = { id: other.account_id, name: `Room ${other.room} · ${other.guest_name}` };
  } else if (data.to === 'credit') {
    // Give credit (owner, 3 Dec 2026): a cashier needs the tick (within its amount) or a manager's PIN; managers always may.
    if (!isManager(c)) { const ap = await approval(c, data, `Putting ${rupeesText(amount)} on credit`, { key: 'new_credit', paise: amount }); approvedBy = ` · Approved by ${ap.name}`; }
    if (data.newCredit && typeof data.newCredit === 'object') {
      const nc = data.newCredit as Record<string, unknown>;
      const phone = phoneKey(nc.phone);
      if (!phone) fail(400, 'Add the phone number for the new credit account.');
      const name = text(nc, 'name', 'Company or person', { max: 80 })!;
      const same = await one<{ id: string; name: string }>(db, "SELECT id, name FROM debtor_accounts WHERE business_id = ? AND kind = 'credit' AND phone = ?", bid, phone);
      if (same) target = same;
      else {
        const id = newId();
        pre.push(stmt(db, "INSERT INTO debtor_accounts (id, business_id, kind, name, phone, created_by, created_at) VALUES (?, ?, 'credit', ?, ?, ?, ?)", id, bid, name, phone, staff.id, t));
        target = { id, name };
      }
    } else {
      const a = await one<{ id: string; name: string; credit_limit_paise: number | null }>(db, "SELECT id, name, credit_limit_paise FROM debtor_accounts WHERE id = ? AND business_id = ? AND kind = 'credit'",
        typeof data.debtorAccountId === 'string' && isUuid(data.debtorAccountId) ? data.debtorAccountId : null, bid);
      if (!a) fail(400, 'Choose a credit account, or add a new one.');
      if (a.credit_limit_paise !== null && (await balanceOf(db, a.id)) + amount > a.credit_limit_paise) fail(409, `${a.name} would go over its credit limit of ${rupeesText(a.credit_limit_paise)}.`);
      target = a;
    }
  } else fail(400, 'Move it to a credit account or another room.');
  await db.batch([
    ...pre,
    stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, by_staff, at) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)",
      newId(), bid, s.account_id, -amount, `Moved to ${target!.name}${approvedBy}`.slice(0, 160), staff.id, t),
    stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, by_staff, at) VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?)",
      newId(), bid, target!.id, amount, `From ${from}`.slice(0, 160), staff.id, t),
    audit(db, bid, staff.id, 'stay.transfer', 'stays', s.id, null, { to: target!.name, amountPaise: amount }),
  ]);
  return c.json(await stayBill(c, s.id), 201);
});

// ---------- 4: a room credit note (rent given back on a room invoice), GST taken back at the invoice's rate

roomDeskRoutes.post(`${B}/room-invoices/:id/credit-note`, requireAction('bills.refund'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const id = c.req.param('id');
  const inv = await one<{ id: string; invoice_no: string; total_paise: number; gst_rate_bp: number; stay_id: string }>(db,
    'SELECT id, invoice_no, total_paise, gst_rate_bp, stay_id FROM room_invoices WHERE id = ? AND business_id = ?', isUuid(id) ? id : null, bid);
  if (!inv) fail(404, 'Room invoice not found.');
  const data = await body(c);
  const amount = paise(data, 'amount', 'Amount');
  const prior = (await one<{ s: number }>(db, 'SELECT coalesce(sum(total_paise), 0) AS s FROM room_credit_notes WHERE invoice_id = ?', inv.id))!.s;
  if (amount <= 0 || amount > inv.total_paise - prior) fail(400, `Up to ${rupeesText(inv.total_paise - prior)} can be given back on ${inv.invoice_no}.`);
  const reason = text(data, 'reason', 'A reason', { max: 120 })!;
  const mode = data.refundMode;
  if (mode !== 'cash' && mode !== 'upi' && mode !== 'none') fail(400, 'Say how it goes back: cash, UPI, or none (no money back).');
  const ap = await approval(c, data, 'A room credit note', { key: 'room_cn' });
  const taxable = Math.round((amount * 10000) / (10000 + inv.gst_rate_bp));
  const cgst = Math.floor((amount - taxable) / 2);
  const sgst = amount - taxable - cgst;
  const { t, shiftDay, fy } = clock(bizOf(c));
  const staff = c.get('staff');
  const cnId = newId();
  await cashGuard(c, mode === 'cash');
  const note = `Room credit note on ${inv.invoice_no} · ${reason}${isManager(c) ? '' : ` · Approved by ${ap.name}`}`.slice(0, 160);
  try {
    await db.batch([
      stmt(db, 'INSERT OR IGNORE INTO room_cn_series (business_id, fy, next_no) VALUES (?, ?, 1)', bid, fy),
      stmt(db, `INSERT INTO room_credit_notes (id, business_id, invoice_id, fy, seq, cn_no, shift_day, reason, taxable_paise, cgst_paise, sgst_paise, total_paise, refund_mode, by_staff, at)
        SELECT ?, ?, ?, ?, next_no, 'RCN/' || substr(?, 3) || '/' || printf('%04d', next_no), ?, ?, ?, ?, ?, ?, ?, ?, ? FROM room_cn_series WHERE business_id = ? AND fy = ?`,
        cnId, bid, inv.id, fy, fy, shiftDay, reason, taxable, cgst, sgst, amount, mode, staff.id, t, bid, fy),
      stmt(db, 'UPDATE room_cn_series SET next_no = next_no + 1 WHERE business_id = ? AND fy = ?', bid, fy),
      ...(mode === 'none' ? [] : [stmt(db, "INSERT INTO drawer_outs (id, business_id, kind, mode, amount_paise, note, shift_day, by_staff, at) VALUES (?, ?, 'paid_out', ?, ?, ?, ?, ?, ?)",
        newId(), bid, mode, amount, note, shiftDay, staff.id, t)]),
      audit(db, bid, staff.id, 'room_invoice.credit_note', 'room_invoices', inv.id, null, { amountPaise: amount, reason, mode }),
    ]);
  } catch (e) {
    if (isTrigger(e, 'shift_closed')) fail(409, 'This shift is closed.');
    throw e;
  }
  // The credit note for Bookr (4 Dec 2026); the 5-minute sweep queues it if this fails.
  await queueRoomMessages(db, bid).catch((e) => console.error('room messages', e));
  if (mode !== 'none') sendSoon(c, bid);
  const cn = (await one<{ cn_no: string }>(db, 'SELECT cn_no FROM room_credit_notes WHERE id = ?', cnId))!.cn_no;
  return c.json({ cnNo: cn, bill: await stayBill(c, inv.stay_id) }, 201);
});

// ---------- 5: no-shows (the guest never came): the booking or reservation leaves the board; an advance taken here is kept
// as the no-show charge, or waits to be given back.

async function noShowAdvances(db: DB, bid: string, where: string, ...args: unknown[]) {
  return all<{ id: string }>(db, `SELECT id FROM desk_advances WHERE business_id = ? AND status = 'held' AND ${where}`, bid, ...args);
}

roomDeskRoutes.post(`${B}/bookings/:id/no-show`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const id = c.req.param('id');
  const k = await one<{ id: string; status: string; match_id: string | null; ext_ref: string; dj: number | null; ns: number | null }>(c.env.DB,
    'SELECT id, status, match_id, ext_ref, dj_no_show_at AS dj, no_show_at AS ns FROM bookings WHERE id = ? AND business_id = ?', isUuid(id) ? id : null, bid);
  if (!k) fail(404, 'Booking not found.');
  // Djubo's No Show cancels the booking (2 Dec 2026): reception still confirms "Did not arrive" here, with the advance.
  const djuboCancelled = k.status === 'cancelled' && !!k.dj && !k.ns;
  if (k.status === 'checked_in' || (k.status === 'cancelled' && !djuboCancelled)) fail(409, k.status === 'checked_in' ? 'This guest is checked in.' : 'This booking was cancelled.');
  // A booking that continues a guest already in house is their extension, not a no-show (26 Nov 2026).
  const kk = await one<{ phone: string | null; guest_name: string | null; check_in: string | null }>(c.env.DB, 'SELECT phone, guest_name, check_in FROM bookings WHERE id = ?', k.id);
  const cont = (await continuesOf(c.env.DB, bid, [{ id: k.id, phone: kk?.phone ?? null, guestName: kk?.guest_name ?? null, checkIn: kk?.check_in ?? null }])).get(k.id);
  if (cont?.length) fail(409, `${cont.map((x) => x.room).join(', ')}: this guest is in house. This booking is their extension: press Continue on it instead.`);
  const data = await body(c);
  const keep = data.advance === 'keep';
  const t = now();
  const adv = await noShowAdvances(c.env.DB, bid, '(booking_id = ? OR booking_id = ?)', k.id, k.match_id);
  await c.env.DB.batch([
    stmt(c.env.DB, "UPDATE bookings SET status = 'cancelled', no_show_at = ?, problem = 'No-show', updated_at = ? WHERE business_id = ? AND (id = ?4 OR id = ?5) AND status <> 'checked_in'", t, t, bid, k.id, k.match_id),
    ...(keep ? adv.map((a) => stmt(c.env.DB, "UPDATE desk_advances SET status = 'kept', kept_at = ? WHERE id = ?", t, a.id)) : []),
    audit(c.env.DB, bid, c.get('staff').id, 'booking.no_show', 'bookings', k.id, null, { advance: keep ? 'kept' : 'to refund' }),
  ]);
  return c.json({ ok: true, advances: adv.length, kept: keep });
});

roomDeskRoutes.post(`${B}/reservations/:id/no-show`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const id = c.req.param('id');
  const r = await one<{ id: string; status: string; stay_id: string | null }>(c.env.DB, 'SELECT id, status, stay_id FROM reservations WHERE id = ? AND business_id = ?', isUuid(id) ? id : null, bid);
  if (!r) fail(404, 'Reservation not found.');
  if (r.stay_id || r.status === 'cancelled') fail(409, r.stay_id ? 'This guest is checked in.' : 'This reservation was cancelled.');
  const data = await body(c);
  const keep = data.advance === 'keep';
  const t = now();
  const adv = await noShowAdvances(c.env.DB, bid, 'reservation_id = ?', r.id);
  await c.env.DB.batch([
    stmt(c.env.DB, "UPDATE reservations SET status = 'cancelled', no_show_at = ?, cancel_reason = 'No-show' WHERE id = ?", t, r.id),
    ...(keep ? adv.map((a) => stmt(c.env.DB, "UPDATE desk_advances SET status = 'kept', kept_at = ? WHERE id = ?", t, a.id)) : []),
    audit(c.env.DB, bid, c.get('staff').id, 'reservation.no_show', 'reservations', r.id, null, { advance: keep ? 'kept' : 'to refund' }),
  ]);
  return c.json({ ok: true, advances: adv.length, kept: keep });
});

// ---------- 6: extending a stay (an overstay or an extra night), with rent for the extra nights

roomDeskRoutes.post(`${B}/stays/:id/extend`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const s = await openStay(c, c.req.param('id'));
  if (s.checked_out_at) fail(409, 'This guest has checked out.');
  const data = await body(c);
  const to = typeof data.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.to) ? data.to : fail(400, 'The new check-out must be a date.');
  const cur = await one<{ plan: string | null }>(c.env.DB, `SELECT coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id)) AS plan FROM stays s WHERE s.id = ?`, s.id);
  const from = cur?.plan ?? clock(bizOf(c)).shiftDay;
  if (to <= from) fail(400, `The new check-out must be after ${from}.`);
  const nights = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
  const rate = data.rate === undefined || data.rate === '' ? null : paise(data, 'rate', 'Rate per night');
  // Extensions are made in Djubo (26 Nov 2026, owner's choice): the date and rent follow Djubo's mail. This is the fallback
  // when Djubo is down or its mail does not come: a manager, with the reason and the rent per night.
  const why = text(data, 'reason', 'Why it is extended here and not in Djubo', { max: 120 })!;
  const approver = await approval(c, data, 'Extending a stay without Djubo', { key: 'extend_no_djubo' });
  if (!rate) fail(400, 'Type the rent per night: without Djubo, the POS has no rent for these nights.');
  const t = now();
  await c.env.DB.batch([
    stmt(c.env.DB, 'UPDATE stays SET check_out_plan = ? WHERE id = ?', to, s.id),
    // The group's other rooms and beds stay as long (24 Nov 2026).
    stmt(c.env.DB, 'UPDATE stays SET check_out_plan = ? WHERE group_stay_id = ? AND checked_out_at IS NULL', to, s.id),
    ...(rate ? [stmt(c.env.DB, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, by_staff, at) VALUES (?, ?, ?, 'room_rent', ?, ?, ?, ?)",
      newId(), bid, s.account_id, rate * nights, `Room rent · ${nights} extra night${nights === 1 ? '' : 's'} × ${rupeesText(rate)} · by hand (manager, ${approver.name}): ${why}`.slice(0, 160), c.get('staff').id, t)] : []),
    audit(c.env.DB, bid, c.get('staff').id, 'stay.extend', 'stays', s.id, { checkOut: from }, { checkOut: to, ratePaise: rate, reason: why, approvedBy: approver.name }),
  ]);
  return c.json(await stayBill(c, s.id), 201);
});

// ---------- 8: Form C filed for a foreign guest

roomDeskRoutes.post(`${B}/stays/:id/form-c`, requireAction('stays.edit'), async (c) => {
  const s = await openStay(c, c.req.param('id'));
  await c.env.DB.batch([
    stmt(c.env.DB, "UPDATE stays SET form_c_at = ?, foreign_info = json_set(coalesce(foreign_info, '{}'), '$.formC', json('true')) WHERE id = ?", now(), s.id),
    audit(c.env.DB, c.get('businessId'), c.get('staff').id, 'stay.form_c', 'stays', s.id, null, { filed: true }),
  ]);
  return c.json({ ok: true });
});

/** Foreign guests whose Form C is not filed: amber from check-in, red after 18 hours (it is due within 24). */
export async function formCPending(db: DB, bid: string, t = now()) {
  const rows = await all<{ id: string; room: string; guest_name: string; created_at: number }>(db, `SELECT id, room, guest_name, created_at FROM stays
    WHERE business_id = ? AND checked_out_at IS NULL AND foreign_info IS NOT NULL AND form_c_at IS NULL AND coalesce(json_extract(foreign_info, '$.formC'), 0) = 0`, bid);
  return rows.map((r) => { const hours = Math.floor((t - r.created_at) / 3_600_000); return { stayId: r.id, room: r.room, guestName: r.guest_name, hours, level: hours >= 18 ? 'red' : 'amber' }; });
}

// ---------- 7: the night audit: what is left before the day is closed

roomDeskRoutes.get(`${B}/frontdesk/audit`, requireAction('stays.edit'), async (c) => {
  const b = bizOf(c);
  const db = c.env.DB;
  const { t, shiftDay: today } = clock(b);
  const tomorrow = addDays(today, 1);
  const [bookings, reservations, stays, formC, djubo, dirty, tomorrowB, tomorrowR] = await Promise.all([
    all<{ id: string; guestName: string | null; phone: string | null; checkIn: string | null; checkOut: string | null; createdAt: number }>(db, `SELECT k.id, k.guest_name AS guestName, k.phone, k.created_at AS createdAt, k.check_in AS checkIn, k.check_out AS checkOut, k.room_type AS roomType, k.room_labels AS roomLabels, k.channel, k.source,
        (SELECT coalesce(sum(d.amount_paise), 0) FROM desk_advances d WHERE d.status = 'held' AND (d.booking_id = k.id OR d.booking_id = k.match_id)) AS heldPaise
      FROM bookings k WHERE k.business_id = ? AND k.status IN ('new', 'approved') AND k.unplaced = 0 AND k.stay_id IS NULL AND k.check_in <= ?
      AND NOT (k.source = 'mmt' AND EXISTS (SELECT 1 FROM bookings m WHERE m.id = k.match_id AND m.status <> 'cancelled')) ORDER BY k.check_in, k.guest_name`, b.id, today),
    all(db, `SELECT r.id, r.guest_name AS guestName, r.check_in AS checkIn, r.check_out AS checkOut, r.status,
        (SELECT coalesce(sum(d.amount_paise), 0) FROM desk_advances d WHERE d.reservation_id = r.id AND d.status = 'held') AS heldPaise
      FROM reservations r WHERE r.business_id = ? AND r.status IN ('confirmed', 'hold') AND r.booking_id IS NULL AND r.stay_id IS NULL AND r.check_in <= ? ORDER BY r.check_in`, b.id, today),
    all<{ id: string; room: string; guestName: string; plan: string | null; balancePaise: number }>(db, `SELECT s.id, s.room, s.guest_name AS guestName,
        coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id)) AS plan,
        coalesce((SELECT sum(amount_paise) FROM debtor_entries e WHERE e.account_id = d.id), 0) AS balancePaise
      FROM stays s JOIN debtor_accounts d ON d.stay_id = s.id WHERE s.business_id = ? AND s.checked_out_at IS NULL ORDER BY s.room`, b.id),
    formCPending(db, b.id, t),
    notInDjubo(db, b.id, today, t),
    all(db, "SELECT room, status, at FROM room_status WHERE business_id = ? AND status <> 'inspected' ORDER BY room", b.id),
    all(db, `SELECT guest_name AS guestName, room_type AS roomType, room_labels AS roomLabels FROM bookings k WHERE business_id = ? AND status IN ('new', 'approved') AND check_in = ?
      AND NOT (k.source = 'mmt' AND match_id IS NOT NULL)`, b.id, tomorrow),
    all(db, "SELECT guest_name AS guestName, lines FROM reservations WHERE business_id = ? AND status IN ('confirmed', 'hold') AND booking_id IS NULL AND check_in = ?", b.id, tomorrow),
  ]);
  // Nights a guest stayed before the desk checked them in here lead into their stay: not "did not arrive" (27 Nov 2026).
  const stayed = await leadIntoStay(db, b.id, bookings, b.shift_start_hour ?? 8);
  return c.json({
    today, tomorrow,
    notArrived: [...bookings.filter((x) => !stayed.has(x.id)).map(({ phone: _p, createdAt: _c, ...x }) => ({ ...x, kind: 'booking' })), ...reservations.map((x) => ({ ...x, kind: 'reservation' }))],
    overstays: stays.filter((s) => s.plan && s.plan < today),
    dueOut: stays.filter((s) => s.plan === today),
    noDate: stays.filter((s) => !s.plan),
    balances: stays.filter((s) => s.balancePaise !== 0),
    formC, notInDjubo: djubo, dirty,
    tomorrow_: [...tomorrowB, ...tomorrowR.map((r) => ({ guestName: (r as { guestName: string }).guestName, roomType: 'made here' }))],
  });
});

// ---------- 9, 10: the guest register and past stays

roomDeskRoutes.get(`${B}/frontdesk/register`, requireAction('stays.edit'), async (c) => {
  const b = bizOf(c);
  const today = clock(b).shiftDay;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query('from') ?? '') ? c.req.query('from')! : addDays(today, -6);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query('to') ?? '') ? c.req.query('to')! : today;
  const q = (c.req.query('q') ?? '').trim().toLowerCase();
  const digits = q.replace(/\D/g, '');
  const rows = await all<Record<string, unknown> & { id_docs: string | null; foreign_info: string | null }>(c.env.DB, `SELECT s.id, s.grc_no AS grcNo, s.room, s.guest_name AS guestName,
      s.phone, s.check_in AS checkIn, s.created_at AS arrivedAt, s.checked_out_at AS leftAt, s.adults, s.children, s.nationality, s.address, s.coming_from AS comingFrom,
      s.going_to AS goingTo, s.id_docs, s.foreign_info, s.form_c_at AS formCAt, i.invoice_no AS invoiceNo, i.total_paise AS invoicePaise
    FROM stays s LEFT JOIN room_invoices i ON i.stay_id = s.id WHERE s.business_id = ?
      AND (? <> '' AND (lower(s.guest_name) LIKE ? OR lower(s.room) = ? OR lower(coalesce(s.grc_no, '')) LIKE ? OR (? <> '' AND s.phone LIKE ?))
        OR ? = '' AND s.check_in <= ? AND (s.checked_out_at IS NULL OR s.check_in >= ? OR s.checked_out_at >= ?))
    ORDER BY s.created_at DESC LIMIT 500`, b.id, q, `%${q}%`, q, `%${q}%`, digits, `%${digits}%`, q, to, from, Date.parse(from) - 19_800_000);
  // More people in the room (5 Dec 2026): each with their own ID line in the register.
  const people = rows.length ? await all<{ stay_id: string; name: string; phone: string | null; id_docs: string | null; left_at: number | null; added_at: number }>(c.env.DB,
    'SELECT stay_id, name, phone, id_docs, left_at, added_at FROM stay_people WHERE business_id = ? AND stay_id IN (SELECT value FROM json_each(?)) ORDER BY added_at', b.id, JSON.stringify(rows.map((r) => r.id))) : [];
  return c.json({ from, to, stays: rows.map(({ id_docs, foreign_info, ...r }) => ({ ...r, idDocs: id_docs ? JSON.parse(id_docs) : [], foreign: foreign_info ? JSON.parse(foreign_info) : null,
    people: people.filter((p) => p.stay_id === r.id).map((p) => ({ name: p.name, phoneLast4: p.phone ? p.phone.slice(-4) : null, idDocs: p.id_docs ? JSON.parse(p.id_docs) : [], addedAt: p.added_at, leftAt: p.left_at })) })) });
});

// ---------- 11: housekeeping

roomDeskRoutes.get(`${B}/frontdesk/housekeeping`, requireAction('pos.view'), async (c) => {
  const b = bizOf(c);
  const secs = (tableLayout(b) ?? []).filter((s) => s.kind === 'rooms' || s.kind === 'dorms');
  const [status, occupied] = await Promise.all([
    all<{ room: string; status: string; note: string | null; at: number; by_name: string | null }>(c.env.DB,
      'SELECT r.room, r.status, r.note, r.at, s.name AS by_name FROM room_status r LEFT JOIN staff s ON s.id = r.by_staff WHERE r.business_id = ?', b.id),
    all<{ room: string; guest_name: string }>(c.env.DB, 'SELECT room, guest_name FROM stays WHERE business_id = ? AND checked_out_at IS NULL', b.id),
  ]);
  // Extra beds (5 Dec 2026): set one up where tonight has an extra bed or an extra mattress guest; take it away where its
  // guest left in the last day (the room checked out, or the extra person left).
  const today = clock(b).shiftDay;
  const [setUp, mattress, gone] = await Promise.all([
    all<{ room: string; n: number; who: string | null }>(c.env.DB, `SELECT s.room, count(*) AS n, group_concat(p.name, ', ') AS who FROM extra_bed_nights e JOIN stays s ON s.id = e.stay_id
        LEFT JOIN stay_people p ON p.id = e.person_id WHERE e.business_id = ? AND e.night = ? AND e.removed_at IS NULL AND s.checked_out_at IS NULL GROUP BY s.room`, b.id, today),
    all<{ room: string; guest_name: string }>(c.env.DB, `SELECT room, guest_name FROM stays WHERE business_id = ? AND checked_out_at IS NULL AND room LIKE ?`, b.id, `%${EXTRA_PLACE}%`),
    all<{ room: string; who: string; at: number }>(c.env.DB, `SELECT s.room, p.name AS who, coalesce(p.left_at, s.checked_out_at) AS at FROM stay_people p JOIN stays s ON s.id = p.stay_id
        WHERE p.business_id = ? AND p.extra_bed = 1 AND coalesce(p.left_at, s.checked_out_at) > ?
          AND NOT EXISTS (SELECT 1 FROM extra_bed_nights e WHERE e.stay_id = s.id AND e.night = ? AND e.removed_at IS NULL AND s.checked_out_at IS NULL)`, b.id, now() - 86_400_000, today),
  ]);
  const goneOpen = gone.filter((g) => !setUp.some((x) => x.room === g.room) && (status.find((x) => x.room === realRoom(g.room))?.status ?? 'inspected') !== 'inspected');
  const extra = (room: string) => {
    const up = setUp.find((x) => x.room === room);
    if (up) return { kind: 'set', n: up.n, who: up.who };
    const g = goneOpen.find((x) => realRoom(x.room) === room);
    return g ? { kind: 'remove', n: 1, who: g.who } : null;
  };
  return c.json({ sections: secs.map((s) => ({ name: s.name, rooms: s.tables.filter((t) => !/· whole$/.test(t)).map((room) => {
    const st = status.find((x) => x.room === room);
    return { room, status: st?.status ?? 'inspected', note: st?.note ?? null, at: st?.at ?? null, by: st?.by_name ?? null, guest: occupied.find((o) => o.room === room)?.guest_name ?? null,
      extra: extra(room) };
  }) })),
  extras: [...setUp.map((x) => ({ room: x.room, kind: 'set', text: `Set up ${x.n > 1 ? `${x.n} extra beds` : 'an extra bed'}${x.who ? ` (${x.who})` : ''}` })),
    ...mattress.map((x) => ({ room: x.room, kind: 'set', text: `Extra mattress for ${x.guest_name}` })),
    ...goneOpen.map((x) => ({ room: realRoom(x.room), kind: 'remove', text: `Take the extra bed away (${x.who} left ${new Date(x.at + 19_800_000).toISOString().slice(11, 16)})` }))] });
});

roomDeskRoutes.post(`${B}/frontdesk/housekeeping`, requireAction('pos.view'), async (c) => {
  const bid = c.get('businessId');
  const data = await body(c);
  const status = data.status;
  if (status !== 'dirty' && status !== 'clean' && status !== 'inspected') fail(400, 'Status is dirty, clean or inspected.');
  if (status === 'inspected' && !isManager(c) && c.get('staff').role === 'captain') fail(403, 'A cashier, manager or owner marks a room inspected.');
  const rooms = Array.isArray(data.rooms) ? data.rooms.map(String).slice(0, 100) : [];
  const all_ = (tableLayout(bizOf(c)) ?? []).flatMap((s) => s.tables);
  if (!rooms.length || rooms.some((r) => !all_.includes(r))) fail(400, 'Choose rooms from the list.');
  const note = text(data, 'note', 'Note', { optional: true, max: 80 });
  const t = now();
  await c.env.DB.batch(rooms.map((r) => dirtyUpsert(c.env.DB, bid, r, status, c.get('staff').id, t, note)));
  return c.json({ ok: true });
});

/** A room still dirty, for the check-in warning. */
export async function roomIsDirty(db: DB, bid: string, room: string) {
  return !!(await one(db, "SELECT 1 FROM room_status WHERE business_id = ? AND room = ? AND status = 'dirty'", bid, room));
}

// ---------- 12: moving a guest to another room (the bill, open orders and history go with them)

// A booking that continues a stay (25 Nov 2026): Djubo made the extension as a new booking. It joins the guest's stay
// instead of being a new arrival.
// Fixed 1 Dec 2026 (owner): only the beds ticked run to its last day (the guest's other beds stay as they were); the rent
// goes on the bill of the ticked beds' group (its first room, never a bed inside a group), or the bill chosen when they sit
// on two; each bed can move to the room Djubo gives; or several guests move into one room together ("together"): the first
// ticked bed moves there and the other ticked beds of its bill are checked out (their guests now share that room).
roomDeskRoutes.post(`${B}/bookings/:id/continue`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const bookingId = c.req.param('id');
  const b = isUuid(bookingId) ? await one<{ id: string; status: string; stay_id: string | null; check_in: string | null; check_out: string | null; ext_ref: string }>(db,
    'SELECT id, status, stay_id, check_in, check_out, ext_ref FROM bookings WHERE id = ? AND business_id = ?', bookingId, bid) : null;
  if (!b) fail(404, 'Booking not found.');
  if (b.status !== 'approved' || b.stay_id) fail(409, 'This booking is already checked in, or not approved.');
  if (!b.check_in || !b.check_out || b.check_in > clock(bizOf(c)).shiftDay) fail(409, 'This booking starts on a later day.');
  const data = await body(c);
  const asked = Array.isArray(data.stays) ? (data.stays as { id?: unknown; moveTo?: unknown }[]).slice(0, 20) : [];
  if (!asked.length) fail(400, 'Tick the beds or rooms this booking extends.');
  const together = typeof data.together === 'string' && data.together.trim() ? data.together.trim() : null;
  const stays: { s: Awaited<ReturnType<typeof openStay>>; moveTo: string | null; billId: string }[] = [];
  for (const a of asked) {
    const s = await openStay(c, typeof a.id === 'string' ? a.id : '', true);
    if (s.checked_out_at || s.room.endsWith(PAST_STAY) || s.room.endsWith(LEFT_ROOM)) fail(409, `${s.room}: this guest is not in house.`);
    const g = await one<{ g: string | null }>(db, 'SELECT group_stay_id AS g FROM stays WHERE id = ?', s.id);
    stays.push({ s, moveTo: !together && typeof a.moveTo === 'string' && a.moveTo && a.moveTo !== s.room ? a.moveTo : null, billId: g?.g ?? s.id });
  }
  if (new Set(stays.map((x) => x.s.id)).size !== stays.length) fail(400, 'A bed is ticked twice.');
  // The bill the rent goes on: the ticked beds' group; when they sit on two bills, the one chosen.
  const bills = [...new Set(stays.map((x) => x.billId))];
  const billId = bills.length === 1 ? bills[0] : typeof data.billStayId === 'string' && bills.includes(data.billStayId) ? data.billStayId : fail(400, 'The ticked beds are on two bills: choose which bill the rent goes on.');
  // Several guests into one room: the first ticked bed moves (the bill's own room first, so the bill keeps its head); the
  // others must be beds of that bill, with nothing on their own account and no food open, and are checked out.
  let leaving: typeof stays = [];
  if (together) {
    if (bills.length > 1) fail(400, 'Beds moving into one room together must be on one bill.');
    stays.sort((x, y) => Number(y.s.id === billId) - Number(x.s.id === billId));
    stays[0].moveTo = together === stays[0].s.room ? null : together;
    leaving = stays.slice(1);
    for (const l of leaving) {
      if (l.s.id === l.billId) fail(400, `${l.s.room} is the bill's own room: move it first.`);
      const bal = (await one<{ v: number }>(db, 'SELECT coalesce(sum(amount_paise), 0) AS v FROM debtor_entries WHERE account_id = ?', l.s.account_id))!.v;
      if (bal !== 0) fail(409, `${l.s.room} has money on its own bill: move it to the first room's bill first.`);
      if (await one(db, `SELECT 1 FROM orders WHERE business_id = ? AND stay_id = ? AND status IN ${LIVE}`, bid, l.s.id)) fail(409, `${l.s.room} has food open: put it on the room bill or take payment first.`);
    }
  }
  const rooms = (tableLayout(bizOf(c)) ?? []).filter((x) => x.kind === 'rooms' || x.kind === 'dorms').flatMap((x) => x.tables);
  const t = now();
  const staff = c.get('staff').id;
  const batch = [];
  const keep = stays.filter((x) => !leaving.includes(x));
  for (const { s, moveTo } of keep) {
    if (moveTo) {
      if (!rooms.includes(moveTo)) fail(400, `${moveTo} is not a room in Settings.`);
      batch.push(
        stmt(db, 'UPDATE stays SET room = ? WHERE id = ?', moveTo, s.id),
        stmt(db, 'UPDATE debtor_accounts SET name = ? WHERE id = ?', `${/^\d/.test(moveTo) ? 'Room ' : ''}${moveTo} · ${s.guest_name}`, s.account_id),
        stmt(db, `UPDATE orders SET place = ? WHERE stay_id = ? AND status IN ${LIVE}`, moveTo, s.id),
        dirtyUpsert(db, bid, s.room, 'dirty', staff, t, `Guest moved to ${moveTo} (Djubo ${b.ext_ref})`),
        audit(db, bid, staff, 'stay.move', 'stays', s.id, { room: s.room }, { room: moveTo, reason: `Djubo's room for booking ${b.ext_ref}` }));
    }
    // Only the ticked bed runs on (1 Dec 2026); the group's other beds keep their own dates.
    batch.push(stmt(db, 'UPDATE stays SET check_out_plan = max(coalesce(check_out_plan, ?), ?) WHERE id = ?', b.check_out, b.check_out, s.id),
      audit(db, bid, staff, 'stay.continue', 'stays', s.id, null, { booking: b.ext_ref, till: b.check_out }));
  }
  // The others moving in together: checked out of their beds, which go to housekeeping.
  for (const { s } of leaving) batch.push(
    stmt(db, 'UPDATE stays SET checked_out_at = ? WHERE id = ?', t, s.id),
    dirtyUpsert(db, bid, s.room, 'dirty', staff, t, `Guest moved to ${together} (Djubo ${b.ext_ref})`),
    audit(db, bid, staff, 'stay.check_out', 'stays', s.id, null, { movedTo: together, booking: b.ext_ref }));
  try {
    await db.batch(batch);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, `${stays.map((x) => x.moveTo).filter(Boolean).join(', ')}: another guest is in that room. Keep the room the guest has, or free it first.`);
    throw e;
  }
  // Extra nights typed by hand ("Extend stay" before the booking came) give way to the booking's rent, on every joined
  // room, so nothing is counted twice. Rent typed for the stay's own nights stays as it is.
  const handOff = [];
  for (const { s } of keep) {
    const hand = (await one<{ s: number }>(db, `SELECT coalesce(sum(amount_paise), 0) AS s FROM debtor_entries WHERE account_id = ? AND kind = 'room_rent'
      AND booking_id IS NULL AND lower(note) LIKE 'room rent · % extra night%'`, s.account_id))!.s;
    if (hand > 0) handOff.push(stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, at) VALUES (?, ?, ?, 'room_rent', ?, ?, ?)",
      newId(), bid, s.account_id, -hand, `Extra nights by hand, replaced by Djubo ${b.ext_ref}${s.id === billId ? '' : ' (on the first room\'s bill)'}`, t));
  }
  if (handOff.length) await db.batch(handOff);
  // The rent on the bill of the ticked beds' group, never on a bed inside a group (1 Dec 2026).
  await linkStay(db, bid, b.id, billId, false);
  return c.json(await stayBill(c, billId));
});

// Swapping two in-house guests' rooms (25 Nov 2026): each guest takes the other's room in one step, with their bill and
// open food orders; neither room is marked dirty (both stay occupied). Recorded once on each stay, with the reason.
// What goes with a guest who moves or swaps rooms (27 Nov 2026), shown before the move: their bill, the food orders on it
// (open, or printed and not paid yet), and orders on each room's table that are on nobody's bill, which move only if asked.
type MoveOrder = { id: string; place: string; status: string; openedAt: number; billNo: string | null; totalPaise: number; items: string };
const LIVE = "('open', 'tab', 'billed')";
async function liveOrders(db: DB, bid: string, where: string, ...args: unknown[]) {
  return all<MoveOrder>(db, `SELECT o.id, o.place, o.status, o.opened_at AS openedAt, b.bill_no AS billNo,
      coalesce(b.total_paise, (SELECT coalesce(sum(l.price_paise * l.qty), 0) FROM order_lines l WHERE l.order_id = o.id)) AS totalPaise,
      coalesce((SELECT group_concat(l.qty || ' ' || l.name, ', ') FROM order_lines l WHERE l.order_id = o.id AND l.qty > 0), '') AS items
    FROM orders o LEFT JOIN bills b ON b.order_id = o.id AND b.status = 'printed'
    WHERE o.business_id = ? AND o.status IN ${LIVE} AND ${where} ORDER BY o.opened_at`, bid, ...args);
}
const looseOn = (db: DB, bid: string, room: string) => liveOrders(db, bid, "o.kind = 'table' AND o.stay_id IS NULL AND lower(o.place) = lower(?)", room);
const guestOut = async (db: DB, bid: string, s: { id: string; room: string; guest_name: string; account_id: string }, to: string) =>
  ({ stayId: s.id, guestName: s.guest_name, from: s.room, to, balancePaise: await balanceOf(db, s.account_id), orders: await liveOrders(db, bid, 'o.stay_id = ?', s.id) });

roomDeskRoutes.get(`${B}/stays/:id/move-check`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const a = await openStay(c, c.req.param('id'), true);
  const withId = c.req.query('with');
  if (withId) {
    const b = await openStay(c, withId, true);
    return c.json({ guests: [await guestOut(db, bid, a, b.room), await guestOut(db, bid, b, a.room)],
      loose: [{ room: a.room, orders: await looseOn(db, bid, a.room) }, { room: b.room, orders: await looseOn(db, bid, b.room) }] });
  }
  const to = c.req.query('room') ?? '';
  return c.json({ guests: [await guestOut(db, bid, a, to)],
    loose: [{ room: a.room, orders: await looseOn(db, bid, a.room) }, ...(to ? [{ room: to, orders: await looseOn(db, bid, to) }] : [])] });
});

/** Orders on nobody's bill the person chose to put on a guest's bill: only those on the rooms in the move, to a guest in it. */
async function attachOf(db: DB, bid: string, data: Record<string, unknown>, rooms: string[], stays: { id: string; room: string }[]) {
  const asked = Array.isArray(data.attach) ? (data.attach as { orderId?: unknown; stayId?: unknown }[]).slice(0, 30) : [];
  const out: { orderId: string; stay: { id: string; room: string } }[] = [];
  for (const x of asked) {
    const st = stays.find((y) => y.id === x.stayId);
    if (!st || typeof x.orderId !== 'string' || !isUuid(x.orderId)) fail(400, 'Choose whose bill each order goes on.');
    const o = await one<{ place: string }>(db, `SELECT place FROM orders WHERE id = ? AND business_id = ? AND kind = 'table' AND stay_id IS NULL AND status IN ${LIVE}`, x.orderId, bid);
    if (!o || !rooms.some((r) => r.toLowerCase() === o.place.toLowerCase())) fail(409, 'An order changed since you looked: open Move room again.');
    out.push({ orderId: x.orderId as string, stay: st });
  }
  return out;
}

roomDeskRoutes.post(`${B}/stays/:id/swap`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const a = await openStay(c, c.req.param('id'), true);
  const data = await body(c);
  const b = await openStay(c, typeof data.withStayId === 'string' ? data.withStayId : '', true);
  if (a.checked_out_at || b.checked_out_at) fail(409, 'Both guests must still be in house.');
  if (a.id === b.id) fail(400, 'Choose another guest\'s room.');
  if ([a.room, b.room].some((r) => r.endsWith(PAST_STAY) || r.endsWith(LEFT_ROOM))) fail(409, 'This guest has left the room: finish the check-out first.');
  const reason = text(data, 'reason', 'Why the rooms are swapped', { optional: true, max: 80 }) ?? null;   // optional (26 Nov 2026)
  const name = (room: string, guest: string) => `${/^\d/.test(room) ? 'Room ' : ''}${room} · ${guest}`;
  const staff = c.get('staff').id;
  // One open stay per room: the first guest waits under a name no room has while the second moves in.
  const holding = `swap ${a.id}`;
  // Each guest's orders on their bill go with them, printed ones too (27 Nov 2026); orders on nobody's bill only when asked.
  const attach = await attachOf(db, bid, data, [a.room, b.room], [{ id: a.id, room: b.room }, { id: b.id, room: a.room }]);
  await db.batch([
    stmt(db, 'UPDATE stays SET room = ? WHERE id = ?', holding, a.id),
    stmt(db, 'UPDATE stays SET room = ? WHERE id = ?', a.room, b.id),
    stmt(db, 'UPDATE stays SET room = ? WHERE id = ?', b.room, a.id),
    stmt(db, 'UPDATE debtor_accounts SET name = ? WHERE id = ?', name(b.room, a.guest_name), a.account_id),
    stmt(db, 'UPDATE debtor_accounts SET name = ? WHERE id = ?', name(a.room, b.guest_name), b.account_id),
    stmt(db, `UPDATE orders SET place = ? WHERE stay_id = ? AND status IN ${LIVE}`, b.room, a.id),
    stmt(db, `UPDATE orders SET place = ? WHERE stay_id = ? AND status IN ${LIVE}`, a.room, b.id),
    ...attach.map((x) => stmt(db, 'UPDATE orders SET stay_id = ?, place = ? WHERE id = ?', x.stay.id, x.stay.room, x.orderId)),
    audit(db, bid, staff, 'stay.swap', 'stays', a.id, { room: a.room }, { room: b.room, with: b.guest_name, reason }),
    audit(db, bid, staff, 'stay.swap', 'stays', b.id, { room: b.room }, { room: a.room, with: a.guest_name, reason }),
  ]);
  return c.json(await stayBill(c, a.id));
});

roomDeskRoutes.post(`${B}/stays/:id/move`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  // A bed of a group moves on its own (24 Nov 2026).
  const s = await openStay(c, c.req.param('id'), true);
  if (s.checked_out_at) fail(409, 'This guest has checked out.');
  const data = await body(c);
  const all_ = (tableLayout(bizOf(c)) ?? []).filter((x) => x.kind === 'rooms' || x.kind === 'dorms').flatMap((x) => x.tables);
  const to = all_.find((r) => r === data.room);
  if (!to) fail(400, 'Choose a room or bed from the list.');
  if (to === s.room) fail(400, 'That is the same room.');
  const reason = text(data, 'reason', 'Why the guest moves', { optional: true, max: 80 }) ?? null;   // optional (26 Nov 2026)
  if (data.dirtyOk !== true && await roomIsDirty(db, bid, to)) return c.json({ error: `${to} is marked dirty. Move anyway?`, code: 'room_dirty' }, 409);
  const attach = await attachOf(db, bid, data, [s.room, to], [{ id: s.id, room: to }]);
  const t = now();
  try {
    await db.batch([
      stmt(db, 'UPDATE stays SET room = ? WHERE id = ?', to, s.id),
      stmt(db, 'UPDATE debtor_accounts SET name = ? WHERE id = ?', `${/^\d/.test(to) ? 'Room ' : ''}${to} · ${s.guest_name}`, s.account_id),
      // Only orders in the old room move with the guest: a restaurant table linked to them stays at its table (28 Nov 2026).
      stmt(db, `UPDATE orders SET place = ? WHERE stay_id = ? AND (kind = 'room' OR place = ? OR place = 'Room ' || ?) AND status IN ${LIVE}`, to, s.id, s.room, s.room),
      ...attach.map((x) => stmt(db, 'UPDATE orders SET stay_id = ?, place = ? WHERE id = ?', s.id, to, x.orderId)),
      // A guest waiting for a room (room later) had no room to clean.
      ...(isWaiting(s.room) ? [] : [dirtyUpsert(db, bid, s.room, 'dirty', c.get('staff').id, t, `Guest moved to ${to}`)]),
      audit(db, bid, c.get('staff').id, isWaiting(s.room) ? 'stay.give_room' : 'stay.move', 'stays', s.id, { room: s.room }, { room: to, reason }),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, `${to} already has a guest.`);
    throw e;
  }
  return c.json(await stayBill(c, s.id));
});



// ---------- a guest who left the room with the bill still open (27 Nov 2026)
// Check-out waits while food is open, so a guest eating in the restaurant after leaving the room held it: the next guest
// could not be checked in. "Left the room" frees the room (marked dirty) and keeps the bill open under the guest's name;
// their open food moves to the restaurant table they sit at, waits as a running order, or is billed to the room first
// (the screen does that with the usual bill and payment). Check-out later works as before.
const restaurantTables = (c: Context<AppEnv>) => (tableLayout(bizOf(c)) ?? []).filter((x) => x.kind !== 'rooms' && x.kind !== 'dorms' && x.kind !== 'nc').flatMap((x) => x.tables);

async function leavers(c: Context<AppEnv>, id: string) {
  const db = c.env.DB;
  const head = await openStay(c, id);
  if (head.checked_out_at) fail(409, 'This guest has checked out.');
  if (head.room.endsWith(PAST_STAY) || head.room.endsWith(LEFT_ROOM)) fail(409, 'This guest is not in a room.');
  const stays = await all<{ id: string; room: string }>(db, 'SELECT id, room FROM stays WHERE (id = ?1 OR group_stay_id = ?1) AND checked_out_at IS NULL ORDER BY group_stay_id IS NOT NULL, room', head.id);
  const orders = await all<{ id: string; place: string; status: string; billId: string | null; totalPaise: number; unsent: number }>(db, `SELECT o.id, o.place, o.status,
      (SELECT b.id FROM bills b WHERE b.order_id = o.id AND b.status = 'printed') AS billId,
      coalesce((SELECT b.total_paise FROM bills b WHERE b.order_id = o.id AND b.status = 'printed'), (SELECT coalesce(sum(l.price_paise * l.qty), 0) FROM order_lines l WHERE l.order_id = o.id)) AS totalPaise,
      (SELECT count(*) FROM order_lines l WHERE l.order_id = o.id AND l.qty > l.sent_qty) AS unsent
    FROM orders o WHERE o.business_id = ? AND o.status IN ('open', 'tab', 'billed') AND o.stay_id IN (SELECT value FROM json_each(?)) ORDER BY o.opened_at`,
    c.get('businessId'), JSON.stringify(stays.map((x) => x.id)));
  return { head, stays, orders };
}

roomDeskRoutes.get(`${B}/stays/:id/left-room`, requireAction('stays.edit'), async (c) => {
  const { head, stays, orders } = await leavers(c, c.req.param('id'));
  const busy = new Set((await all<{ place: string }>(c.env.DB, "SELECT lower(place) AS place FROM orders WHERE business_id = ? AND kind = 'table' AND status IN ('open', 'tab', 'billed')", c.get('businessId'))).map((x) => x.place));
  return c.json({ stay: { id: head.id, guestName: head.guest_name, accountId: head.account_id }, rooms: stays.map((x) => x.room), orders,
    freeTables: restaurantTables(c).filter((t) => !busy.has(t.toLowerCase())) });
});

roomDeskRoutes.post(`${B}/stays/:id/left-room`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const { head, stays, orders } = await leavers(c, c.req.param('id'));
  const data = await body(c);
  const live = orders.filter((o) => o.status === 'open' || o.status === 'tab');
  const away = `${head.guest_name} · left ${stays.map((x) => x.room).join(', ')}`.slice(0, 40);
  let table: string | null = null;
  if (orders.length) {
    if (data.move === 'table') {
      table = restaurantTables(c).find((t) => t.toLowerCase() === String(data.table ?? '').toLowerCase()) ?? null;
      if (!table) fail(400, 'Choose a free restaurant table.');
      if (live.length > 1) fail(409, `${head.guest_name} has ${live.length} open orders: bill them to the room, or keep them waiting.`);
      if (await one(db, "SELECT 1 FROM orders WHERE business_id = ? AND kind = 'table' AND lower(place) = lower(?) AND status IN ('open', 'tab', 'billed')", bid, table)) fail(409, `${table} is not free.`);
    } else if (data.move !== 'wait') fail(409, 'Food is still open on the room: bill it to the room, move it to a table, or keep it waiting.');
  }
  const t = now();
  const staff = c.get('staff').id;
  try {
    await db.batch([
      ...stays.map((x) => stmt(db, 'UPDATE stays SET room = ? WHERE id = ?', x.room + LEFT_ROOM, x.id)),
      ...stays.map((x) => dirtyUpsert(db, bid, x.room, 'dirty', staff, t, `${head.guest_name} left the room (bill open)`)),
      // Open food goes to the table they sit at; anything else (printed, not paid) waits under their name.
      ...orders.map((o) => stmt(db, 'UPDATE orders SET place = ? WHERE id = ?', table && (o.status === 'open' || o.status === 'tab') ? table : away, o.id)),
      audit(db, bid, staff, 'stay.left_room', 'stays', head.id, { rooms: stays.map((x) => x.room) }, { orders: orders.length, to: table ?? (orders.length ? 'waiting' : null) }),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'Someone changed this room just now: open the room bill again.');
    throw e;
  }
  return c.json({ ok: true, table, rooms: stays.map((x) => x.room) });
});
