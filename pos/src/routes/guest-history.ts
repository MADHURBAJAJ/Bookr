// A guest's history (approved 5 Dec 2026, from the Guest history mock): every stay of one guest, with its bookings
// (an extension stays in its stay), room moves, rent, food, payments, advances and invoice, on one page. Read only.
// The same guest: the same guest record or phone with the same name, else (no phone) the same name and the same last 4 of an ID.
import { Hono } from 'hono';
import { all, one } from '../../../src/db';
import { fail, isUuid } from '../../../src/http';
import { requireAction, requireStaff } from '../auth';
import { nameKey } from '../rooms';
import type { AppEnv } from '../types';

export const guestHistoryRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
guestHistoryRoutes.use(`${B}/*`, requireStaff);

type StayRow = { id: string; room: string; guestName: string; phone: string | null; guestId: string | null; checkIn: string; arrivedAt: number; leftAt: number | null;
  groupStayId: string | null; idDocs: string | null; address: string | null; comingFrom: string | null };
const last4s = (docs: string | null) => { try { return (JSON.parse(docs ?? '[]') as { last4?: string }[]).map((d) => d.last4).filter(Boolean) as string[]; } catch { return []; } };

guestHistoryRoutes.get(`${B}/guests/history`, requireAction('stays.edit'), async (c) => {
  const bid = c.get('businessId');
  const db = c.env.DB;
  const start = c.req.query('stay') ?? '';
  if (!isUuid(start)) fail(404, 'Stay not found.');
  const cols = `s.id, s.room, s.guest_name AS guestName, s.phone, s.guest_id AS guestId, s.check_in AS checkIn, s.created_at AS arrivedAt, s.checked_out_at AS leftAt,
    s.group_stay_id AS groupStayId, s.id_docs AS idDocs, s.address, s.coming_from AS comingFrom`;
  const first = await one<StayRow>(db, `SELECT ${cols} FROM stays s WHERE s.id = ? AND s.business_id = ?`, start, bid);
  if (!first) fail(404, 'Stay not found.');
  // A bed of a group starts from its group's first room: the guest is the party's.
  const head = first.groupStayId ? (await one<StayRow>(db, `SELECT ${cols} FROM stays s WHERE s.id = ? AND s.business_id = ?`, first.groupStayId, bid)) ?? first : first;
  const name = nameKey(head.guestName);
  const ids = last4s(head.idDocs);
  // Candidates: the same guest record or phone, or the same name (checked against ID below).
  const cand = await all<StayRow>(db, `SELECT ${cols} FROM stays s WHERE s.business_id = ?1 AND s.group_stay_id IS NULL
      AND ((?2 IS NOT NULL AND s.guest_id = ?2) OR (?3 IS NOT NULL AND s.phone = ?3) OR lower(s.guest_name) LIKE ?4) ORDER BY s.created_at`,
    bid, head.guestId, head.phone, `%${head.guestName.trim().split(/\s+/).pop()?.toLowerCase() ?? ''}%`);
  // A guest record is one phone, which a family or friends may share: the name must match too.
  const same = (s: StayRow) => s.id === head.id
    || (((!!head.guestId && s.guestId === head.guestId) || (!!head.phone && s.phone === head.phone)) && nameKey(s.guestName) === name)
    || (!head.phone && !s.phone && nameKey(s.guestName) === name && ids.length > 0 && last4s(s.idDocs).some((x) => ids.includes(x)));
  const mine = cand.filter(same);
  // Others on the same phone with another name: offered, never mixed in.
  const others = new Map<string, { stayId: string; guestName: string; n: number }>();
  for (const s of cand) if (((head.phone && s.phone === head.phone) || (head.guestId && s.guestId === head.guestId)) && !mine.includes(s)) {
    const k = nameKey(s.guestName); const o = others.get(k);
    others.set(k, o ? { ...o, n: o.n + 1 } : { stayId: s.id, guestName: s.guestName, n: 1 });
  }
  const heads = mine.map((s) => s.id);
  const members = await all<{ id: string; room: string; head: string; leftAt: number | null }>(db, `SELECT id, room, group_stay_id AS head, checked_out_at AS leftAt FROM stays
    WHERE business_id = ? AND group_stay_id IN (SELECT value FROM json_each(?))`, bid, JSON.stringify(heads));
  const allIds = [...heads, ...members.map((m) => m.id)];
  const J = JSON.stringify(allIds);
  const [accounts, bookings, lines, moves, orders, invoices] = await Promise.all([
    all<{ id: string; stayId: string }>(db, "SELECT id, stay_id AS stayId FROM debtor_accounts WHERE business_id = ? AND kind = 'room' AND stay_id IN (SELECT value FROM json_each(?))", bid, J),
    all(db, `SELECT k.id, k.stay_id AS stayId, k.ext_ref AS extRef, k.source, k.channel, k.room_labels AS roomLabels, k.check_in AS checkIn, k.check_out AS checkOut, k.status,
        k.amount_paise AS amountPaise, k.paid_paise AS paidPaise, k.entered_by AS enteredBy, k.created_at AS at, k.no_show_at AS noShowAt, k.updated_at AS updatedAt
      FROM bookings k WHERE k.business_id = ? AND k.stay_id IN (SELECT value FROM json_each(?)) AND NOT (k.source = 'mmt' AND k.match_id IS NOT NULL) ORDER BY k.check_in, k.created_at`, bid, J),
    all(db, `SELECT a.stay_id AS stayId, e.kind, e.amount_paise AS amountPaise, e.at, e.note, b.id AS billId, b.bill_no AS billNo, p.mode, s.receipt_no AS receiptNo, s.id AS settlementId,
        s.offline_device IS NOT NULL AS offline, k.ext_ref AS bookingRef, st.name AS byName,
        EXISTS (SELECT 1 FROM receipt_cancels rc WHERE rc.settlement_id = s.id) AS cancelled,
        (SELECT group_concat(l.qty || ' × ' || l.name, ', ') FROM bill_lines l WHERE l.bill_id = b.id) AS items
      FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id LEFT JOIN bills b ON b.id = e.bill_id LEFT JOIN payments p ON p.id = e.payment_id
        LEFT JOIN settlements s ON s.id = p.settlement_id LEFT JOIN bookings k ON k.id = e.booking_id LEFT JOIN staff st ON st.id = coalesce(p.by_staff, e.by_staff)
      WHERE e.business_id = ? AND a.stay_id IN (SELECT value FROM json_each(?)) ORDER BY e.at, e.rowid`, bid, J),
    all<{ stayId: string; action: string; before: string | null; after: string | null; at: number; byName: string | null }>(db, `SELECT l.row_id AS stayId, l.action, l.before, l.after,
        l.created_at AS at, st.name AS byName FROM audit_log l LEFT JOIN staff st ON st.id = l.staff_id WHERE l.business_id = ? AND l.row_table = 'stays'
        AND l.action IN ('stay.move', 'stay.swap', 'stay.give_room', 'stay.add_beds', 'stay.continue', 'stay.left_room', 'stay.transfer') AND l.row_id IN (SELECT value FROM json_each(?))
      ORDER BY l.created_at`, bid, J),
    all(db, `SELECT o.id, o.stay_id AS stayId, o.place, o.status, o.opened_at AS at, (SELECT group_concat(l.qty || ' × ' || l.name, ', ') FROM order_lines l WHERE l.order_id = o.id AND l.qty > 0) AS items,
        (SELECT b.bill_no FROM bills b WHERE b.order_id = o.id AND b.status = 'void' LIMIT 1) AS voidBill, (SELECT b.void_reason FROM bills b WHERE b.order_id = o.id AND b.status = 'void' LIMIT 1) AS voidReason
      FROM orders o WHERE o.business_id = ? AND o.stay_id IN (SELECT value FROM json_each(?)) AND (o.status = 'cancelled' OR EXISTS (SELECT 1 FROM bills b WHERE b.order_id = o.id AND b.status = 'void'))`, bid, J),
    all(db, `SELECT i.id, i.stay_id AS stayId, i.invoice_no AS invoiceNo, i.total_paise AS totalPaise, i.at FROM room_invoices i WHERE i.business_id = ? AND i.stay_id IN (SELECT value FROM json_each(?))`, bid, J),
  ]);
  const headOf = (id: string) => members.find((m) => m.id === id)?.head ?? id;
  const roomOf = new Map<string, string>([...mine.map((s) => [s.id, s.room] as [string, string]), ...members.map((m) => [m.id, m.room] as [string, string])]);
  const parse = (t: string | null) => { try { return t ? JSON.parse(t) : null; } catch { return null; } };
  const stays = mine.map((s) => {
    const own = (x: { stayId: string }) => headOf(x.stayId) === s.id;
    return {
      id: s.id, room: s.room, beds: members.filter((m) => m.head === s.id).map((m) => m.room), checkIn: s.checkIn, arrivedAt: s.arrivedAt, leftAt: s.leftAt,
      bookings: (bookings as { stayId: string }[]).filter(own),
      lines: (lines as { stayId: string }[]).filter(own).map((l) => ({ ...l, room: roomOf.get(l.stayId) ?? s.room })),
      moves: moves.filter(own).map((m) => ({ at: m.at, action: m.action, by: m.byName, before: parse(m.before), after: parse(m.after) })),
      dropped: (orders as { stayId: string }[]).filter(own),
      invoice: (invoices as { stayId: string }[]).find(own) ?? null,
    };
  }).reverse();
  return c.json({ guest: { name: head.guestName, phoneLast4: head.phone ? head.phone.slice(-4) : null, idLast4: ids[0] ?? null, from: head.comingFrom ?? head.address ?? null },
    stays, others: [...others.values()] });
});
