// Payment proof list (approved 24 Nov 2026): every cashier sees each bill and receipt of the shift against its proof.
// Since 1 Dec 2026 (owner) the proof is what desk staff upload in the Staff app (a UPI screenshot or a card slip), not the
// Guest payment WhatsApp group. Bookr matches; the POS sends its own bills of the shift (printed ones too, so they show
// amber at once) and shows the answer.
// Nothing at the counter waits on this: settling never asks for proof.
import { cancelledReceipts } from './receipt-cancels';
import { Hono } from 'hono';
import { all, one, type DB } from '../../../src/db';
import { date, fail } from '../../../src/http';
import { requireAction, requireStaff } from '../auth';
import { bookrLink } from '../sync';
import { bizOf, clock } from '../util';
import type { AppEnv, Env } from '../types';

export const proofRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
proofRoutes.use(`${B}/*`, requireStaff);

type Tender = { paymentId: string; mode: string; amountPaise: number; totalPaise: number; cardApproval: string | null; cardLast4: string | null; paidAt: number };
export interface ProofBill { key: string; billNo: string | null; kind: 'bill' | 'receipt'; state: 'printed' | 'settled'; totalPaise: number; discountPaise: number;
  at: number; label: string | null; tenders: Tender[];
  /** A receipt's number, and the stay whose room bill it went on (29 Nov 2026): the list shows it and opens that bill. */
  receiptNo?: string | null; stayId?: string | null }

/** The shift's bills (printed or settled in it, and any still unpaid) and receipts, as Bookr's list wants them. */
/** `open`: also bills still unpaid from earlier shifts (today's shift only, so a past day or a range lists each bill once). */
export async function shiftBills(db: DB, bid: string, day: string, open = true): Promise<ProofBill[]> {
  const o = open ? 1 : 0;
  const bills = await all<{ id: string; bill_no: string; status: 'printed' | 'settled'; total_paise: number; discount_paise: number; printed_at: number; place: string; guest_name: string | null }>(db,
    `SELECT b.id, b.bill_no, b.status, b.total_paise, b.discount_paise, b.printed_at, o.place, b.guest_name
     FROM bills b JOIN orders o ON o.id = b.order_id
     WHERE b.business_id = ? AND b.status <> 'void' AND (b.shift_day = ? OR (? = 1 AND b.status = 'printed')
       OR b.id IN (SELECT a.bill_id FROM allocations a JOIN payments p ON p.id = a.payment_id WHERE p.business_id = ? AND p.shift_day = ?))
     ORDER BY b.printed_at`, bid, day, o, bid, day);
  const tenders = await all<Tender & { billId: string }>(db,
    `SELECT a.bill_id AS billId, p.id AS paymentId, p.mode, a.amount_paise AS amountPaise, p.amount_paise AS totalPaise, p.card_approval AS cardApproval,
       p.card_last4 AS cardLast4, p.at AS paidAt
     FROM allocations a JOIN payments p ON p.id = a.payment_id
     WHERE a.business_id = ? AND a.bill_id IN (SELECT b.id FROM bills b WHERE b.business_id = ? AND (b.shift_day = ? OR (? = 1 AND b.status = 'printed'))
       UNION SELECT a2.bill_id FROM allocations a2 JOIN payments p2 ON p2.id = a2.payment_id WHERE p2.business_id = ? AND p2.shift_day = ?)
     ORDER BY p.at`, bid, bid, day, o, bid, day);
  // Who a receipt is from (29 Nov 2026): its credit account, else the room bill it went on (room and guest), else the
  // guest of an advance taken at the desk.
  const receipts = await all<Tender & { settlementId: string; debtor: string | null; receiptNo: string | null; stayId: string | null }>(db,
    `SELECT s.id AS settlementId, p.id AS paymentId, p.mode, p.amount_paise AS amountPaise, p.amount_paise AS totalPaise, p.card_approval AS cardApproval,
       p.card_last4 AS cardLast4, p.at AS paidAt, s.receipt_no AS receiptNo,
       coalesce(d.name, (SELECT st.room || ' · ' || st.guest_name FROM debtor_entries e JOIN debtor_accounts da ON da.id = e.account_id JOIN stays st ON st.id = da.stay_id
         WHERE e.payment_id = p.id LIMIT 1), (SELECT da.name FROM debtor_entries e JOIN debtor_accounts da ON da.id = e.account_id WHERE e.payment_id = p.id LIMIT 1),
         (SELECT 'Advance · ' || g.guest_name FROM desk_advances g WHERE g.settlement_id = s.id LIMIT 1)) AS debtor,
       (SELECT da.stay_id FROM debtor_entries e JOIN debtor_accounts da ON da.id = e.account_id WHERE e.payment_id = p.id LIMIT 1) AS stayId
     FROM settlements s JOIN payments p ON p.settlement_id = s.id LEFT JOIN debtor_accounts d ON d.id = p.debtor_account_id
     WHERE s.business_id = ? AND s.kind = 'receipt' AND s.shift_day = ? AND s.source IS NULL AND NOT EXISTS (SELECT 1 FROM receipt_cancels rc WHERE rc.settlement_id = s.id) ORDER BY p.at`, bid, day);
  const tender = ({ paymentId, mode, amountPaise, totalPaise, cardApproval, cardLast4, paidAt }: Tender): Tender =>
    ({ paymentId, mode, amountPaise, totalPaise, cardApproval, cardLast4, paidAt });
  const out: ProofBill[] = bills.map((b) => ({ key: b.id, billNo: b.bill_no, kind: 'bill', state: b.status, totalPaise: b.total_paise, discountPaise: b.discount_paise,
    at: b.printed_at, label: b.guest_name ? `${b.place} · ${b.guest_name}` : b.place, tenders: tenders.filter((t) => t.billId === b.id).map(tender) }));
  const bySettlement = new Map<string, ProofBill>();
  for (const r of receipts) {
    const x = bySettlement.get(r.settlementId) ?? { key: r.settlementId, billNo: null, kind: 'receipt' as const, state: 'settled' as const, totalPaise: 0,
      discountPaise: 0, at: r.paidAt, label: r.debtor, tenders: [], receiptNo: r.receiptNo, stayId: r.stayId };
    if (r.stayId && !x.stayId) x.stayId = r.stayId;
    if (r.debtor && !x.label) x.label = r.debtor;
    x.totalPaise += r.amountPaise;
    x.tenders.push(tender(r));
    bySettlement.set(r.settlementId, x);
  }
  return [...out, ...bySettlement.values()];
}

/** Asks Bookr. Answers { connected: false } when this POS has no Bookr key, and { error } when Bookr cannot be reached. */
export async function proofList(env: Env, bid: string, day: string, startHour: number, fetcher: typeof fetch = (...a) => fetch(...a), open = true) {
  const bills = await shiftBills(env.DB, bid, day, open);
  const link = bookrLink(env, bid);
  const local = { day, bills: bills.map((b) => ({ key: b.key, billNo: b.billNo, kind: b.kind, state: b.state, totalPaise: b.totalPaise, at: b.at, label: b.label,
    receiptNo: b.receiptNo ?? null, stayId: b.stayId ?? null,
    modes: b.tenders.map((t) => ({ mode: t.mode, amountPaise: t.amountPaise, paymentId: t.paymentId, totalPaise: t.totalPaise })) })) };
  if (!link) return { connected: false, ...local };
  try {
    const res = await fetcher(`${link.base}/api/pos/proof`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${link.key}` },
      body: JSON.stringify({ businessId: link.bookrId, shiftDay: day, startHour, bills }),
    });
    const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(typeof answer.error === 'string' ? answer.error : `Bookr answered ${res.status}`);
    return { connected: true, ...local, ...answer };
  } catch (e) {
    return { connected: true, ...local, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}

proofRoutes.get(`${B}/proof`, requireAction('pos.view'), async (c) => {
  const b = bizOf(c);
  const q = c.req.query('day');
  const today = clock(b).shiftDay;
  const day = q ? date({ day: q }, 'day', 'Shift day') : today;
  if (day > today) fail(400, 'That shift has not started yet.');
  // A past shift (28 Nov 2026, Payments with dates): only its own bills; bills still unpaid show on today's shift.
  // Receipts cancelled this day (27 Nov 2026): listed as cancelled; no proof is asked for them.
  // In From–To (?open=0) each bill shows once, under its own shift.
  const open = day === today && c.req.query('open') !== '0';
  return c.json({ ...(await proofList(c.env, c.get('businessId'), day, b.shift_start_hour, undefined, open)), today, cancelledReceipts: await cancelledReceipts(c.env.DB, c.get('businessId'), day) });
});

// See the screenshot / See the slip from the PC (1 Dec 2026): the Staff app's photo, fetched from Bookr with this POS's key
// and the signed-in person's name. The phone's own route needs a phone sign-in, so the PC has this one.
proofRoutes.get(`${B}/proof/uploads/:id/file`, requireAction('pos.view'), async (c) => {
  const id = c.req.param('id');
  if (!/^[\w-]{8,64}$/.test(id)) fail(404, 'Not found.');
  const link = bookrLink(c.env, c.get('businessId'));
  if (!link) fail(404, 'This POS is not connected to Bookr.');
  const who = (await one<{ name: string }>(c.env.DB, 'SELECT name FROM staff WHERE id = ?', c.get('staff').id))?.name ?? 'POS';
  const qs = new URLSearchParams({ businessId: link!.bookrId, staff: who, staffPhone: '', ...(/^[1-9]$/.test(c.req.query('n') ?? '') ? { n: c.req.query('n')! } : {}) });
  const res = await fetch(`${link!.base}/api/pos/staff-proof/uploads/${id}/file?${qs}`, { headers: { Authorization: `Bearer ${link!.key}` } });
  if (!res.ok) fail(404, 'Not found.');
  return new Response(res.body, { headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/octet-stream', 'Cache-Control': 'private, no-store' } });
});
