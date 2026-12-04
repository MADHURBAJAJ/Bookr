// A number's history (approved 30 Nov 2026): any bill, receipt, room invoice or credit note number, typed in the top
// bar, opens what happened to it, in order, with who and when, and what Bookr's payment check says. Read only.
import { Hono } from 'hono';
import { all, one, type DB } from '../../../src/db';
import { fail, isUuid } from '../../../src/http';
import { requireAction, requireStaff } from '../auth';
import { bizOf } from '../util';
import { proofList } from './proof';
import type { AppEnv, Env } from '../types';

export const historyRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
historyRoutes.use(`${B}/*`, requireStaff);

export interface Step { at: number; what: string; detail?: string | null; by?: string | null; tone?: 'good' | 'bad' | null;
  link?: { kind: 'bill' | 'receipt' | 'invoice'; id: string; no: string } | null }
type Link = NonNullable<Step['link']>;
const staffName = (col: string) => `(SELECT name FROM staff WHERE id = ${col})`;
const rs = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const MODE: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', room: 'To room', credit: 'On account', comp: 'Complimentary', advance: 'Advance' };

/** Numbers matching what was typed: any part of a bill, receipt, room invoice or credit note number. */
historyRoutes.get(`${B}/history/search`, requireAction('pos.view'), async (c) => {
  const q = (c.req.query('q') ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9/-]{2,20}$/.test(q)) return c.json({ hits: [] });
  const bid = c.get('businessId');
  const like = `%${q}%`;
  const hits = await all<{ kind: string; id: string; no: string; label: string | null; at: number; totalPaise: number; via: string | null }>(c.env.DB,
    `SELECT * FROM (
       SELECT 'bill' AS kind, b.id, b.bill_no AS no, o.place || coalesce(' · ' || b.guest_name, '') AS label, b.printed_at AS at, b.total_paise AS totalPaise, NULL AS via
         FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ?1 AND b.bill_no LIKE ?2
       UNION ALL SELECT 'receipt', s.id, s.receipt_no, NULL, s.at, (SELECT sum(amount_paise) FROM payments p WHERE p.settlement_id = s.id), NULL
         FROM settlements s WHERE s.business_id = ?1 AND s.receipt_no LIKE ?2
       UNION ALL SELECT 'invoice', i.id, i.invoice_no, i.room || ' · ' || i.guest_name, i.at, i.total_paise, NULL
         FROM room_invoices i WHERE i.business_id = ?1 AND i.invoice_no LIKE ?2
       UNION ALL SELECT 'bill', n.bill_id, b.bill_no, 'Credit note ' || n.cn_no, n.at, n.total_paise, n.cn_no
         FROM credit_notes n JOIN bills b ON b.id = n.bill_id WHERE n.business_id = ?1 AND n.cn_no LIKE ?2
       UNION ALL SELECT 'invoice', n.invoice_id, i.invoice_no, 'Credit note ' || n.cn_no, n.at, n.total_paise, n.cn_no
         FROM room_credit_notes n JOIN room_invoices i ON i.id = n.invoice_id WHERE n.business_id = ?1 AND n.cn_no LIKE ?2)
     ORDER BY (no = ?3 OR via = ?3) DESC, at DESC LIMIT 8`, bid, like, q);
  return c.json({ hits });
});

/** What Bookr's payment check says about one bill or receipt, from that shift's list. */
async function bookrCheck(env: Env, bid: string, day: string, startHour: number, key: string) {
  const r = (await proofList(env, bid, day, startHour, undefined, false)) as Record<string, unknown>;
  if (!r.connected) return { connected: false };
  if (r.error) return { connected: true, error: r.error as string };
  const rows = [...((r.rows as any[]) ?? []), ...((r.earlier as any[]) ?? []), ...((r.others as any[]) ?? [])];
  const row = rows.find((x) => x.key === key);
  if (!row) return { connected: true, status: null };
  return { connected: true, status: row.status as string, notes: [...(row.differences ?? []), ...(row.missing ?? [])] as string[],
    proof: ((row.proof ?? []) as any[]).map((p) => ({ kind: p.kind, amountPaise: p.amountPaise, sentAt: p.sentAt, how: p.how })),
    roundOff: ((row.roundOff ?? []) as any[]).map((x) => ({ mode: x.mode, diffPaise: x.diffPaise })) };
}

/** A payment's place on the page (4 Dec 2026): where it went (UPI account, card), and whether its cash was handed over
 *  or its day closed, so the page says why its mode can no longer change here. */
async function payOut(db: DB, bid: string, p: { id: string; mode: string; amount: number; acc: string | null; last4: string | null }) {
  const x = await one<{ at: number; shift_day: string }>(db, 'SELECT at, shift_day FROM payments WHERE id = ?', p.id);
  const dayClosed = !!x && !!(await one(db, 'SELECT 1 FROM shift_closes WHERE business_id = ? AND shift_day = ?', bid, x.shift_day));
  // Only cash is in the drawer: a UPI or card payment can still change between UPI and card after the hand-over (4 Dec 2026).
  const handed = !!x && p.mode === 'cash' && !!(await one(db, 'SELECT 1 FROM drawers WHERE business_id = ? AND opened_at <= ? AND closed_at IS NOT NULL AND closed_at > ?', bid, x.at, x.at));
  return { id: p.id, mode: p.mode, amountPaise: p.amount, account: p.mode === 'upi' ? p.acc : p.mode === 'card' && p.last4 ? `card …${p.last4}` : null, dayClosed, handedOver: handed };
}

async function billHistory(db: DB, bid: string, id: string) {
  const b = await one<{ id: string; bill_no: string; status: string; total_paise: number; discount_paise: number; discount_reason: string | null; shift_day: string;
    printed_at: number; printed_by: string | null; guest_name: string | null; order_id: string; place: string; okind: string; opened_at: number; opener: string | null;
    settled_at: number | null; offline_device: string | null }>(db,
    `SELECT b.id, b.bill_no, b.status, b.total_paise, b.discount_paise, b.discount_reason, b.shift_day, b.printed_at, ${staffName('b.printed_by')} AS printed_by,
       coalesce(b.guest_name, o.guest_name) AS guest_name, b.order_id, o.place, o.kind AS okind, o.opened_at, ${staffName('o.opened_by')} AS opener, b.settled_at, b.offline_device
     FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ? AND b.id = ?`, bid, id);
  if (!b) fail(404, 'Bill not found.');
  const steps: Step[] = [];
  const allBills = await all<{ id: string; bill_no: string; printed_at: number; status: string }>(db,
    'SELECT id, bill_no, printed_at, status FROM bills WHERE business_id = ? AND order_id = ? ORDER BY printed_at', bid, b.order_id);
  const idx = allBills.findIndex((x) => x.id === b.id);
  const prev = idx > 0 ? allBills[idx - 1] : null;
  const next = idx >= 0 && idx < allBills.length - 1 ? allBills[idx + 1] : null;
  // The order's own steps belong to its first bill; a bill made again after a void starts from that void.
  const from = prev ? prev.printed_at : 0;
  const to = next ? next.printed_at : Number.MAX_SAFE_INTEGER;
  if (!prev) steps.push({ at: b.opened_at, what: `Order opened on ${b.place}`, by: b.opener });
  const kots = await all<{ kot_no: number; station: string; lines: string; printed_at: number; who: string | null }>(db,
    `SELECT kot_no, station, lines, printed_at, ${staffName('by_staff')} AS who FROM kots WHERE business_id = ? AND order_id = ? AND printed_at >= ? AND printed_at < ? ORDER BY printed_at`,
    bid, b.order_id, from, to);
  for (const k of kots) {
    const lines = (JSON.parse(k.lines) as { name: string; qty: number }[]).map((l) => `${l.qty} × ${l.name}`).join(', ');
    steps.push({ at: k.printed_at, what: `KOT ${k.kot_no} · ${k.station}`, detail: lines, by: k.who });
  }
  const moves = await all<{ before: string | null; after: string | null; created_at: number; who: string | null }>(db,
    `SELECT before, after, created_at, ${staffName('staff_id')} AS who FROM audit_log WHERE business_id = ? AND action = 'order.move' AND row_id = ? AND created_at >= ? AND created_at < ?`,
    bid, b.order_id, from, to);
  for (const m of moves) { const a = JSON.parse(m.after ?? '{}'); steps.push({ at: m.created_at, what: `Moved from ${JSON.parse(m.before ?? '{}').place ?? '?'} to ${a.place ?? '?'}`, by: m.who }); }
  // Items cancelled after the kitchen had them: named by the order's place, while this bill's order was open.
  const end = b.printed_at;
  const cancels = await all<{ ref: string; amount_paise: number | null; reason: string | null; detail: string | null; at: number; who: string | null }>(db,
    `SELECT ref, amount_paise, reason, detail, at, ${staffName('by_staff')} AS who FROM pos_events WHERE business_id = ? AND kind = 'kot_cancel' AND at >= ? AND at <= ?
       AND ref LIKE ? ORDER BY at`, bid, Math.max(from, b.opened_at), end, `%· %`);
  const places = new Set([b.place, ...moves.map((m) => JSON.parse(m.before ?? '{}').place).filter(Boolean)]);
  for (const e of cancels) {
    const place = e.ref.split(' · ')[0];
    if (!places.has(place)) continue;
    steps.push({ at: e.at, what: `Item cancelled: ${e.ref.slice(place.length + 3)}`, detail: [e.reason, e.detail].filter(Boolean).join(' · '), by: e.who, tone: 'bad' });
  }
  if (prev) steps.push({ at: prev.printed_at, what: `Billed again after ${prev.bill_no} was voided`, link: { kind: 'bill', id: prev.id, no: prev.bill_no } });
  steps.push({ at: b.printed_at, what: `Bill printed · ${rs(b.total_paise)}`, detail: [b.discount_paise ? `Discount ${rs(b.discount_paise)}${b.discount_reason ? ` · ${b.discount_reason}` : ''}` : null,
    b.offline_device ? 'Printed while offline' : null].filter(Boolean).join(' · ') || null, by: b.printed_by });
  const events = await all<{ kind: string; ref: string; amount_paise: number | null; reason: string | null; detail: string | null; at: number; who: string | null }>(db,
    `SELECT kind, ref, amount_paise, reason, detail, at, ${staffName('by_staff')} AS who FROM pos_events WHERE business_id = ?
       AND kind IN ('void', 'reprint', 'discount', 'comp', 'pay_change') AND (ref = ?2 OR ref LIKE ?2 || ', %' OR ref LIKE '%, ' || ?2 OR ref LIKE '%, ' || ?2 || ', %') ORDER BY at`,
    bid, b.bill_no);
  const NAMES: Record<string, string> = { void: 'Voided', reprint: 'Printed again', discount: 'Discount at payment', comp: 'Complimentary', pay_change: 'Payment changed' };
  for (const e of events) steps.push({ at: e.at, what: `${NAMES[e.kind]}${e.amount_paise && e.kind !== 'reprint' ? ` · ${rs(e.amount_paise)}` : ''}`,
    detail: [e.reason, e.detail].filter(Boolean).join(' · ') || null, by: e.who, tone: e.kind === 'void' ? 'bad' : null });
  if (next) steps.push({ at: next.printed_at, what: `Billed again as ${next.bill_no}`, link: { kind: 'bill', id: next.id, no: next.bill_no } });
  const pays = await all<{ id: string; settlement_id: string; mode: string; amount_paise: number; total: number; acc: string | null; debtor: string | null; room: string | null;
    stay_id: string | null; card_last4: string | null; comp_guest: string | null; at: number; shift_day: string; who: string | null }>(db,
    `SELECT p.id, p.settlement_id, p.mode, a.amount_paise, p.amount_paise AS total, (SELECT name FROM pay_accounts WHERE id = p.pay_account_id) AS acc, d.name AS debtor,
       (SELECT room FROM stays WHERE id = d.stay_id) AS room, d.stay_id, p.card_last4, p.comp_guest, p.at, p.shift_day, ${staffName('p.by_staff')} AS who
     FROM allocations a JOIN payments p ON p.id = a.payment_id LEFT JOIN debtor_accounts d ON d.id = p.debtor_account_id
     WHERE a.business_id = ? AND a.bill_id = ? ORDER BY p.at`, bid, b.id);
  const links: Link[] = [];
  for (const p of pays) {
    const where = p.mode === 'upi' ? p.acc : p.mode === 'card' && p.card_last4 ? `card …${p.card_last4}` : p.mode === 'room' ? `room ${p.room ?? ''} · ${p.debtor ?? ''}`
      : p.mode === 'credit' ? p.debtor : p.mode === 'comp' ? p.comp_guest : null;
    steps.push({ at: p.at, what: `Paid · ${MODE[p.mode] ?? p.mode} ${rs(p.amount_paise)}`, detail: [where, p.total !== p.amount_paise ? `one payment of ${rs(p.total)} for several bills` : null]
      .filter(Boolean).join(' · ') || null, by: p.who, tone: 'good' });
  }
  // A tip carried by one of these payments, with its remark (30 Nov 2026).
  if (pays.length) {
    const sids = [...new Set(pays.map((p) => p.settlement_id))];
    const tips = await all<{ amount_paise: number; reason: string | null; at: number; who: string | null }>(db,
      `SELECT amount_paise, reason, at, ${staffName('by_staff')} AS who FROM settle_differences WHERE business_id = ? AND kind = 'tip' AND settlement_id IN (${sids.map(() => '?').join(', ')})`,
      bid, ...sids);
    for (const x of tips) steps.push({ at: x.at + 1, what: `Tip · ${rs(x.amount_paise)}`, detail: x.reason, by: x.who, tone: 'good' });
  }
  const stayIds = [...new Set(pays.map((p) => p.stay_id).filter(Boolean))] as string[];
  for (const s of stayIds) {
    const inv = await one<{ id: string; invoice_no: string }>(db, 'SELECT id, invoice_no FROM room_invoices WHERE business_id = ? AND stay_id = ?', bid, s);
    if (inv) links.push({ kind: 'invoice', id: inv.id, no: inv.invoice_no });
  }
  const cns = await all<{ cn_no: string; reason: string; total_paise: number; refund_mode: string; at: number; who: string | null }>(db,
    `SELECT cn_no, reason, total_paise, refund_mode, at, ${staffName('by_staff')} AS who FROM credit_notes WHERE business_id = ? AND bill_id = ? ORDER BY at`, bid, b.id);
  for (const n of cns) steps.push({ at: n.at, what: `Credit note ${n.cn_no} · ${rs(n.total_paise)}`, detail: `"${n.reason}" · ${n.refund_mode === 'none' ? 'no money given back' : `given back by ${MODE[n.refund_mode] ?? n.refund_mode}`}`,
    by: n.who, tone: 'bad' });
  steps.sort((x, y) => x.at - y.at);
  const lines = await all<{ name: string; qty: number }>(db, 'SELECT name, qty FROM bill_lines WHERE bill_id = ? ORDER BY rowid', b.id).catch(() => []);
  const paidPaise = pays.reduce((t, p) => t + p.amount_paise, 0);
  const cnPaise = cns.reduce((t, n) => t + n.total_paise, 0);
  const state = b.status === 'void' ? 'Voided' : cnPaise >= b.total_paise ? 'Credit note · nothing left' : b.status === 'settled' ? 'Paid' : 'Not paid yet';
  return { kind: 'bill' as const, id: b.id, no: b.bill_no, state, place: b.place, guest: b.guest_name, totalPaise: b.total_paise, paidPaise, creditNotePaise: cnPaise,
    items: lines.map((l) => `${l.qty} × ${l.name}`), by: b.printed_by, steps, links,
    checkDay: b.status === 'void' ? null : pays[0]?.shift_day ?? b.shift_day,
    // The payments, so a person allowed can change a payment mode from here (4 Dec 2026).
    payments: b.status === 'void' ? [] : await Promise.all(pays.filter((p, i) => pays.findIndex((q) => q.id === p.id) === i)
      .map((p) => payOut(db, bid, { id: p.id, mode: p.mode, amount: p.total, acc: p.acc, last4: p.card_last4 }))) };
}

async function receiptHistory(db: DB, bid: string, id: string) {
  const s = await one<{ id: string; receipt_no: string | null; kind: string; at: number; shift_day: string; who: string | null }>(db,
    `SELECT id, receipt_no, kind, at, shift_day, ${staffName('by_staff')} AS who FROM settlements WHERE business_id = ? AND id = ? AND kind = 'receipt'`, bid, id);
  if (!s) fail(404, 'Receipt not found.');
  const pays = await all<{ id: string; mode: string; amount_paise: number; acc: string | null; card_last4: string | null; debtor: string | null; akind: string | null }>(db,
    `SELECT p.id, p.mode, p.amount_paise, (SELECT name FROM pay_accounts WHERE id = p.pay_account_id) AS acc, p.card_last4, d.name AS debtor, d.kind AS akind
     FROM payments p LEFT JOIN debtor_accounts d ON d.id = p.debtor_account_id WHERE p.settlement_id = ? ORDER BY p.at`, s.id);
  const total = pays.reduce((t, p) => t + p.amount_paise, 0);
  const entries = await all<{ kind: string; amount_paise: number; note: string | null; account: string; akind: string; room: string | null; guest: string | null; stay_id: string | null;
    ext_ref: string | null }>(db,
    `SELECT e.kind, e.amount_paise, e.note, a.name AS account, a.kind AS akind, st.room, st.guest_name AS guest, a.stay_id, k.ext_ref FROM debtor_entries e
       JOIN debtor_accounts a ON a.id = e.account_id LEFT JOIN stays st ON st.id = a.stay_id LEFT JOIN bookings k ON k.id = e.booking_id
     WHERE e.payment_id IN (SELECT id FROM payments WHERE settlement_id = ?) ORDER BY e.at`, s.id);
  const adv = await one<{ guest_name: string; status: string; check_in: string | null; ext_ref: string | null; bci: string | null; bco: string | null; stay_id: string | null;
    room: string | null; kept_at: number | null }>(db,
    `SELECT d.guest_name, d.status, d.check_in, k.ext_ref, k.check_in AS bci, k.check_out AS bco, d.stay_id, (SELECT room FROM stays WHERE id = d.stay_id) AS room, d.kept_at
     FROM desk_advances d LEFT JOIN bookings k ON k.id = d.booking_id WHERE d.settlement_id = ?`, s.id);
  const first = entries.find((e) => e.amount_paise < 0) ?? entries[0];
  const forWhom = adv ? `Advance · ${adv.guest_name}` : first ? (first.akind === 'room' ? `Room ${first.room} · ${first.guest}` : first.account) : null;
  const money = pays.map((p) => `${MODE[p.mode] ?? p.mode} ${rs(p.amount_paise)}${p.mode === 'upi' && p.acc ? ` · ${p.acc}` : p.mode === 'card' && p.card_last4 ? ` · card …${p.card_last4}` : ''}`).join(' + ');
  const steps: Step[] = [{ at: s.at, what: `Taken · ${money}`, detail: forWhom, by: s.who, tone: 'good' }];
  const links: Link[] = [];
  const stayId = adv?.stay_id ?? first?.stay_id ?? null;
  if (adv) {
    const booking = adv.ext_ref ? `booking ${adv.ext_ref}${adv.bci ? ` · ${adv.bci} → ${adv.bco ?? '?'}` : ''}` : `arriving ${adv.check_in ?? '?'}`;
    const STATE: Record<string, string> = { held: `Held for ${booking}`, applied: `Put on room ${adv.room ?? ''}'s bill`, refunded: 'Given back to the guest', kept: 'Kept (guest did not come)',
      cancelled: 'Cancelled' };
    steps.push({ at: adv.kept_at ?? s.at + 1, what: STATE[adv.status] ?? adv.status, detail: adv.status === 'held' ? booking : null });
  }
  const notes = entries.filter((e) => e.note && e.amount_paise < 0 && !e.note.startsWith('Cancelled')).map((e) => e.note);
  if (notes.length) steps[0].detail = [steps[0].detail, ...notes].filter(Boolean).join(' · ');
  const reprints = await all<{ reason: string | null; at: number; who: string | null }>(db,
    `SELECT reason, at, ${staffName('by_staff')} AS who FROM pos_events WHERE business_id = ? AND kind = 'reprint' AND ref = ? ORDER BY at`, bid, s.receipt_no ?? '-');
  for (const r of reprints) steps.push({ at: r.at, what: 'Printed again', detail: r.reason, by: r.who });
  // Payment mode changed (4 Dec 2026): from the Daily check's events, by the receipt's number.
  const changes = await all<{ reason: string | null; detail: string | null; at: number; who: string | null }>(db,
    `SELECT reason, detail, at, ${staffName('by_staff')} AS who FROM pos_events WHERE business_id = ? AND kind = 'pay_change' AND ref = ? ORDER BY at`, bid, s.receipt_no ?? '-');
  for (const x of changes) steps.push({ at: x.at, what: `Payment mode changed · ${x.detail ?? ''}`, detail: x.reason, by: x.who });
  const cancel = await one<{ reason: string; note: string | null; at: number; who: string | null }>(db,
    `SELECT reason, note, at, ${staffName('by_staff')} AS who FROM receipt_cancels WHERE settlement_id = ?`, s.id);
  if (cancel) steps.push({ at: cancel.at, what: 'Cancelled', detail: [cancel.reason, cancel.note].filter(Boolean).join(' · '), by: cancel.who, tone: 'bad' });
  if (stayId) {
    const inv = await one<{ id: string; invoice_no: string }>(db, 'SELECT id, invoice_no FROM room_invoices WHERE business_id = ? AND stay_id = ?', bid, stayId);
    if (inv) links.push({ kind: 'invoice', id: inv.id, no: inv.invoice_no });
  }
  steps.sort((x, y) => x.at - y.at);
  const state = cancel ? 'Cancelled' : adv ? ({ held: 'Held for booking', applied: 'On the room bill', refunded: 'Given back', kept: 'Kept', cancelled: 'Cancelled' } as Record<string, string>)[adv.status] ?? adv.status
    : 'Taken';
  return { kind: 'receipt' as const, id: s.id, no: s.receipt_no ?? 'Receipt', state, guest: forWhom, totalPaise: total, money, by: s.who, steps, links,
    checkDay: cancel ? null : s.shift_day, stayId,
    // The payments, so a person allowed can change a payment mode from here (4 Dec 2026); none on a cancelled receipt.
    payments: cancel ? [] : await Promise.all(pays.map((p) => payOut(db, bid, { id: p.id, mode: p.mode, amount: p.amount_paise, acc: p.acc, last4: p.card_last4 }))),
    at: s.at, shiftDay: s.shift_day, room: adv?.room ?? first?.room ?? null };
}

async function invoiceHistory(db: DB, bid: string, id: string) {
  const i = await one<{ id: string; invoice_no: string; stay_id: string; guest_name: string; room: string; check_in: string; check_out: string; nights: number; total_paise: number;
    at: number; who: string | null; created_at: number; opener: string | null; checked_out_at: number | null; bill_to_name: string | null }>(db,
    `SELECT i.id, i.invoice_no, i.stay_id, i.guest_name, i.room, i.check_in, i.check_out, i.nights, i.total_paise, i.at, ${staffName('i.by_staff')} AS who,
       st.created_at, ${staffName('st.opened_by')} AS opener, st.checked_out_at, i.bill_to_name
     FROM room_invoices i JOIN stays st ON st.id = i.stay_id WHERE i.business_id = ? AND i.id = ?`, bid, id);
  if (!i) fail(404, 'Invoice not found.');
  const steps: Step[] = [{ at: i.created_at, what: `Checked in · room ${i.room}`, detail: i.guest_name, by: i.opener }];
  const es = await all<{ kind: string; amount_paise: number; note: string | null; at: number; who: string | null; bill_id: string | null; bill_no: string | null; settlement_id: string | null;
    receipt_no: string | null; mode: string | null; ext_ref: string | null }>(db,
    `SELECT e.kind, e.amount_paise, e.note, e.at, ${staffName('e.by_staff')} AS who, e.bill_id, b.bill_no, p.settlement_id, s.receipt_no, p.mode, k.ext_ref
     FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id JOIN stays st ON st.id = a.stay_id
       LEFT JOIN bills b ON b.id = e.bill_id LEFT JOIN payments p ON p.id = e.payment_id LEFT JOIN settlements s ON s.id = p.settlement_id LEFT JOIN bookings k ON k.id = e.booking_id
     WHERE a.business_id = ? AND (st.id = ?2 OR st.group_stay_id = ?2) ORDER BY e.at`, bid, i.stay_id);
  for (const e of es) {
    const amt = rs(Math.abs(e.amount_paise));
    if (e.kind === 'room_rent') steps.push({ at: e.at, what: `Room rent ${e.amount_paise < 0 ? '−' : ''}${amt}`, detail: e.note, by: e.who });
    else if (e.kind === 'charge') steps.push({ at: e.at, what: `Food put on the room · ${amt}`, by: e.who, link: e.bill_id ? { kind: 'bill', id: e.bill_id, no: e.bill_no ?? '' } : null });
    else if (e.kind === 'prepaid') steps.push({ at: e.at, what: `${e.note ?? 'Paid before arrival'} · ${amt}`, detail: e.ext_ref ? `booking ${e.ext_ref}` : null, tone: 'good' });
    else if (['receipt', 'advance', 'deposit'].includes(e.kind)) steps.push({ at: e.at, what: `${e.amount_paise > 0 ? 'Receipt cancelled' : e.kind === 'deposit' ? 'Deposit' : 'Paid'} · ${MODE[e.mode ?? ''] ?? ''} ${amt}`.replace('  ', ' '),
      detail: e.note, by: e.who, tone: e.amount_paise > 0 ? 'bad' : 'good',
      link: e.settlement_id && e.receipt_no ? { kind: 'receipt', id: e.settlement_id, no: e.receipt_no } : null });
    else if (e.kind === 'refund') steps.push({ at: e.at, what: `Given back · ${MODE[e.mode ?? ''] ?? ''} ${amt}`, detail: e.note, by: e.who, tone: 'bad' });
    else if (e.kind === 'credit_note') steps.push({ at: e.at, what: `Food credit note · ${amt}`, by: e.who, link: e.bill_id ? { kind: 'bill', id: e.bill_id, no: e.bill_no ?? '' } : null, tone: 'bad' });
    else if (e.kind === 'transfer') steps.push({ at: e.at, what: `${e.amount_paise < 0 ? 'Moved to an account' : 'Moved onto this room'} · ${amt}`, detail: e.note, by: e.who });
  }
  steps.push({ at: i.at, what: `Invoice ${i.invoice_no} · ${rs(i.total_paise)}`, detail: `${i.nights} night${i.nights === 1 ? '' : 's'}${i.bill_to_name ? ` · billed to ${i.bill_to_name}` : ''}`, by: i.who });
  const cns = await all<{ cn_no: string; reason: string; total_paise: number; refund_mode: string; at: number; who: string | null }>(db,
    `SELECT cn_no, reason, total_paise, refund_mode, at, ${staffName('by_staff')} AS who FROM room_credit_notes WHERE invoice_id = ? ORDER BY seq`, i.id);
  for (const n of cns) steps.push({ at: n.at, what: `Credit note ${n.cn_no} · ${rs(n.total_paise)}`, detail: `"${n.reason}" · ${n.refund_mode === 'none' ? 'no money given back' : `given back by ${MODE[n.refund_mode] ?? n.refund_mode}`}`,
    by: n.who, tone: 'bad' });
  if (i.checked_out_at) steps.push({ at: i.checked_out_at + 1, what: 'Checked out' });
  // A booking team advance Bookr confirmed after check-out (1 Dec 2026): its receipt, linked to this stay.
  const late = await all<{ id: string; receipt_no: string; at: number; amount: number; via: string | null }>(db, `SELECT st.id, st.receipt_no, st.at,
      (SELECT sum(amount_paise) FROM payments p WHERE p.settlement_id = st.id) AS amount, (SELECT max(via) FROM payments p WHERE p.settlement_id = st.id) AS via
    FROM settlements st JOIN booking_advances a ON a.id = st.advance_id JOIN bookings k ON k.id = a.booking_id
    WHERE st.business_id = ?1 AND (k.stay_id = ?2 OR k.match_id IN (SELECT id FROM bookings WHERE stay_id = ?2))
      AND NOT EXISTS (SELECT 1 FROM debtor_entries e JOIN payments p ON p.id = e.payment_id WHERE p.settlement_id = st.id)`, bid, i.stay_id);
  for (const x of late) steps.push({ at: x.at, what: `Booking team advance confirmed · ${rs(x.amount)}`, detail: x.via === 'bank' ? 'bank transfer' : 'UPI', tone: 'good',
    link: { kind: 'receipt', id: x.id, no: x.receipt_no } });
  steps.sort((x, y) => x.at - y.at);
  return { kind: 'invoice' as const, id: i.id, no: i.invoice_no, state: i.checked_out_at ? 'Checked out' : 'In house', guest: `Room ${i.room} · ${i.guest_name}`,
    totalPaise: i.total_paise, stay: `${i.check_in} → ${i.check_out}`, stayId: i.stay_id, by: i.who, steps, links: [] as Link[], checkDay: null as string | null };
}

historyRoutes.get(`${B}/history/:kind/:id`, requireAction('pos.view'), async (c) => {
  const { kind, id } = c.req.param();
  if (!isUuid(id)) fail(404, 'Not found.');
  const bid = c.get('businessId');
  const db = c.env.DB;
  const h = kind === 'bill' ? await billHistory(db, bid, id) : kind === 'receipt' ? await receiptHistory(db, bid, id) : kind === 'invoice' ? await invoiceHistory(db, bid, id)
    : fail(404, 'Not found.');
  // Bookr's payment check (a food bill or a receipt): asked only when Bookr is linked, never holding up the history.
  const bookr = h.checkDay && c.req.query('bookr') !== '0' ? await bookrCheck(c.env, bid, h.checkDay, bizOf(c).shift_start_hour, id).catch((e) => ({ connected: true, error: String(e?.message ?? e) }))
    : null;
  return c.json({ ...h, bookr });
});
