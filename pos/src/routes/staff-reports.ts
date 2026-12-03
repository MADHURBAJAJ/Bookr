// Reports in the Staff app (mock approved by the owner, 30 Nov–1 Dec 2026). The owner's day on a phone, read only: Rooms
// tonight, Room bookings, Restaurant sales, Money today, Arrivals and check-outs, and the Daily check. Only a person ticked
// for Reports in Settings › Staff and PINs › People on phones sees them; every request checks the tick on the server, and the
// business is always the signed-in person's own. Each report uses the same code as its PC report, so the two always agree.
import { Hono, type Context } from 'hono';
import { all, now, one, type DB } from '../../../src/db';
import { fail } from '../../../src/http';
import { ADVANCES_FROM } from '../booking-advances';
import { djuboPays } from '../djubo-desk';
import { bookingTeam } from '../rooms';
import { clock, loadBusiness, type Business } from '../util';
import { addDays, chartData, isRentMoney, occupancy, roomNight, stayMoney } from './frontdesk';
import { dailyCheckData, insightsData, salesData } from './reports';
import { currentServer } from './serve';
import { noRentOf, reconOf, shiftSummary, waitingOf } from './shifts';
import { cancelledReceipts } from './receipt-cancels';
import type { AppEnv } from '../types';

export const staffReportRoutes = new Hono<AppEnv>();
const IST = 19_800_000;
const DAY = 86_400_000;
/** How far back the phone looks (a day picked before this is refused). */
const BACK_DAYS = 92;

/** When a shift day starts (India time, at the business's shift hour). */
export const shiftStart = (day: string, hour: number) => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), hour) - IST;

/** The person (ticked for Reports), their business and the day asked for (?day=, today by default; never ahead of today). */
async function ctx(c: Context<AppEnv>) {
  const s = await currentServer(c, 'reports');
  const db = c.env.DB;
  const b = await loadBusiness(db, s.businessId);
  const today = clock(b, now()).shiftDay;
  const asked = c.req.query('day') ?? '';
  const day = asked || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) fail(400, 'Pick a day.');
  if (day > today) fail(400, 'Pick today or an earlier day.');
  if (day < addDays(today, -BACK_DAYS)) fail(400, `Pick a day in the last ${BACK_DAYS} days.`);
  return { db, b, bid: s.businessId, day, today, start: shiftStart(day, b.shift_start_hour) };
}
const flat = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

// ---------- 1. Rooms tonight: the night panel of Reports › Rooms, its top only, with each kind of money split into taken on
// the day and before it (booking team and desk), rooms and dorm beds apart with their ADRs.
staffReportRoutes.get('/serve/reports/rooms', async (c) => {
  const { db, b, day, today, start } = await ctx(c);
  const n = await roomNight(db, b, day);
  const end = start + DAY;
  const on = (at: number | null) => at !== null && at >= start && at < end;
  const bookings = n.bookings.map((bk) => {
    const by = (k: string, f: (at: number | null) => boolean = () => true) => bk.covered.filter((x) => x.kind === k && f(x.at)).reduce((t, x) => t + x.paise, 0);
    const slept = bk.units.filter((u) => u.slept);
    return {
      units: bk.units.map((u) => u.name).join(', '), guest: bk.guest, via: bk.via, checkIn: bk.checkIn, lastNight: bk.lastNight, nightNo: bk.nightNo, nights: bk.nights,
      night: bk.unknown ? 0 : bk.nightPaise, unknown: bk.unknown, allBeds: bk.units.every((u) => u.bed),
      roomsSlept: slept.filter((u) => !u.bed).length, bedsSlept: slept.filter((u) => u.bed).length, leftEarly: bk.leftEarly,
      ota: by('ota'), advToday: by('adv', on), advEarlier: by('adv', (at) => !on(at)), deskToday: by('desk', on), deskEarlier: by('desk', (at) => !on(at)),
      moved: by('moved'), due: bk.leftPaise,
      // Tonight, counted by booking (1 Dec 2026): not checked in yet, or an extension not joined yet (and where they are now).
      pending: bk.pending, extRef: bk.extRef, nowIn: bk.nowIn, wasDue: bk.wasDue,
    };
  });
  const avail = { rooms: n.layout.filter((x) => x.kind === 'rooms').reduce((t, x) => t + x.units.length, 0), beds: n.layout.filter((x) => x.kind !== 'rooms').reduce((t, x) => t + x.units.length, 0) };
  return c.json({ day, today, avail, bookings });
});

// ---------- 2. Room bookings: bookings made on the day for any stay date (by the booking's own booked time), by source,
// with room and dorm ADR; cancelled on the day; and the next 7 nights booked so far (from the room chart).
type BookingRow = { id: string; source: string; channel: string | null; entered_by: string | null; status: string; guest_name: string | null; check_in: string | null;
  check_out: string | null; rooms: number | null; amount_paise: number | null; paid_paise: number | null; booked_at: string | null; changed_at: string | null; room_labels: string | null;
  room_type: string | null; stay_id: string | null };
/** One row per booking: Djubo's, and MakeMyTrip mails not matched to a live Djubo booking (as the room chart does). */
const bookingRows = (db: DB, bid: string, where: string, ...params: unknown[]) => all<BookingRow>(db, `SELECT k.id, k.source, k.channel, k.entered_by, k.status, k.guest_name,
    k.check_in, k.check_out, k.rooms, k.amount_paise, k.paid_paise, k.booked_at, k.changed_at, k.room_labels, k.room_type, k.stay_id FROM bookings k
  WHERE k.business_id = ? AND NOT (k.source = 'mmt' AND k.match_id IS NOT NULL AND EXISTS (SELECT 1 FROM bookings m WHERE m.id = k.match_id AND m.status <> 'cancelled')) AND ${where}`,
  bid, ...params);
/** Who brought a booking: the OTA by its channel, else the booking team (Settings › booking team) or reception. */
function sourceOf(r: BookingRow, team: string[]): 'mmt' | 'gi' | 'team' | 'desk' {
  const ch = r.channel ?? '';
  if (/goibibo/i.test(ch)) return 'gi';
  if (/make\s*my\s*trip|\bmmt\b/i.test(ch) || r.source === 'mmt') return 'mmt';
  return team.includes((r.entered_by ?? '').trim().toLowerCase()) ? 'team' : 'desk';
}
const nightsOf = (a: string | null, z: string | null) => (a && z ? Math.max(1, Math.round((Date.parse(z) - Date.parse(a)) / DAY)) : 0);

staffReportRoutes.get('/serve/reports/bookings', async (c) => {
  const { db, b, bid, day, today } = await ctx(c);
  const team = await bookingTeam(db, bid);
  const ch = await chartData(db, b, addDays(day, 1), 7);
  const kindOf = new Map<string, string>();
  for (const s of ch.sections) for (const r of s.rooms) kindOf.set(flat(r), s.kind);
  const isDorm = (r: BookingRow) => (r.room_labels ?? '').split(',').map((x) => flat(x)).filter(Boolean).some((x) => kindOf.get(x) === 'dorms');
  const view = (r: BookingRow) => {
    const units = Math.max(1, r.rooms ?? 1, (r.room_labels ?? '').split(',').filter((x) => x.trim()).length);
    const amt = r.amount_paise ?? 0;
    return { guest: r.guest_name ?? 'Guest', src: sourceOf(r, team), by: r.entered_by ?? '', checkIn: r.check_in, checkOut: r.check_out,
      nights: nightsOf(r.check_in, r.check_out) * units, rooms: r.room_labels ?? r.room_type ?? '', amount: amt, paid: Math.min(r.paid_paise ?? 0, amt),
      status: r.status, bookedAt: r.booked_at, dorm: isDorm(r) };
  };
  const [booked, cancelled] = await Promise.all([
    bookingRows(db, bid, "substr(k.booked_at, 1, 10) = ? AND k.status <> 'cancelled' ORDER BY k.booked_at", day),
    bookingRows(db, bid, "k.status = 'cancelled' AND substr(k.changed_at, 1, 10) = ? ORDER BY k.changed_at", day),
  ]);
  const avail = { rooms: ch.sections.filter((s) => s.kind === 'rooms').reduce((t, s) => t + s.rooms.length, 0), beds: ch.sections.filter((s) => s.kind !== 'rooms').reduce((t, s) => t + s.rooms.length, 0) };
  return c.json({ day, today, avail, booked: booked.map(view), cancelled: cancelled.map(view), ahead: ahead(ch, addDays(day, 1), 7) });
});

/** Rooms and beds booked on each night, from the room chart (guests staying on and bookings arriving), and bookings not yet placed. */
function ahead(ch: Awaited<ReturnType<typeof chartData>>, from: string, days: number) {
  const kindOf = new Map<string, string>();
  for (const s of ch.sections) for (const r of s.rooms) kindOf.set(r, s.kind);
  const out: { day: string; rooms: number; beds: number; unplaced: number }[] = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i);
    const used = new Set<string>();
    for (const x of ch.bars) if (x.kind !== 'ooo' && x.from <= d && x.to > d) used.add(x.room);
    const u = [...used];
    out.push({ day: d, rooms: u.filter((r) => kindOf.get(r) === 'rooms').length, beds: u.filter((r) => kindOf.get(r) === 'dorms').length,
      unplaced: ch.unassigned.filter((x) => x.from <= d && x.to > d).length });
  }
  return out;
}

// ---------- 3. Restaurant sales: Reports › Sales for the day (net after credit notes, owner 1 Dec 2026) against the day
// before, what sold by section, payment modes, tables open now and every item sold.
/**
 * The phone's sections (owner, 1 Dec 2026), from the menu: Beverages and Cigarettes by their category, hookah by its name;
 * event menus count as bar; food sold at the bar (Chaat & Dosa) as kitchen; Pool Table, Corkage and hotel items as other;
 * everything else by its station.
 */
export function sectionOf(i: { name: string; category: string; station: string }): 'bar' | 'bev' | 'smoke' | 'kitchen' | 'other' {
  const cat = i.category ?? '';
  if (/^event/i.test(cat)) return 'bar';
  if (/pool table|corkage/i.test(i.name) || /room\s*&\s*hotel/i.test(cat)) return 'other';
  if (/hookah/i.test(i.name) || /cigarette/i.test(cat)) return 'smoke';
  if (/beverage/i.test(cat)) return 'bev';
  if (/chaat|dosa/i.test(cat)) return 'kitchen';
  return i.station === 'bar' ? 'bar' : 'kitchen';
}

staffReportRoutes.get('/serve/reports/restaurant', async (c) => {
  const { db, b, bid, day, today, start } = await ctx(c);
  const [s, y, ins, bills, open] = await Promise.all([
    salesData(db, bid, day, day), salesData(db, bid, addDays(day, -1), addDays(day, -1)), insightsData(db, b, bid, day, day),
    all<{ billNo: string; place: string; netPaise: number; totalPaise: number; pays: string | null; toName: string | null }>(db, `SELECT b.bill_no AS billNo, o.place,
        b.taxable_paise + b.nongst_paise AS netPaise, b.total_paise AS totalPaise,
        (SELECT group_concat(p.id || ':' || p.mode || ':' || p.amount_paise) FROM payments p WHERE p.settlement_id = b.settlement_id) AS pays,
        -- Who a bill was put on (room guest or credit account), for the Credit and Room bill lists (owner, 1 Dec 2026).
        (SELECT group_concat(DISTINCT CASE WHEN p.mode = 'room' AND st.room IS NOT NULL THEN st.room || ' · ' || coalesce(st.guest_name, d.name) ELSE d.name END)
          FROM payments p JOIN debtor_entries e ON e.payment_id = p.id AND e.kind = 'charge' JOIN debtor_accounts d ON d.id = e.account_id
          LEFT JOIN stays st ON st.id = d.stay_id WHERE p.settlement_id = b.settlement_id AND p.mode IN ('room', 'credit')) AS toName
      FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ? AND b.shift_day = ? AND b.status <> 'void'
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.settlement_id = b.settlement_id AND p.mode = 'comp') ORDER BY b.bill_no`, bid, day),
    // Tables open now with food or drink sent (as the Daily check counts them).
    all<{ place: string; guest: string | null; sentPaise: number; openedAt: number }>(db, `SELECT o.place, o.guest_name AS guest, o.opened_at AS openedAt,
        (SELECT coalesce(sum(l.sent_qty * l.price_paise), 0) FROM order_lines l WHERE l.order_id = o.id) AS sentPaise
      FROM orders o WHERE o.business_id = ? AND o.status IN ('open', 'tab', 'billed') ORDER BY o.opened_at`, bid),
  ]);
  const items = (ins.items as { name: string; category: string; station: string; qty: number; amountPaise: number }[])
    .map((i) => ({ name: i.name, section: sectionOf(i), qty: i.qty, amountPaise: i.amountPaise }));
  // Bills put on a room or on credit (owner, 1 Dec 2026): what of each was paid that day goes in with how it was paid
  // (cash, UPI, card); what money taken before that day paid is "advance"; only what is still unpaid stays room or credit.
  const split = await paidOnTheDay(db, bid, day, start);
  const byMode = new Map<string, { mode: string; n: number; paise: number }>();
  const addMode = (mode: string, paise: number, n: number) => { if (paise <= 0) return; const x = byMode.get(mode) ?? { mode, n: 0, paise: 0 }; x.paise += paise; x.n += n; byMode.set(mode, x); };
  const billsOut = bills.map((bl) => {
    const parts: string[] = [];
    for (const raw of (bl.pays ?? '').split(',').filter(Boolean)) {
      const [id, mode, amt] = raw.split(':');
      for (const [m, paise] of split.get(id) ?? [[mode, Number(amt)] as [string, number]]) { parts.push(`${m}:${paise}`); }
    }
    return { ...bl, pays: parts.join(',') };
  });
  for (const m of s.byMode as { mode: string; n: number; paise: number }[]) {
    if (m.mode === 'room' || m.mode === 'credit') continue;
    addMode(m.mode, m.paise, m.n);
  }
  for (const pieces of split.values()) for (const [m, paise] of pieces) addMode(m, paise, 1);
  return c.json({ day, today, paid: s.paid, yesterday: { day: addDays(day, -1), netPaise: y.paid.netAfterCreditNotesPaise, bills: y.paid.bills },
    nc: s.nc, voids: s.voids, creditNotes: s.creditNoteList, byMode: [...byMode.values()].sort((a, z) => z.paise - a.paise), items, bills: billsOut,
    open: open.filter((o) => o.sentPaise > 0) });
});

/**
 * Which money paid each charge on a room or credit account (owner, 1 Dec 2026): the account's money, in the night panel's
 * order (stayMoney), pays the room rent first, then each charge in the order it was made. Keyed by the charge's payment.
 */
export async function chargeCover(db: DB, accountId: string) {
  const [money, entries] = await Promise.all([stayMoney(db, accountId),
    all<{ kind: string; amount_paise: number; note: string | null; payment_id: string | null }>(db,
      "SELECT kind, amount_paise, note, payment_id FROM debtor_entries WHERE account_id = ? AND kind IN ('room_rent', 'charge') ORDER BY at, rowid", accountId)]);
  const pieces = money.filter((m) => m.kind !== 'moved').map((m) => ({ ...m }));
  let i = 0;
  const take = (amount: number) => {
    const got: { kind: string; mode: string | null; at: number | null; paise: number }[] = [];
    let left = amount;
    while (left > 0 && i < pieces.length) {
      const p = pieces[i]; const k = Math.min(p.paise, left);
      if (k > 0) { got.push({ kind: p.kind, mode: p.mode ?? null, at: p.at, paise: k }); p.paise -= k; left -= k; }
      if (p.paise <= 0) i++;
    }
    return got;
  };
  take(Math.max(0, entries.filter((e) => e.kind === 'room_rent' && !isRentMoney(e)).reduce((t, e) => t + e.amount_paise, 0)));
  const out = new Map<string, ReturnType<typeof take>>();
  for (const e of entries) if (e.kind === 'charge' && e.amount_paise > 0) {
    const got = take(e.amount_paise);
    if (e.payment_id) out.set(e.payment_id, [...(out.get(e.payment_id) ?? []), ...got]);
  }
  return out;
}

/**
 * The day's room and credit payments on bills, each split by what paid it: desk cash, UPI or card taken that day as that
 * mode; money taken before the day (advances, OTA, the booking team, earlier receipts) as 'advance'; the rest stays room
 * or credit. Keyed by payment id: [mode, paise][].
 */
export async function paidOnTheDay(db: DB, bid: string, day: string, start: number) {
  const rows = await all<{ id: string; mode: string; amount_paise: number; account_id: string | null }>(db, `SELECT p.id, p.mode, p.amount_paise,
      (SELECT e.account_id FROM debtor_entries e WHERE e.payment_id = p.id AND e.kind = 'charge' LIMIT 1) AS account_id
    FROM payments p JOIN settlements st ON st.id = p.settlement_id WHERE p.business_id = ? AND p.shift_day = ? AND st.kind = 'bills' AND p.mode IN ('room', 'credit')`, bid, day);
  const covers = new Map<string, Awaited<ReturnType<typeof chargeCover>>>();
  const out = new Map<string, [string, number][]>();
  for (const r of rows) {
    if (r.account_id && !covers.has(r.account_id)) covers.set(r.account_id, await chargeCover(db, r.account_id));
    const pieces = r.account_id ? covers.get(r.account_id)!.get(r.id) ?? [] : [];
    const by = new Map<string, number>();
    let left = r.amount_paise;
    for (const x of pieces) {
      const k = Math.min(x.paise, left); if (k <= 0) break; left -= k;
      const m = x.kind === 'desk' && x.at !== null && x.at >= start && x.at < start + DAY && ['cash', 'upi', 'card'].includes(x.mode ?? '') ? x.mode!
        : x.kind !== 'desk' || x.at === null || x.at < start ? 'advance' : r.mode;   // desk money after the day: unpaid on that day
      by.set(m, (by.get(m) ?? 0) + k);
    }
    if (left > 0) by.set(r.mode, (by.get(r.mode) ?? 0) + left);
    out.set(r.id, [...by]);
  }
  return out;
}

// ---------- 4. Money today: Day close's own money (restaurant bills and reception receipts by mode, UPI by account, the
// cash drawer, refunds), plus the booking team's money taken on the day, which reaches the company outside the drawer.
/**
 * Money the booking team took on a day: before 1 Dec, each rise in a Djubo booking's paid amount they entered (by its mail);
 * from 1 Dec, each advance they entered (booking advances, cancelled ones left out). The same dates as the night panel.
 */
export async function teamMoneyOfDay(db: DB, bid: string, start: number) {
  const end = start + DAY;
  const team = await bookingTeam(db, bid);
  const out: { guest: string | null; checkIn: string | null; rooms: string | null; paise: number; at: number }[] = [];
  if (team.length && start < ADVANCES_FROM) {
    const log = await all<{ booking_id: string; paid_paise: number; entered_by: string | null; received_at: number; guest_name: string | null; check_in: string | null; room_labels: string | null }>(db,
      `SELECT l.booking_id, l.paid_paise, l.entered_by, l.received_at, k.guest_name, k.check_in, k.room_labels FROM booking_paid_log l JOIN bookings k ON k.id = l.booking_id
       WHERE l.business_id = ? AND k.source = 'djubo' AND l.booking_id IN (SELECT booking_id FROM booking_paid_log WHERE business_id = ? AND received_at >= ? AND received_at < ?)
       ORDER BY l.booking_id, l.received_at, l.mail_id`, bid, bid, start, end);
    let prev = 0; let last = '';
    for (const r of log) {
      if (r.booking_id !== last) { prev = 0; last = r.booking_id; }
      const d = r.paid_paise - prev; prev = r.paid_paise;
      if (d > 0 && r.received_at >= start && r.received_at < end && r.received_at < ADVANCES_FROM && team.includes((r.entered_by ?? '').trim().toLowerCase()))
        out.push({ guest: r.guest_name, checkIn: r.check_in, rooms: r.room_labels, paise: d, at: r.received_at });
    }
  }
  if (end > ADVANCES_FROM) {
    for (const r of await all<{ amount_paise: number; entered_at: number; guest_name: string | null; check_in: string | null; room_labels: string | null }>(db,
      `SELECT a.amount_paise, a.entered_at, k.guest_name, k.check_in, k.room_labels FROM booking_advances a JOIN bookings k ON k.id = a.booking_id
       WHERE a.business_id = ? AND a.cancelled = 0 AND a.amount_paise > 0 AND a.entered_at >= ? AND a.entered_at < ? ORDER BY a.entered_at`, bid, Math.max(start, ADVANCES_FROM), end))
      out.push({ guest: r.guest_name, checkIn: r.check_in, rooms: r.room_labels, paise: r.amount_paise, at: r.entered_at });
  }
  return out;
}

staffReportRoutes.get('/serve/reports/money', async (c) => {
  const { db, b, bid, day, today, start } = await ctx(c);
  const [s, team, fl, closed] = await Promise.all([
    shiftSummary(db, bid, day, b.tab_age_days, b.shift_start_hour), teamMoneyOfDay(db, bid, start),
    one<{ f: number }>(db, 'SELECT float_paise AS f FROM businesses WHERE id = ?', bid),
    one<{ countedPaise: number | null; openingFloatPaise: number | null; counted: number }>(db,
      'SELECT counted_paise AS countedPaise, opening_float_paise AS openingFloatPaise, counted FROM shift_closes WHERE business_id = ? AND shift_day = ?', bid, day),
  ]);
  const payments = s.payments.filter((p) => !p.cancelled).map((p) => ({ mode: p.mode, amountPaise: p.amountPaise, kind: p.kind === 'bills' ? 'bill' : 'receipt',
    ref: p.kind === 'bills' ? p.bills ?? '' : p.receiptNo ?? '', who: p.place ?? p.account ?? p.advGuest ?? '', at: p.at }));
  return c.json({ day, today, payments, team, byAccount: s.byAccount, cashInPaise: s.cashInPaise, cashOutPaise: s.cashOutPaise, drawerOuts: s.drawerOuts,
    creditNotes: s.creditNotes, floatPaise: closed?.openingFloatPaise ?? fl?.f ?? 0, closed: closed ? { counted: !!closed.counted, countedPaise: closed.countedPaise } : null });
});

// ---------- 5. Arrivals and check-outs: arrivals on the day and the next (one line per booking), check-outs (rooms; group
// beds go with their first room), and occupancy: the night slept in, then the next 30 nights booked so far.
staffReportRoutes.get('/serve/reports/arrivals', async (c) => {
  const { db, b, bid, day, today, start } = await ctx(c);
  const tom = addDays(day, 1);
  const team = await bookingTeam(db, bid);
  const PLAN = 'coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id))';
  const BAL = '(SELECT coalesce(sum(e.amount_paise), 0) FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id WHERE d.stay_id = s.id)';
  const cols = `s.room, s.guest_name AS guest, s.check_in AS checkIn, ${PLAN} AS plan, s.checked_out_at AS outAt, ${BAL} AS balancePaise`;
  type StayRow = { room: string; guest: string | null; checkIn: string; plan: string | null; outAt: number | null; balancePaise: number };
  const [arr, out, due, tomOut, occ, ch] = await Promise.all([
    bookingRows(db, bid, "k.check_in IN (?, ?) AND k.status <> 'cancelled' ORDER BY k.check_in, k.room_labels", day, tom),
    all<StayRow>(db, `SELECT ${cols} FROM stays s WHERE s.business_id = ? AND s.group_stay_id IS NULL AND s.checked_out_at >= ? AND s.checked_out_at < ? ORDER BY s.checked_out_at`, bid, start, start + DAY),
    all<StayRow>(db, `SELECT ${cols} FROM stays s WHERE s.business_id = ? AND s.group_stay_id IS NULL AND s.checked_out_at IS NULL AND ${PLAN} <= ? ORDER BY plan, s.room`, bid, day),
    all<StayRow>(db, `SELECT ${cols} FROM stays s WHERE s.business_id = ? AND s.group_stay_id IS NULL AND s.checked_out_at IS NULL AND ${PLAN} = ? ORDER BY s.room`, bid, tom),
    occupancy(db, b, day, day), chartData(db, b, tom, 30),
  ]);
  const arrivals = arr.map((r) => ({ day: r.check_in, rooms: r.room_labels ?? '', guest: r.guest_name ?? 'Guest', src: sourceOf(r, team), checkOut: r.check_out,
    in: r.status === 'checked_in' || !!r.stay_id, balancePaise: Math.max(0, (r.amount_paise ?? 0) - Math.min(r.paid_paise ?? 0, r.amount_paise ?? 0)) }));
  const avail = { rooms: ch.sections.filter((s) => s.kind === 'rooms').reduce((t, s) => t + s.rooms.length, 0), beds: ch.sections.filter((s) => s.kind !== 'rooms').reduce((t, s) => t + s.rooms.length, 0) };
  return c.json({ day, today, tomorrow: tom, arrivals, checkedOut: out, due, tomorrowOut: tomOut, avail,
    tonight: { rooms: occ.rooms.sold, beds: occ.beds.sold }, ahead: ahead(ch, tom, 30) });
});

// ---------- 6. Daily check: the PC's Daily check, with the lists the phone opens: KOTs cancelled (one line for the same
// item cancelled one at a time), credit notes, voids and NC, the bar count by stock category, and reception's payments in
// Djubo with their POS receipts. Reprints are left out (owner, 1 Dec 2026): reconciliation already covers them.
staffReportRoutes.get('/serve/reports/daily', async (c) => {
  const { db, b, bid, day, today } = await ctx(c);
  const [d, kots, cns, voids, comps, bar, dj] = await Promise.all([
    dailyCheckData(db, b, bid, day),
    all<{ ref: string; amountPaise: number; reason: string | null; by: string | null; at: number }>(db, `SELECT e.ref, e.amount_paise AS amountPaise, e.reason, s.name AS "by", e.at
      FROM pos_events e LEFT JOIN staff s ON s.id = e.by_staff WHERE e.business_id = ? AND e.shift_day = ? AND e.kind = 'kot_cancel' ORDER BY e.at`, bid, day),
    all<{ cnNo: string; billNo: string; totalPaise: number; reason: string; refundMode: string; by: string | null; at: number }>(db, `SELECT n.cn_no AS cnNo, b.bill_no AS billNo,
        n.total_paise AS totalPaise, n.reason, n.refund_mode AS refundMode, s.name AS "by", n.at FROM credit_notes n JOIN bills b ON b.id = n.bill_id
      LEFT JOIN staff s ON s.id = n.by_staff WHERE n.business_id = ? AND n.shift_day = ? ORDER BY n.seq`, bid, day),
    all<{ billNo: string; totalPaise: number; reason: string | null; place: string }>(db, `SELECT b.bill_no AS billNo, b.total_paise AS totalPaise, b.void_reason AS reason, o.place
      FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ? AND b.shift_day = ? AND b.status = 'void' ORDER BY b.bill_no`, bid, day),
    all<{ guest: string | null; reason: string | null; paise: number; by: string | null }>(db, `SELECT p.comp_guest AS guest, p.comp_reason AS reason, p.amount_paise AS paise, s.name AS "by"
      FROM payments p LEFT JOIN staff s ON s.id = p.by_staff WHERE p.business_id = ? AND p.shift_day = ? AND p.mode = 'comp' ORDER BY p.at`, bid, day),
    // The bar's counts of the day, item by item, at cost, under each item's stock category.
    all<{ name: string; category: string | null; unit: string; qty: number; costPaise: number | null; countId: string; at: number }>(db, `SELECT i.name, i.category, coalesce(i.unit_name, i.unit) AS unit, m.qty,
        CASE WHEN i.cost_per_pack_paise IS NULL OR i.pack_size IS NULL OR i.pack_size = 0 THEN NULL ELSE round(m.qty * i.cost_per_pack_paise * 1.0 / i.pack_size) END AS costPaise,
        m.ref AS countId, m.at
      FROM stock_moves m JOIN stock_items i ON i.id = m.item_id JOIN stock_stores ss ON ss.id = m.store_id
      WHERE m.business_id = ? AND m.shift_day = ? AND ss.kind = 'bar' AND m.kind = 'count' ORDER BY m.at`, bid, day),
    djuboPays(db, bid, b.shift_start_hour),
  ]);
  const { events: _e, ...rest } = d;
  return c.json({ ...rest, today, dayClose: await dayCloseOf(db, b, bid, day), kotCancels: groupKotCancels(kots), creditNoteList: cns, voidList: voids, ncList: comps, barLines: bar,
    deskPays: dj.pays.filter((x) => x.day === day).map((x) => ({ rooms: x.roomLabels, guest: x.guestName, by: x.by, amountPaise: x.amountPaise, receiptNo: x.receiptNo, mode: x.mode, at: x.at })) });
});

/**
 * The Daily check's Day close (owner, 1 Dec 2026): whether the day was closed, by whom and when, by hand or by itself; the
 * bills (printed, settled, voided, the number range, printed and not paid at the close); what was left open; what needed
 * doing before the close; other money (tips, discounts at payment, cancelled receipts). For a closed day it is what the close
 * saved at that moment; for the day still open, the day so far. The drawer count stays in Money today (owner's choice).
 */
export async function dayCloseOf(db: DB, b: Business, bid: string, day: string, t = now()) {
  const close = await one<{ closed_at: number; auto: number; totals: string | null; by: string | null }>(db, `SELECT x.closed_at, x.auto, x.totals, st.name AS "by"
    FROM shift_closes x LEFT JOIN staff st ON st.id = x.closed_by WHERE x.business_id = ? AND x.shift_day = ?`, bid, day);
  const [r, cancelled, dj] = await Promise.all([reconOf(db, bid, day, b.shift_start_hour, close?.closed_at ?? t), cancelledReceipts(db, bid, day), djuboPays(db, bid, b.shift_start_hour)]);
  type Billed = { first: string; last: string; n: number }[];
  type Open = { place: string; paise: number }[];
  type Tab = { place: string; guest: string | null; since: string; paise: number; old: boolean }[];
  let billed: Billed, open: Open, tabs: Tab, notInDjubo: { guestName: string; checkIn: string }[], deskMissing: { guestName: string | null; pendingPaise: number }[];
  let noRent: { room: string; guestName: string }[], waiting: string[], tips: { mode: string | null; n: number; paise: number }[], disc: { n: number; paise: number };
  if (close) {
    let x: Record<string, any> = {};
    try { x = JSON.parse(close.totals ?? '{}'); } catch { /* an old close with nothing saved */ }
    billed = x.billed ?? []; open = x.carried?.openOrders ?? []; tabs = x.tabs ?? []; notInDjubo = x.notInDjubo ?? []; deskMissing = x.deskMissing ?? [];
    noRent = noRentOf(close.totals); waiting = waitingOf(close.totals); tips = x.tips ?? []; disc = x.discountsAtPayment ?? { n: 0, paise: 0 };
  } else {
    const s = await shiftSummary(db, bid, day, b.tab_age_days, b.shift_start_hour);
    billed = s.billed; open = s.openOrders; tabs = s.tabs; notInDjubo = s.notInDjubo; deskMissing = s.deskMissing;
    noRent = s.notCharged; waiting = s.waitingRoom.map((w) => w.guestName); tips = s.tips; disc = s.discountsAtPayment;
  }
  const nos = billed.flatMap((e) => [e.first, e.last]).filter(Boolean).sort();
  return {
    closed: close ? { at: close.closed_at, auto: !!close.auto, by: close.by } : null,
    closesAt: shiftStart(addDays(day, 1), b.shift_start_hour),
    bills: { printed: r.billsPrinted, settled: r.billsSettled, voided: r.billsVoided, first: nos[0] ?? null, last: nos[nos.length - 1] ?? null,
      unpaid: r.openBills.map((x) => ({ billNo: x.billNo, place: x.place, guest: x.guest, totalPaise: x.totalPaise })) },
    left: { orders: open.map((o) => ({ place: o.place, paise: o.paise })), tabs: tabs.map((x) => ({ place: x.place, guest: x.guest, since: x.since, paise: x.paise, old: !!x.old })) },
    todo: {
      djuboNoMode: dj.pays.filter((x) => x.day === day && !x.settlementId).map((x) => ({ rooms: x.roomLabels, guest: x.guestName, amountPaise: x.amountPaise, by: x.by })),
      deskMissing: deskMissing.map((x) => ({ guest: x.guestName, amountPaise: x.pendingPaise })),
      noRent: noRent.map((x) => ({ room: x.room, guest: x.guestName })), waitingRoom: waiting, notInDjubo: notInDjubo.map((x) => ({ guest: x.guestName, checkIn: x.checkIn })),
    },
    money: { tips: tips.map((x) => ({ mode: x.mode, n: x.n, paise: x.paise })), discountsAtPayment: disc,
      cancelledReceipts: cancelled.map((x) => ({ receiptNo: x.receiptNo, totalPaise: x.totalPaise, reason: x.reason, by: x.byName, at: x.at })) },
  };
}

/**
 * KOT cancels as one line each (owner, 1 Dec 2026): the same item at the same table, cancelled for the same reason by the
 * same person within 10 minutes, is one line (the counter cancels a quantity of 4 as four taps). The log keeps every tap.
 */
export function groupKotCancels(rows: { ref: string; amountPaise: number; reason: string | null; by: string | null; at: number }[]) {
  const out: { place: string; item: string; qty: number; amountPaise: number; reason: string | null; by: string | null; at: number; taps: number; last: number }[] = [];
  for (const r of rows) {
    const m = /^(.*?) · (\d+) × (.+)$/.exec(r.ref);
    const place = m ? m[1] : '', qty = m ? Number(m[2]) : 1, item = m ? m[3] : r.ref;
    const g = out.find((x) => x.place === place && x.item === item && x.reason === r.reason && x.by === r.by && r.at - x.last <= 10 * 60_000);
    if (g) { g.qty += qty; g.amountPaise += r.amountPaise; g.taps++; g.last = r.at; }
    else out.push({ place, item, qty, amountPaise: r.amountPaise, reason: r.reason, by: r.by, at: r.at, taps: 1, last: r.at });
  }
  return out.map(({ last: _l, ...x }) => x);
}
