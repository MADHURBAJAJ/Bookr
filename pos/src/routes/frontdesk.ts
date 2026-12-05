// The front desk (25 Nov 2026): today's board, the room chart, reservations made at the desk, rates per room type, rooms
// out of order, and the reminders to enter a desk reservation in Djubo. Djubo stays the master for rooms: a reservation
// made here is "not in Djubo yet" until Djubo's confirmation mail arrives and links to it (same phone and check-in).
import { Hono, type Context } from 'hono';
import { noShowItems, recentUpgrades, upgradeClashes } from '../upgrades';
import { all, newId, now, one, stmt, type DB } from '../../../src/db';
import { body, fail, isUuid, text } from '../../../src/http';
import { parsePaise } from '../../../src/money';
import { approval, isManager, requireAction, requireStaff } from '../auth';
import { audit, bizOf, clock, dormBed, dormWhole, tableLayout, type Business } from '../util';
import { phoneKey } from './settings';
import { checkReceiptPayments, deskAdvance } from './settle';
import { bookingTeam, bookingUnits, continuesOf, nightsNotCharged, roomTax } from '../rooms';
import { ADVANCES_FROM } from '../booking-advances';
import { djuboPays, oldDeskPending } from '../djubo-desk';
import { heldChanges } from './bookings';
import { missingBeds } from './settings';
import { shiftDayAt } from '../billing';
import { formCPending } from './roomdesk';
import type { AppEnv } from '../types';

export const frontDeskRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
frontDeskRoutes.use(`${B}/*`, requireStaff);

const DAY = 86_400_000;
export const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const nights = (a: string, b: string) => Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / DAY));
const flat = (t: string) => t.toLowerCase().replace(/\s+/g, '');
export const HOLD_HOURS = 6;

// ---------- the rooms and what fills them

/** Sellable rooms and beds by section (a dorm by its beds; its "whole" fills every bed). */
function roomsOf(b: Business) {
  return (tableLayout(b) ?? []).filter((s) => s.kind === 'rooms' || s.kind === 'dorms').map((s) => ({
    name: s.name, kind: s.kind,
    rooms: s.kind === 'dorms' ? (s.dorms ?? []).flatMap((d) => Array.from({ length: d.beds }, (_, i) => dormBed(d.name, i + 1, d.letters))) : s.tables,
    wholes: s.kind === 'dorms' ? Object.fromEntries((s.dorms ?? []).map((d) => [dormWhole(d.name), Array.from({ length: d.beds }, (_, i) => dormBed(d.name, i + 1, d.letters))])) : {},
  }));
}

/** Occupancy for shifts from..to (25 Nov 2026), from who actually stayed: nights sold and nights available, private rooms
 *  and dorm beds apart (a "whole" dorm fills every bed). A night is counted up to today only; rooms out of order still count
 *  as available. A day-use stay (in and out the same day) counts as one night. */
export async function occupancy(db: DB, b: Business, from: string, to: string, t = now()) {
  const today = clock(b, t).shiftDay;
  const last = to < today ? to : today;
  const days = last < from ? 0 : Math.round((Date.parse(last) - Date.parse(from)) / DAY) + 1;
  const secs = roomsOf(b);
  const rooms = secs.filter((s) => s.kind === 'rooms').flatMap((s) => s.rooms);
  const beds = secs.filter((s) => s.kind === 'dorms').flatMap((s) => s.rooms);
  const wholes: Record<string, string[]> = Object.assign({}, ...secs.map((s) => s.wholes));
  const startOf = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), b.shift_start_hour) - 19_800_000;
  const stays = days ? await all<{ room: string; check_in: string; out: number | null }>(db,
    'SELECT room, check_in, checked_out_at AS out FROM stays WHERE business_id = ? AND check_in <= ? AND (checked_out_at IS NULL OR checked_out_at >= ?)', b.id, last, startOf(from)) : [];
  const sold = { rooms: new Set<string>(), beds: new Set<string>() };
  for (const st of stays) {
    const w = Object.entries(wholes).find(([k]) => flat(k) === flat(st.room));
    const units = w ? w[1] : [rooms.find((x) => flat(x) === flat(st.room)) ?? beds.find((x) => flat(x) === flat(st.room))].filter((x): x is string => !!x);
    if (!units.length) continue;
    const outDay = st.out == null ? addDays(last, 1) : shiftDayAt(st.out, b.shift_start_hour);
    const end = outDay > st.check_in ? outDay : addDays(st.check_in, 1);
    for (let d = st.check_in < from ? from : st.check_in; d < end && d <= last; d = addDays(d, 1)) {
      for (const u of units) (rooms.includes(u) ? sold.rooms : sold.beds).add(`${u}|${d}`);
    }
  }
  const part = (n: number, set: Set<string>) => ({ available: n * days, sold: set.size, pct: n * days ? Math.round((set.size * 1000) / (n * days)) / 10 : null });
  return { days, upTo: last, rooms: part(rooms.length, sold.rooms), beds: part(beds.length, sold.beds) };
}

/** A business's sellable rooms and beds, and the units a stay's room name fills (a dorm's "whole" fills every bed). */
function unitMap(b: Business) {
  const secs = roomsOf(b);
  const rooms = secs.filter((x) => x.kind === 'rooms').flatMap((x) => x.rooms);
  const beds = secs.filter((x) => x.kind === 'dorms').flatMap((x) => x.rooms);
  const wholes: Record<string, string[]> = Object.assign({}, ...secs.map((x) => x.wholes));
  const real = (r: string) => r.replace(/ \((past stay|left room)\)$/, '');
  const unitsOf = (room: string) => {
    const w = Object.entries(wholes).find(([k]) => flat(k) === flat(real(room)));
    return w ? w[1] : [rooms.find((x) => flat(x) === flat(real(room))) ?? beds.find((x) => flat(x) === flat(real(room)))].filter((x): x is string => !!x);
  };
  return { secs, rooms, beds, unitsOf };
}

/**
 * Rent entries that are really money (29 Nov 2026): before the POS some payments were typed in as minus rent ("PAID 25 NOV",
 * "recd on 25th cash old pos", "Payment before 26"), and some of those were later undone ("Hand entry reversed…", "Undo rent
 * off…"). They are payments, not a lower rent: rent leaves them out, and the money they stand for counts as paid.
 */
const RENT_PAID = /^(paid|recd|received|payment)\b/i;
const RENT_PAID_UNDO = /^(hand entry reversed|undo rent off)/i;
export const isRentMoney = (e: { amount_paise: number; note: string | null }) =>
  (e.amount_paise < 0 && RENT_PAID.test((e.note ?? '').trim())) || (e.amount_paise > 0 && RENT_PAID_UNDO.test((e.note ?? '').trim()));

interface StayRow { id: string; room: string; guest_name?: string; check_in: string; out: number | null; plan: string | null; group_stay_id: string | null; account_id: string | null; invoiced: number; unknown: number }
const STAY_COLS = `s.id, s.room, s.guest_name, s.check_in, s.checked_out_at AS out, coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id)) AS plan,
  s.group_stay_id, (SELECT d.id FROM debtor_accounts d WHERE d.stay_id = s.id) AS account_id, EXISTS (SELECT 1 FROM room_invoices i WHERE i.stay_id = s.id) AS invoiced,
  EXISTS (SELECT 1 FROM bookings k WHERE k.stay_id = s.id AND k.from_report = 1 AND k.amount_paise IS NULL) AS unknown`;
const nightsOf = (a: string, z: string) => { const out: string[] = []; for (let d = a; d < z; d = addDays(d, 1)) out.push(d); return out.length ? out : [a]; };

/**
 * One stay's room rent night by night (with GST, as on the bill): a booking's rent over that booking's own dates, rent typed
 * by hand over the stay's nights (an "extra night" over the last ones), other rent entries on the day they were added. The
 * nights the guest stayed: to check-out, or (in house) to the planned day; at least one.
 */
async function stayRent(db: DB, b: Business, st: StayRow, today: string) {
  // A guest who left the room with the bill open (27 Nov 2026) holds it no more from today.
  const outDay = st.out == null ? (st.room.endsWith(' (left room)') ? today : null) : shiftDayAt(st.out, b.shift_start_hour);
  const endAll = outDay ?? (st.plan && st.plan > st.check_in ? st.plan : addDays(today > st.check_in ? today : st.check_in, 1));
  const end = endAll > st.check_in ? endAll : addDays(st.check_in, 1);
  const stayNights = nightsOf(st.check_in, end);
  const add = new Map<string, number>();
  if (!st.account_id || st.group_stay_id) return { outDay, stayNights, add, total: 0 };
  const spread = (amount: number, nights: string[]) => {
    const base = Math.trunc(amount / nights.length);
    nights.forEach((d, i) => add.set(d, (add.get(d) ?? 0) + base + (i === nights.length - 1 ? amount - base * nights.length : 0)));
  };
  const entries = (await all<{ amount_paise: number; booking_id: string | null; note: string | null; at: number }>(db,
    "SELECT amount_paise, booking_id, note, at FROM debtor_entries WHERE account_id = ? AND kind = 'room_rent'", st.account_id)).filter((e) => !isRentMoney(e));
  const unitsB = await bookingUnits(db, st.id);
  for (const u of unitsB) {
    const amt = entries.filter((e) => e.booking_id && u.ids.includes(e.booking_id)).reduce((x, e) => x + e.amount_paise, 0);
    if (amt) spread(amt, u.bk.check_in && u.bk.check_out ? nightsOf(u.bk.check_in, u.bk.check_out) : stayNights);
  }
  const linked = new Set(unitsB.flatMap((u) => u.ids));
  for (const e of entries.filter((x) => x.booking_id && !linked.has(x.booking_id))) spread(e.amount_paise, stayNights);
  for (const e of entries.filter((x) => !x.booking_id)) {
    const n = /(\d+)\s+extra nights?/i.exec(e.note ?? '');
    if (n && /^(room rent|extra nights)/i.test(e.note ?? '')) spread(e.amount_paise, stayNights.slice(-Math.max(1, Number(n[1]))));
    else if (/^(room rent|extra nights)/i.test(e.note ?? '')) spread(e.amount_paise, stayNights);
    else { const d = shiftDayAt(e.at, b.shift_start_hour); spread(e.amount_paise, [d < st.check_in ? st.check_in : d]); }
  }
  return { outDay, stayNights, add, total: entries.reduce((x, e) => x + e.amount_paise, 0) };
}

/**
 * Room revenue earned night by night (25 Nov 2026): each stay's room rent spread equally over its nights, counted on each
 * night the guest stayed (in-house guests up to today), never advances or payments. A booking's rent over that booking's
 * own dates (an extension is a second booking); rent typed by hand over the stay's nights (an "extra night" over the last
 * ones); other charges and discounts on the day they were added. GST taken out at each stay's rate. No-show charges kept
 * count on the day they were kept. Nights of a stay from before the POS with no known rent are counted apart.
 * Payments typed in as minus rent before the POS are payments, not less rent (29 Nov 2026).
 */
export async function roomRevenueByDay(db: DB, b: Business, from: string, to: string, t = now()) {
  const today = clock(b, t).shiftDay;
  const last = to < today ? to : today;
  const days: string[] = [];
  for (let d = from; d <= last && days.length < 93; d = addDays(d, 1)) days.push(d);
  const { rooms, beds, unitsOf } = unitMap(b);
  const startOf = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), b.shift_start_hour) - 19_800_000;
  const row = Object.fromEntries(days.map((d) => [d, { day: d, roomsSold: new Set<string>(), bedsSold: new Set<string>(), roomsPaise: 0, bedsPaise: 0, taxablePaise: 0,
    notInvoicedPaise: 0, unknownNights: 0, noShowPaise: 0 }]));
  const ent = await one<{ gst_registered: number }>(db, 'SELECT gst_registered FROM billing_entities WHERE business_id = ? AND active = 1 ORDER BY is_default DESC, created_at LIMIT 1', b.id);
  const stays = days.length ? await all<StayRow>(db, `SELECT ${STAY_COLS} FROM stays s WHERE s.business_id = ? AND s.check_in <= ? AND (s.checked_out_at IS NULL OR s.checked_out_at >= ?)`,
    b.id, last, startOf(from)) : [];
  const members = new Map<string, number>();
  for (const st of stays) if (st.group_stay_id) members.set(st.group_stay_id, (members.get(st.group_stay_id) ?? 0) + 1);
  for (const st of stays) {
    const units = unitsOf(st.room);
    const r = await stayRent(db, b, st, today);
    for (const d of r.stayNights) if (row[d]) for (const u of units) (rooms.includes(u) ? row[d].roomsSold : row[d].bedsSold).add(`${u}`);
    if (st.group_stay_id || !st.account_id) continue;   // a group's other beds: the rent is on its first room's bill
    const isBed = units.length > 0 && units.every((u) => !rooms.includes(u));
    const roomsInStay = 1 + (members.get(st.id) ?? 0);
    const bp = roomTax(Math.max(0, r.total), Math.round(Math.max(0, r.total) / r.stayNights.length / roomsInStay), ent?.gst_registered === 1).bp;
    if (st.unknown && r.total <= 0) for (const d of r.stayNights) if (row[d]) row[d].unknownNights += roomsInStay;
    for (const [d, amt] of r.add) {
      const x = row[d];
      if (!x) continue;
      if (isBed) x.bedsPaise += amt; else x.roomsPaise += amt;
      x.taxablePaise += Math.round((amt * 10_000) / (10_000 + bp));
      if (!st.invoiced) x.notInvoicedPaise += amt;
    }
  }
  // No-show charges kept, on the day they were kept.
  const kept = days.length ? await all<{ amount_paise: number; kept_at: number }>(db, "SELECT amount_paise, kept_at FROM desk_advances WHERE business_id = ? AND status = 'kept' AND kept_at >= ? AND kept_at < ?",
    b.id, startOf(from), startOf(addDays(last, 1))) : [];
  for (const k of kept) { const r = row[shiftDayAt(k.kept_at, b.shift_start_hour)]; if (r) r.noShowPaise += k.amount_paise; }
  const out = days.map((d) => {
    const r = row[d];
    const gross = r.roomsPaise + r.bedsPaise;
    const sold = r.roomsSold.size + r.bedsSold.size;
    return { day: d, roomsSold: r.roomsSold.size, bedsSold: r.bedsSold.size, roomsPaise: r.roomsPaise, bedsPaise: r.bedsPaise, grossPaise: gross, taxablePaise: r.taxablePaise,
      gstPaise: gross - r.taxablePaise, notInvoicedPaise: r.notInvoicedPaise, unknownNights: r.unknownNights, noShowPaise: r.noShowPaise,
      adrPaise: sold ? Math.round(r.taxablePaise / sold) : null, occupancyPct: rooms.length + beds.length ? Math.round((sold * 1000) / (rooms.length + beds.length)) / 10 : null };
  });
  const sum = (k: keyof (typeof out)[number]) => out.reduce((x, r) => x + (Number(r[k]) || 0), 0);
  return { from, to, upTo: last, days: out, totals: { roomsSold: sum('roomsSold'), bedsSold: sum('bedsSold'), roomsPaise: sum('roomsPaise'), bedsPaise: sum('bedsPaise'),
    grossPaise: sum('grossPaise'), taxablePaise: sum('taxablePaise'), gstPaise: sum('gstPaise'), notInvoicedPaise: sum('notInvoicedPaise'), unknownNights: sum('unknownNights'), noShowPaise: sum('noShowPaise') } };
}

/** Where a booking came from, as people say it (29 Nov 2026): Djubo's channel first, else the mail's; none: a walk-in. */
function viaName(channel: string | null | undefined, source: string | null | undefined) {
  const c = (channel ?? '').trim();
  if (/make\s*my\s*trip|\bmmt\b/i.test(c)) return 'MakeMyTrip';
  if (/goibibo/i.test(c)) return 'Goibibo';
  if (/cleartrip/i.test(c)) return 'Cleartrip';
  if (/hostel\s*world/i.test(c)) return 'Hostelworld';
  if (/booking\.com|booker/i.test(c)) return 'Booking.com';
  if (/agoda/i.test(c)) return 'Agoda';
  if (/^direct$/i.test(c)) return 'Direct';
  if (c) return c.toLowerCase().replace(/\b\w/g, (x) => x.toUpperCase());
  return source === 'mmt' ? 'MakeMyTrip' : source ? 'Direct' : 'Walk-in';
}
const MODE_NAME: Record<string, string> = { cash: 'cash', upi: 'UPI', card: 'card', bank: 'bank transfer' };
/** Below this a night's rent per room or bed is a stand-in (₹1 in Djubo), not the real rent (29 Nov 2026). */
const RENT_FLOOR_PAISE = 10_000;
/** Gaps smaller than this (₹5) are rounding, not money owed (29 Nov 2026). */
const ROUNDING_PAISE = 500;

/** `mode`: how desk money was paid (cash, upi, card), for the Staff app's Restaurant sales (1 Dec 2026). */
export interface NightMoney { kind: 'ota' | 'adv' | 'desk' | 'moved'; paise: number; label: string; at: number | null; mode?: string | null }
/**
 * The money on a stay's bill that can pay rent (29 Nov 2026), in the order it came: prepaid to the OTA and advances to the
 * booking team (before arrival), then money taken at the desk by time (receipts, advances at the hotel, and payments typed
 * in as minus rent before the POS), then balances moved to another bill. Deposits are not rent. A cancelled receipt and a
 * refund take their money back (a refund from the newest). Food and other charges are left to whatever is over once the
 * rent is paid.
 */
export async function stayMoney(db: DB, accountId: string): Promise<NightMoney[]> {
  const rows = await all<{ kind: string; amount_paise: number; note: string | null; at: number; mode: string | null; via: string | null; receipt_no: string | null;
    source: string | null }>(db,
    `SELECT e.kind, e.amount_paise, e.note, e.at, p.mode, p.via, st.receipt_no, st.source FROM debtor_entries e LEFT JOIN payments p ON p.id = e.payment_id
      LEFT JOIN settlements st ON st.id = p.settlement_id WHERE e.account_id = ? ORDER BY e.at, e.rowid`, accountId);
  const ota = new Map<string, number>(); let adv = 0; let pending = 0;
  const desk: (NightMoney & { no: string | null; pre: boolean })[] = [];
  const team: NightMoney[] = [];
  const moved: NightMoney[] = [];
  const takeBack = (paise: number, pick: (x: (typeof desk)[number]) => boolean) => {
    let left = paise;
    for (let i = desk.length - 1; i >= 0 && left > 0; i--) { const x = desk[i]; if (!pick(x)) continue; const k = Math.min(x.paise, left); x.paise -= k; left -= k; }
    return left;
  };
  for (const e of rows) {
    const note = (e.note ?? '').trim();
    if (e.kind === 'prepaid') {
      const o = /^paid to (.+)$/i.exec(note);
      if (o && e.amount_paise < 0) ota.set(o[1], (ota.get(o[1]) ?? 0) - e.amount_paise);
      else if (note === PENDING_TEAM) pending -= e.amount_paise;
      else adv -= e.amount_paise;
    } else if ((e.kind === 'receipt' || e.kind === 'advance') && e.source === 'djubo') {
      // A booking team advance Bookr confirmed (from 1 Dec 2026): the booking team's money, dated by its receipt.
      if (e.amount_paise < 0) team.push({ kind: 'adv', paise: -e.amount_paise, label: `Booking team · ${e.via === 'bank' ? 'bank transfer' : 'UPI'}${e.receipt_no ? ` · ${e.receipt_no}` : ''}`, at: e.at });
    } else if (e.kind === 'receipt' || e.kind === 'advance') {
      if (e.amount_paise < 0) desk.push({ kind: 'desk', paise: -e.amount_paise, label: `Desk${e.mode ? ` · ${MODE_NAME[e.mode] ?? e.mode}` : ''}${e.receipt_no ? ` · ${e.receipt_no}` : ''}`, at: e.at, mode: e.mode, no: e.receipt_no, pre: false });
      else { const left = e.receipt_no ? takeBack(e.amount_paise, (x) => x.no === e.receipt_no) : e.amount_paise; takeBack(left, () => true); }
    } else if (e.kind === 'refund' && e.amount_paise > 0) takeBack(e.amount_paise, () => true);
    else if (e.kind === 'room_rent' && isRentMoney(e)) {
      if (e.amount_paise < 0) desk.push({ kind: 'desk', paise: -e.amount_paise, label: `Paid before the POS (${note})`, at: null, no: null, pre: true });
      else { const left = takeBack(e.amount_paise, (x) => x.pre && x.paise === e.amount_paise); takeBack(left, (x) => x.pre); }
    } else if (e.kind === 'transfer' && e.amount_paise < 0 && !/credit note/i.test(note)) {
      moved.push({ kind: 'moved', paise: -e.amount_paise, label: note || 'Moved to another bill', at: e.at });
    }
  }
  return [
    ...[...ota].filter(([, v]) => v > 0).map(([name, v]): NightMoney => ({ kind: 'ota', paise: v, label: `Prepaid to ${viaName(name, null)}`, at: null })),
    ...(await teamPieces(db, accountId, adv, pending)), ...team,
    ...desk.filter((x) => x.paise > 0).map(({ kind, paise, label, at, mode }) => ({ kind, paise, label, at, ...(mode ? { mode } : {}) })),
    ...moved,
  ];
}

/** The room bill's line for booking team advances not yet confirmed (as in rooms.ts). */
const PENDING_TEAM = 'Advance (booking team), pending confirmation';
/** Pieces of money as dated as the records allow; what they do not explain is one piece with no date, so the total holds. */
function fitPieces(pieces: { paise: number; at: number }[], total: number, label: string, rest: string): NightMoney[] {
  if (total <= 0) return [];
  const out: NightMoney[] = [];
  let left = total;
  for (const x of pieces) { if (left <= 0) break; const k = Math.min(x.paise, left); if (k > 0) { out.push({ kind: 'adv', paise: k, label, at: x.at }); left -= k; } }
  if (left > 0) out.unshift({ kind: 'adv', paise: left, label: rest, at: null });
  return out;
}
/**
 * The booking team's money on a stay (owner, 1 Dec 2026), on its own "Booking team" line whenever it was taken, never as
 * "paid at desk". Before 1 Dec it is Djubo's paid amount less what reception entered, dated by each Djubo mail in which the
 * booking team raised it; from 1 Dec an advance waits for Bookr's confirmation (dated by its Djubo entry) and then is its
 * receipt (dated by the receipt, added by the caller).
 */
async function teamPieces(db: DB, accountId: string, adv: number, pendingIn: number): Promise<NightMoney[]> {
  let pending = pendingIn;
  if (adv <= 0 && pending <= 0) return [];
  const acc = await one<{ stay_id: string | null; business_id: string }>(db, 'SELECT stay_id, business_id FROM debtor_accounts WHERE id = ?', accountId);
  if (!acc?.stay_id) return [...fitPieces([], adv, 'Booking team', 'Booking team'), ...fitPieces([], pending, 'Booking team · pending confirmation', 'Booking team · pending confirmation')];
  const ids = (await all<{ id: string }>(db, `SELECT DISTINCT k.id FROM bookings k JOIN stays s ON s.id = k.stay_id WHERE coalesce(s.group_stay_id, s.id) = ?1
      UNION SELECT m.id FROM bookings m WHERE m.match_id IN (SELECT k.id FROM bookings k JOIN stays s ON s.id = k.stay_id WHERE coalesce(s.group_stay_id, s.id) = ?1)`, acc.stay_id)).map((r) => r.id);
  const teamNames = await bookingTeam(db, acc.business_id);
  const pre: { paise: number; at: number }[] = [];
  if (adv > 0 && ids.length && teamNames.length) {
    const log = await all<{ booking_id: string; paid_paise: number; entered_by: string | null; received_at: number }>(db,
      `SELECT booking_id, paid_paise, entered_by, received_at FROM booking_paid_log WHERE booking_id IN (SELECT value FROM json_each(?)) ORDER BY booking_id, received_at, mail_id`,
      JSON.stringify(ids));
    let prev = 0; let last = '';
    for (const r of log) {
      if (r.booking_id !== last) { prev = 0; last = r.booking_id; }
      const d = r.paid_paise - prev; prev = r.paid_paise;
      if (r.received_at >= ADVANCES_FROM || !teamNames.includes((r.entered_by ?? '').trim().toLowerCase())) continue;
      if (d > 0) pre.push({ paise: d, at: r.received_at });
      else if (d < 0) { let k = -d; for (let i = pre.length - 1; i >= 0 && k > 0; i--) { const t = Math.min(pre[i].paise, k); pre[i].paise -= t; k -= t; } }
    }
  }
  // Confirmed after check-out: the pending line stays on the closed bill, but the money has its receipt now.
  const late = pending > 0 && ids.length ? await all<{ amount: number; at: number; via: string | null; no: string | null }>(db, `SELECT a.amount_paise AS amount, st.at, st.receipt_no AS no,
      (SELECT max(via) FROM payments p WHERE p.settlement_id = st.id) AS via FROM booking_advances a JOIN settlements st ON st.id = a.settlement_id
    WHERE a.booking_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM debtor_entries e JOIN payments p ON p.id = e.payment_id WHERE p.settlement_id = st.id)
    ORDER BY st.at`, JSON.stringify(ids)) : [];
  const lateOut: NightMoney[] = [];
  for (const x of late) { if (pending <= 0) break; const k = Math.min(x.amount, pending); pending -= k;
    lateOut.push({ kind: 'adv', paise: k, label: `Booking team · ${x.via === 'bank' ? 'bank transfer' : 'UPI'}${x.no ? ` · ${x.no}` : ''}`, at: x.at }); }
  const waiting = pending > 0 && ids.length ? (await all<{ amount_paise: number; entered_at: number }>(db,
    `SELECT amount_paise, entered_at FROM booking_advances WHERE booking_id IN (SELECT value FROM json_each(?)) AND cancelled = 0 AND settlement_id IS NULL ORDER BY entered_at`,
    JSON.stringify(ids))).map((r) => ({ paise: r.amount_paise, at: r.entered_at })) : [];
  return [...fitPieces(pre.filter((x) => x.paise > 0), adv, 'Booking team · in Djubo', 'Booking team'),
    ...lateOut, ...fitPieces(waiting, pending, 'Booking team · pending confirmation', 'Booking team · pending confirmation')];
}

/**
 * One night's rooms and their money (29 Nov 2026), for Reports › Rooms: every booking that held a room or bed that night
 * (or had paid for it and left early), its rent for the night, and which money paid it. Money pays a stay's nights in order:
 * the first money the first nights. Rent per room or bed below ₹100 is "not known"; gaps under ₹5 are rounding.
 */
export async function roomNight(db: DB, b: Business, day: string, t = now()) {
  const today = clock(b, t).shiftDay;
  const { secs, rooms, unitsOf } = unitMap(b);
  const startOf = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), b.shift_start_hour) - 19_800_000;
  const layout = secs.map((x) => ({ name: x.name, kind: x.kind, units: x.rooms }));
  if (day > today) return { day, today, layout, bookings: [] };
  const stays = await all<StayRow>(db, `SELECT ${STAY_COLS} FROM stays s WHERE s.business_id = ? AND s.check_in <= ? AND (s.checked_out_at IS NULL OR s.checked_out_at >= ?)`,
    b.id, day, startOf(day));
  const bookings = [];
  for (const st of stays.filter((x) => !x.group_stay_id)) {
    const r = await stayRent(db, b, st, today);
    const nightPaise = r.add.get(day) ?? 0;
    const slept = r.stayNights.includes(day);
    if (!slept && nightPaise <= 0) continue;
    const memberStays = stays.filter((m) => m.group_stay_id === st.id);
    const units: { name: string; bed: boolean; slept: boolean }[] = [];
    for (const m of [st, ...memberStays]) {
      const mSlept = m === st ? slept : (await stayRent(db, b, m, today)).stayNights.includes(day);
      for (const u of unitsOf(m.room)) if (!units.some((x) => x.name === u)) units.push({ name: u, bed: !rooms.includes(u), slept: mSlept });
    }
    if (!units.length) units.push({ name: st.room, bed: false, slept });
    const bks = await bookingUnits(db, st.id);
    const via = bks.length ? viaName(bks.find((x) => x.bk.source === 'djubo')?.bk.channel ?? bks[0].bk.channel, bks[0].bk.source) : 'Walk-in';
    const bookedAt = (await one<{ a: string | null }>(db, 'SELECT min(booked_at) AS a FROM bookings WHERE stay_id = ?', st.id))?.a ?? null;
    const money = st.account_id ? await stayMoney(db, st.account_id) : [];
    // The nights' rent in order, and where this night sits in it; money covers the nights in the order it came.
    const nights = [...r.add].filter(([, v]) => v > 0).sort(([a], [z]) => a.localeCompare(z));
    let pos = 0, start = 0;
    for (const [d, v] of nights) { if (d === day) { start = pos; break; } pos += v; }
    const end = start + Math.max(0, nightPaise);
    const covered: NightMoney[] = [];
    let at = 0;
    for (const m of money) {
      const take = Math.min(at + m.paise, end) - Math.max(at, start);
      if (take > 0) covered.push({ ...m, paise: take });
      at += m.paise;
    }
    const rentAll = nights.reduce((x, [, v]) => x + v, 0);
    const paidAll = money.reduce((x, m) => x + m.paise, 0);
    const unknown = nightPaise / units.length < RENT_FLOOR_PAISE;
    const leftPaise = unknown ? 0 : Math.max(0, nightPaise - covered.reduce((x, m) => x + m.paise, 0));
    const stayLeft = Math.max(0, rentAll - paidAll);
    bookings.push({
      stayId: st.id, guest: st.guest_name ?? '', via, bookedAt, checkIn: st.check_in, nightNo: r.stayNights.indexOf(day) + 1 || null, nights: r.stayNights.length,
      lastNight: r.stayNights[r.stayNights.length - 1], units, nightPaise, rentPaise: rentAll, covered: unknown ? [] : covered,
      leftPaise: leftPaise < ROUNDING_PAISE ? 0 : leftPaise, stayLeftPaise: stayLeft < ROUNDING_PAISE ? 0 : stayLeft, unknown,
      leftEarly: !slept && r.outDay != null ? st.out : null,
      pending: null as 'extension' | 'arrival' | null, extRef: null as string | null, nowIn: null as string | null, wasDue: null as string | null,
    });
  }
  // Tonight is counted by booking (owner, 1 Dec 2026): hardly anyone booked does not come, and guests extend with an advance
  // in Djubo. So tonight also counts Djubo's bookings not checked in yet, and extensions not joined yet (in Djubo's rooms).
  // A no-show marked "Did not arrive" drops out. Past nights stay as they were: who actually stayed.
  if (day === today) {
    const counted = new Set(bookings.flatMap((x) => x.units.filter((u) => u.slept).map((u) => u.name)));
    const pend = await all<{ id: string; ext_ref: string; guest_name: string | null; phone: string | null; room_labels: string | null; room_type: string | null; rooms: number | null;
      check_in: string; check_out: string; channel: string | null; source: string; amount_paise: number | null; paid_paise: number | null; desk_paid_paise: number; booked_at: string | null }>(db, `
      SELECT id, ext_ref, guest_name, phone, room_labels, room_type, rooms, check_in, check_out, channel, source, amount_paise, paid_paise, coalesce(desk_paid_paise, 0) AS desk_paid_paise, booked_at
      FROM bookings k WHERE business_id = ? AND source = 'djubo' AND status IN ('new', 'approved') AND stay_id IS NULL AND unplaced = 0 AND no_show_at IS NULL
        AND check_in IS NOT NULL AND check_out IS NOT NULL AND check_in <= ? AND check_out > ? ORDER BY guest_name`, b.id, day, day);
    const conts = await continuesOf(db, b.id, pend.map((k) => ({ id: k.id, phone: k.phone, guestName: k.guest_name, checkIn: k.check_in })));
    for (const k of pend) {
      const cont = conts.get(k.id) ?? null;
      const names = (k.room_labels ?? '').split(',').map((x) => x.trim()).filter(Boolean).flatMap(unitsOf);
      // Already counted tonight (a room the guest holds past today): not twice.
      if (names.length && names.every((n) => counted.has(n))) continue;
      const units = names.length ? names.filter((n) => !counted.has(n)).map((n) => ({ name: n, bed: !rooms.includes(n), slept: true }))
        : Array.from({ length: Math.max(1, k.rooms ?? 1) }, () => ({ name: `${k.room_type ?? 'Room'} (no room no.)`, bed: false, slept: true }));
      for (const u of units) counted.add(u.name);
      const nightsN = Math.max(1, Math.round((Date.parse(k.check_out) - Date.parse(k.check_in)) / 86_400_000));
      const per = (v: number) => Math.round(v / nightsN);
      const nightPaise = per(Math.max(0, k.amount_paise ?? 0));
      const paid = Math.min(Math.max(0, k.paid_paise ?? 0), Math.max(0, k.amount_paise ?? 0));
      const via = viaName(k.channel, k.source);
      const ota = /make\s*my\s*trip|\bmmt\b|goibibo|agoda|booking\.com|expedia/i.test(k.channel ?? '');
      const covered: NightMoney[] = [];
      const desk = Math.min(paid, k.desk_paid_paise);
      if (paid - desk > 0) covered.push({ kind: ota ? 'ota' : 'adv', paise: per(paid - desk), label: ota ? `Paid to ${via}` : 'Advance in Djubo', at: null });
      if (desk > 0) covered.push({ kind: 'desk', paise: per(desk), label: 'Paid at reception, in Djubo', at: t });
      const left = Math.max(0, nightPaise - covered.reduce((x, m) => x + m.paise, 0));
      bookings.push({
        stayId: '', guest: k.guest_name ?? '', via, bookedAt: k.booked_at, checkIn: k.check_in, nightNo: Math.round((Date.parse(day) - Date.parse(k.check_in)) / 86_400_000) + 1,
        nights: nightsN, lastNight: addDays(k.check_out, -1), units, nightPaise, rentPaise: per(Math.max(0, k.amount_paise ?? 0)) * nightsN, covered,
        leftPaise: left < ROUNDING_PAISE ? 0 : left, stayLeftPaise: Math.max(0, (k.amount_paise ?? 0) - paid), unknown: nightPaise / units.length < RENT_FLOOR_PAISE,
        leftEarly: null,
        // What it is: an extension not joined yet (and the rooms the guest is in now), or a booking not checked in yet.
        pending: cont ? 'extension' : 'arrival', extRef: k.ext_ref, nowIn: cont ? cont.map((x) => x.room).join(', ') : null, wasDue: k.check_in < day ? k.check_in : null,
      });
    }
  }
  bookings.sort((a, z) => a.units[0].name.localeCompare(z.units[0].name, 'en', { numeric: true }));
  return { day, today, layout, bookings };
}

export interface Bar { room: string; from: string; to: string; kind: 'occ' | 'arr' | 'hold' | 'pos' | 'ooo'; label: string; ref: { type: string; id: string };
  /** For the chart's colours and filters (25 Nov 2026): the guest, where it was booked, and whether it can be stretched here. */
  guest?: string | null; src?: 'direct' | 'mmt' | 'gi' | 'web' | 'desk' | null; byHand?: boolean }
/** Where a booking came from, for the chart: MakeMyTrip, Goibibo, the website, or direct (phone, walk-in, Djubo direct). */
export const srcOf = (channel: string | null, source: string | null): Bar['src'] =>
  /goibibo/i.test(channel ?? '') ? 'gi' : /make\s*my\s*trip|\bmmt\b/i.test(channel ?? '') || source === 'mmt' ? 'mmt' : /website|booking engine/i.test(channel ?? '') ? 'web' : 'direct';

/** Everything on the chart from `from` for `days` nights: Djubo / MakeMyTrip bookings, guests in house, reservations made here, rooms out of order. */
export async function chartData(db: DB, b: Business, from: string, days: number, excludeReservation: string | null = null) {
  const to = addDays(from, days);
  const t = now();
  const today = clock(b, t).shiftDay;
  const secs = roomsOf(b);
  const all_ = secs.flatMap((s) => s.rooms);
  const wholes: Record<string, string[]> = Object.assign({}, ...secs.map((s) => s.wholes));
  // A name as written anywhere ("XIVA", "XIV A", "II · whole") to the chart's rows.
  const rowsFor = (label: string): string[] => {
    const w = Object.entries(wholes).find(([k]) => flat(k) === flat(label));
    if (w) return w[1];
    const r = all_.find((x) => flat(x) === flat(label));
    return r ? [r] : [];
  };
  const bars: Bar[] = [];
  const unassigned: { label: string; from: string; to: string; kind: string; ref: { type: string; id: string }; roomType: string | null }[] = [];
  const put = (labels: string[], f: string, e: string, kind: Bar['kind'], label: string, ref: Bar['ref'], roomType: string | null, extra: Partial<Bar> = {}) => {
    const rows = labels.flatMap(rowsFor);
    if (rows.length) for (const room of rows) bars.push({ room, from: f, to: e, kind, label, ref, ...extra });
    else unassigned.push({ label, from: f, to: e, kind, ref, roomType });
  };
  const [bookings, stays, reservations, blocks] = await Promise.all([
    all<{ id: string; guest_name: string | null; check_in: string; check_out: string; room_labels: string | null; status: string; problem: string | null; channel: string | null;
      source: string; stay_id: string | null; room_type: string | null; rooms: number | null }>(db, `SELECT id, guest_name, check_in, check_out, room_labels, status, problem, channel, source, stay_id, room_type, rooms
      FROM bookings k WHERE business_id = ? AND status IN ('new', 'approved', 'checked_in') AND unplaced = 0 AND check_in IS NOT NULL AND check_out IS NOT NULL
      AND check_in < ? AND check_out > ? AND NOT (source = 'mmt' AND match_id IS NOT NULL AND EXISTS (SELECT 1 FROM bookings m WHERE m.id = k.match_id AND m.status <> 'cancelled'))`, b.id, to, from),
    all<{ id: string; room: string; guest_name: string; check_in: string; plan: string | null; channel: string | null; bsource: string | null; booked: number }>(db, `SELECT s.id, s.room, s.guest_name, s.check_in,
      (SELECT k.channel FROM bookings k WHERE k.stay_id = s.id ORDER BY k.source = 'djubo' DESC LIMIT 1) AS channel,
      (SELECT k.source FROM bookings k WHERE k.stay_id = s.id ORDER BY k.source = 'djubo' DESC LIMIT 1) AS bsource,
      EXISTS (SELECT 1 FROM bookings k WHERE k.stay_id = s.id) AS booked,
      coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id), (SELECT r.check_out FROM reservations r WHERE r.id = s.reservation_id)) AS plan
      FROM stays s WHERE s.business_id = ? AND s.checked_out_at IS NULL`, b.id),
    all<{ id: string; guest_name: string; check_in: string; check_out: string; lines: string; status: string; hold_until: number | null; stay_id: string | null; source: string }>(db,
      `SELECT id, guest_name, check_in, check_out, lines, status, hold_until, stay_id, source FROM reservations WHERE business_id = ? AND status IN ('confirmed', 'hold')
       AND booking_id IS NULL AND stay_id IS NULL AND check_in < ? AND check_out > ? AND id IS NOT ?`, b.id, to, from, excludeReservation),
    all<{ id: string; room: string; from_day: string; to_day: string; note: string }>(db, 'SELECT id, room, from_day, to_day, note FROM room_blocks WHERE business_id = ? AND from_day < ? AND to_day >= ?', b.id, to, from),
  ]);
  for (const s of stays) {
    const end = s.plan && s.plan > today ? s.plan : addDays(today, 1);
    put([s.room], s.check_in, end, 'occ', `${s.guest_name} · in house`, { type: 'stay', id: s.id }, null,
      { guest: s.guest_name, src: s.booked ? srcOf(s.channel, s.bsource) : 'direct', byHand: !s.booked });
  }
  for (const k of bookings) {
    if (k.stay_id) continue;   // shown by its stay
    put((k.room_labels ?? '').split(',').map((x) => x.trim()).filter(Boolean), k.check_in, k.check_out, k.problem ? 'hold' : 'arr',
      `${k.guest_name ?? 'No name'} · ${k.channel ?? (k.source === 'mmt' ? 'MakeMyTrip' : 'Djubo')}`, { type: 'booking', id: k.id }, k.room_type,
      { guest: k.guest_name, src: srcOf(k.channel, k.source), byHand: false });
  }
  for (const r of reservations) {
    if (r.status === 'hold' && (r.hold_until ?? 0) < t) continue;   // a lapsed hold frees its rooms
    const lines = JSON.parse(r.lines) as { type: string; roomNames?: string[] }[];
    const names = lines.flatMap((l) => l.roomNames ?? []);
    put(names, r.check_in, r.check_out, r.status === 'hold' ? 'hold' : 'pos', `${r.guest_name} · ${r.status === 'hold' ? 'hold' : 'not in Djubo yet'}`, { type: 'reservation', id: r.id },
      lines.map((l) => l.type).join(', '), { guest: r.guest_name, src: 'desk', byHand: true });
  }
  for (const x of blocks) put([x.room], x.from_day, addDays(x.to_day, 1), 'ooo', `Out of order · ${x.note}`, { type: 'block', id: x.id }, null, { guest: null, src: null, byHand: true });
  // Housekeeping state per room, and the room-type rates, for the chart (25 Nov 2026).
  const [hk, rates] = await Promise.all([
    all<{ room: string; status: string }>(db, "SELECT room, status FROM room_status WHERE business_id = ? AND status <> 'inspected'", b.id),
    one<{ r: string }>(db, 'SELECT room_rates AS r FROM businesses WHERE id = ?', b.id),
  ]);
  let rateMap: Record<string, number> = {};
  try { rateMap = JSON.parse(rates?.r ?? '{}'); } catch { /* none */ }
  return { from, days, today, sections: secs.map((s) => ({ name: s.name, kind: s.kind, rooms: s.rooms, ratePaise: rateMap[s.name] ?? null })), bars, unassigned,
    housekeeping: Object.fromEntries(hk.map((x) => [x.room, x.status])) };
}

/** Rooms of each type free on every night from..to (a room with any bar on those nights is taken). Unplaced bookings of a type take one each. */
export async function freeRooms(db: DB, b: Business, from: string, to: string, excludeReservation: string | null = null) {
  const c = await chartData(db, b, from, nights(from, to), excludeReservation);
  const busy = new Set(c.bars.filter((x) => x.from < to && x.to > from).map((x) => x.room));
  return c.sections.map((s) => {
    const free = s.rooms.filter((r) => !busy.has(r));
    const unplaced = c.unassigned.filter((u) => u.from < to && u.to > from && (u.roomType ?? '').toLowerCase().split(', ').includes(s.name.toLowerCase())).length;
    return { type: s.name, kind: s.kind, total: s.rooms.length, freeRooms: free, freeCount: Math.max(0, free.length - unplaced) };
  });
}

frontDeskRoutes.get(`${B}/frontdesk/chart`, requireAction('stays.edit'), async (c) => {
  const b = bizOf(c);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query('from') ?? '') ? c.req.query('from')! : clock(b).shiftDay;
  const days = Math.min(31, Math.max(1, Number(c.req.query('days')) || 7));
  return c.json(await chartData(c.env.DB, b, from, days));
});

frontDeskRoutes.get(`${B}/frontdesk/free`, requireAction('stays.edit'), async (c) => {
  const from = c.req.query('from') ?? '';
  const to = c.req.query('to') ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to <= from) fail(400, 'Choose check-in and a later check-out.');
  return c.json({ types: await freeRooms(c.env.DB, bizOf(c), from, to), rates: await ratesOf(c.env.DB, c.get('businessId')) });
});

// ---------- reminders: a reservation made here that Djubo has not confirmed

/** Reservations made here not yet in Djubo: amber after 15 minutes, red after an hour or from the arrival day. */
export async function notInDjubo(db: DB, bid: string, today: string, t = now()) {
  const rows = await all<{ id: string; guest_name: string; phone: string; check_in: string; check_out: string; lines: string; status: string; hold_until: number | null;
    remind_from: number; created_at: number; made_by_name: string | null }>(db, `SELECT r.id, r.guest_name, r.phone, r.check_in, r.check_out, r.lines, r.status, r.hold_until,
      r.remind_from, r.created_at, s.name AS made_by_name FROM reservations r LEFT JOIN staff s ON s.id = r.made_by
    WHERE r.business_id = ? AND r.status IN ('confirmed', 'hold') AND r.booking_id IS NULL AND r.check_out > ?
      AND (r.stay_id IS NULL OR EXISTS (SELECT 1 FROM stays st WHERE st.id = r.stay_id AND st.checked_out_at IS NULL)) ORDER BY r.created_at`, bid, today);
  return rows.filter((r) => !(r.status === 'hold' && (r.hold_until ?? 0) < t)).map((r) => {
    const mins = Math.floor((t - r.remind_from) / 60_000);
    const level = mins >= 60 || r.check_in <= today ? 'red' : mins >= 15 ? 'amber' : null;
    const lines = JSON.parse(r.lines) as { type: string; rooms: number; roomNames?: string[] }[];
    return { id: r.id, guestName: r.guest_name, checkIn: r.check_in, checkOut: r.check_out, status: r.status, madeBy: r.made_by_name, madeAt: r.created_at, minutes: Math.floor((t - r.created_at) / 60_000),
      rooms: lines.map((l) => `${l.type}${l.roomNames?.length ? ` ${l.roomNames.join(', ')}` : ` × ${l.rooms}`}`).join(' · '), level };
  }).filter((r) => r.level);
}

frontDeskRoutes.get(`${B}/frontdesk/alerts`, requireAction('stays.edit'), async (c) => {
  const b = bizOf(c);
  return c.json({ notInDjubo: await notInDjubo(c.env.DB, b.id, clock(b).shiftDay) });
});

// ---------- a room booked twice (1 Dec 2026)

/**
 * A room booked twice in Djubo (owner, 1 Dec 2026), from tonight on: two bookings, not cancelled, with the same room or bed
 * on the same night. A dorm counts by its beds, so several guests in one dorm are fine until a bed is taken twice. Clears
 * only when one is cancelled in Djubo. (A softer "same guest, two rooms" note was tried and taken off the same day: groups
 * book several rooms under one name.)
 */
export async function doubleBookings(db: DB, b: Business, from: string) {
  const rows = await all<{ id: string; ext_ref: string; guest_name: string | null; room_labels: string | null; check_in: string; check_out: string; stay_id: string | null;
    desk_paid_paise: number }>(db, `SELECT id, ext_ref, guest_name, room_labels, check_in, check_out, stay_id, coalesce(desk_paid_paise, 0) AS desk_paid_paise FROM bookings
    WHERE business_id = ? AND source = 'djubo' AND status IN ('new', 'approved', 'checked_in') AND check_in IS NOT NULL AND check_out IS NOT NULL AND check_out > ? AND upgraded_to IS NULL
    ORDER BY check_in, created_at`, b.id, from);
  const secs = roomsOf(b);
  const all_ = secs.flatMap((s) => s.rooms);
  const wholes: Record<string, string[]> = Object.assign({}, ...secs.map((s) => s.wholes));
  const rowsFor = (label: string): string[] => {
    const w = Object.entries(wholes).find(([k]) => flat(k) === flat(label));
    if (w) return w[1];
    const r = all_.find((x) => flat(x) === flat(label));
    return r ? [r] : [];
  };
  const units = new Map(rows.map((r) => [r.id, new Set((r.room_labels ?? '').split(',').map((x) => x.trim()).filter(Boolean).flatMap(rowsFor))]));
  const side = (r: (typeof rows)[number]) => ({ id: r.id, extRef: r.ext_ref, guestName: r.guest_name, stayId: r.stay_id, deskPaidPaise: r.desk_paid_paise, rooms: r.room_labels ?? '' });
  const twice: { rooms: string[]; night: string; a: ReturnType<typeof side>; b: ReturnType<typeof side>; paidBoth: boolean }[] = [];
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const x = rows[i]; const y = rows[j];
    if (!(x.check_in < y.check_out && y.check_in < x.check_out)) continue;
    const uy = units.get(y.id)!;
    const shared = [...units.get(x.id)!].filter((r) => uy.has(r));
    if (shared.length) twice.push({ rooms: shared, night: x.check_in > y.check_in ? x.check_in : y.check_in, a: side(x), b: side(y), paidBoth: x.desk_paid_paise > 0 && y.desk_paid_paise > 0 });
  }
  return { twice };
}

// ---------- today's board

frontDeskRoutes.get(`${B}/frontdesk/today`, requireAction('stays.edit'), async (c) => {
  const b = bizOf(c);
  const db = c.env.DB;
  const { t, shiftDay: today } = clock(b);
  const [arrivals, reservations, stays, chart, alerts, desk, unplaced] = await Promise.all([
    all<{ id: string; guestName: string | null; roomType: string | null; roomLabels: string | null; checkIn: string; checkOut: string; channel: string | null; source: string;
      amountPaise: number | null; paidPaise: number | null; deskPaidPaise: number; heldPaise: number; problem: string | null; fromReport: number; reportDuePaise: number | null }>(db, `SELECT id, guest_name AS guestName, room_type AS roomType,
      from_report AS fromReport, report_due_paise AS reportDuePaise,
      room_labels AS roomLabels, check_in AS checkIn, check_out AS checkOut, channel, source, amount_paise AS amountPaise, paid_paise AS paidPaise, desk_paid_paise AS deskPaidPaise, problem,
      (SELECT coalesce(sum(d.amount_paise), 0) FROM desk_advances d WHERE d.status = 'held' AND (d.booking_id = bk.id OR d.booking_id = bk.match_id)) AS heldPaise
      FROM bookings bk WHERE business_id = ? AND status IN ('approved', 'new') AND unplaced = 0 AND check_in <= ? AND check_out > ? AND stay_id IS NULL
      AND NOT (bk.source = 'mmt' AND EXISTS (SELECT 1 FROM bookings m WHERE m.id = bk.match_id AND m.status <> 'cancelled' AND m.stay_id IS NULL)) ORDER BY guest_name`, b.id, today, today),
    all<{ id: string; guestName: string; checkIn: string; checkOut: string; lines: string; status: string; holdUntil: number | null; totalPaise: number; source: string; heldPaise: number }>(db,
      `SELECT r.id, r.guest_name AS guestName, r.check_in AS checkIn, r.check_out AS checkOut, r.lines, r.status, r.hold_until AS holdUntil, r.total_paise AS totalPaise, r.source,
       (SELECT coalesce(sum(d.amount_paise), 0) FROM desk_advances d WHERE d.reservation_id = r.id AND d.status = 'held') AS heldPaise
       FROM reservations r WHERE r.business_id = ? AND r.status IN ('confirmed', 'hold') AND r.booking_id IS NULL AND r.stay_id IS NULL AND r.check_in <= ? AND r.check_out > ?`, b.id, today, today),
    all<{ id: string; room: string; guestName: string; checkIn: string; plan: string | null; accountId: string; balancePaise: number }>(db, `SELECT s.id, s.room, s.guest_name AS guestName,
      s.check_in AS checkIn, d.id AS accountId, s.group_stay_id AS groupStayId,
      coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id), (SELECT r.check_out FROM reservations r WHERE r.id = s.reservation_id)) AS plan,
      coalesce((SELECT sum(amount_paise) FROM debtor_entries e WHERE e.account_id = d.id), 0) AS balancePaise,
      -- More people in the room (5 Dec 2026): shown on the guest's tile as "+1 extra".
      (SELECT count(*) FROM stay_people p WHERE p.stay_id = s.id AND p.left_at IS NULL) AS extraPeople
      FROM stays s JOIN debtor_accounts d ON d.stay_id = s.id WHERE s.business_id = ? AND s.checked_out_at IS NULL ORDER BY s.room`, b.id),
    chartData(db, b, today, 1),
    notInDjubo(db, b.id, today, t),
    oldDeskPending(db, b.id, b.shift_start_hour),
    one<{ n: number }>(db, "SELECT count(*) AS n FROM bookings WHERE business_id = ? AND status = 'new' AND unplaced = 1", b.id),
  ]);
  const live = reservations.filter((r) => !(r.status === 'hold' && (r.holdUntil ?? 0) < t));
  const rooms = chart.sections.reduce((n, s) => n + s.rooms.length, 0);
  const busy = new Set(chart.bars.map((x) => x.room)).size;
  // Free tonight, rooms and beds apart (owner, 1 Dec 2026): now (a guest due out today still holds the room), and after
  // today's check-outs (their room is free tonight unless someone is booked in it), with the rooms behind the difference.
  const isRoom = new Set(chart.sections.filter((s) => s.kind === 'rooms').flatMap((s) => s.rooms));
  const planOf = new Map(stays.map((s) => [s.id, s.plan]));
  const leavingBar = (x: Bar) => x.kind === 'occ' && x.ref.type === 'stay' && (planOf.get(x.ref.id) ?? null) !== null && planOf.get(x.ref.id)! <= today;
  const busyNow = new Set(chart.bars.map((x) => x.room));
  const busyAfter = new Set(chart.bars.filter((x) => !leavingBar(x)).map((x) => x.room));
  const allUnits = chart.sections.flatMap((s) => s.rooms);
  const split = (busySet: Set<string>) => ({ rooms: allUnits.filter((u) => isRoom.has(u) && !busySet.has(u)).length, beds: allUnits.filter((u) => !isRoom.has(u) && !busySet.has(u)).length });
  // Every room and bed free tonight after today's check-outs: empty now, or held by a guest due out today.
  const freeing = allUnits.filter((u) => !busyAfter.has(u)).map((u) => {
    const bar = chart.bars.find((x) => x.room === u && leavingBar(x));
    return { room: u, bed: !isRoom.has(u), guest: bar?.guest ?? null, stayId: bar?.ref.id ?? null };
  });
  // Rent maybe counted twice (26 Nov 2026): an extra night added by hand on a stay (or its group) that Djubo also sent as an
  // extension booking. Shown until the hand-added rent is taken off.
  const rentTwiceP = all<{ stayId: string; room: string; guestName: string; handPaise: number; refs: string }>(db, `
    SELECT s.id AS stayId, s.room, s.guest_name AS guestName,
      (SELECT sum(e.amount_paise) FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id JOIN stays m ON m.id = a.stay_id
        WHERE (m.id = s.id OR m.group_stay_id = s.id) AND e.kind = 'room_rent' AND e.booking_id IS NULL) AS handPaise,
      (SELECT group_concat(k.ext_ref, ', ') FROM bookings k JOIN stays m ON m.id = k.stay_id WHERE (m.id = s.id OR m.group_stay_id = s.id)
        AND k.status = 'checked_in' AND k.source = 'djubo' AND k.check_in > s.check_in) AS refs
    FROM stays s WHERE s.business_id = ? AND s.checked_out_at IS NULL AND s.group_stay_id IS NULL
      AND EXISTS (SELECT 1 FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id JOIN stays m ON m.id = a.stay_id
        WHERE (m.id = s.id OR m.group_stay_id = s.id) AND e.kind = 'room_rent' AND e.booking_id IS NULL AND e.amount_paise > 0 AND e.note LIKE '%extra night%')
      AND EXISTS (SELECT 1 FROM bookings k JOIN stays m ON m.id = k.stay_id WHERE (m.id = s.id OR m.group_stay_id = s.id)
        AND k.status = 'checked_in' AND k.source = 'djubo' AND k.check_in > s.check_in)`, b.id);
  // Money reception marked in Djubo (26 Nov 2026): already taken, so not to collect; it waits only for how it was paid.
  // Everything else asked at once (speed, 4 Dec 2026): these were asked one after another, ~0.7 s on the server.
  const [rentTwice, dj, held, missing, notCharged, dupes, upgrades, clashes, noShows, autoExt, formC] = await Promise.all([rentTwiceP,
    djuboPays(db, b.id, b.shift_start_hour), heldChanges(db, b.id), missingBeds(db, b.id, today), nightsNotCharged(db, b.id), doubleBookings(db, b, today),
    recentUpgrades(db, b.id, t), upgradeClashes(db, b.id, today), noShowItems(db, b.id, t),
    all<{ id: string }>(db, `SELECT DISTINCT row_id AS id FROM audit_log WHERE business_id = ? AND action = 'stay.continue'
      AND json_extract(after, '$.auto') = 1 AND created_at >= ?`, b.id, t - 86_400_000), formCPending(db, b.id, t)]);
  const djOpen = dj.pays.filter((x) => !x.settlementId);
  const sumBy = (key: 'bookingId' | 'stayId', id: string) => djOpen.filter((x) => x[key] === id).reduce((n, x) => n + x.amountPaise, 0);
  // From Djubo's daily report with no total yet (24 Nov 2026): what the report says is still to collect.
  const due = (a: (typeof arrivals)[number]) => Math.max(0, (a.fromReport && a.amountPaise === null ? Math.max(0, (a.reportDuePaise ?? 0) - a.heldPaise)
    : Math.max(0, (a.amountPaise ?? 0) - Math.max(0, (a.paidPaise ?? 0) - a.deskPaidPaise) - a.heldPaise)) - sumBy('bookingId', a.id));
  const stayDjubo = (id: string) => sumBy('stayId', id);
  const toCollect = arrivals.reduce((n, a) => n + due(a), 0) + live.reduce((n, r) => n + Math.max(0, r.totalPaise - r.heldPaise), 0)
    + stays.reduce((n, s) => n + Math.max(0, s.balancePaise - stayDjubo(s.id)), 0);
  return c.json({
    today,
    arrivals: [...arrivals.map((a) => ({ ...a, kind: 'booking', duePaise: due(a), djuboPaise: sumBy('bookingId', a.id) })),
      ...live.map((r) => ({ id: r.id, kind: 'reservation', guestName: r.guestName, checkIn: r.checkIn, checkOut: r.checkOut, status: r.status, source: r.source,
        rooms: (JSON.parse(r.lines) as { type: string; rooms: number; roomNames?: string[] }[]).map((l) => `${l.type}${l.roomNames?.length ? ` ${l.roomNames.join(', ')}` : ` × ${l.rooms}`}`).join(' · '),
        duePaise: Math.max(0, r.totalPaise - r.heldPaise), totalPaise: r.totalPaise }))],
    inHouse: stays.map((s) => ({ ...s, djuboPaise: stayDjubo(s.id) })),
    leaving: stays.filter((s) => s.plan && s.plan <= today).map((s) => ({ ...s, djuboPaise: stayDjubo(s.id) })),
    djubo: { open: djOpen, today: dj.pays.filter((x) => x.day === today), lowered: dj.lowered },
    // Booking changes from Djubo or MakeMyTrip waiting for a person (26 Nov 2026).
    held,
    // A booking's rooms or beds not all in the POS (26 Nov 2026).
    missingBeds: missing,
    // Nights a guest stays that no rent covers (26 Nov 2026: extensions are made in Djubo).
    nightsNotCharged: notCharged,
    // A room booked twice in Djubo (1 Dec 2026).
    dupes,
    // Room changes on arrival (2 Dec 2026): the last two days', and any OTA room checked in although the guest moved.
    upgrades,
    upgradeClashes: clashes,
    // Djubo's No Shows that need a person (2 Dec 2026): confirm "Did not arrive", or a guest in house here.
    noShows,
    // Stays extended by themselves from Djubo in the last day (1 Dec 2026): shown on the guest's tile.
    autoExtended: autoExt.map((x) => x.id),
    stats: { arriving: arrivals.length + live.length, inHouse: stays.length, leaving: stays.filter((s) => s.plan && s.plan <= today).length, freeTonight: Math.max(0, rooms - busy), toCollectPaise: toCollect,
      freeNow: split(busyNow), freeAfter: split(busyAfter), freeing },
    alerts: { notInDjubo: alerts, formC, deskToTake: desk.filter((d) => d.status !== 'checked_in').length, unplaced: unplaced?.n ?? 0,
      djuboToMode: djOpen.length, djuboLowered: dj.lowered.length, rentTwice: rentTwice.filter((x) => x.handPaise > 0) },
  });
});

// ---------- rates per room type (a manager sets them)

async function ratesOf(db: DB, bid: string): Promise<Record<string, number>> {
  const r = await one<{ r: string }>(db, 'SELECT room_rates AS r FROM businesses WHERE id = ?', bid);
  try { return JSON.parse(r?.r ?? '{}'); } catch { return {}; }
}

frontDeskRoutes.put(`${B}/frontdesk/rates`, requireAction('stays.edit'), async (c) => {
  if (!isManager(c)) fail(403, 'A manager or owner sets room rates.');
  const bid = c.get('businessId');
  const data = await body(c);
  const types = roomsOf(bizOf(c)).map((s) => s.name);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries((data.rates ?? {}) as Record<string, unknown>)) {
    if (!types.includes(k)) fail(400, `"${k}" is not a room type in Settings.`);
    if (v === '' || v === null || v === undefined) continue;
    const p = typeof v === 'string' ? parsePaise(v) : null;
    if (p === null || p <= 0) fail(400, `Rate for ${k} must be an amount in rupees.`);
    out[k] = p;
  }
  const before = await ratesOf(c.env.DB, bid);
  await c.env.DB.batch([
    stmt(c.env.DB, 'UPDATE businesses SET room_rates = ? WHERE id = ?', JSON.stringify(out), bid),
    audit(c.env.DB, bid, c.get('staff').id, 'frontdesk.rates', 'businesses', bid, before, out),
  ]);
  return c.json({ rates: out });
});

// ---------- rooms out of order

frontDeskRoutes.post(`${B}/frontdesk/blocks`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const data = await body(c);
  const b = bizOf(c);
  const room = text(data, 'room', 'Room', { max: 40 })!;
  if (!roomsOf(b).some((s) => s.rooms.includes(room))) fail(400, 'Choose a room or bed from the chart.');
  const from = typeof data.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.from) ? data.from : fail(400, 'From must be a date.');
  const to = typeof data.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.to) ? data.to : fail(400, 'Last night must be a date.');
  if (to < from) fail(400, 'The last night is before the first.');
  const note = text(data, 'note', 'Why it is out of order', { max: 80 })!;
  const id = newId();
  await c.env.DB.batch([
    stmt(c.env.DB, 'INSERT INTO room_blocks (id, business_id, room, from_day, to_day, note, by_staff, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, bid, room, from, to, note, c.get('staff').id, now()),
    audit(c.env.DB, bid, c.get('staff').id, 'frontdesk.block', 'room_blocks', id, null, { room, from, to, note }),
  ]);
  return c.json({ id }, 201);
});

frontDeskRoutes.delete(`${B}/frontdesk/blocks/:id`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const id = c.req.param('id');
  const x = await one(c.env.DB, 'SELECT room, from_day, to_day, note FROM room_blocks WHERE id = ? AND business_id = ?', isUuid(id) ? id : null, bid);
  if (!x) fail(404, 'Not found.');
  await c.env.DB.batch([stmt(c.env.DB, 'DELETE FROM room_blocks WHERE id = ?', id), audit(c.env.DB, bid, c.get('staff').id, 'frontdesk.unblock', 'room_blocks', id, x, null)]);
  return c.json({ ok: true });
});

// ---------- reservations made at the desk

const SOURCES = ['Walk-in', 'Phone', 'WhatsApp', 'Instagram', 'Travel agent', 'Corporate', 'Website', 'Other'];

const resOut = (r: Record<string, unknown> & { lines: string; phone: string }) => ({ ...r, lines: JSON.parse(r.lines), phone: r.phone });

const RES_COLS = `r.id, r.guest_name AS guestName, r.phone, r.email, r.city, r.nationality, r.company, r.gstin, r.check_in AS checkIn, r.check_out AS checkOut,
  r.arrival_time AS arrivalTime, r.lines, r.meal_plan AS mealPlan, r.extras, r.source, r.requests, r.staff_note AS staffNote, r.policy, r.status, r.hold_until AS holdUntil,
  r.total_paise AS totalPaise, r.booking_id AS bookingId, r.stay_id AS stayId, r.created_at AS createdAt, r.cancel_reason AS cancelReason, s.name AS madeBy, k.ext_ref AS bookingRef,
  (SELECT coalesce(sum(d.amount_paise), 0) FROM desk_advances d WHERE d.reservation_id = r.id AND d.status IN ('held', 'applied')) AS advancePaise`;

frontDeskRoutes.get(`${B}/reservations`, requireAction('stays.edit'), async (c) => {
  const b = bizOf(c);
  const today = clock(b).shiftDay;
  const q = (c.req.query('q') ?? '').trim().toLowerCase();
  const like = `%${q}%`;
  const digits = q.replace(/\D/g, '');
  const [reservations, bookings] = await Promise.all([
    all<Record<string, unknown> & { lines: string; phone: string }>(c.env.DB, `SELECT ${RES_COLS} FROM reservations r LEFT JOIN staff s ON s.id = r.made_by LEFT JOIN bookings k ON k.id = r.booking_id
      WHERE r.business_id = ? AND (? = '' AND r.check_out >= ? OR ? <> '' AND (lower(r.guest_name) LIKE ? OR (? <> '' AND r.phone LIKE ?)))
      ORDER BY r.check_in, r.guest_name LIMIT 300`, b.id, q, addDays(today, -1), q, like, digits, `%${digits}%`),
    all<Record<string, unknown>>(c.env.DB, `SELECT k.id, k.source, k.ext_ref AS extRef, k.guest_name AS guestName, k.phone, k.room_type AS roomType, k.room_labels AS roomLabels, k.rooms,
      k.check_in AS checkIn, k.check_out AS checkOut, k.amount_paise AS amountPaise, k.paid_paise AS paidPaise, k.desk_paid_paise AS deskPaidPaise, k.status, k.problem, k.channel,
      k.unplaced, k.stay_id AS stayId, k.ota_ref AS otaRef, k.entered_by AS enteredBy,
      (SELECT coalesce(sum(d.amount_paise), 0) FROM desk_advances d WHERE d.status = 'held' AND (d.booking_id = k.id OR d.booking_id = k.match_id)) AS heldPaise,
      k.created_at AS createdAt, m.mailAt, m.mailFirstAt, coalesce(m.mailCount, 0) AS mailCount
      FROM bookings k
      -- When its emails came (28 Nov 2026, Reservations sorted by the latest email): its own and its MakeMyTrip twin's.
      LEFT JOIN (SELECT coalesce(t.match_id, t.id) AS kid, max(v.received_at) AS mailAt, min(v.received_at) AS mailFirstAt, count(*) AS mailCount
        FROM booking_versions v JOIN bookings t ON t.id = v.booking_id WHERE v.business_id = ? GROUP BY coalesce(t.match_id, t.id)) m ON m.kid = k.id
      WHERE k.business_id = ? AND NOT (k.source = 'mmt' AND k.match_id IS NOT NULL)
      AND (? = '' AND k.check_out >= ? OR ? <> '' AND (lower(k.guest_name) LIKE ? OR lower(k.ext_ref) LIKE ? OR lower(coalesce(k.ota_ref, '')) LIKE ? OR (? <> '' AND k.phone LIKE ?)))
      ORDER BY k.check_in, k.guest_name LIMIT 300`, b.id, b.id, q, addDays(today, -1), q, like, like, like, digits, `%${digits}%`),
  ]);
  const masked = (p: unknown) => (typeof p === 'string' && p ? `••••${p.slice(-4)}` : null);
  return c.json({ today, now: now(), reservations: reservations.map((r) => ({ ...resOut(r), phone: masked(r.phone) })), bookings: bookings.map((k) => ({ ...k, phone: masked(k.phone) })) });
});

frontDeskRoutes.get(`${B}/reservations/:id`, requireAction('stays.edit'), async (c) => {
  const id = c.req.param('id');
  const r = await one<Record<string, unknown> & { lines: string; phone: string }>(c.env.DB, `SELECT ${RES_COLS} FROM reservations r LEFT JOIN staff s ON s.id = r.made_by
    LEFT JOIN bookings k ON k.id = r.booking_id WHERE r.id = ? AND r.business_id = ?`, isUuid(id) ? id : null, c.get('businessId'));
  if (!r) fail(404, 'Reservation not found.');
  return c.json({ reservation: resOut(r) });
});

/** Reads and checks a reservation as typed: dates, rooms per type (free on those nights), guest, rate and total. */
async function readReservation(c: Context<AppEnv>, data: Record<string, unknown>, editing: { id: string; checkIn: string } | null = null) {
  const b = bizOf(c);
  const db = c.env.DB;
  const { shiftDay: today } = clock(b);
  const checkIn = typeof data.checkIn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.checkIn) ? data.checkIn : fail(400, 'Check-in must be a date.');
  const checkOut = typeof data.checkOut === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.checkOut) ? data.checkOut : fail(400, 'Check-out must be a date.');
  if (checkOut <= checkIn) fail(400, 'Check-out must be after check-in.');
  if (checkIn < today && checkIn !== editing?.checkIn) fail(400, 'Check-in cannot be before today.');
  const n = nights(checkIn, checkOut);
  if (!Array.isArray(data.lines) || !data.lines.length || data.lines.length > 10) fail(400, 'Choose at least one room.');
  const free = await freeRooms(db, b, checkIn, checkOut, editing?.id ?? null);
  const rates = await ratesOf(db, b.id);
  const lines: { type: string; rooms: number; roomNames: string[]; adults: number; children: number; ratePaise: number }[] = [];
  let lowRate = false;
  for (const raw of data.lines as Record<string, unknown>[]) {
    const f = free.find((x) => x.type === raw?.type);
    if (!f) fail(400, `"${String(raw?.type)}" is not a room type in Settings.`);
    const roomNames = Array.isArray(raw.roomNames) ? [...new Set(raw.roomNames.map(String))] : [];
    const rooms = roomNames.length || Number(raw.rooms);
    if (!Number.isInteger(rooms) || rooms < 1 || rooms > 30) fail(400, `${f.type}: how many ${f.kind === 'dorms' ? 'beds' : 'rooms'}?`);
    for (const r of roomNames) if (!f.freeRooms.includes(r)) fail(409, `${r} is not free on those nights.`);
    if (rooms > f.freeCount) fail(409, `${f.type}: only ${f.freeCount} free on those nights.`);
    const adults = Number(raw.adults);
    const children = Number(raw.children ?? 0);
    if (!Number.isInteger(adults) || adults < 1 || adults > 99) fail(400, `${f.type}: how many adults?`);
    if (!Number.isInteger(children) || children < 0 || children > 99) fail(400, `${f.type}: children must be a number.`);
    const rate = typeof raw.rate === 'string' ? parsePaise(raw.rate) : null;
    if (rate === null || rate <= 0) fail(400, `${f.type}: the rate per night must be an amount in rupees.`);
    // Below the room type's rate by more than the cashier's discount limit: a manager approves, as with food.
    const rack = rates[f.type];
    if (rack && (rack - rate) * 10000 > rack * b.disc_limit_bp) lowRate = true;
    lines.push({ type: f.type, rooms, roomNames, adults, children, ratePaise: rate });
  }
  const phone = phoneKey(data.phone);
  if (!phone) fail(400, "Add the guest's mobile number.");
  const hold = data.status === 'hold';
  const holdHours = Number(data.holdHours ?? HOLD_HOURS);
  if (hold && (!Number.isFinite(holdHours) || holdHours <= 0 || holdHours > 72)) fail(400, 'Hold for 1 to 72 hours.');
  const source = typeof data.source === 'string' && SOURCES.includes(data.source) ? data.source : fail(400, 'Say how it was booked.');
  const gstin = text(data, 'gstin', 'GSTIN', { optional: true, max: 15 })?.toUpperCase() ?? null;
  if (gstin && !/^\d{2}[A-Z0-9]{13}$/.test(gstin)) fail(400, 'GSTIN has 15 characters, starting with 2 digits.');
  return {
    checkIn, checkOut, nights: n, lines, lowRate, phone, hold, holdHours, source, gstin,
    guest: text(data, 'guestName', 'Guest name', { max: 80 })!,
    email: text(data, 'email', 'Email', { optional: true, max: 120 }),
    city: text(data, 'city', 'City', { optional: true, max: 60 }),
    nationality: text(data, 'nationality', 'Nationality', { optional: true, max: 40 }),
    company: text(data, 'company', 'Company', { optional: true, max: 80 }),
    arrivalTime: text(data, 'arrivalTime', 'Arrival time', { optional: true, max: 30 }),
    mealPlan: text(data, 'mealPlan', 'Meal plan', { optional: true, max: 40 }),
    extras: text(data, 'extras', 'Extras', { optional: true, max: 120 }),
    requests: text(data, 'requests', 'Special requests', { optional: true, max: 300 }),
    staffNote: text(data, 'staffNote', 'Note for staff', { optional: true, max: 300 }),
    policy: text(data, 'policy', 'Cancellation', { optional: true, max: 60 }),
    totalPaise: lines.reduce((s, l) => s + l.ratePaise * l.rooms * n, 0),
  };
}

frontDeskRoutes.post(`${B}/reservations`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const data = await body(c);
  const r = await readReservation(c, data);
  const approver = r.lowRate ? await approval(c, data, 'A rate below the room rate', { key: 'low_rate' }) : null;
  const withMoney = Array.isArray(data.payments) && data.payments.length > 0;
  if (withMoney) await checkReceiptPayments(c, data.payments);
  const t = now();
  const id = newId();
  const note = approver && !isManager(c) ? `${r.staffNote ? `${r.staffNote} · ` : ''}Rate approved by ${approver.name}` : r.staffNote;
  await db.batch([
    stmt(db, `INSERT INTO reservations (id, business_id, guest_name, phone, email, city, nationality, company, gstin, check_in, check_out, arrival_time, lines, meal_plan, extras,
        source, requests, staff_note, policy, status, hold_until, total_paise, remind_from, made_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, bid, r.guest, r.phone, r.email, r.city, r.nationality, r.company, r.gstin, r.checkIn, r.checkOut, r.arrivalTime, JSON.stringify(r.lines), r.mealPlan, r.extras,
      r.source, r.requests, note, r.policy, r.hold ? 'hold' : 'confirmed', r.hold ? t + r.holdHours * 3_600_000 : null, r.totalPaise, t, c.get('staff').id, t),
    audit(db, bid, c.get('staff').id, 'reservation.create', 'reservations', id, null, { guest: r.guest, checkIn: r.checkIn, checkOut: r.checkOut, totalPaise: r.totalPaise }),
  ]);
  const adv = withMoney ? await deskAdvance(c, { payments: data.payments }, { id, guest: r.guest, phone: r.phone, checkIn: r.checkIn, checkOut: r.checkOut }) : null;
  if (adv && r.hold) await stmt(db, "UPDATE reservations SET status = 'confirmed', hold_until = NULL WHERE id = ? AND status = 'hold'", id).run();
  return c.json({ id, totalPaise: r.totalPaise, receipt: adv?.receipt ?? null }, 201);
});

async function openReservation(c: Context<AppEnv>) {
  const id = c.req.param('id');
  const r = await one<{ id: string; status: string; guest_name: string; phone: string; check_in: string; check_out: string; stay_id: string | null }>(c.env.DB,
    'SELECT id, status, guest_name, phone, check_in, check_out, stay_id FROM reservations WHERE id = ? AND business_id = ?', isUuid(id) ? id : null, c.get('businessId'));
  if (!r) fail(404, 'Reservation not found.');
  return r;
}

// An advance on a reservation made here, later.
frontDeskRoutes.post(`${B}/reservations/:id/advance`, requireAction('debtors.receive'), async (c) => {
  const r = await openReservation(c);
  if (r.status === 'cancelled' || r.stay_id) fail(409, r.status === 'cancelled' ? 'This reservation was cancelled.' : 'This guest is checked in: take it on the room bill.');
  const adv = await deskAdvance(c, await body(c), { id: r.id, guest: r.guest_name, phone: r.phone, checkIn: r.check_in, checkOut: r.check_out });
  if (r.status === 'hold') await stmt(c.env.DB, "UPDATE reservations SET status = 'confirmed', hold_until = NULL WHERE id = ? AND status = 'hold'", r.id).run();
  return c.json(adv, 201);
});

// Changing a reservation made here (25 Nov 2026): dates, rooms, rate, guest, notes. Checked again for free rooms, without
// counting its own. Its advances stay with it. If Djubo already has it, Djubo must be changed too (said on screen).
frontDeskRoutes.put(`${B}/reservations/:id`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const cur = await openReservation(c);
  if (cur.status === 'cancelled' || cur.stay_id) fail(409, cur.status === 'cancelled' ? 'This reservation was cancelled.' : 'This guest is checked in: change the stay instead.');
  if (cur.status === 'linked') fail(409, "Djubo has this booking now: change it in Djubo, and its revised mail brings the change here.");
  const data = await body(c);
  const r = await readReservation(c, data, { id: cur.id, checkIn: cur.check_in });
  const approver = r.lowRate ? await approval(c, data, 'A rate below the room rate', { key: 'low_rate' }) : null;
  const before = await one(db, 'SELECT guest_name, phone, check_in, check_out, lines, total_paise, status FROM reservations WHERE id = ?', cur.id);
  const status = cur.status === 'linked' ? 'linked' : r.hold ? 'hold' : 'confirmed';
  await db.batch([
    stmt(db, `UPDATE reservations SET guest_name = ?, phone = ?, email = ?, city = ?, nationality = ?, company = ?, gstin = ?, check_in = ?, check_out = ?, arrival_time = ?, lines = ?,
        meal_plan = ?, extras = ?, source = ?, requests = ?, staff_note = ?, policy = ?, status = ?, hold_until = CASE WHEN ? = 'hold' THEN coalesce(hold_until, ?) ELSE NULL END, total_paise = ? WHERE id = ?`,
      r.guest, r.phone, r.email, r.city, r.nationality, r.company, r.gstin, r.checkIn, r.checkOut, r.arrivalTime, JSON.stringify(r.lines), r.mealPlan, r.extras, r.source, r.requests,
      approver && !isManager(c) ? `${r.staffNote ? `${r.staffNote} · ` : ''}Rate approved by ${approver.name}` : r.staffNote, r.policy, status, status, now() + r.holdHours * 3_600_000, r.totalPaise, cur.id),
    stmt(db, 'UPDATE desk_advances SET check_in = ?, phone = ? WHERE reservation_id = ? AND status = \'held\'', r.checkIn, r.phone, cur.id),
    audit(db, bid, c.get('staff').id, 'reservation.change', 'reservations', cur.id, before, { checkIn: r.checkIn, checkOut: r.checkOut, totalPaise: r.totalPaise }),
  ]);
  return c.json({ id: cur.id, totalPaise: r.totalPaise, inDjubo: cur.status === 'linked' });
});

// Entered in Djubo, mail not here yet: remind again in 15 minutes.
frontDeskRoutes.post(`${B}/reservations/:id/remind-later`, requireAction('stays.edit'), async (c) => {
  const r = await openReservation(c);
  await stmt(c.env.DB, 'UPDATE reservations SET remind_from = ? WHERE id = ?', now(), r.id).run();
  return c.json({ ok: true });
});

// Hold to confirmed (the guest said yes without paying yet).
frontDeskRoutes.post(`${B}/reservations/:id/confirm`, requireAction('stays.edit'), async (c) => {
  const r = await openReservation(c);
  if (r.status !== 'hold') fail(409, 'Only a hold can be confirmed.');
  await stmt(c.env.DB, "UPDATE reservations SET status = 'confirmed', hold_until = NULL WHERE id = ?", r.id).run();
  return c.json({ ok: true });
});

frontDeskRoutes.post(`${B}/reservations/:id/cancel`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const r = await openReservation(c);
  if (r.status === 'cancelled') fail(409, 'Already cancelled.');
  if (r.stay_id) fail(409, 'This guest is checked in.');
  const data = await body(c);
  const reason = text(data, 'reason', 'A reason for cancelling', { max: 120 })!;
  await c.env.DB.batch([
    stmt(c.env.DB, "UPDATE reservations SET status = 'cancelled', cancel_reason = ? WHERE id = ?", reason, r.id),
    audit(c.env.DB, bid, c.get('staff').id, 'reservation.cancel', 'reservations', r.id, null, { reason }),
  ]);
  const held = await one<{ n: number }>(c.env.DB, "SELECT count(*) AS n FROM desk_advances WHERE reservation_id = ? AND status = 'held'", r.id);
  return c.json({ ok: true, advanceToRefund: (held?.n ?? 0) > 0 });
});

/** A reservation made here, matched by phone and check-in, once Djubo's mail for it arrives. */
export async function linkReservation(db: DB, bid: string, bookingId: string, phone: string | null, checkIn: string | undefined) {
  if (!phone || !checkIn) return;
  await stmt(db, `UPDATE reservations SET status = 'linked', booking_id = ? WHERE business_id = ? AND status IN ('confirmed', 'hold') AND booking_id IS NULL
    AND phone = ? AND check_in = ?`, bookingId, bid, phone, checkIn).run();
  // Its advances follow the booking.
  await stmt(db, `UPDATE desk_advances SET booking_id = ? WHERE business_id = ? AND status = 'held' AND booking_id IS NULL
    AND reservation_id IN (SELECT id FROM reservations WHERE booking_id = ?)`, bookingId, bid, bookingId).run();
}
