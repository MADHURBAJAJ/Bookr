// A guest who changes room category on arrival (owner, 2 Dec 2026). XOXO's procedure in Djubo: mark the OTA booking No
// Show, take the difference, and make a new Direct booking for the room the guest takes. The POS reads Djubo's No Show
// email; when a Direct booking for the same guest (same phone, or same name) with the same check-in day was made within 30
// minutes of it, the OTA booking is "upgraded on arrival" to it: off Arrivals and Rooms tonight, its bed free, and its rent
// and the OTA's payment on the new room's bill (so one bill and one invoice for the whole stay). A No Show with no such
// booking is only recorded for now (the owner decides later what it should do).
import { all, now, one, stmt, type DB } from '../../src/db';
import { nameKey, syncStay } from './rooms';
import { audit } from './util';
import type { Env } from './types';

export const UPGRADE_WINDOW_MS = 30 * 60_000;
/** Djubo's subject for a booking marked No Show: "No Show - XOXO HOSTEL - XOX0022409". */
export const noShowRef = (subject: string | null | undefined) => /^\s*no[\s-]?show\b.*?-\s*([A-Z]{2,}\d{4,})\s*$/i.exec(subject ?? '')?.[1] ?? null;

const digits = (p: string | null) => { const d = (p ?? '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const isOta = (channel: string | null) => !!channel && !/^\s*(direct|walk[\s-]?in|front\s*desk)\s*$/i.test(channel);

/** Djubo said No Show for this booking (by number) at `at`: recorded on it and its OTA copy; then upgrades are looked for. */
export async function recordNoShow(db: DB, bid: string, ref: string, at: number) {
  const k = await one<{ id: string }>(db, "SELECT id FROM bookings WHERE business_id = ? AND source = 'djubo' AND ext_ref = ?", bid, ref);
  if (!k) return null;
  await stmt(db, `UPDATE bookings SET dj_no_show_at = coalesce(dj_no_show_at, ?) WHERE business_id = ? AND (id = ?3 OR id = (SELECT match_id FROM bookings WHERE id = ?3))`, at, bid, k.id).run();
  await findUpgrades(db, bid);
  return k.id;
}

type Row = { id: string; ext_ref: string; guest_name: string | null; phone: string | null; check_in: string | null; channel: string | null; match_id: string | null;
  stay_id: string | null; dj_no_show_at: number; status: string };

/** OTA bookings Djubo marked No Show, not yet matched: a Direct booking for the same guest and day, made within 30 minutes. */
export async function findUpgrades(db: DB, bid: string, t = now()) {
  const otas = (await all<Row>(db, `SELECT id, ext_ref, guest_name, phone, check_in, channel, match_id, stay_id, dj_no_show_at, status FROM bookings
    WHERE business_id = ? AND source = 'djubo' AND dj_no_show_at IS NOT NULL AND upgraded_to IS NULL AND dj_no_show_at > ?`, bid, t - 10 * 86_400_000)).filter((k) => isOta(k.channel));
  const done: string[] = [];
  for (const o of otas) {
    // When each Direct booking was made: its first email (Djubo's own time).
    const cands = (await all<Row & { made: number | null }>(db, `SELECT k.id, k.ext_ref, k.guest_name, k.phone, k.check_in, k.channel, k.match_id, k.stay_id, k.status,
        (SELECT min(v.order_at) FROM booking_versions v WHERE v.booking_id = k.id) AS made
      FROM bookings k WHERE k.business_id = ? AND k.source = 'djubo' AND k.id <> ? AND k.check_in = ? AND k.status <> 'cancelled' AND k.upgraded_to IS NULL`, bid, o.id, o.check_in))
      .filter((k) => !isOta(k.channel) && k.made != null && Math.abs(k.made - o.dj_no_show_at) <= UPGRADE_WINDOW_MS
        && ((digits(o.phone) !== '' && digits(o.phone) === digits(k.phone)) || (nameKey(o.guest_name).length >= 4 && nameKey(o.guest_name) === nameKey(k.guest_name))))
      .sort((a, z) => Math.abs(a.made! - o.dj_no_show_at) - Math.abs(z.made! - o.dj_no_show_at));
    const to = cands[0];
    if (!to) continue;
    const ids = [o.id, ...(o.match_id ? [o.match_id] : [])];
    const t0 = now();
    await db.batch([
      stmt(db, `UPDATE bookings SET upgraded_to = ?, upgraded_at = ?, updated_at = ? WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))`, to.id, t0, t0, bid, JSON.stringify(ids)),
      // Not checked in yet: it joins the new room's stay (now, or when that one is checked in), never its own.
      ...(o.stay_id ? [] : [stmt(db, `UPDATE bookings SET status = 'cancelled', updated_at = ? WHERE business_id = ? AND stay_id IS NULL AND id IN (SELECT value FROM json_each(?))`, t0, bid, JSON.stringify(ids))]),
      audit(db, bid, null, 'booking.upgraded', 'bookings', o.id, null, { from: o.ext_ref, to: to.ext_ref }),
    ]);
    if (!o.stay_id && to.stay_id) await syncStay(db, bid, to.stay_id);
    done.push(o.ext_ref);
  }
  return done;
}

/** Djubo's No Show emails the POS set aside before it read them (until 2 Dec 2026), and any not recorded yet. */
export async function noShowsFromMails(db: DB, bid: string, t = now()) {
  const mails = await all<{ subject: string; received_at: number }>(db, `SELECT subject, received_at FROM inbound_mails WHERE business_id = ? AND source = 'djubo'
    AND subject LIKE 'No Show%' AND received_at > ?`, bid, t - 10 * 86_400_000);
  for (const m of mails) {
    const ref = noShowRef(m.subject);
    if (ref) await stmt(db, `UPDATE bookings SET dj_no_show_at = ? WHERE business_id = ? AND source = 'djubo' AND ext_ref = ? AND dj_no_show_at IS NULL`, m.received_at, bid, ref).run();
  }
  // Their OTA copies carry it too.
  await stmt(db, `UPDATE bookings SET dj_no_show_at = (SELECT d.dj_no_show_at FROM bookings d WHERE d.id = bookings.match_id) WHERE business_id = ? AND source = 'mmt'
    AND dj_no_show_at IS NULL AND match_id IN (SELECT id FROM bookings WHERE business_id = ? AND dj_no_show_at IS NOT NULL)`, bid, bid).run();
  return findUpgrades(db, bid, t);
}

export async function upgradesAll(env: Env) {
  const biz = await all<{ id: string }>(env.DB, 'SELECT id FROM businesses');
  for (const b of biz) { try { await noShowsFromMails(env.DB, b.id); } catch (e) { console.error('upgrades', b.id, e); } }
}

/**
 * Upgraded OTA bookings checked in to a stay of their own (the guest was checked in twice before the POS read the No Show):
 * for Needs attention, with the room the guest really took.
 */
export async function upgradeClashes(db: DB, bid: string) {
  return all<{ bookingId: string; extRef: string; guestName: string | null; room: string; stayId: string; toRef: string; toRoom: string | null; toStayId: string | null }>(db, `
    SELECT k.id AS bookingId, k.ext_ref AS extRef, k.guest_name AS guestName, s.room, s.id AS stayId, n.ext_ref AS toRef,
      (SELECT x.room FROM stays x WHERE x.id = n.stay_id) AS toRoom, n.stay_id AS toStayId
    FROM bookings k JOIN stays s ON s.id = k.stay_id JOIN bookings n ON n.id = k.upgraded_to
    WHERE k.business_id = ? AND k.source = 'djubo' AND k.upgraded_to IS NOT NULL AND s.checked_out_at IS NULL AND (n.stay_id IS NULL OR n.stay_id <> k.stay_id)`, bid);
}

/** Room changes on arrival in the last two days, for Rooms › Today. */
export async function recentUpgrades(db: DB, bid: string, t = now()) {
  return all<{ extRef: string; guestName: string | null; fromRooms: string | null; toRef: string; toRooms: string | null; channel: string | null; at: number }>(db, `
    SELECT k.ext_ref AS extRef, k.guest_name AS guestName, k.room_labels AS fromRooms, n.ext_ref AS toRef, n.room_labels AS toRooms, k.channel, k.upgraded_at AS at
    FROM bookings k JOIN bookings n ON n.id = k.upgraded_to WHERE k.business_id = ? AND k.source = 'djubo' AND k.upgraded_at > ? ORDER BY k.upgraded_at DESC`, bid, t - 2 * 86_400_000);
}
