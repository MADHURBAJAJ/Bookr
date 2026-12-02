// A stay's bookings as one guest (1 Dec 2026). A group (rooms or beds checked in together) is billed on its first room;
// before 1 Dec, Continue could join a booking to a bed inside the group, so its booking and money sit on that bed. The
// room bill and the checks read every bed of the group, so such a booking is never missed. Also each booking's changes,
// email by email, in plain words: what changed and who changed it.
import { all, type DB } from '../../src/db';
import type { ReadBooking } from './booking-readers';

export type GroupBed = { id: string; room: string; accountId: string | null; head: boolean };

/** The first room and every bed checked in with it (in house or not), first room first. */
export async function groupBeds(db: DB, headId: string): Promise<GroupBed[]> {
  const rows = await all<{ id: string; room: string; account_id: string | null; head: number }>(db, `SELECT s.id, s.room, (SELECT d.id FROM debtor_accounts d WHERE d.stay_id = s.id) AS account_id,
      s.id = ?1 AS head FROM stays s WHERE s.id = ?1 OR s.group_stay_id = ?1 ORDER BY s.id <> ?1, s.room`, headId);
  return rows.map((r) => ({ id: r.id, room: r.room, accountId: r.account_id, head: !!r.head }));
}

export type StayBooking = {
  id: string; extRef: string; source: string; channel: string | null; guestName: string | null; roomType: string | null; roomLabels: string | null; rooms: number | null;
  guests: number | null; checkIn: string | null; checkOut: string | null; amountPaise: number | null; paidPaise: number | null; deskPaidPaise: number; mealPlan: string | null;
  bookedAt: string | null; changedAt: string | null; enteredBy: string | null; otaRef: string | null; pnr: string | null; requests: string | null; fromReport: number;
  reportDuePaise: number | null; status: string; noShowAt: number | null;
  /** Upgraded on arrival (2 Dec 2026): the Direct booking it was changed to, and when Djubo marked it No Show. */
  upgradedTo: string | null; djNoShowAt: number | null;
  /** The bed it is joined to, when that is not the group's first room (joined before 1 Dec 2026). */
  bed: string | null;
};

/** Every booking on the group's beds, by first night; an OTA's copy of a Djubo booking is left out (Djubo's is shown). */
export async function stayBookings(db: DB, bid: string, beds: GroupBed[]): Promise<StayBooking[]> {
  const ids = beds.map((b) => b.id);
  if (!ids.length) return [];
  const rows = await all<StayBooking & { stayId: string; matchId: string | null }>(db, `SELECT k.id, k.ext_ref AS extRef, k.source, k.channel, k.guest_name AS guestName, k.room_type AS roomType,
      k.room_labels AS roomLabels, k.rooms, k.guests, k.check_in AS checkIn, k.check_out AS checkOut, k.amount_paise AS amountPaise, k.paid_paise AS paidPaise,
      coalesce(k.desk_paid_paise, 0) AS deskPaidPaise, k.meal_plan AS mealPlan, k.booked_at AS bookedAt, k.changed_at AS changedAt, k.entered_by AS enteredBy, k.ota_ref AS otaRef,
      k.pnr, k.requests, k.from_report AS fromReport, k.report_due_paise AS reportDuePaise, k.status, k.no_show_at AS noShowAt, k.upgraded_to AS upgradedTo, k.dj_no_show_at AS djNoShowAt, k.stay_id AS stayId, k.match_id AS matchId
    FROM bookings k WHERE k.business_id = ? AND k.stay_id IN (SELECT value FROM json_each(?)) ORDER BY k.check_in, k.source = 'djubo' DESC, k.ext_ref`, bid, JSON.stringify(ids));
  const djubo = new Set(rows.filter((r) => r.source === 'djubo').map((r) => r.id));
  const head = beds.find((b) => b.head)?.id;
  return rows.filter((r) => r.source === 'djubo' || !(r.matchId && djubo.has(r.matchId)))
    .map(({ stayId, matchId: _m, ...r }) => ({ ...r, bed: stayId === head ? null : beds.find((b) => b.id === stayId)?.room ?? null }));
}

export type Change = { what: 'room' | 'dates' | 'guests' | 'total' | 'paid' | 'type' | 'name'; from: string; to: string };
export type BookingEvent = {
  at: number; extRef: string; by: string | null;
  kind: 'booked' | 'changed' | 'cancelled' | 'joined' | 'upgraded';
  /** booked: what it was booked as. */
  booked?: { rooms: string | null; checkIn: string | null; checkOut: string | null; guests: number | null; amountPaise: number | null; paidPaise: number | null };
  changes?: Change[];
  /** joined: the beds it joined, and whether it joined by itself. */
  beds?: string[]; auto?: boolean;
};

const rupees = (p: number | null | undefined) => (p == null ? '—' : `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const labels = (x: ReadBooking) => (x.roomLabels ?? []).map((t) => t.trim()).filter(Boolean).sort().join(', ');
const span = (x: ReadBooking) => (x.checkIn ? `${x.checkIn} → ${x.checkOut ?? ''}` : '');

/** What one email changed against the one before it; nothing when it only repeats it. */
export function diffBooking(a: ReadBooking, b: ReadBooking): Change[] {
  const out: Change[] = [];
  if (labels(a) !== labels(b) && labels(b)) out.push({ what: 'room', from: labels(a) || 'none', to: labels(b) });
  if (span(a) !== span(b) && span(b)) out.push({ what: 'dates', from: span(a) || 'none', to: span(b) });
  if ((a.guests ?? null) !== (b.guests ?? null) && b.guests != null) out.push({ what: 'guests', from: String(a.guests ?? '—'), to: String(b.guests) });
  if ((a.roomType ?? '') !== (b.roomType ?? '') && b.roomType) out.push({ what: 'type', from: a.roomType ?? '—', to: b.roomType });
  if ((a.amountPaise ?? null) !== (b.amountPaise ?? null) && b.amountPaise != null) out.push({ what: 'total', from: rupees(a.amountPaise), to: rupees(b.amountPaise) });
  if ((a.paidPaise ?? null) !== (b.paidPaise ?? null)) out.push({ what: 'paid', from: rupees(a.paidPaise), to: rupees(b.paidPaise) });
  if ((a.guestName ?? '') !== (b.guestName ?? '') && b.guestName && a.guestName) out.push({ what: 'name', from: a.guestName, to: b.guestName });
  return out;
}

/** The bookings' history, oldest first: booked, each change, cancelled, and when each joined this stay. */
export async function bookingEvents(db: DB, bid: string, bookings: { id: string; extRef: string }[], beds: GroupBed[]): Promise<BookingEvent[]> {
  if (!bookings.length) return [];
  const vs = await all<{ booking_id: string; order_at: number; data: string }>(db, `SELECT booking_id, order_at, data FROM booking_versions
    WHERE business_id = ? AND status = 'applied' AND booking_id IN (SELECT value FROM json_each(?)) ORDER BY order_at, received_at`, bid, JSON.stringify(bookings.map((k) => k.id)));
  const out: BookingEvent[] = [];
  for (const k of bookings) {
    let prev: ReadBooking | null = null;
    for (const v of vs.filter((x) => x.booking_id === k.id)) {
      const x = JSON.parse(v.data) as ReadBooking;
      const by = x.enteredBy && x.enteredBy !== 'System' ? x.enteredBy : null;
      if (!prev) out.push({ at: v.order_at, extRef: k.extRef, by, kind: 'booked', booked: { rooms: labels(x) || null, checkIn: x.checkIn ?? null, checkOut: x.checkOut ?? null,
        guests: x.guests ?? null, amountPaise: x.amountPaise ?? null, paidPaise: x.paidPaise ?? null } });
      else if (x.cancelled && !prev.cancelled) out.push({ at: v.order_at, extRef: k.extRef, by, kind: 'cancelled' });
      else { const changes = diffBooking(prev, x); if (changes.length) out.push({ at: v.order_at, extRef: k.extRef, by, kind: 'changed', changes }); }
      prev = x;
    }
  }
  // Upgraded on arrival (2 Dec 2026): marked No Show in Djubo for the new room's booking.
  const ups = await all<{ ext_ref: string; dj_no_show_at: number; to: string | null }>(db, `SELECT k.ext_ref, k.dj_no_show_at, (SELECT n.ext_ref FROM bookings n WHERE n.id = k.upgraded_to) AS "to"
    FROM bookings k WHERE k.id IN (SELECT value FROM json_each(?)) AND k.upgraded_to IS NOT NULL AND k.dj_no_show_at IS NOT NULL`, JSON.stringify(bookings.map((k) => k.id)));
  for (const u of ups) out.push({ at: u.dj_no_show_at, extRef: u.ext_ref, by: null, kind: 'upgraded', changes: u.to ? [{ what: 'room', from: 'No Show in Djubo', to: `upgraded on arrival (${u.to})` }] : [] });
  // Joined to the stay by Continue or by itself (an extension), from the audit log.
  const room = new Map(beds.map((b) => [b.id, b.room]));
  const joins = await all<{ row_id: string; created_at: number; after: string }>(db, `SELECT row_id, created_at, after FROM audit_log WHERE business_id = ? AND action = 'stay.continue'
    AND row_id IN (SELECT value FROM json_each(?)) ORDER BY created_at`, bid, JSON.stringify(beds.map((b) => b.id)));
  const byRef = new Map<string, BookingEvent>();
  for (const j of joins) {
    let a: { booking?: string; auto?: boolean } = {};
    try { a = JSON.parse(j.after) as typeof a; } catch { continue; }
    if (!a.booking || !bookings.some((k) => k.extRef === a.booking)) continue;
    const e = byRef.get(a.booking) ?? { at: j.created_at, extRef: a.booking, by: null, kind: 'joined' as const, beds: [], auto: !!a.auto };
    if (!e.beds!.includes(room.get(j.row_id) ?? '')) e.beds!.push(room.get(j.row_id) ?? '');
    byRef.set(a.booking, e);
  }
  out.push(...byRef.values());
  return out.sort((a, z) => a.at - z.at);
}
