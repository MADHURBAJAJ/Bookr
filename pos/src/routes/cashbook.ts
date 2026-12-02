// The Cash book (owner, 2 Dec 2026): the one page for the cash drawer. Cashiers, managers and owners open it. It lists a
// day's cash in time order with a running balance (bills and receipts paid in cash, refunds, and the entries made here),
// what the drawer should hold, the counts, and the deposits held. Entries made here: money added from owner, other income,
// staff paid back, a deposit or advance from someone (held until given back, which a manager approves, or used); and
// expenses under a head (anyone adds a head) and staff advances. Handover, take over and the counts (total only) are the
// drawer routes; this page calls them.
import { Hono, type Context } from 'hono';
import { all, isUniqueViolation, newId, now, one, stmt, type DB } from '../../../src/db';
import { body, date, fail, isUuid, text } from '../../../src/http';
import { parsePaise } from '../../../src/money';
import { approval, requireAction, requireStaff } from '../auth';
import { rs } from '../billing';
import { cashBetween, cashGuard, openDrawer } from './drawers';
import { counterMoney } from './receipt-cancels';
import { sendSoon } from '../sync';
import { audit, bizOf, clock } from '../util';
import type { AppEnv } from '../types';

export const cashBookRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
cashBookRoutes.use(`${B}/*`, requireStaff);

const DAY = 86_400_000;
const shiftEnd = (day: string, hour: number) => Date.parse(day + 'T00:00:00Z') + DAY + hour * 3_600_000 - 19_800_000;
export const DEFAULT_HEADS = ['Groceries', 'Gas', 'Maintenance', 'Transport', 'Other'];
const IN_KINDS = ['money_added', 'other_income', 'staff_back', 'deposit'] as const;
const OUT_KINDS = ['expense', 'staff_advance', 'taken_out'] as const;
export const KIND_NAME: Record<string, string> = { money_added: 'Money added from owner', other_income: 'Other income', staff_back: 'Staff paid back', deposit: 'Deposit or advance (held)',
  expense: 'Expense', staff_advance: 'Staff advance', taken_out: 'Taken out', deposit_back: 'Deposit given back', deposit_used: 'Deposit used' };

/** Cash the drawer should hold at a moment: the drawer open then (its opening and the cash since), or the last count. */
export async function holdAt(db: DB, bid: string, t: number) {
  const d = await one<{ opened_at: number; opening_paise: number }>(db, `SELECT opened_at, opening_paise FROM drawers WHERE business_id = ? AND opened_at <= ? AND (closed_at IS NULL OR closed_at > ?)
    ORDER BY opened_at DESC LIMIT 1`, bid, t, t);
  if (d) { const c = await cashBetween(db, bid, d.opened_at, t); return d.opening_paise + c.inPaise - c.outPaise; }
  const last = await one<{ closed_at: number; counted_paise: number | null }>(db, `SELECT closed_at, counted_paise FROM drawers WHERE business_id = ? AND closed_at <= ? ORDER BY closed_at DESC LIMIT 1`, bid, t);
  if (last) { const c = await cashBetween(db, bid, last.closed_at, t); return (last.counted_paise ?? 0) + c.inPaise - c.outPaise; }
  return 0;
}

/** The day's opening (2 Dec 2026): the drawer counted at the previous day's close if there was one (the close runs a little
 *  after the hour, so "should hold" at the hour would show the uncounted amount), else what the drawer should hold. */
async function openingAt(db: DB, bid: string, start: number) {
  const d = await one<{ closed_at: number; counted_paise: number }>(db, `SELECT d.closed_at, d.counted_paise FROM drawers d JOIN shift_closes s
      ON s.business_id = d.business_id AND s.closed_at = d.closed_at
    WHERE d.business_id = ? AND d.counted_paise IS NOT NULL AND s.closed_at BETWEEN ? AND ? ORDER BY s.closed_at DESC LIMIT 1`, bid, start - 12 * 3_600_000, start + 3_600_000);
  if (!d) return holdAt(db, bid, start);
  const c = d.closed_at >= start ? await cashBetween(db, bid, start, d.closed_at) : await cashBetween(db, bid, d.closed_at, start);
  const net = c.inPaise - c.outPaise;
  return d.closed_at >= start ? d.counted_paise - net : d.counted_paise + net;
}

async function heads(db: DB, bid: string, staffId: string | null) {
  let rows = await all<{ id: string; name: string }>(db, 'SELECT id, name FROM expense_heads WHERE business_id = ? AND hidden = 0 ORDER BY created_at, name', bid);
  if (!rows.length && !(await one(db, 'SELECT 1 FROM expense_heads WHERE business_id = ?', bid))) {
    const t = now();
    await db.batch(DEFAULT_HEADS.map((n, i) => stmt(db, 'INSERT OR IGNORE INTO expense_heads (id, business_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)', newId(), bid, n, staffId, t + i)));
    rows = await all(db, 'SELECT id, name FROM expense_heads WHERE business_id = ? AND hidden = 0 ORDER BY created_at, name', bid);
  }
  return rows;
}

/** Deposits and advances taken here and not yet given back or used. */
async function heldDeposits(db: DB, bid: string) {
  return all<{ id: string; person: string | null; note: string | null; amountPaise: number; at: number; shiftDay: string; by: string | null }>(db, `
    SELECT d.id, d.person, d.note, d.amount_paise AS amountPaise, d.at, d.shift_day AS shiftDay, (SELECT name FROM staff WHERE id = d.by_staff) AS "by"
    FROM cash_entries d WHERE d.business_id = ? AND d.kind = 'deposit' AND NOT EXISTS (SELECT 1 FROM cash_entries x WHERE x.ref_id = d.id) ORDER BY d.at`, bid);
}

type Row = { at: number; what: string; ref: string | null; who: string | null; inPaise: number; outPaise: number; group: string; other?: boolean;
  /** A count or change of cashier (2 Dec 2026): the balance is set to the counted cash here. */
  setTo?: number; differencePaise?: number | null };

cashBookRoutes.get(`${B}/cashbook`, requireAction('shift.close'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const b = bizOf(c);
  const today = clock(b).shiftDay;
  const day = c.req.query('day') ? date({ day: c.req.query('day') }, 'day', 'Shift day') : today;
  if (day > today) fail(400, 'That day has not started yet.');
  const start = shiftEnd(day, b.shift_start_hour) - DAY;
  const end = Math.min(shiftEnd(day, b.shift_start_hour), now());
  const [opening, closing] = await Promise.all([openingAt(db, bid, start), holdAt(db, bid, end)]);
  const rows: Row[] = [];
  // Bills and receipts paid in cash (cancelled receipts and the booking team's advances are not the drawer's).
  // Whose drawer each cash went into, and who took it (2 Dec 2026): cash taken by someone other than the holder is marked.
  const pays = await all<{ at: number; amount: number; kind: string; receipt_no: string | null; bills: string | null; place: string | null; guest: string | null; account: string | null;
      taker: string | null; holder: string | null }>(db, `
    SELECT p.at, p.amount_paise AS amount, s.kind, s.receipt_no, (SELECT name FROM staff WHERE id = p.by_staff) AS taker, (SELECT h.name FROM drawers d JOIN staff h ON h.id = d.held_by WHERE d.business_id = ?1 AND d.opened_at < p.at AND (d.closed_at IS NULL OR d.closed_at >= p.at) ORDER BY d.opened_at DESC LIMIT 1) AS holder,
      (SELECT group_concat(b2.bill_no, ', ') FROM allocations a JOIN bills b2 ON b2.id = a.bill_id WHERE a.payment_id = p.id) AS bills,
      (SELECT o.place FROM allocations a JOIN bills b2 ON b2.id = a.bill_id JOIN orders o ON o.id = b2.order_id WHERE a.payment_id = p.id LIMIT 1) AS place,
      (SELECT st.room || ' · ' || st.guest_name FROM debtor_entries e JOIN debtor_accounts da ON da.id = e.account_id JOIN stays st ON st.id = da.stay_id WHERE e.payment_id = p.id LIMIT 1) AS guest,
      (SELECT da.name FROM debtor_entries e JOIN debtor_accounts da ON da.id = e.account_id WHERE e.payment_id = p.id LIMIT 1) AS account
    FROM payments p JOIN settlements s ON s.id = p.settlement_id
    WHERE p.business_id = ?1 AND p.mode = 'cash' AND p.shift_day = ?2 AND ${counterMoney('p.settlement_id')} ORDER BY p.at`, bid, day);
  const by = (taker: string | null, holder: string | null) => (taker && holder && taker !== holder ? `taken by ${taker} into ${holder}'s drawer` : null);
  for (const p of pays) rows.push(p.kind === 'bills'
    ? { at: p.at, what: 'Restaurant bill', ref: p.bills, who: [p.place, by(p.taker, p.holder)].filter(Boolean).join(' · ') || null, inPaise: p.amount, outPaise: 0, group: 'bills', other: !!by(p.taker, p.holder) }
    : { at: p.at, what: p.guest ? 'Room receipt' : 'Receipt', ref: p.receipt_no, who: [p.guest ?? p.account, by(p.taker, p.holder)].filter(Boolean).join(' · ') || null, inPaise: p.amount, outPaise: 0, group: 'receipts', other: !!by(p.taker, p.holder) });
  for (const o of await all<{ at: number; kind: string; amount_paise: number; note: string }>(db, "SELECT at, kind, amount_paise, note FROM drawer_outs WHERE business_id = ? AND mode = 'cash' AND shift_day = ?", bid, day))
    rows.push({ at: o.at, what: o.kind === 'refund' ? 'Refund' : 'Paid out', ref: null, who: o.note, inPaise: 0, outPaise: o.amount_paise, group: o.kind === 'refund' ? 'refunds' : 'paid_out' });
  for (const n of await all<{ at: number; cn_no: string; total_paise: number }>(db, "SELECT at, cn_no, total_paise FROM credit_notes WHERE business_id = ? AND refund_mode = 'cash' AND shift_day = ?", bid, day))
    rows.push({ at: n.at, what: 'Refund (credit note)', ref: n.cn_no, who: null, inPaise: 0, outPaise: n.total_paise, group: 'refunds' });
  const entries = await all<{ id: string; at: number; dir: string; kind: string; head: string | null; person: string | null; amount_paise: number; note: string | null; by: string | null; holder: string | null }>(db,
    `SELECT e.id, e.at, e.dir, e.kind, e.head, e.person, e.amount_paise, e.note, (SELECT name FROM staff WHERE id = e.by_staff) AS "by", (SELECT h.name FROM drawers d JOIN staff h ON h.id = d.held_by WHERE d.business_id = ?1 AND d.opened_at < e.at AND (d.closed_at IS NULL OR d.closed_at >= e.at) ORDER BY d.opened_at DESC LIMIT 1) AS holder
     FROM cash_entries e WHERE e.business_id = ?1 AND e.shift_day = ?2`, bid, day);
  for (const e of entries) if (e.dir !== 'none') rows.push({ at: e.at, what: `${KIND_NAME[e.kind]}${e.head ? ` · ${e.head}` : ''}`, ref: null,
    who: [e.person, e.note, by(e.by, e.holder) ?? (e.by ? `by ${e.by}` : null)].filter(Boolean).join(' · ') || null, inPaise: e.dir === 'in' ? e.amount_paise : 0, outPaise: e.dir === 'out' ? e.amount_paise : 0, group: e.kind, other: !!by(e.by, e.holder) });
  const sum = (g: string, k: 'inPaise' | 'outPaise') => rows.filter((r) => r.group === g).reduce((t, r) => t + r[k], 0);
  const groups = [...new Set(rows.map((r) => r.group))];
  const totals = Object.fromEntries(groups.map((g) => [g, { inPaise: sum(g, 'inPaise'), outPaise: sum(g, 'outPaise'), n: rows.filter((r) => r.group === g).length }]));
  const byHead = Object.entries(entries.filter((e) => e.kind === 'expense').reduce<Record<string, number>>((m, e) => { m[e.head!] = (m[e.head!] ?? 0) + e.amount_paise; return m; }, {}))
    .map(([head, paise]) => ({ head, paise }));
  // Counts and handovers of the day.
  const counts = await all<{ at: number; kind: string; holder: string; counted: number | null; expected: number | null; diff: number | null; reason: string | null; to: string | null }>(db, `
    SELECT d.closed_at AS at, d.close_kind AS kind, s.name AS holder, d.counted_paise AS counted, d.expected_paise AS expected, d.difference_paise AS diff, d.difference_reason AS reason,
      (SELECT n.name FROM drawers x JOIN staff n ON n.id = x.held_by WHERE x.business_id = d.business_id AND x.opened_at = d.closed_at LIMIT 1) AS "to"
    FROM drawers d JOIN staff s ON s.id = d.held_by WHERE d.business_id = ? AND d.closed_at > ? AND d.closed_at <= ? ORDER BY d.closed_at`, bid, start, shiftEnd(day, b.shift_start_hour));
  // Each count or change of cashier is a row too, after the cash of the same moment: the balance is set to the count, so
  // a difference shows where it happened and the last balance is what the drawer should hold.
  const countRows: Row[] = counts.filter((x) => x.counted !== null).map((x) => ({ at: x.at, ref: null, inPaise: 0, outPaise: 0, group: 'count', setTo: x.counted!, differencePaise: x.diff,
    what: x.kind === 'handover' || x.kind === 'takeover' ? `${x.holder} → ${x.to ?? ''}` : x.kind === 'day_close' ? `Day closed · ${x.holder}` : `Counted · ${x.holder}`,
    who: [`counted ${rs(x.counted!)}`, x.kind === 'takeover' ? `${x.holder} not present` : null, x.reason].filter(Boolean).join(' · ') }));
  const ordered = [...rows, ...countRows].sort((a, z) => a.at - z.at || (a.setTo === undefined ? 0 : 1) - (z.setTo === undefined ? 0 : 1));
  let bal = opening;
  const list = ordered.map((r) => { bal = r.setTo ?? bal + r.inPaise - r.outPaise; return { ...r, balancePaise: bal }; });
  // The drawer now (2 Dec 2026): its own start, cash in and out since, and what it should hold, for the person holding it.
  const open = day === today ? await one<{ opened_at: number; opening_paise: number; holder: string; held_by: string }>(db,
    'SELECT d.opened_at, d.opening_paise, s.name AS holder, d.held_by FROM drawers d JOIN staff s ON s.id = d.held_by WHERE d.business_id = ? AND d.closed_at IS NULL', bid) : null;
  const since = open ? await cashBetween(db, bid, open.opened_at, now()) : null;
  const drawer = open && since ? { holder: open.holder, heldBy: open.held_by, since: open.opened_at, openingPaise: open.opening_paise, inPaise: since.inPaise, outPaise: since.outPaise,
    holdsPaise: open.opening_paise + since.inPaise - since.outPaise } : null;
  const signOuts = await all<{ at: number; name: string | null }>(db, `SELECT a.created_at AS at, (SELECT name FROM staff WHERE id = a.staff_id) AS name FROM audit_log a
    WHERE a.business_id = ? AND a.action = 'drawer.signed_out' AND a.created_at > ? AND a.created_at <= ? ORDER BY a.created_at`, bid, start, shiftEnd(day, b.shift_start_hour));
  const close = await one<{ counted_paise: number; counted_at: number | null; auto: number; closed_at: number; difference_paise: number }>(db,
    'SELECT counted_paise, counted_at, auto, closed_at, difference_paise FROM shift_closes WHERE business_id = ? AND shift_day = ?', bid, day);
  // A day that closed by itself and was not counted: counted now, and that count goes to Bookr for it.
  // Only one that closed while the drawer now open was running: an older one can no longer be counted (2 Dec 2026).
  const uncounted = await one<{ shift_day: string; closed_at: number }>(db, `SELECT shift_day, closed_at FROM shift_closes WHERE business_id = ? AND auto = 1 AND counted_at IS NULL
    AND shift_day >= ? AND closed_at > coalesce((SELECT opened_at FROM drawers WHERE business_id = ? AND closed_at IS NULL), 0) ORDER BY shift_day DESC LIMIT 1`,
    bid, new Date(Date.parse(today) - 3 * DAY).toISOString().slice(0, 10), bid);
  const counting = (await one<{ n: number }>(db, 'SELECT drawer_count AS n FROM businesses WHERE id = ?', bid))!.n === 1;
  return c.json({ day, today, opening, closing, drawer, list, totals, byHead, counts, signOuts, closed: close ? { countedPaise: close.counted_at ? close.counted_paise : null, auto: !!close.auto,
    closedAt: close.closed_at, differencePaise: close.counted_at ? close.difference_paise : null } : null, uncounted, counting,
    heads: await heads(db, bid, c.get('staff').id), held: await heldDeposits(db, bid) });
});

function cashOutbox(db: DB, bid: string, e: Record<string, unknown>, t: number) {
  return stmt(db, "INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, 'cash_entry', ?, ?)", newId(), bid, JSON.stringify(e), t);
}

// A cash entry: money in that is not a bill, or money out that is not a refund. Into the drawer open now (or one opened for
// the person recording it, as with the first cash of a day).
cashBookRoutes.post(`${B}/cashbook/entries`, requireAction('shift.close'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const me = c.get('staff');
  const data = await body(c);
  const kind = typeof data.kind === 'string' && ([...IN_KINDS, ...OUT_KINDS] as string[]).includes(data.kind) ? data.kind : fail(400, 'Choose what it is.');
  const amount = parsePaise(typeof data.amount === 'string' ? data.amount : String(data.amount ?? ''));
  if (amount === null || amount <= 0) fail(400, 'Type the amount in rupees.');
  const note = text(data, 'note', 'Note', { optional: true, max: 160 }) ?? null;
  const person = text(data, 'person', kind === 'deposit' ? 'Who it is from' : kind === 'taken_out' ? 'Who took it' : 'Which staff', { optional: !['staff_back', 'staff_advance', 'deposit', 'taken_out'].includes(kind), max: 80 }) ?? null;
  let head: string | null = null;
  if (kind === 'expense') {
    const h = await one<{ name: string }>(db, 'SELECT name FROM expense_heads WHERE business_id = ? AND id = ?', bid, typeof data.headId === 'string' ? data.headId : '');
    if (!h) fail(400, 'Choose the expense head.');
    head = h.name;
    if (!note) fail(400, 'Say what it was for.');
  }
  if (kind === 'other_income' && !note) fail(400, 'Say what the income is.');
  await cashGuard(c, true);
  const dr = await openDrawer(db, bid);
  const b = bizOf(c);
  const t = now();
  const id = newId();
  const dir = (IN_KINDS as readonly string[]).includes(kind) ? 'in' : 'out';
  const shiftDay = clock(b).shiftDay;
  await db.batch([
    stmt(db, `INSERT INTO cash_entries (id, business_id, dir, kind, head, person, amount_paise, note, drawer_id, shift_day, by_staff, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, bid, dir, kind, head, person, amount, note, dr?.id ?? null, shiftDay, me.id, t),
    cashOutbox(db, bid, { entryId: id, shiftDay, at: t, dir, kind, head, person, amountPaise: amount, note, by: me.name }, t),
    audit(db, bid, me.id, 'cash.entry', 'cash_entries', id, null, { dir, kind, head, person, amountPaise: amount, note }),
  ]);
  sendSoon(c, bid);
  return c.json({ ok: true, id }, 201);
});

// A new expense head (anyone using the Cash book, for now).
cashBookRoutes.post(`${B}/cashbook/heads`, requireAction('shift.close'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const name = text(await body(c), 'name', 'Head name', { max: 40 })!;
  await heads(db, bid, c.get('staff').id);
  const id = newId();
  try {
    await db.batch([stmt(db, 'INSERT INTO expense_heads (id, business_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)', id, bid, name.trim(), c.get('staff').id, now()),
      audit(db, bid, c.get('staff').id, 'cash.head', 'expense_heads', id, null, { name })]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, `"${name.trim()}" is already a head.`);
    throw e;
  }
  return c.json({ ok: true, id, name: name.trim() }, 201);
});

async function deposit(c: Context<AppEnv>) {
  const id = c.req.param('id');
  const d = await one<{ id: string; amount_paise: number; person: string | null }>(c.env.DB, `SELECT id, amount_paise, person FROM cash_entries WHERE id = ? AND business_id = ? AND kind = 'deposit'
    AND NOT EXISTS (SELECT 1 FROM cash_entries x WHERE x.ref_id = cash_entries.id)`, isUuid(id ?? '') ? id : null, c.get('businessId'));
  if (!d) fail(404, 'No deposit held with that id (given back or used already?).');
  return d;
}

// A held deposit given back in cash: a manager approves (owner, 2 Dec 2026), like refunds.
cashBookRoutes.post(`${B}/cashbook/deposits/:id/back`, requireAction('shift.close'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const me = c.get('staff');
  const d = await deposit(c);
  const data = await body(c);
  const approver = await approval(c, data, 'Giving a deposit back', { key: 'refund', paise: d.amount_paise });
  await cashGuard(c, true);
  const dr = await openDrawer(db, bid);
  const t = now();
  const id = newId();
  const shiftDay = clock(bizOf(c)).shiftDay;
  await db.batch([
    stmt(db, `INSERT INTO cash_entries (id, business_id, dir, kind, person, amount_paise, note, ref_id, drawer_id, shift_day, by_staff, approved_by, at) VALUES (?, ?, 'out', 'deposit_back', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, bid, d.person, d.amount_paise, text(data, 'note', 'Note', { optional: true, max: 160 }) ?? null, d.id, dr?.id ?? null, shiftDay, me.id, approver.id, t),
    cashOutbox(db, bid, { entryId: id, shiftDay, at: t, dir: 'out', kind: 'deposit_back', person: d.person, amountPaise: d.amount_paise, refId: d.id, by: me.name, approvedBy: approver.name }, t),
    audit(db, bid, me.id, 'cash.deposit_back', 'cash_entries', id, null, { depositId: d.id, amountPaise: d.amount_paise, approvedBy: approver.name }),
  ]);
  sendSoon(c, bid);
  return c.json({ ok: true });
});

// A held deposit used (on a bill, an event): closed with a note; no cash moves.
cashBookRoutes.post(`${B}/cashbook/deposits/:id/used`, requireAction('shift.close'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const me = c.get('staff');
  const d = await deposit(c);
  const note = text(await body(c), 'note', 'What it was used for', { max: 160 })!;
  const t = now();
  const id = newId();
  const shiftDay = clock(bizOf(c)).shiftDay;
  await db.batch([
    stmt(db, `INSERT INTO cash_entries (id, business_id, dir, kind, person, amount_paise, note, ref_id, shift_day, by_staff, at) VALUES (?, ?, 'none', 'deposit_used', ?, ?, ?, ?, ?, ?, ?)`,
      id, bid, d.person, d.amount_paise, note, d.id, shiftDay, me.id, t),
    cashOutbox(db, bid, { entryId: id, shiftDay, at: t, dir: 'none', kind: 'deposit_used', person: d.person, amountPaise: d.amount_paise, note, refId: d.id, by: me.name }, t),
    audit(db, bid, me.id, 'cash.deposit_used', 'cash_entries', id, null, { depositId: d.id, note }),
  ]);
  sendSoon(c, bid);
  return c.json({ ok: true });
});
