// Shift close: the drawer count against the cash taken, totals by payment mode and by UPI account, the bill number range
// of each billing name, and what to look at (voids, reprints, discounts). Open orders must be billed or kept as a tab, and
// printed bills paid or voided, before the shift closes; tabs carry on and are listed apart. The close goes to Bookr.
import { Hono } from 'hono';
import { all, isUniqueViolation, newId, now, one, stmt, type DB } from '../../../src/db';
import { parsePaise } from '../../../src/money';
import { body, date, fail, text } from '../../../src/http';
import { requireAction, requireStaff } from '../auth';
import { rs, shiftDayAt } from '../billing';
import { djuboPays, oldDeskPending } from '../djubo-desk';
import { restaurantAdvances } from '../restaurant-advances';
import { leadIntoStay, tonightNotCharged } from '../rooms';
import { notInDjubo } from './frontdesk';
import { audit, clock, isTrigger, bizOf, loadBusiness } from '../util';
import { sendOutbox, sendSoon } from '../sync';
import type { AppEnv } from '../types';
import { cancelledReceipts, counterMoney, notCancelled } from './receipt-cancels';
import { cashBetween, cashGuard, closeDrawerStmts, countResult, drawersOfDay, openDrawer, readCounted, startDrawer } from './drawers';
import { isManager } from '../auth';

export const shiftRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
shiftRoutes.use(`${B}/*`, requireStaff);

const NOTES = ['2000', '500', '200', '100', '50', '20', '10'];

/** The modes a bill is paid in, each always present in modeTotalsPaise (0 when none). */
const BILL_MODES = ['cash', 'upi', 'card', 'room', 'credit', 'comp', 'advance'] as const;
/**
 * What Bookr needs to call a shift reconciled (owner, 29 Nov 2026; from shift day 27 Nov POS bills are Bookr's sale side):
 * the bills printed, settled and voided in the shift, the total paid per mode, and every bill printed but not settled when
 * the shift closed (as at `asOf`, the close), so Bookr can check it has every bill.
 */
export async function reconOf(db: DB, bid: string, day: string, startHour: number, asOf: number) {
  const start = Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), startHour) - 19_800_000;
  const end = start + 86_400_000;
  const settled = await all<{ bill_no: string }>(db, `SELECT DISTINCT b.bill_no FROM allocations a JOIN payments p ON p.id = a.payment_id
    JOIN settlements s ON s.id = p.settlement_id JOIN bills b ON b.id = a.bill_id WHERE p.business_id = ? AND p.shift_day = ? AND s.kind = 'bills' ORDER BY b.bill_no`, bid, day);
  const voided = await all<{ bill_no: string }>(db, "SELECT bill_no FROM bills WHERE business_id = ? AND status = 'void' AND void_at >= ? AND void_at < ? ORDER BY bill_no", bid, start, end);
  const printed = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM bills WHERE business_id = ? AND shift_day = ?', bid, day);
  const modes = await all<{ mode: string; paise: number }>(db, `SELECT p.mode, sum(p.amount_paise) AS paise FROM payments p JOIN settlements s ON s.id = p.settlement_id
    WHERE p.business_id = ? AND p.shift_day = ? AND s.kind = 'bills' GROUP BY p.mode`, bid, day);
  const open = await all<{ billId: string; billNo: string; printedAt: number; totalPaise: number; billShiftDay: string; place: string; guest: string | null }>(db,
    `SELECT b.id AS billId, b.bill_no AS billNo, b.printed_at AS printedAt, b.total_paise AS totalPaise, b.shift_day AS billShiftDay, o.place, coalesce(b.guest_name, o.guest_name) AS guest
      FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ? AND b.printed_at <= ? AND (b.settled_at IS NULL OR b.settled_at > ?) AND (b.void_at IS NULL OR b.void_at > ?)
      ORDER BY b.printed_at`, bid, asOf, asOf, asOf);
  return {
    billsPrinted: printed?.n ?? 0, billsSettled: settled.length, settledBillNos: settled.map((x) => x.bill_no), billsVoided: voided.length, voidedBillNos: voided.map((x) => x.bill_no),
    modeTotalsPaise: Object.fromEntries(BILL_MODES.map((m) => [m, modes.find((x) => x.mode === m)?.paise ?? 0])) as Record<(typeof BILL_MODES)[number], number>,
    openBills: open,
  };
}
/**
 * Bookr's messages for a shift's close (29 Nov 2026): shift_closed with the reconciliation fields, and one bill_open per
 * bill still printed but not settled. Every close sends them, counted or not, by hand or by itself at the shift's hour.
 */
export async function closeMessages(db: DB, bid: string, day: string, startHour: number, closedAt: number, base: Record<string, unknown>) {
  const r = await reconOf(db, bid, day, startHour, closedAt);
  return [
    stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'shift_closed', ?, ?)", newId(), bid, JSON.stringify({ shiftDay: day, closedAt, ...base, ...r }), closedAt),
    ...r.openBills.map((b) => stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'bill_open', ?, ?)", newId(), bid,
      JSON.stringify({ ...b, asOfShiftDay: day, asOf: closedAt }), closedAt)),
  ];
}
/**
 * Shifts closed with nothing sent to Bookr (29 Nov 2026: before this, a close with no drawer count, or one made by itself
 * at the shift's hour, sent nothing), from shift day 27 Nov, when POS bills became Bookr's sale side: sent now, as at their
 * close. Runs with the cron; a shift already sent is never sent twice.
 */
export const RECON_FROM = '2026-11-27';
export async function sendMissedCloses(db: DB): Promise<number> {
  const rows = await all<{ business_id: string; shift_day: string; closed_at: number; auto: number; totals: string; start: number; name: string | null }>(db, `SELECT x.business_id, x.shift_day, x.closed_at, x.auto, x.totals,
      b.shift_start_hour AS start, s.name FROM shift_closes x JOIN businesses b ON b.id = x.business_id LEFT JOIN staff s ON s.id = x.closed_by
    WHERE x.shift_day >= ? AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.business_id = x.business_id AND o.kind = 'shift_closed' AND json_extract(o.body, '$.shiftDay') = x.shift_day)
    ORDER BY x.shift_day LIMIT 20`, RECON_FROM);
  for (const x of rows) {
    const totals = JSON.parse(x.totals) as Record<string, unknown>;
    await db.batch(await closeMessages(db, x.business_id, x.shift_day, x.start, x.closed_at,
      { closedBy: x.name, auto: !!x.auto, drawerCounted: false, sentLate: true, ...totals }));
  }
  return rows.length;
}

export async function shiftSummary(db: DB, bid: string, day: string, tabAgeDays: number, startHour = 8) {
  const byMode = await all<{ mode: string; n: number; paise: number }>(db, `SELECT p.mode, count(*) AS n, sum(p.amount_paise) AS paise
    FROM payments p JOIN settlements s ON s.id = p.settlement_id WHERE p.business_id = ? AND p.shift_day = ? AND s.kind = 'bills' GROUP BY p.mode ORDER BY p.mode`, bid, day);
  const receipts = await all<{ mode: string; n: number; paise: number }>(db, `SELECT p.mode, count(*) AS n, sum(p.amount_paise) AS paise
    FROM payments p JOIN settlements s ON s.id = p.settlement_id WHERE p.business_id = ? AND p.shift_day = ? AND s.kind = 'receipt' AND ${counterMoney('s.id')} GROUP BY p.mode ORDER BY p.mode`, bid, day);
  const byAccount = await all<{ name: string; entity: string; paise: number }>(db, `SELECT a.name, e.name AS entity, sum(p.amount_paise) AS paise
    FROM payments p JOIN pay_accounts a ON a.id = p.pay_account_id JOIN billing_entities e ON e.id = a.entity_id
    WHERE p.business_id = ? AND p.shift_day = ? AND p.mode = 'upi' AND ${counterMoney('p.settlement_id')} GROUP BY a.id ORDER BY a.name`, bid, day);
  const billed = await all<{ entity: string; first: string; last: string; n: number; voids: number; paise: number }>(db, `SELECT e.name AS entity,
      min(b.bill_no) AS first, max(b.bill_no) AS last, count(*) AS n, sum(b.status = 'void') AS voids, sum(CASE WHEN b.status <> 'void' THEN b.total_paise ELSE 0 END) AS paise
    FROM bills b JOIN billing_entities e ON e.id = b.entity_id WHERE b.business_id = ? AND b.shift_day = ? GROUP BY e.id ORDER BY e.is_default DESC, e.name`, bid, day);
  const events = await all<{ kind: string; n: number; paise: number }>(db,
    'SELECT kind, count(*) AS n, coalesce(sum(amount_paise), 0) AS paise FROM pos_events WHERE business_id = ? AND shift_day = ? GROUP BY kind', bid, day);
  const openOrders = await all<{ place: string; paise: number }>(db, `SELECT o.place, coalesce(sum(l.qty * l.price_paise), 0) AS paise
    FROM orders o LEFT JOIN order_lines l ON l.order_id = o.id WHERE o.business_id = ? AND o.status = 'open' GROUP BY o.id HAVING paise > 0`, bid);
  const unpaid = await all<{ bill_no: string; place: string; paise: number }>(db, `SELECT b.bill_no, o.place, b.total_paise AS paise
    FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ? AND b.status = 'printed'`, bid);
  const tabs = await all<{ place: string; guest: string; since: string; paise: number }>(db, `SELECT o.place, o.guest_name AS guest, o.opened_shift_day AS since,
      coalesce(sum(l.qty * l.price_paise), 0) AS paise
    FROM orders o LEFT JOIN order_lines l ON l.order_id = o.id WHERE o.business_id = ? AND o.status = 'tab' GROUP BY o.id ORDER BY o.opened_at`, bid);
  const outs = await all<{ kind: string; mode: string; amount_paise: number; note: string; at: number; by_name: string | null }>(db, `SELECT o.kind, o.mode, o.amount_paise, o.note, o.at, s.name AS by_name
    FROM drawer_outs o LEFT JOIN staff s ON s.id = o.by_staff WHERE o.business_id = ? AND o.shift_day = ? ORDER BY o.at`, bid, day);
  const differences = await all<{ kind: string; mode: string | null; n: number; paise: number }>(db, `SELECT d.kind, p.mode, count(*) AS n, sum(d.amount_paise) AS paise
    FROM settle_differences d LEFT JOIN payments p ON p.id = d.payment_id WHERE d.business_id = ? AND d.shift_day = ? GROUP BY d.kind, p.mode`, bid, day);
  const creditNotes = await all<{ cn_no: string; bill_no: string; total_paise: number; refund_mode: string; reason: string }>(db, `SELECT n.cn_no, b.bill_no, n.total_paise, n.refund_mode, n.reason
    FROM credit_notes n JOIN bills b ON b.id = n.bill_id WHERE n.business_id = ? AND n.shift_day = ? ORDER BY n.seq`, bid, day);
  // Each money payment of the day (26 Nov 2026), for Day close's Breakdown: what it paid (bill numbers, or the receipt and
  // the room or account it went on, or a desk advance's guest) so a tap on a total lists them.
  const payments = await all<{ id: string; mode: string; amountPaise: number; kind: string; at: number; receiptNo: string | null; bills: string | null; billId: string | null;
    place: string | null; account: string | null; stayId: string | null; advGuest: string | null; settlementId: string; cancelled: number }>(db, `SELECT p.id, p.mode, p.amount_paise AS amountPaise, s.kind, s.at, s.receipt_no AS receiptNo, s.id AS settlementId,
      (SELECT group_concat(b.bill_no, ', ') FROM allocations a JOIN bills b ON b.id = a.bill_id WHERE a.payment_id = p.id) AS bills,
      (SELECT a.bill_id FROM allocations a WHERE a.payment_id = p.id LIMIT 1) AS billId,
      (SELECT o.place FROM allocations a JOIN bills b ON b.id = a.bill_id JOIN orders o ON o.id = b.order_id WHERE a.payment_id = p.id LIMIT 1) AS place,
      (SELECT d.name FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id WHERE e.payment_id = p.id LIMIT 1) AS account,
      (SELECT d.stay_id FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id WHERE e.payment_id = p.id LIMIT 1) AS stayId,
      (SELECT g.guest_name FROM desk_advances g WHERE g.settlement_id = s.id LIMIT 1) AS advGuest,
      NOT ${notCancelled('s.id')} AS cancelled
    FROM payments p JOIN settlements s ON s.id = p.settlement_id
    WHERE p.business_id = ? AND p.shift_day = ? AND p.mode IN ('cash', 'upi', 'card') AND s.source IS NULL ORDER BY s.at DESC, p.rowid DESC LIMIT 1000`, bid, day);
  const cashIn = [...byMode, ...receipts].filter((r) => r.mode === 'cash').reduce((s, r) => s + r.paise, 0);
  const cashOut = outs.filter((o) => o.mode === 'cash').reduce((s, o) => s + o.amount_paise, 0)
    + creditNotes.filter((n) => n.refund_mode === 'cash').reduce((s, n) => s + n.total_paise, 0);
  // Money reception entered in Djubo during this shift with no POS receipt (24 Nov 2026).
  const deskMissing = (await oldDeskPending(db, bid, startHour)).filter((r) => r.deskPaidAt !== null && shiftDayAt(r.deskPaidAt, startHour) === day)
    .map((r) => ({ bookingId: r.id, extRef: r.extRef, guestName: r.guestName, enteredBy: r.enteredBy, at: r.deskPaidAt, pendingPaise: r.pendingPaise }));
  const oldTabDay = new Date(Date.parse(day + 'T00:00:00Z') - tabAgeDays * 86400000).toISOString().slice(0, 10);
  return { shiftDay: day, cancelledReceipts: await cancelledReceipts(db, bid, day), byMode, receipts, byAccount, billed, events, payments, openOrders, unpaidBills: unpaid, tabs: tabs.map((x) => ({ ...x, old: x.since <= oldTabDay })),
    cashInPaise: cashIn, cashOutPaise: cashOut, deskMissing,
    // Money reception marked in Djubo on this day (26 Nov 2026): counted here; each needs a mode before the day closes.
    // Restaurant advances not used on a bill yet (26 Nov 2026).
    advancesHeld: await restaurantAdvances(db, bid),
    // Guests in house tonight with no rent for the night (26 Nov 2026): the day cannot close until Djubo has it.
    notCharged: await tonightNotCharged(db, bid, day),
    // Checked in with no room yet (room later, 28 Nov 2026): the day can't close while a guest waits overnight.
    waitingRoom: await all<{ id: string; guestName: string; checkIn: string }>(db, `SELECT id, guest_name AS guestName, check_in AS checkIn FROM stays
      WHERE business_id = ? AND checked_out_at IS NULL AND room LIKE 'Waiting for room · %' ORDER BY created_at`, bid),
    djubo: (await djuboPays(db, bid, startHour)).pays.filter((x) => x.day === day || (x.settlementId && payments.some((p) => p.receiptNo === x.receiptNo))),
    // Reservations made at the desk that Djubo has not confirmed (25 Nov 2026).
    notInDjubo: await notInDjubo(db, bid, day),
    drawerOuts: outs.map((o) => ({ kind: o.kind, mode: o.mode, amountPaise: o.amount_paise, note: o.note, at: o.at, byName: o.by_name })),
    tips: differences.filter((d) => d.kind === 'tip').map((d) => ({ mode: d.mode, n: d.n, paise: d.paise })),
    discountsAtPayment: differences.filter((d) => d.kind === 'discount').reduce((t, d) => ({ n: t.n + d.n, paise: t.paise + d.paise }), { n: 0, paise: 0 }),
    creditNotes: creditNotes.map((n) => ({ cnNo: n.cn_no, billNo: n.bill_no, totalPaise: n.total_paise, refundMode: n.refund_mode, reason: n.reason })) };
}

shiftRoutes.get(`${B}/shifts/:day`, requireAction('shift.close'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const b = bizOf(c);
  const day = date({ day: c.req.param('day') }, 'day', 'Shift day');
  const closed = await one(db, `SELECT opening_float_paise AS openingFloatPaise, counted, counted_paise AS countedPaise, expected_paise AS expectedPaise,
    difference_paise AS differencePaise, difference_reason AS differenceReason, closed_at AS closedAt, counted_at AS countedAt, auto FROM shift_closes WHERE business_id = ? AND shift_day = ?`, bid, day);
  // The last day closed (24 Nov 2026): whether it closed by itself and is waiting for its drawer count, and for an owner to reopen it.
  const last = await one<{ shift_day: string; counted_at: number | null; auto: number; closed_at: number; by: string | null; totals: string | null }>(db,
    `SELECT x.shift_day, x.counted_at, x.auto, x.closed_at, s.name AS "by", x.totals FROM shift_closes x LEFT JOIN staff s ON s.id = x.closed_by
     WHERE x.business_id = ? ORDER BY x.shift_day DESC LIMIT 1`, bid);
  const dr = await openDrawer(db, bid);
  const float = (await one<{ f: number }>(db, 'SELECT float_paise AS f FROM businesses WHERE id = ?', bid))!.f;
  return c.json({ summary: await shiftSummary(db, bid, day, b.tab_age_days, b.shift_start_hour), closed, current: clock(b).shiftDay,
    lastClosed: last ? { shiftDay: last.shift_day, countedAt: last.counted_at, auto: !!last.auto, closedAt: last.closed_at, by: last.by, noRent: noRentOf(last.totals) } : null,
    endsAt: shiftEnd(clock(b).shiftDay, b.shift_start_hour), overdue: await overdueOrders(db, bid, day), floatPaise: float,
    drawerCount: (await one<{ n: number }>(db, 'SELECT drawer_count AS n FROM businesses WHERE id = ?', bid))!.n === 1,
    // Arrivals of this shift and the 7 days before that were never checked in here (25 Nov 2026): a reminder, not a block.
    notCheckedIn: await (async () => {
      const rows = await all<{ id: string; guestName: string | null; phone: string | null; checkIn: string | null; checkOut: string | null; createdAt: number; roomLabels: string | null }>(db, `
        SELECT id, guest_name AS guestName, phone, check_in AS checkIn, check_out AS checkOut, created_at AS createdAt, room_labels AS roomLabels FROM bookings bk
        WHERE business_id = ? AND status = 'approved' AND stay_id IS NULL AND check_in <= ? AND check_in >= ?
          AND NOT (bk.source = 'mmt' AND EXISTS (SELECT 1 FROM bookings m WHERE m.id = bk.match_id AND m.status = 'approved' AND m.stay_id IS NULL))
        ORDER BY check_in, guest_name LIMIT 50`, bid, day, new Date(Date.parse(day) - 7 * 86_400_000).toISOString().slice(0, 10));
      // Nights a guest stayed before the desk checked them in (Djubo sent them late) lead into their stay: not an arrival
      // to check in, the same as the Night audit and Rooms › Today (28 Nov 2026).
      const stayed = await leadIntoStay(db, bid, rows, b.shift_start_hour);
      return rows.filter((r) => !stayed.has(r.id)).map((r) => ({ guestName: r.guestName, checkIn: r.checkIn, roomLabels: r.roomLabels }));
    })(),
    drawer: dr ? { holder: dr.holder, heldBy: dr.held_by, since: dr.opened_at, openingPaise: dr.opening_paise, openingFrom: dr.opening_from } : null });
});

/** Tables already carried over an earlier day close (24 Nov 2026): they must be cleared before this day closes. Tabs have
 *  their own age limit and are not counted here. */
async function overdueOrders(db: DB, bid: string, day: string) {
  return all<{ id: string; place: string; bill_no: string | null; since: string }>(db, `SELECT o.id, o.place, b.bill_no, o.opened_shift_day AS since FROM orders o
    LEFT JOIN bills b ON b.order_id = o.id AND b.status = 'printed' WHERE o.business_id = ? AND o.status IN ('open', 'billed') AND o.opened_shift_day < ? ORDER BY o.opened_at`, bid, day);
}

// The day close (24 Nov 2026): counts the cash drawer (blind), sends cash above the float to the safe, locks the day and
// sends it to Bookr. It does not change who holds the drawer; open tables carry into the next day with their holder,
// except those already carried over an earlier day close, which must be cleared first.
shiftRoutes.post(`${B}/shifts/:day/close`, requireAction('shift.close'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const b = bizOf(c);
  const me = c.get('staff');
  const day = date({ day: c.req.param('day') }, 'day', 'Shift day');
  const { t } = clock(b);
  // Only a shift that has started by the clock can be closed: closing the 23rd early moves work to the 24th, which
  // cannot itself be closed before its own start (24 Nov 2026).
  if (day > shiftDayAt(t, b.shift_start_hour)) fail(400, `The ${day} shift has only just started. Close it at its end.`);
  if (await one(db, 'SELECT 1 FROM shift_closes WHERE business_id = ? AND shift_day = ?', bid, day)) fail(409, 'This shift is already closed.');
  const overdue = await overdueOrders(db, bid, day);
  if (overdue.length) fail(409, `Open since an earlier day: ${overdue.map((o) => `${o.place}${o.bill_no ? ` (${o.bill_no})` : ''}`).join(', ')}. Take payment, post to a room, put on credit, or void (manager) first.`);
  const s = await shiftSummary(db, bid, day, b.tab_age_days, b.shift_start_hour);
  // Money reception marked in Djubo today needs how it was paid, so cash, UPI and card add up (26 Nov 2026, required).
  const noMode = s.djubo.filter((x) => !x.settlementId);
  if (noMode.length) fail(409, `Pick Cash, UPI or Card for the money marked in Djubo today: ${noMode.map((x) => `${x.guestName ?? x.extRef} ${rs(x.amountPaise)}`).join(', ')}.`);
  if (s.waitingRoom.length) fail(409, `Waiting for a room: ${s.waitingRoom.map((x) => x.guestName).join(', ')}. Give each a room (Rooms › Today) before closing the day.`);
  if (s.notCharged.length) {
    const past = s.notCharged.filter((x) => x.coveredTo < day);
    const leaving = s.notCharged.filter((x) => x.coveredTo >= day);
    const names = (l: typeof past) => l.map((x) => `${x.room} · ${x.guestName}`).join(', ');
    fail(409, [past.length ? `No rent for tonight: ${names(past)}. Extend in Djubo (the rent comes with its mail), or a manager extends without Djubo.` : '',
      leaving.length ? `Leaving today, not checked out yet: ${names(leaving)}. Check them out, or extend if they stay tonight.` : ''].filter(Boolean).join(' '));
  }

  const data = await body(c);
  // Money reception entered in Djubo with no POS receipt: take it in Rooms first, or say why (24 Nov 2026).
  const deskReason = s.deskMissing.length ? text(data, 'deskReason', `Reception entered ${rs(s.deskMissing.reduce((t, x) => t + x.pendingPaise, 0))} in Djubo with no POS receipt (${s.deskMissing.map((x) => x.extRef).join(', ')}). Take it in Rooms, or a reason`, { max: 200 })! : null;
  const djuboReason = s.notInDjubo.length ? text(data, 'djuboReason', `${s.notInDjubo.length} reservation${s.notInDjubo.length === 1 ? '' : 's'} made here ${s.notInDjubo.length === 1 ? 'is' : 'are'} not in Djubo yet (${s.notInDjubo.map((x) => x.guestName).join(', ')}). Enter ${s.notInDjubo.length === 1 ? 'it' : 'them'} in Djubo, or a reason`, { max: 200 })! : null;
  // No drawer count (26 Nov 2026, a setting): the day closes as the automatic close does, the drawer "not counted" and
  // left as it is; nothing goes to Bookr for it (the bills and payments already did).
  if ((await one<{ n: number }>(db, 'SELECT drawer_count AS n FROM businesses WHERE id = ?', bid))!.n === 0) {
    const totals = { deskMissing: s.deskMissing, deskReason, notInDjubo: s.notInDjubo, djuboReason, byMode: s.byMode, receipts: s.receipts, byAccount: s.byAccount, billed: s.billed,
      events: s.events, tabs: s.tabs, drawerOuts: s.drawerOuts, creditNotes: s.creditNotes, tips: s.tips, discountsAtPayment: s.discountsAtPayment,
      carried: { openOrders: s.openOrders, unpaidBills: s.unpaidBills }, noCount: true };
    try {
      await db.batch([stmt(db, `INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise,
        difference_reason, totals, closed_by, closed_at, counted_at, auto) VALUES (?, ?, ?, 0, '{}', 0, ?, 0, NULL, ?, ?, ?, NULL, 0)`,
        newId(), bid, day, s.cashInPaise - s.cashOutPaise, JSON.stringify(totals), me.id, t),
        // To Bookr too (29 Nov 2026): the bills and the money of the shift, the drawer not counted.
        ...(await closeMessages(db, bid, day, bizOf(c).shift_start_hour, t, { closedBy: me.name, auto: false, drawerCounted: false, expectedCashPaise: s.cashInPaise - s.cashOutPaise, ...totals })),
        endDrawerUncounted(db, bid, t)]);
    } catch (e) {
      if (isUniqueViolation(e)) fail(409, 'This shift is already closed.');
      throw e;
    }
    return c.json({ ok: true, noCount: true, message: `${day} closed. Cash taken today ${rs(s.cashInPaise)}.` }, 201);
  }
  const floatPaise = (await one<{ f: number }>(db, 'SELECT float_paise AS f FROM businesses WHERE id = ?', bid))!.f;
  const typed = typeof data.openingFloat === 'string' && data.openingFloat ? parsePaise(data.openingFloat) : null;
  if (typed !== null && typed < 0) fail(400, 'Opening float must be an amount in rupees.');
  let dr = await openDrawer(db, bid);
  if (dr && dr.held_by !== me.id && !isManager(c)) fail(403, `${dr.holder} holds the cash drawer: ${dr.holder} closes the day, or hands the drawer over first, or a manager closes it.`);
  // Nobody took cash into a drawer (or only managers did): the count starts a drawer from the last close.
  if (!dr) dr = await startDrawer(db, bid, me.id, typed ?? floatPaise, 'float');
  // With no float set in Settings, the float typed at the close is used, as before.
  const opening = dr.opening_from === 'float' && floatPaise === 0 && typed !== null ? typed : dr.opening_paise;
  const { counted, countedPaise } = readCounted(data);
  const cash = await cashBetween(db, bid, dr.opened_at, t);
  const expected = opening + cash.inPaise - cash.outPaise;
  const { diff, reason } = countResult(data, countedPaise, expected);
  const start = shiftEnd(day, b.shift_start_hour) - 86_400_000;
  const drawers = (await drawersOfDay(db, bid, start, t)).map((x) => (x.id === dr!.id ? { ...x, to: t, closeKind: 'day_close', countedPaise, expectedPaise: expected, differencePaise: diff, reason } : x));
  // The whole count stays in the drawer (owner, 2 Dec 2026): nothing goes to a safe; the next day starts from it.
  const safePaise = 0;
  const totals = { deskMissing: s.deskMissing, deskReason, notInDjubo: s.notInDjubo, djuboReason, byMode: s.byMode, receipts: s.receipts, byAccount: s.byAccount, billed: s.billed,
    events: s.events, tabs: s.tabs, drawerOuts: s.drawerOuts, creditNotes: s.creditNotes, tips: s.tips, discountsAtPayment: s.discountsAtPayment,
    carried: { openOrders: s.openOrders, unpaidBills: s.unpaidBills }, drawers, safePaise, floatKeptPaise: countedPaise - safePaise };
  try {
    await db.batch([
      ...closeDrawerStmts(db, bid, dr, { kind: 'day_close', t, counted, countedPaise, expected, diff, reason, by: me.id, byName: me.name, shiftDay: day }),
      // The same holder carries on with the counted cash (2 Dec 2026), so the next day's should-hold starts from it.
      stmt(db, "INSERT INTO drawers (id, business_id, held_by, opened_at, opening_paise, opening_from) VALUES (?, ?, ?, ?, ?, 'handover')", newId(), bid, dr.held_by, t, countedPaise),
      stmt(db, `INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise,
        difference_reason, totals, closed_by, closed_at, counted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId(), bid, day, opening, JSON.stringify(counted), countedPaise, expected, diff, reason, JSON.stringify(totals), me.id, t, t),
      ...(await closeMessages(db, bid, day, bizOf(c).shift_start_hour, t, { closedBy: me.name, auto: false, drawerCounted: true, openingFloatPaise: opening, countedPaise,
        expectedPaise: expected, differencePaise: diff, differenceReason: reason, counted, ...totals })),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'This shift is already closed.');
    throw e;
  }
  sendSoon(c, bid);
  return c.json({ ok: true, countedPaise, expectedPaise: expected, differencePaise: diff, safePaise,
    message: `${diff === 0 ? 'Drawer agrees.' : `Drawer is ${diff < 0 ? 'short' : 'over'} by ${rs(Math.abs(diff))}.`}${safePaise ? ` ${rs(safePaise)} to the safe, ${rs(countedPaise - safePaise)} stays in the drawer.` : ''}` }, 201);
});

/** When a shift day ends: the shift's hour on the next day, India time. */
const shiftEnd = (day: string, hour: number) => Date.parse(day + 'T00:00:00Z') + 86_400_000 + hour * 3_600_000 - 19_800_000;

// An owner reopens the last closed shift, with a reason (24 Nov 2026): its close is removed (kept in the audit log), and
// money taken now goes to that shift again if its time has not ended. Bookr keeps the first close it was sent.
shiftRoutes.post(`${B}/shifts/:day/reopen`, requireAction('staff.manage'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const day = date({ day: c.req.param('day') }, 'day', 'Shift day');
  const data = await body(c);
  const reason = text(data, 'reason', 'A reason for reopening', { max: 200 })!;
  const row = await one<Record<string, unknown> & { id: string }>(db, 'SELECT * FROM shift_closes WHERE business_id = ? AND shift_day = ?', bid, day);
  if (!row) fail(404, 'That shift is not closed.');
  if (await one(db, 'SELECT 1 FROM shift_closes WHERE business_id = ? AND shift_day > ?', bid, day)) fail(409, 'Only the last closed shift can be reopened.');
  await db.batch([
    stmt(db, 'DELETE FROM shift_closes WHERE id = ?', row.id),
    audit(db, bid, c.get('staff').id, 'shift.reopen', 'shift_closes', row.id, row, { reason }),
  ]);
  return c.json({ ok: true });
});

/** The automatic close (24 Nov 2026), run by the 5-minute timer: once a shift's hour has passed, the shift before it is
 *  closed if nobody closed it by hand and anything happened in it. Its drawer is "not counted yet"; open orders, printed
 *  bills and tabs carry on into the next shift and are listed in the close. Only the shift just ended is closed. */
/** Who had no rent for the night when the day closed by itself (kept in the close's totals). */
export const noRentOf = (totals: string | null): { room: string; guestName: string; coveredTo: string }[] => {
  try { return JSON.parse(String(totals ?? '{}')).noRent ?? []; } catch { return []; }
};
/** Guests still waiting for a room when the day closed by itself (28 Nov 2026). */
export const waitingOf = (totals: string | null): string[] => {
  try { return JSON.parse(String(totals ?? '{}')).waitingRoom ?? []; } catch { return []; }
};

/** A day closed with counting turned off ends the open drawer, uncounted: the next cash starts a fresh one. */
const endDrawerUncounted = (db: DB, bid: string, t: number) => stmt(db, "UPDATE drawers SET closed_at = ?, close_kind = 'day_close' WHERE business_id = ? AND closed_at IS NULL", t, bid);

export async function autoCloseAll(db: DB, t = now()) {
  const bs = await all<{ id: string; shift_start_hour: number; tab_age_days: number; drawer_count: number }>(db, "SELECT id, shift_start_hour, tab_age_days, drawer_count FROM businesses WHERE status = 'active'");
  let closed = 0;
  for (const b of bs) {
    const prev = new Date(Date.parse(shiftDayAt(t, b.shift_start_hour)) - 86_400_000).toISOString().slice(0, 10);
    if (await one(db, 'SELECT 1 FROM shift_closes WHERE business_id = ? AND shift_day >= ?', b.id, prev)) continue;
    const busy = await one(db, `SELECT 1 FROM payments WHERE business_id = ? AND shift_day = ? UNION ALL SELECT 1 FROM bills WHERE business_id = ? AND shift_day = ?
      UNION ALL SELECT 1 FROM drawer_outs WHERE business_id = ? AND shift_day = ? UNION ALL SELECT 1 FROM orders WHERE business_id = ? AND opened_shift_day = ?
      UNION ALL SELECT 1 FROM cash_entries WHERE business_id = ? AND shift_day = ? LIMIT 1`,
      b.id, prev, b.id, prev, b.id, prev, b.id, prev, b.id, prev);
    if (!busy) continue;
    const s = await shiftSummary(db, b.id, prev, b.tab_age_days, b.shift_start_hour);
    const totals = { deskMissing: s.deskMissing, notInDjubo: s.notInDjubo, byMode: s.byMode, receipts: s.receipts, byAccount: s.byAccount, billed: s.billed, events: s.events,
      tabs: s.tabs, drawerOuts: s.drawerOuts, creditNotes: s.creditNotes, tips: s.tips, discountsAtPayment: s.discountsAtPayment,
      carried: { openOrders: s.openOrders, unpaidBills: s.unpaidBills }, ...(b.drawer_count === 0 ? { noCount: true } : {}),
      // Still in house with no rent for the night when the day closed by itself (28 Nov 2026): shown in red on its Daily check.
      ...(s.notCharged.length ? { noRent: s.notCharged.map((x) => ({ room: x.room, guestName: x.guestName, coveredTo: x.coveredTo })) } : {}),
      ...(s.waitingRoom.length ? { waitingRoom: s.waitingRoom.map((x) => x.guestName) } : {}) };
    try {
      await db.batch([stmt(db, `INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise,
        difference_reason, totals, closed_by, closed_at, counted_at, auto) VALUES (?, ?, ?, 0, '{}', 0, ?, 0, NULL, ?, NULL, ?, NULL, 1)`,
        newId(), b.id, prev, s.cashInPaise - s.cashOutPaise, JSON.stringify(totals), t),
        // To Bookr too (29 Nov 2026): closed by itself at the shift's hour, the drawer not counted.
        ...(await closeMessages(db, b.id, prev, b.shift_start_hour, t, { closedBy: null, auto: true, drawerCounted: false, expectedCashPaise: s.cashInPaise - s.cashOutPaise, ...totals })),
        // Counting off (2 Dec 2026): the drawer ends with the day, uncounted, so no drawer runs on over many days.
        ...(b.drawer_count === 0 ? [endDrawerUncounted(db, b.id, t)] : [])]);
      closed++;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;   // closed by hand meanwhile
    }
  }
  return closed;
}

// Cash paid out of the drawer (vegetables, a delivery): a note is required; it reduces the cash expected at shift close.
shiftRoutes.post(`${B}/drawer-outs`, requireAction('bills.settle'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const data = await body(c);
  const amount = parsePaise(typeof data.amount === 'string' ? data.amount : '');
  if (amount === null || amount <= 0) fail(400, 'Amount must be above zero, in rupees.');
  const note = text(data, 'note', 'What it was for', { max: 120 })!;
  await cashGuard(c, true);
  const { t, shiftDay } = clock(bizOf(c));
  const id = newId();
  try {
    await db.batch([
      stmt(db, "INSERT INTO drawer_outs (id, business_id, kind, mode, amount_paise, note, shift_day, by_staff, at) VALUES (?, ?, 'paid_out', 'cash', ?, ?, ?, ?, ?)",
        id, bid, amount, note, shiftDay, c.get('staff').id, t),
      stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'drawer_out', ?, ?)", newId(), bid,
        JSON.stringify({ drawerOutId: id, kind: 'paid_out', mode: 'cash', amountPaise: amount, note, shiftDay, at: t, by: c.get('staff').name }), t),
    ]);
  } catch (e) {
    if (isTrigger(e, 'shift_closed')) fail(409, 'This shift is closed.');
    throw e;
  }
  sendSoon(c, bid);
  return c.json({ id }, 201);
});

// The exceptions report: every void, reprint, cancelled KOT line, discount, complimentary bill and limit warning of a shift.
shiftRoutes.get(`${B}/events`, requireAction('reports.view'), async (c) => {
  const bid = c.get('businessId');
  const day = date({ day: c.req.query('day') ?? '' }, 'day', 'Shift day');
  return c.json({ events: await all(c.env.DB, `SELECT e.kind, e.ref, e.amount_paise AS amountPaise, e.reason, e.detail, s.name AS byName, e.at
    FROM pos_events e LEFT JOIN staff s ON s.id = e.by_staff WHERE e.business_id = ? AND e.shift_day = ? ORDER BY e.at DESC, e.id DESC`, bid, day) });
});

shiftRoutes.get(`${B}/outbox`, requireAction('shift.close'), async (c) => {
  const bid = c.get('businessId');
  const pending = await one<{ n: number; oldest: number | null }>(c.env.DB, 'SELECT count(*) AS n, min(created_at) AS oldest FROM outbox WHERE business_id = ? AND sent_at IS NULL', bid);
  const failing = await all(c.env.DB, 'SELECT id, kind, attempts, last_error AS lastError, created_at AS createdAt FROM outbox WHERE business_id = ? AND sent_at IS NULL AND attempts > 0 ORDER BY created_at LIMIT 20', bid);
  const rejected = await all(c.env.DB, "SELECT id, kind, last_error AS lastError, sent_at AS sentAt FROM outbox WHERE business_id = ? AND sent_at IS NOT NULL AND last_error LIKE 'Rejected%' ORDER BY sent_at DESC LIMIT 20", bid);
  return c.json({ pending: pending?.n ?? 0, oldestAt: pending?.oldest ?? null, failing, rejected });
});

// "Send now": tries the outbox at once (also tried after each sale and every 5 minutes).
shiftRoutes.post(`${B}/outbox/send`, requireAction('shift.close'), async (c) => {
  return c.json(await sendOutbox(c.env, c.get('businessId')));
});
