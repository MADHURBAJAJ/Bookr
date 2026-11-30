// Booking team advances (owner, 30 Nov 2026). An advance the booking team (Settings › "no receipt" users, i.e. Varun)
// enters in Djubo from ADVANCES_FROM on is sent to Bookr as a booking_advance message; Varun proves it in the Staff app,
// Bookr reads and matches it, and lists it as confirmed. The POS then issues a receipt in the RCPT series (not printed),
// held for the booking or on the room bill, kept out of the counter's totals, and sends it to Bookr. Past entries are
// left as they are. Nothing here runs until BOOKR_PROOF = '1' (set once Bookr's calls are live).
import { all, newId, now, one, stmt, type DB } from '../../src/db';
import { bookingTeam, syncStay } from './rooms';
import { bookrLink } from './sync';
import { clock, loadBusiness } from './util';
import type { Env } from './types';

/** Advances entered in Djubo from this moment on (1 Dec 2026, midnight IST). */
export const ADVANCES_FROM = Date.parse('2026-12-01T00:00:00+05:30');
export const proofOn = (env: Env) => env.BOOKR_PROOF === '1';

type Booking = { id: string; ext_ref: string; guest_name: string | null; phone: string | null; check_in: string | null; check_out: string | null; status: string;
  stay_id: string | null };

/** Each Djubo booking's advance by the booking team since ADVANCES_FROM: the sum of their changes to Djubo's paid amount. */
export async function teamAdvances(db: DB, bid: string): Promise<{ bookingId: string; takenBy: string; amountPaise: number; enteredAt: number; cancelled: boolean }[]> {
  const team = await bookingTeam(db, bid);
  if (!team.length) return [];
  const rows = await all<{ booking_id: string; paid_paise: number; entered_by: string | null; received_at: number; status: string }>(db,
    `SELECT l.booking_id, l.paid_paise, l.entered_by, l.received_at, k.status FROM booking_paid_log l JOIN bookings k ON k.id = l.booking_id
     WHERE l.business_id = ? AND k.source = 'djubo' AND l.booking_id IN (SELECT booking_id FROM booking_paid_log WHERE business_id = ? AND received_at >= ?)
     ORDER BY l.booking_id, l.received_at, l.mail_id`, bid, bid, ADVANCES_FROM);
  const out = new Map<string, { bookingId: string; takenBy: string; amountPaise: number; enteredAt: number; cancelled: boolean }>();
  let prev = 0; let last = '';
  for (const r of rows) {
    if (r.booking_id !== last) { prev = 0; last = r.booking_id; }
    const d = r.paid_paise - prev;
    prev = r.paid_paise;
    const by = (r.entered_by ?? '').trim();
    if (!team.includes(by.toLowerCase()) || r.received_at < ADVANCES_FROM || !d) continue;
    const x = out.get(r.booking_id) ?? { bookingId: r.booking_id, takenBy: by, amountPaise: 0, enteredAt: r.received_at, cancelled: false };
    x.amountPaise = Math.max(0, x.amountPaise + d);
    x.cancelled = r.status === 'cancelled';
    out.set(r.booking_id, x);
  }
  return [...out.values()];
}

/** The booking team's mobile in the Staff app (the person ticked for Booking advances with that name). */
async function phoneOf(db: DB, bid: string, name: string) {
  return (await one<{ phone: string | null }>(db, `SELECT phone FROM servers WHERE business_id = ? AND active = 1 AND lower(trim(name)) = lower(trim(?))
    ORDER BY (access LIKE '%booking_advances%') DESC LIMIT 1`, bid, name))?.phone ?? null;
}

/** Records new and changed advances and queues a booking_advance message for each change. */
export async function syncAdvances(db: DB, bid: string): Promise<number> {
  const t = now();
  let n = 0;
  for (const a of await teamAdvances(db, bid)) {
    const row = await one<{ id: string; amount_paise: number; sent_paise: number | null; cancelled: number; settlement_id: string | null }>(db,
      'SELECT id, amount_paise, sent_paise, cancelled, settlement_id FROM booking_advances WHERE booking_id = ?', a.bookingId);
    const cancelled = a.cancelled || a.amountPaise === 0;
    if (row?.settlement_id) continue;   // confirmed: the receipt stands; a later Djubo change is for a person
    if (row && row.sent_paise === a.amountPaise && !!row.cancelled === cancelled) continue;
    if (!row && cancelled) continue;
    const id = row?.id ?? newId();
    const k = (await one<Booking>(db, `SELECT k.id, k.ext_ref, k.guest_name, k.phone, k.check_in, k.check_out, k.status,
        coalesce(k.stay_id, (SELECT m.stay_id FROM bookings m WHERE m.id = k.match_id)) AS stay_id FROM bookings k WHERE k.id = ?`, a.bookingId))!;
    const room = k.stay_id ? (await one<{ room: string }>(db, 'SELECT room FROM stays WHERE id = ?', k.stay_id))?.room ?? null : null;
    const body = { advanceId: id, bookingNo: k.ext_ref, guestName: k.guest_name ?? 'Guest', guestPhone: k.phone ?? undefined, room: room ?? undefined,
      stayFrom: k.check_in, stayTo: k.check_out, amountPaise: a.amountPaise, takenBy: a.takenBy, takenByPhone: await phoneOf(db, bid, a.takenBy), enteredAt: a.enteredAt,
      ...(cancelled ? { cancelled: true } : {}) };
    await db.batch([
      row ? stmt(db, 'UPDATE booking_advances SET amount_paise = ?, sent_paise = ?, cancelled = ? WHERE id = ?', a.amountPaise, a.amountPaise, cancelled ? 1 : 0, id)
        : stmt(db, `INSERT INTO booking_advances (id, business_id, booking_id, taken_by, amount_paise, sent_paise, cancelled, entered_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, bid, a.bookingId, a.takenBy, a.amountPaise, a.amountPaise, cancelled ? 1 : 0, a.enteredAt, t),
      stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'booking_advance', ?, ?)", newId(), bid, JSON.stringify(body), t),
    ]);
    if (k.stay_id) await syncStay(db, bid, k.stay_id);
    n++;
  }
  return n;
}

export interface Confirmed { advanceId: string; amountPaise: number; mode: 'upi' | 'bank'; payee?: string | null; utr?: string | null; confirmedAt?: number }

/** The UPI account a confirmed advance went into: the one Bookr read by name, else the main billing name's default. */
async function accountFor(db: DB, bid: string, payee: string | null | undefined) {
  const accs = await all<{ id: string; name: string; entity_id: string; main: number; def: number; bookr: string | null }>(db,
    `SELECT a.id, a.name, a.entity_id, e.is_default AS main, (e.default_pay_account_id = a.id) AS def, a.bookr_account_id AS bookr FROM pay_accounts a
     JOIN billing_entities e ON e.id = a.entity_id WHERE a.business_id = ? AND a.active = 1`, bid);
  const p = (payee ?? '').trim().toLowerCase();
  const named = p ? accs.find((a) => a.name.toLowerCase() === p) ?? accs.find((a) => p.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(p)) : null;
  return named ?? (accs.length === 1 ? accs[0] : accs.find((a) => a.main && a.def) ?? accs.find((a) => a.main) ?? accs[0] ?? null);
}

/** Issues the receipt for one confirmed advance: only for the exact amount the POS has, once. */
export async function issueAdvanceReceipt(db: DB, bid: string, c: Confirmed): Promise<string | null> {
  const adv = await one<{ id: string; booking_id: string; taken_by: string; amount_paise: number; cancelled: number; settlement_id: string | null }>(db,
    'SELECT id, booking_id, taken_by, amount_paise, cancelled, settlement_id FROM booking_advances WHERE id = ? AND business_id = ?', c.advanceId, bid);
  if (!adv || adv.settlement_id || adv.cancelled || adv.amount_paise !== c.amountPaise || adv.amount_paise <= 0) return null;
  const { t, shiftDay, fy } = clock(await loadBusiness(db, bid));
  const acc = await accountFor(db, bid, c.payee);
  if (!acc) return null;
  const k = (await one<Booking>(db, `SELECT k.id, k.ext_ref, k.guest_name, k.phone, k.check_in, k.check_out, k.status,
      (SELECT coalesce(g.group_stay_id, g.id) FROM stays g WHERE g.id = coalesce(k.stay_id, (SELECT m.stay_id FROM bookings m WHERE m.id = k.match_id))) AS stay_id
    FROM bookings k WHERE k.id = ?`, adv.booking_id))!;
  // Confirmed after the guest checked out (owner, 1 Dec 2026): the receipt is issued and linked to that stay; the closed room
  // bill and its invoice do not change, and it is not held as a new advance.
  const closed = k.stay_id ? !!(await one(db, 'SELECT 1 FROM stays s WHERE s.id = ? AND (s.checked_out_at IS NOT NULL OR EXISTS (SELECT 1 FROM room_invoices i WHERE i.stay_id = s.id))', k.stay_id)) : false;
  const folio = k.stay_id ? await one<{ id: string; name: string; phone: string | null }>(db, `SELECT d.id, d.name, coalesce(d.phone, (SELECT s.phone FROM stays s WHERE s.id = d.stay_id)) AS phone
    FROM debtor_accounts d WHERE d.stay_id = ? AND d.business_id = ?`, k.stay_id, bid) : null;
  const settlementId = newId();
  const payId = newId();
  const takenByPhone = await phoneOf(db, bid, adv.taken_by);
  const note = `Advance (booking team) · ${c.mode === 'bank' ? 'bank transfer' : 'UPI'}${c.utr ? ` · UTR ${String(c.utr).slice(-6)}` : ''}`.slice(0, 120);
  await db.batch([
    stmt(db, 'INSERT OR IGNORE INTO receipt_series (business_id, fy, next_no) VALUES (?, ?, 1)', bid, fy),
    stmt(db, `INSERT INTO settlements (id, business_id, kind, shift_day, by_staff, at, receipt_no, advance_id, source, taken_by)
      SELECT ?, ?, 'receipt', ?, NULL, ?, 'RCPT/' || substr(?, 3) || '/' || printf('%04d', next_no), ?, 'djubo', ? FROM receipt_series WHERE business_id = ? AND fy = ?`,
      settlementId, bid, shiftDay, t, fy, adv.id, adv.taken_by, bid, fy),
    stmt(db, 'UPDATE receipt_series SET next_no = next_no + 1 WHERE business_id = ? AND fy = ?', bid, fy),
    stmt(db, `INSERT INTO payments (id, business_id, settlement_id, mode, amount_paise, pay_account_id, shift_day, at, via) VALUES (?, ?, ?, 'upi', ?, ?, ?, ?, ?)`,
      payId, bid, settlementId, adv.amount_paise, acc.id, shiftDay, t, c.mode === 'bank' ? 'bank' : null),
    ...(closed ? [] : [folio ? stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, payment_id, booking_id, note, at) VALUES (?, ?, ?, 'advance', ?, ?, ?, ?, ?)",
      newId(), bid, folio.id, -adv.amount_paise, payId, adv.booking_id, note, t)
      : stmt(db, `INSERT INTO desk_advances (id, business_id, booking_id, guest_name, phone, check_in, amount_paise, settlement_id, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, newId(), bid, adv.booking_id, k.guest_name ?? 'Guest', k.phone, k.check_in, adv.amount_paise, settlementId, t)]),
    stmt(db, 'UPDATE booking_advances SET settlement_id = ?, confirmed_at = ? WHERE id = ? AND settlement_id IS NULL', settlementId, t, adv.id),
    stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'receipt', json_set(?, '$.receiptNo', (SELECT receipt_no FROM settlements WHERE id = ?)), ?)", newId(), bid, JSON.stringify({
      settlementId, kind: 'advance', advanceId: adv.id, source: 'djubo', takenBy: adv.taken_by, takenByPhone,
      account: folio ? { id: folio.id, kind: 'room', name: folio.name, phone: folio.phone ?? k.phone } : { id: null, kind: 'booking', name: k.guest_name ?? 'Guest', booking: k.ext_ref, phone: k.phone },
      shiftDay, at: t, by: adv.taken_by,
      payments: [{ paymentId: payId, mode: c.mode === 'bank' ? 'bank' : 'upi', amountPaise: adv.amount_paise, payAccountId: acc.id, payAccountName: acc.name, bookrAccountId: acc.bookr, utr: c.utr ?? null }],
    }), settlementId, t),
  ]);
  if (folio && k.stay_id && !closed) await syncStay(db, bid, k.stay_id);
  return settlementId;
}

/** Asks Bookr which advances it has confirmed, and issues their receipts. */
export async function pullConfirmed(env: Env, bid: string, fetcher: typeof fetch = (...a) => fetch(...a)): Promise<number> {
  const link = bookrLink(env, bid);
  if (!link || !proofOn(env)) return 0;
  const open = await one<{ n: number }>(env.DB, 'SELECT count(*) AS n FROM booking_advances WHERE business_id = ? AND settlement_id IS NULL AND cancelled = 0', bid);
  if (!open?.n) return 0;
  const res = await fetcher(`${link.base}/api/pos/advances/confirmed?businessId=${encodeURIComponent(link.bookrId)}`, { headers: { Authorization: `Bearer ${link.key}` } });
  if (!res.ok) return 0;
  const { confirmed } = (await res.json().catch(() => ({}))) as { confirmed?: Confirmed[] };
  let n = 0;
  for (const c of confirmed ?? []) if (c?.advanceId && Number.isInteger(c.amountPaise) && (await issueAdvanceReceipt(env.DB, bid, c))) n++;
  return n;
}

/** The cron: every business linked to Bookr. */
export async function advancesAll(env: Env) {
  if (!proofOn(env)) return;
  const bids = await all<{ id: string }>(env.DB, "SELECT id FROM businesses WHERE status = 'active'");
  for (const { id } of bids) {
    if (!bookrLink(env, id)) continue;
    await syncAdvances(env.DB, id).catch((e) => console.error('advances sync', id, e));
    await pullConfirmed(env, id).catch((e) => console.error('advances confirmed', id, e));
  }
}

/**
 * Stays checked out with a booking team advance on the bill that was never received (owner, 1 Dec 2026): its "pending
 * confirmation" line is still on the closed bill, but Djubo took the money off and Bookr never confirmed it. For Daily
 * check: a manager decides (the guest's credit account, or write it off).
 */
export async function teamNotReceived(db: DB, bid: string) {
  const rows = await all<{ stay_id: string; room: string; guest: string; out: number | null; pending: number }>(db, `SELECT s.id AS stay_id, s.room, s.guest_name AS guest,
      s.checked_out_at AS out, -sum(e.amount_paise) AS pending FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id JOIN stays s ON s.id = a.stay_id
    WHERE e.business_id = ? AND e.kind = 'prepaid' AND e.booking_id IS NULL AND e.note = 'Advance (booking team), pending confirmation'
      AND (s.checked_out_at IS NOT NULL OR EXISTS (SELECT 1 FROM room_invoices i WHERE i.stay_id = s.id)) GROUP BY s.id HAVING pending > 0`, bid);
  const out = [];
  for (const r of rows) {
    const k = await one<{ open: number | null; late: number | null }>(db, `SELECT
        sum(CASE WHEN a.cancelled = 0 AND a.settlement_id IS NULL THEN a.amount_paise END) AS open,
        sum(CASE WHEN a.settlement_id IS NOT NULL THEN a.amount_paise END) AS late
      FROM booking_advances a JOIN bookings k ON k.id = a.booking_id
      WHERE k.stay_id = ?1 OR k.match_id IN (SELECT id FROM bookings WHERE stay_id = ?1) OR k.stay_id IN (SELECT id FROM stays WHERE group_stay_id = ?1)`, r.stay_id);
    const missing = r.pending - (k?.open ?? 0) - (k?.late ?? 0);
    if (missing > 0) out.push({ stayId: r.stay_id, room: r.room, guest: r.guest, checkedOutAt: r.out, amountPaise: missing });
  }
  return out;
}
