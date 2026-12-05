// Bookr's opening from the POS (owner, 5 Dec 2026): what was open on the night of 30 Nov 2026, when the 30 Nov shift closed
// (1 Dec at the shift's start hour). Bookr books from 1 Dec, so it needs, per booking:
//  - booking_team: money the booking team took before that with no POS receipt (on a stay's bill as "Advance paid before
//    arrival", or a booking not arrived yet that Djubo showed paid), extensions that joined an open stay later included;
//  - advance / deposit: each advance or deposit taken at the hotel by then and still held, with its payment;
//  - room_balance: for a stay in house, the food and other charges on its bill less the money paid at the desk (rent is
//    left out: it goes on the invoice at check-out). Plus: the guest owes; minus: the guest paid ahead;
//  - ota_due: plus, an OTA owes for a stay invoiced by then and not in a payout mail by then; minus, an OTA paid out by
//    then (payout mails) for a stay still in house or not arrived.
// One line per booking per kind (advances and deposits one per payment). Sent as room_opening, once, and again whole when
// corrected (the last one wins).
// v2 (5 Dec 2026, for Bookr to tell which stays are over): each line also has checkIn and checkOut as the POS has them now
// (the stay's, else the booking's, else the desk reservation's) and checkedOutOn, the day the stay checked out (null while
// it has not). Sent once more whole with them.
import { all, newId, now, one, stmt, type DB } from '../../src/db';
import { otaOf } from './room-messages';
import { paidOutBy } from './ota-payouts';

export const OPENING_AS_OF = '2026-11-30';

export interface OpeningLine { bookingNo: string | null; stayId: string | null; room: string | null; ota: string | null; otaBookingId: string | null;
  status: 'in_house' | 'future' | 'invoiced'; kind: 'booking_team' | 'advance' | 'deposit' | 'room_balance' | 'ota_due'; amountPaise: number;
  paymentId: string | null; paidOn: string | null; note: string | null;
  checkIn?: string | null; checkOut?: string | null; checkedOutOn?: string | null }
export const OPENING_V = 2;

const istDay = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
/** The room as the invoice shows it: without " (past stay)" or " (left room)" (as realRoom in routes/settings). */
const realRoom = (r: string) => r.replace(/ \((past stay|left room)\)$/, '');

/** When the as-of day's shift closed: the next day at the business's shift start hour, IST. */
export function cutOf(asOf: string, shiftStartHour: number) {
  const [y, m, d] = asOf.split('-').map(Number);
  return Date.UTC(y, m - 1, d + 1, shiftStartHour, 0) - 330 * 60_000;
}

type PaidOut = Awaited<ReturnType<typeof paidOutBy>>;
/** The opening's lines. `paidOut` (tests, checks) stands in for the payout messages. */
export async function openingLines(db: DB, bid: string, asOf = OPENING_AS_OF, paidOut?: PaidOut): Promise<OpeningLine[]> {
  const biz = (await one<{ shift_start_hour: number }>(db, 'SELECT shift_start_hour FROM businesses WHERE id = ?', bid))!;
  const CUT = cutOf(asOf, biz.shift_start_hour);
  const out: OpeningLine[] = [];
  const paid = paidOut ?? await paidOutBy(db, bid, asOf);

  // Every booking and its OTA copy, once.
  const bks = await all<{ id: string; source: string; ext_ref: string; channel: string | null; status: string; match_id: string | null; ota_ref: string | null; pnr: string | null;
    check_in: string | null; check_out: string | null; stay_id: string | null; paid_paise: number | null; updated_at: number; created_at: number; room_labels: string | null;
    desk_paid_paise: number | null; desk_paid_at: number | null }>(db,
    `SELECT id, source, ext_ref, channel, status, match_id, ota_ref, pnr, check_in, check_out, stay_id, paid_paise, updated_at, created_at, room_labels, desk_paid_paise, desk_paid_at
     FROM bookings WHERE business_id = ?`, bid);
  const byId = new Map(bks.map((b) => [b.id, b]));
  const twinOf = (b: typeof bks[number]) => bks.find((x) => x.id !== b.id && (x.match_id === b.id || x.id === b.match_id)) ?? null;
  // A booking's OTA id: its own, its MakeMyTrip copy's, else by PNR (Djubo keeps the OTA's PNR; an OTA booking of two rooms
  // is two Djubo bookings, one PNR each, and one MakeMyTrip copy; the payout mail lists all its PNRs).
  const byPnr = new Map<string, string>();
  for (const x of bks) if (x.source === 'mmt' && x.pnr) byPnr.set(x.pnr, x.ota_ref ?? x.ext_ref);
  for (const [id, p] of paid) for (const n of p.pnrs ?? []) if (!byPnr.has(n)) byPnr.set(n, id);
  const otaIdOf = (b: typeof bks[number]) => {
    if (b.source === 'mmt') return b.ota_ref ?? b.ext_ref;
    const t = twinOf(b);
    return b.ota_ref ?? (t?.source === 'mmt' ? t.ota_ref ?? t.ext_ref : null) ?? (b.pnr ? byPnr.get(b.pnr) ?? null : null);
  };
  const otaFor = (b: typeof bks[number]) => {
    const id = otaIdOf(b);
    const t = twinOf(b);
    const ota = otaOf(b.channel, id) ?? otaOf(t?.channel ?? null, null);
    return { ota, otaBookingId: ota ? id : null };
  };
  const joined = new Map((await all<{ booking_id: string; t: number }>(db,
    'SELECT booking_id, min(at) AS t FROM debtor_entries WHERE business_id = ? AND booking_id IS NOT NULL GROUP BY booking_id', bid)).map((r) => [r.booking_id, r.t]));
  const firstPaid = new Map((await all<{ booking_id: string; t: number }>(db,
    'SELECT booking_id, min(received_at) AS t FROM booking_paid_log WHERE paid_paise > 0 GROUP BY booking_id')).map((r) => [r.booking_id, r.t]));
  const paidOnOf = (ids: string[]) => { const t = ids.map((i) => firstPaid.get(i)).filter((x): x is number => !!x); return t.length ? istDay(Math.min(...t)) : null; };
  const used = new Set<string>();   // OTA booking ids given an ota_due line

  // 1. In house that night: checked in by then and not checked out before the shift closed. A group is one stay.
  const stays = await all<{ id: string; room: string; before_pos: number }>(db,
    `SELECT s.id, s.room, s.before_pos FROM stays s WHERE s.business_id = ? AND s.group_stay_id IS NULL AND s.check_in <= ? AND s.created_at < ?
       AND (s.checked_out_at IS NULL OR s.checked_out_at >= ?) ORDER BY s.room`, bid, asOf, CUT, CUT);
  const inHouseBookings = new Set<string>();
  for (const s of stays) {
    const members = await all<{ id: string; room: string }>(db, 'SELECT id, room FROM stays WHERE group_stay_id = ? ORDER BY room', s.id);
    const ids = new Set([s.id, ...members.map((x) => x.id)]);
    const room = [s.room, ...members.map((x) => x.room)].map(realRoom).join(', ');
    const es = await all<{ kind: string; a: number; note: string | null; at: number; payment_id: string | null; booking_id: string | null; advance_id: string | null;
      cancelled: number; pay_at: number | null }>(db,
      `SELECT e.kind, e.amount_paise AS a, e.note, e.at, e.payment_id, e.booking_id, t.advance_id, p.at AS pay_at,
         EXISTS (SELECT 1 FROM receipt_cancels rc WHERE rc.settlement_id = t.id AND rc.at < ?) AS cancelled
       FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id JOIN stays x ON x.id = d.stay_id
       LEFT JOIN payments p ON p.id = e.payment_id LEFT JOIN settlements t ON t.id = p.settlement_id
       WHERE (x.id = ? OR x.group_stay_id = ?) AND e.at < ? ORDER BY e.at`, CUT, s.id, s.id, CUT);
    const live = bks.filter((b) => b.stay_id && ids.has(b.stay_id) && b.status !== 'cancelled' && (joined.get(b.id) ?? CUT) < CUT);
    for (const b of live) { inHouseBookings.add(b.id); const t = twinOf(b); if (t) inHouseBookings.add(t.id); }
    const main = live.find((b) => b.source === 'djubo') ?? live[0] ?? null;
    const base = (b: typeof bks[number] | null) => ({ bookingNo: b?.ext_ref ?? null, stayId: s.id, room, ...(b ? otaFor(b) : { ota: null, otaBookingId: null }), status: 'in_house' as const });
    // Booking team: the "Advance paid before arrival" lines, per booking.
    const team = new Map<string | null, number>();
    for (const e of es) if (e.kind === 'prepaid' && !(e.note ?? '').startsWith('Paid to ')) team.set(e.booking_id, (team.get(e.booking_id) ?? 0) - e.a);
    for (const [bk, a] of team) if (a) {
      const b = bk ? byId.get(bk) ?? null : main;
      out.push({ ...base(b), kind: 'booking_team', amountPaise: a, paymentId: null, paidOn: b ? paidOnOf([b.id, twinOf(b)?.id ?? '']) : null, note: s.before_pos ? 'checked in before the POS' : null });
    }
    // Advances and deposits taken at the hotel, one per payment, still held (not cancelled by then).
    for (const e of es) if ((e.kind === 'advance' && !e.advance_id) || e.kind === 'deposit') {
      if (e.cancelled || !e.payment_id) continue;
      out.push({ ...base(main), kind: e.kind as 'advance' | 'deposit', amountPaise: -e.a, paymentId: e.payment_id, paidOn: istDay(e.pay_at ?? e.at), note: null });
    }
    // The rest of the bill but rent, OTA and booking-team lines, advances and deposits.
    const bal = es.filter((e) => !['room_rent', 'prepaid', 'deposit'].includes(e.kind) && !(e.kind === 'advance' && !e.advance_id)).reduce((x, e) => x + e.a, 0);
    if (bal) out.push({ ...base(main), kind: 'room_balance', amountPaise: bal, paymentId: null, paidOn: null, note: null });
    // OTA paid out by then for this stay: minus.
    for (const b of live) {
      const o = otaFor(b);
      if (!o.otaBookingId || used.has(o.otaBookingId)) continue;
      const p = paid.get(o.otaBookingId);
      if (!p) continue;
      used.add(o.otaBookingId);
      const pos = es.filter((e) => e.kind === 'prepaid' && (e.note ?? '').startsWith('Paid to ') && (e.booking_id === b.id || e.booking_id === twinOf(b)?.id)).reduce((x, e) => x - e.a, 0);
      out.push({ ...base(b), ...o, kind: 'ota_due', amountPaise: -(p.grossPaise ?? pos), paymentId: null, paidOn: p.payoutDay, note: `payout ${p.utr}` });
    }
  }

  // 2. Not arrived that night (or joined an open stay later): booking-team money, advances at the hotel, OTA paid out.
  const advs = await all<{ booking_id: string | null; reservation_id: string | null; payment_id: string; a: number; at: number; status: string; r_out: string | null; r_stay: string | null }>(db,
    `SELECT d.booking_id, d.reservation_id, p.id AS payment_id, p.amount_paise AS a, p.at, d.status, r.check_out AS r_out, r.stay_id AS r_stay
     FROM desk_advances d JOIN payments p ON p.settlement_id = d.settlement_id LEFT JOIN reservations r ON r.id = d.reservation_id
     WHERE d.business_id = ? AND p.at < ? AND NOT EXISTS (SELECT 1 FROM receipt_cancels rc WHERE rc.settlement_id = d.settlement_id AND rc.at < ?)`, bid, CUT, CUT);
  const paidThen = new Map((await all<{ booking_id: string; p: number }>(db,
    `SELECT l.booking_id, (SELECT l2.paid_paise FROM booking_paid_log l2 WHERE l2.booking_id = l.booking_id AND l2.received_at < ? ORDER BY l2.received_at DESC, l2.mail_id DESC LIMIT 1) AS p
     FROM booking_paid_log l GROUP BY l.booking_id`, CUT)).map((r) => [r.booking_id, r.p ?? 0]));
  const hasLog = (id: string) => paidThen.has(id);
  const seen = new Set<string>();
  const future = bks.filter((b) => b.created_at < CUT && (b.check_out ?? '') > asOf).sort((a, b) => (a.check_in ?? '').localeCompare(b.check_in ?? '') || a.ext_ref.localeCompare(b.ext_ref));
  for (const b of future) {
    if (seen.has(b.id) || inHouseBookings.has(b.id)) continue;
    const twin = twinOf(b);
    if (b.source === 'mmt' && twin && twin.source === 'djubo') continue;   // its Djubo copy carries it
    seen.add(b.id); if (twin) seen.add(twin.id);
    if (Math.min(joined.get(b.id) ?? CUT, twin ? joined.get(twin.id) ?? CUT : CUT) < CUT) continue;   // on a bill that night
    if (b.status === 'cancelled' && b.updated_at < CUT) continue;
    const ota = otaFor(b);
    const isOta = b.source === 'mmt' || !!ota.ota;
    const paidB = hasLog(b.id) ? paidThen.get(b.id)! : b.paid_paise ?? 0;
    const otaPaid = twin ? (hasLog(twin.id) ? paidThen.get(twin.id)! : twin.paid_paise ?? 0) : 0;
    // Money reception took (marked in Djubo by reception) is not the booking team's: it needs a POS receipt, an advance here.
    const desk = b.desk_paid_at && b.desk_paid_at < CUT ? b.desk_paid_paise ?? 0 : 0;
    const team = isOta ? 0 : Math.max(0, paidB - otaPaid - desk);
    const hotel = advs.filter((a) => a.booking_id && (a.booking_id === b.id || a.booking_id === twin?.id));
    const p = ota.otaBookingId && !used.has(ota.otaBookingId) ? paid.get(ota.otaBookingId) : undefined;
    if (!team && !hotel.length && !p) continue;
    const notes = [b.status === 'cancelled' ? 'cancelled after 30 Nov' : null, b.check_in && b.check_in <= asOf ? 'due by 30 Nov, not checked in that night' : null,
      b.stay_id && (joined.get(b.id) ?? Infinity) >= CUT && (await one(db, 'SELECT 1 FROM stays WHERE id = ? AND created_at < ?', b.stay_id, CUT)) ? 'later joined a stay already open on 30 Nov' : null]
      .filter(Boolean).join('; ') || null;
    const base = { bookingNo: b.ext_ref, stayId: b.stay_id, room: b.room_labels, ...ota, status: 'future' as const };
    if (team) out.push({ ...base, kind: 'booking_team', amountPaise: team, paymentId: null, paidOn: paidOnOf([b.id]), note: notes });
    for (const a of hotel) out.push({ ...base, kind: 'advance', amountPaise: a.a, paymentId: a.payment_id, paidOn: istDay(a.at), note: notes });
    if (p && ota.otaBookingId) {
      used.add(ota.otaBookingId);
      out.push({ ...base, kind: 'ota_due', amountPaise: -(p.grossPaise ?? (b.source === 'mmt' ? b.paid_paise : twin?.paid_paise) ?? 0), paymentId: null, paidOn: p.payoutDay,
        note: [notes, `payout ${p.utr}`].filter(Boolean).join('; ') });
    }
  }
  // Advances on reservations made at the desk (no booking), held that night for a stay after it.
  for (const a of advs) {
    if (a.booking_id || !a.reservation_id || !['held', 'applied', 'kept'].includes(a.status) || (a.r_out ?? '') <= asOf) continue;
    if (a.r_stay && (await one(db, 'SELECT 1 FROM stays WHERE id = ? AND created_at < ?', a.r_stay, CUT))) continue;
    out.push({ bookingNo: null, stayId: a.r_stay, room: null, ota: null, otaBookingId: null, status: 'future', kind: 'advance', amountPaise: a.a, paymentId: a.payment_id,
      paidOn: istDay(a.at), note: `reservation ${a.reservation_id}` });
  }

  // 3. Stays invoiced by then with OTA money on them that no payout mail by then paid: the OTA owes.
  const inv = await all<{ invoice_no: string; stay_id: string; room: string; booking_id: string | null; a: number; note: string }>(db,
    `SELECT i.invoice_no, i.stay_id, i.room, e.booking_id, sum(-e.amount_paise) AS a, e.note FROM room_invoices i
     JOIN stays x ON x.id = i.stay_id OR x.group_stay_id = i.stay_id JOIN debtor_accounts d ON d.stay_id = x.id
     JOIN debtor_entries e ON e.account_id = d.id AND e.kind = 'prepaid' AND e.note LIKE 'Paid to %'
     WHERE i.business_id = ? AND i.shift_day <= ? GROUP BY i.invoice_no, e.booking_id, e.note HAVING a <> 0 ORDER BY i.seq`, bid, asOf);
  for (const r of inv) {
    const b = r.booking_id ? byId.get(r.booking_id) ?? null : null;
    let o: { ota: string | null; otaBookingId: string | null } = b ? otaFor(b) : { ota: otaOf(r.note.slice(8), null), otaBookingId: null };
    // The OTA copy is sometimes linked to the stay's other Djubo booking (an extension): take an OTA id from the stay.
    if (!o.otaBookingId) {
      const stayIds = new Set([r.stay_id, ...(await all<{ id: string }>(db, 'SELECT id FROM stays WHERE group_stay_id = ?', r.stay_id)).map((x) => x.id)]);
      const other = bks.filter((x) => x.stay_id && stayIds.has(x.stay_id)).map((x) => otaFor(x)).find((x) => x.otaBookingId && !used.has(x.otaBookingId) && (!o.ota || x.ota === o.ota));
      if (other) o = other;
    }
    if (o.otaBookingId && (paid.has(o.otaBookingId) || used.has(o.otaBookingId))) continue;
    if (o.otaBookingId) used.add(o.otaBookingId);
    out.push({ bookingNo: b?.ext_ref ?? null, stayId: r.stay_id, room: r.room, ...o, status: 'invoiced', kind: 'ota_due', amountPaise: r.a, paymentId: null, paidOn: null,
      note: `invoice ${r.invoice_no}; no payout mail by ${asOf}` });
  }
  await withDates(db, bid, out, byId);
  return out;
}

/** Each line's stay dates now: a stay's (a group from its first check-in to its last check-out), else its booking's (the Djubo
 *  copy first), else the desk reservation's. checkedOutOn: the day (IST) the stay checked out, null while in house or not arrived. */
async function withDates(db: DB, bid: string, out: OpeningLine[], byId: Map<string, { ext_ref: string; source: string; check_in: string | null; check_out: string | null }>) {
  const stays = new Map<string, { in: string | null; out: string | null; outOn: string | null }>();
  const stayOf = async (id: string) => {
    if (stays.has(id)) return stays.get(id)!;
    const rows = await all<{ check_in: string; check_out_plan: string | null; checked_out_at: number | null }>(db,
      'SELECT check_in, check_out_plan, checked_out_at FROM stays WHERE business_id = ? AND (id = ?2 OR group_stay_id = ?2)', bid, id);
    const ins = rows.map((r) => r.check_in).filter(Boolean).sort();
    const outs = rows.map((r) => (r.checked_out_at ? istDay(r.checked_out_at) : r.check_out_plan)).filter((x): x is string => !!x).sort();
    const done = rows.length > 0 && rows.every((r) => r.checked_out_at);
    const v = { in: ins[0] ?? null, out: outs.at(-1) ?? null, outOn: done ? istDay(Math.max(...rows.map((r) => r.checked_out_at!))) : null };
    stays.set(id, v);
    return v;
  };
  const byRef = new Map<string, { check_in: string | null; check_out: string | null }>();
  for (const b of [...byId.values()].sort((a, b) => (a.source === 'djubo' ? 1 : 0) - (b.source === 'djubo' ? 1 : 0))) byRef.set(b.ext_ref, b);   // Djubo wins
  for (const l of out) {
    const st = l.stayId ? await stayOf(l.stayId) : null;
    const b = l.bookingNo ? byRef.get(l.bookingNo) ?? null : null;
    const resId = !st?.in && !b && l.note?.startsWith('reservation ') ? l.note.slice(12) : null;
    const res = resId ? await one<{ check_in: string; check_out: string }>(db, 'SELECT check_in, check_out FROM reservations WHERE id = ? AND business_id = ?', resId, bid) : null;
    l.checkIn = st?.in ?? b?.check_in ?? res?.check_in ?? null;
    l.checkOut = st?.out ?? b?.check_out ?? res?.check_out ?? null;
    l.checkedOutOn = st?.outOn ?? null;
  }
}

export function openingTotals(lines: OpeningLine[]) {
  const t: Record<string, { count: number; paise: number; plus: number; minus: number }> = {};
  for (const l of lines) {
    const k = (t[l.kind] ??= { count: 0, paise: 0, plus: 0, minus: 0 });
    k.count++; k.paise += l.amountPaise; if (l.amountPaise > 0) k.plus += l.amountPaise; else k.minus += l.amountPaise;
  }
  return t;
}

/** Queues the opening for Bookr. One still waiting is replaced; once one has gone, a corrected one goes as a new message. */
export async function queueOpening(db: DB, bid: string, asOf = OPENING_AS_OF) {
  const lines = await openingLines(db, bid, asOf);
  const body = JSON.stringify({ v: OPENING_V, asOf, madeAt: now(), lines });
  const waiting = await one<{ id: string }>(db, "SELECT id FROM outbox WHERE business_id = ? AND kind = 'room_opening' AND sent_at IS NULL ORDER BY created_at DESC LIMIT 1", bid);
  if (waiting) await stmt(db, 'UPDATE outbox SET body = ? WHERE id = ? AND sent_at IS NULL', body, waiting.id).run();
  else await stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'room_opening', ?, ?)", newId(), bid, body, now()).run();
  return { lines, totals: openingTotals(lines), replaced: !!waiting };
}

/** On the timer: queues the opening once for a business that takes room bookings, had stays by then and has none queued. */
export async function openingAll(db: DB) {
  const bs = await all<{ id: string }>(db, `SELECT b.id FROM businesses b WHERE b.status = 'active' AND b.bookings_auto_from IS NOT NULL
    AND EXISTS (SELECT 1 FROM stays s WHERE s.business_id = b.id AND s.check_in <= ?)
    AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.business_id = b.id AND o.kind = 'room_opening')`, OPENING_AS_OF);
  for (const b of bs) await queueOpening(db, b.id).catch((e) => console.error('room opening', b.id, e));
  // An opening sent in an older shape (v1 had no stay dates): sent once more whole, in the new one.
  const old = await all<{ id: string }>(db, `SELECT DISTINCT o.business_id AS id FROM outbox o JOIN businesses b ON b.id = o.business_id
    WHERE o.kind = 'room_opening' AND b.status = 'active' AND b.bookings_auto_from IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM outbox n WHERE n.business_id = o.business_id AND n.kind = 'room_opening' AND coalesce(json_extract(n.body, '$.v'), 1) >= ?)`, OPENING_V);
  for (const b of old) await queueOpening(db, b.id).catch((e) => console.error('room opening', b.id, e));
  // A waiting opening made before the newest payout up to the opening day (its rebuild was cut short): rebuild it.
  const stale = await all<{ id: string }>(db, `SELECT o.business_id AS id FROM outbox o WHERE o.kind = 'room_opening' AND o.sent_at IS NULL
    AND json_extract(o.body, '$.madeAt') < (SELECT MAX(p.created_at) FROM outbox p WHERE p.business_id = o.business_id AND p.kind = 'ota_payout'
      AND json_extract(p.body, '$.payoutDay') <= ?)`, OPENING_AS_OF);
  for (const b of stale) await queueOpening(db, b.id).catch((e) => console.error('room opening', b.id, e));
}

/** A payout by the as-of day changes the opening's ota_due: the one still waiting is rebuilt (one already sent is not). */
export async function openingAfterPayout(db: DB, bid: string, payoutDay: string) {
  if (payoutDay > OPENING_AS_OF) return;
  if (await one(db, "SELECT 1 FROM outbox WHERE business_id = ? AND kind = 'room_opening' AND sent_at IS NULL", bid)) await queueOpening(db, bid);
}
