// Extensions that join by themselves (owner, 1 Dec 2026). Guests extend with an advance in Djubo, so the extension is a
// sure stay. When Djubo's booking for tonight names exactly rooms or beds the guest already has, it is joined to the stay
// by itself (as Continue would): those beds run to its last day and its rent goes on their group's bill. Anything else waits
// for the desk as before: a room change (the guest moves), beds on two bills, a booking that clashes ("booked twice"), a
// booking with no room number, or no guest found in house.
import { all, now, one, stmt, type DB } from '../../src/db';
import { continuesOf, linkStay } from './rooms';
import { doubleBookings } from './routes/frontdesk';
import { audit, clock, loadBusiness, type Business } from './util';
import type { Env } from './types';

const flat = (t: string) => t.toLowerCase().replace(/\s+/g, '');

/** The extensions of one business that can join by themselves now; joins them. Returns the booking numbers joined. */
export async function autoExtend(db: DB, b: Business, t = now()): Promise<string[]> {
  const today = clock(b, t).shiftDay;
  const cands = await all<{ id: string; ext_ref: string; phone: string | null; guest_name: string | null; check_in: string; check_out: string; room_labels: string }>(db, `
    SELECT id, ext_ref, phone, guest_name, check_in, check_out, room_labels FROM bookings WHERE business_id = ? AND source = 'djubo' AND status = 'approved'
      AND stay_id IS NULL AND unplaced = 0 AND no_show_at IS NULL AND room_labels IS NOT NULL AND trim(room_labels) <> ''
      AND check_in IS NOT NULL AND check_out IS NOT NULL AND check_in <= ? AND check_out > ? ORDER BY created_at`, b.id, today, today);
  if (!cands.length) return [];
  const clash = new Set((await doubleBookings(db, b, today)).twice.flatMap((x) => [x.a.id, x.b.id]));
  const done: string[] = [];
  for (const k of cands) {
    if (clash.has(k.id)) continue;
    const cont = (await continuesOf(db, b.id, [{ id: k.id, phone: k.phone, guestName: k.guest_name, checkIn: k.check_in }])).get(k.id);
    if (!cont?.length) continue;
    const labels = k.room_labels.split(',').map((x) => x.trim()).filter(Boolean);
    // Every room Djubo names is one the guest has, each once; and they are on one bill.
    const hits = labels.map((l) => cont.find((s) => flat(s.room) === flat(l)));
    if (hits.some((h) => !h) || new Set(hits.map((h) => h!.id)).size !== labels.length) continue;
    const bills = [...new Set(hits.map((h) => h!.billId))];
    if (bills.length !== 1) continue;
    // Still free to join: nothing joined it in the meantime.
    if (!(await one(db, "SELECT 1 FROM bookings WHERE id = ? AND status = 'approved' AND stay_id IS NULL", k.id))) continue;
    await db.batch(hits.flatMap((h) => [
      stmt(db, 'UPDATE stays SET check_out_plan = max(coalesce(check_out_plan, ?), ?) WHERE id = ?', k.check_out, k.check_out, h!.id),
      audit(db, b.id, null, 'stay.continue', 'stays', h!.id, null, { booking: k.ext_ref, till: k.check_out, auto: true }),
    ]));
    // Extra nights typed by hand before Djubo's booking came give way to it, as Continue does: nothing counted twice.
    const off = [];
    for (const h of hits) {
      const acc = await one<{ id: string }>(db, "SELECT id FROM debtor_accounts WHERE stay_id = ? AND kind = 'room'", h!.id);
      if (!acc) continue;
      const hand = (await one<{ s: number }>(db, `SELECT coalesce(sum(amount_paise), 0) AS s FROM debtor_entries WHERE account_id = ? AND kind = 'room_rent'
        AND booking_id IS NULL AND lower(note) LIKE 'room rent · % extra night%'`, acc.id))!.s;
      if (hand > 0) off.push(stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, at) VALUES (?, ?, ?, 'room_rent', ?, ?, ?)",
        crypto.randomUUID(), b.id, acc.id, -hand, `Extra nights by hand, replaced by Djubo ${k.ext_ref}`, t));
    }
    if (off.length) await db.batch(off);
    await linkStay(db, b.id, k.id, bills[0], false);
    done.push(k.ext_ref);
  }
  return done;
}

/** Every active business (the 5-minute round). */
export async function autoExtendAll(env: Env) {
  const bids = await all<{ id: string }>(env.DB, "SELECT id FROM businesses WHERE status = 'active'");
  for (const { id } of bids) {
    const b = await loadBusiness(env.DB, id);
    if (b) await autoExtend(env.DB, b).catch((e) => console.error('auto extend', id, e));
  }
}
