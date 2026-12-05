// Desk advances and deposits to Bookr (5 Dec 2026, owner; Bookr agreed the shape): which booking or stay each one is for, its
// dates and where it stands, so Bookr flags one as unused only when its stay is over or its booking cancelled or no-show.
//   desk_advance { v: 1, paymentId, settlementId, receiptNo, kind: 'advance' | 'deposit', bookingNo, reservationId, stayId,
//                  checkIn, checkOut (YYYY-MM-DD or null), status: 'held' | 'applied' | 'refunded' | 'kept' | 'cancelled', at }
// No money in it (the receipt already carried that). A sweep on the timer queues one for each advance or deposit taken at the
// hotel since 1 Dec when it first sees it, and again whenever any field but `at` changes; Bookr keeps the newest `at` per
// paymentId. Booking team advances (source 'djubo') and credit account advances are not in it. Held in the outbox until
// Bookr stores them (BOOKR_DESKADV = '1').
import { all, newId, now, stmt, type DB } from '../../src/db';
import { ADVANCES_FROM } from './booking-advances';
import type { Env } from './types';

export const DESK_ADV_V = 1;
const istDay = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);

type Row = { payment_id: string; settlement_id: string; receipt_no: string | null; kind: 'advance' | 'deposit'; booking_no: string | null; reservation_id: string | null;
  stay_id: string | null; d_status: string | null; cancelled: number; d_in: string | null; b_in: string | null; b_out: string | null; r_in: string | null; r_out: string | null };

/** Where each desk advance and deposit since 1 Dec stands now. */
export async function deskAdvanceStates(db: DB, bid: string) {
  const rows = await all<Row>(db, `
    WITH src AS (
      -- Taken before arrival (or for a reservation): desk_advances, one per receipt.
      SELECT p.id AS payment_id, s.id AS settlement_id, s.receipt_no, 'advance' AS kind, g.booking_id, g.reservation_id, g.stay_id, g.status AS d_status, g.check_in AS d_in
        FROM desk_advances g JOIN settlements s ON s.id = g.settlement_id JOIN payments p ON p.settlement_id = s.id
        WHERE g.business_id = ?1 AND p.at >= ?2 AND coalesce(s.source, '') <> 'djubo'
      UNION ALL
      -- Taken on a room bill in house: an advance or deposit line on the stay's account.
      SELECT p.id, s.id, s.receipt_no, e.kind, NULL, NULL, d.stay_id, NULL, NULL
        FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id JOIN payments p ON p.id = e.payment_id JOIN settlements s ON s.id = p.settlement_id
        WHERE e.business_id = ?1 AND e.kind IN ('advance', 'deposit') AND e.amount_paise < 0 AND d.stay_id IS NOT NULL AND p.at >= ?2
          AND coalesce(s.source, '') <> 'djubo' AND s.advance_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM desk_advances g WHERE g.settlement_id = s.id))
    SELECT x.payment_id, x.settlement_id, x.receipt_no, x.kind, x.reservation_id, x.stay_id, x.d_status, x.d_in,
      coalesce(k.ext_ref, (SELECT b.ext_ref FROM bookings b JOIN stays st ON b.stay_id = st.id WHERE st.id = x.stay_id ORDER BY b.source = 'djubo' DESC, b.check_in LIMIT 1)) AS booking_no,
      coalesce(k.check_in, (SELECT min(st.check_in) FROM stays st WHERE st.id = x.stay_id)) AS b_in, k.check_out AS b_out, r.check_in AS r_in, r.check_out AS r_out,
      EXISTS (SELECT 1 FROM receipt_cancels rc WHERE rc.settlement_id = x.settlement_id) AS cancelled
    FROM src x LEFT JOIN bookings k ON k.id = x.booking_id LEFT JOIN reservations r ON r.id = x.reservation_id
    GROUP BY x.payment_id`, bid, ADVANCES_FROM);
  const stayIds = [...new Set(rows.map((r) => r.stay_id).filter((x): x is string => !!x))];
  const stays = new Map<string, { in: string | null; out: string | null }>();
  for (const id of stayIds) {
    const m = await all<{ check_in: string; check_out_plan: string | null; checked_out_at: number | null }>(db,
      'SELECT check_in, check_out_plan, checked_out_at FROM stays WHERE id = ?1 OR group_stay_id = ?1 OR id = (SELECT group_stay_id FROM stays WHERE id = ?1)', id);
    const outs = m.map((x) => (x.checked_out_at ? istDay(x.checked_out_at) : x.check_out_plan)).filter((x): x is string => !!x).sort();
    stays.set(id, { in: m.map((x) => x.check_in).sort()[0] ?? null, out: outs.at(-1) ?? null });
  }
  return rows.map((r) => {
    const st = r.stay_id ? stays.get(r.stay_id) : undefined;
    const checkIn = st?.in ?? r.b_in ?? r.r_in ?? r.d_in ?? null;
    let checkOut = st?.out ?? r.b_out ?? r.r_out ?? null;
    if (checkIn && checkOut && checkOut < checkIn) checkOut = null;
    const status = r.cancelled ? 'cancelled' : r.d_status && ['held', 'applied', 'refunded', 'kept'].includes(r.d_status) ? r.d_status : r.d_status === 'cancelled' ? 'cancelled' : 'applied';
    return { v: DESK_ADV_V, paymentId: r.payment_id, settlementId: r.settlement_id, receiptNo: r.receipt_no, kind: r.kind, bookingNo: r.booking_no,
      reservationId: r.reservation_id, stayId: r.stay_id, checkIn, checkOut, status };
  });
}

/** Queues a desk_advance for each one new or changed since the last one queued for it. Returns how many. */
export async function queueDeskAdvances(db: DB, bid: string) {
  const states = await deskAdvanceStates(db, bid);
  if (!states.length) return 0;
  const last = new Map<string, string>();
  for (const m of await all<{ body: string }>(db, "SELECT body FROM outbox WHERE business_id = ? AND kind = 'desk_advance' ORDER BY created_at, rowid", bid)) {
    const b = JSON.parse(m.body); delete b.at; last.set(b.paymentId, JSON.stringify(b));
  }
  const t = now();
  const fresh = states.filter((s) => last.get(s.paymentId) !== JSON.stringify(s));
  for (let i = 0; i < fresh.length; i += 50) await db.batch(fresh.slice(i, i + 50).map((s) =>
    stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'desk_advance', ?, ?)", newId(), bid, JSON.stringify({ ...s, at: t }), t)));
  return fresh.length;
}

/** On the timer, for every business that takes room bookings. */
export async function deskAdvancesAll(env: Env) {
  const bs = await all<{ id: string }>(env.DB, "SELECT id FROM businesses WHERE status = 'active' AND bookings_auto_from IS NOT NULL");
  for (const b of bs) await queueDeskAdvances(env.DB, b.id).catch((e) => console.error('desk advances', b.id, e));
}
