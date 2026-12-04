/**
 * Changing a POS payment's method (owner approved 4 Dec 2026; POS session request B). Staff often press the wrong method.
 * While the POS day is open the POS changes it and sends payment_method_changed; once the POS day is closed only the
 * owner or accountant changes it, in Bookr, and the POS is not told. Either way: the payment lines change (method, pay
 * account, card details), the books are posted again, Payment proof follows, and a history row is kept.
 */
import { all, now, one, stmt, type DB } from './db';
import { postBill, postReceipt } from './ledger';
import { unlinkChanged } from './proof';

export type PayMode = 'cash' | 'upi' | 'card' | 'bank';
const PAY_MODES: PayMode[] = ['cash', 'upi', 'card', 'bank'];

export class PayChangeError extends Error {}

export interface PayChange {
  paymentId: string; fromMode: string; toMode: string; amountPaise: number; bookrAccountId: string | null; payAccountName: string | null;
  cardApproval: string | null; cardLast4: string | null; reason: string; changedBy: string; at: number;
}

const MODE_WORD: Record<string, string> = { cash: 'cash', upi: 'UPI', card: 'card', bank: 'bank' };

/** Checks and makes one change. Returns 'same' when the payment already has that method (a resend is safe). */
export async function changePayMethod(db: DB, bid: string, c: PayChange, src: { source: 'pos' | 'bookr'; id: string; userId: string | null; body: string | null }):
  Promise<'changed' | 'same'> {
  const lines = await all<{ id: string; bill_id: string | null; kind: string; mode: string; amount_paise: number; payment_total_paise: number; pay_account: string | null;
    account_id: string | null; shift_day: string }>(db,
    'SELECT id, bill_id, kind, mode, amount_paise, payment_total_paise, pay_account, account_id, shift_day FROM pos_payment_lines WHERE business_id = ? AND payment_id = ?', bid, c.paymentId);
  if (!lines.length) throw new PayChangeError('No payment with that paymentId.');
  if (!PAY_MODES.includes(c.toMode as PayMode) || !PAY_MODES.includes(c.fromMode as PayMode)) throw new PayChangeError('Only cash, UPI, card and bank can be changed.');
  const onBill = lines.some((l) => l.bill_id);
  if (onBill && c.toMode === 'bank') throw new PayChangeError('A bill is paid by cash, UPI or card, not bank.');
  if (c.fromMode === c.toMode) throw new PayChangeError('fromMode and toMode are the same.');
  const mode = lines[0].mode;
  if (lines.some((l) => l.mode !== mode)) throw new PayChangeError('The payment has lines of more than one method.');
  const total = lines[0].payment_total_paise;
  if (c.amountPaise !== total && c.amountPaise !== lines.reduce((t, l) => t + l.amount_paise, 0)) throw new PayChangeError('amountPaise differs from the payment.');
  const t = now();
  const keep = (outcome: 'changed' | 'same') => stmt(db, `INSERT INTO pos_payment_changes (id, business_id, payment_id, source, outcome, from_mode, to_mode, from_account, to_account,
      amount_paise, reason, changed_by, user_id, at, body, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    src.id, bid, c.paymentId, src.source, outcome, c.fromMode, c.toMode, lines[0].pay_account, c.toMode === 'cash' ? null : c.payAccountName, c.amountPaise,
    c.reason, c.changedBy, src.userId, c.at, src.body, t);
  if (mode === c.toMode) { await keep('same').run(); return 'same'; }
  if (mode !== c.fromMode) throw new PayChangeError(`The payment is ${MODE_WORD[mode] ?? mode} in Bookr, not ${MODE_WORD[c.fromMode]}.`);
  const card = c.toMode === 'card';
  await db.batch([
    stmt(db, `UPDATE pos_payment_lines SET mode = ?, account_id = ?, pay_account = ?, card_approval = ?, card_last4 = ? WHERE business_id = ? AND payment_id = ?`,
      c.toMode, c.toMode === 'cash' ? null : c.bookrAccountId, c.toMode === 'cash' ? null : c.payAccountName, card ? c.cardApproval : null, card ? c.cardLast4 : null, bid, c.paymentId),
    keep('changed'),
    stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'pos.pay_method', 'pos_payment_lines', ?, ?, ?, ?)`,
      bid, src.userId, c.paymentId, JSON.stringify({ mode, payAccount: lines[0].pay_account }),
      JSON.stringify({ mode: c.toMode, payAccount: c.payAccountName, reason: c.reason, by: c.changedBy, source: src.source }), t),
  ]);
  // Payment proof: changed away from UPI or card, its screenshot no longer proves it.
  if (mode === 'upi' || mode === 'card') {
    const why = `Payment changed ${MODE_WORD[mode]} → ${MODE_WORD[c.toMode]}${src.source === 'pos' ? ' in the POS' : ' in Bookr'} by ${c.changedBy}.`;
    for (const b of new Set(lines.map((l) => l.bill_id).filter(Boolean) as string[])) await unlinkChanged(db, bid, 'bill', b, mode, why);
    if (!onBill) await unlinkChanged(db, bid, 'receipt', c.paymentId, mode, why);
  }
  // The books, again.
  try {
    for (const b of new Set(lines.map((l) => l.bill_id).filter(Boolean) as string[])) await postBill(db, bid, b);
    if (!onBill) await postReceipt(db, bid, c.paymentId);
  } catch (e) {
    console.error('ledger posting after a method change', e);
  }
  return 'changed';
}

/** A payment's changes, newest first, as "changed cash → UPI in the POS by Ravi". */
export async function changesOf(db: DB, bid: string, paymentIds: string[]) {
  if (!paymentIds.length) return new Map<string, { text: string; at: number; reason: string | null }[]>();
  const rows = await all<{ payment_id: string; source: string; from_mode: string; to_mode: string; changed_by: string | null; at: number | null; received_at: number; reason: string | null }>(db,
    `SELECT payment_id, source, from_mode, to_mode, changed_by, at, received_at, reason FROM pos_payment_changes
     WHERE business_id = ? AND outcome = 'changed' AND payment_id IN (${paymentIds.map(() => '?').join(',')}) ORDER BY received_at DESC`, bid, ...paymentIds);
  const out = new Map<string, { text: string; at: number; reason: string | null }[]>();
  for (const r of rows) {
    const x = out.get(r.payment_id) ?? [];
    x.push({ text: `changed ${MODE_WORD[r.from_mode] ?? r.from_mode} → ${MODE_WORD[r.to_mode] ?? r.to_mode} ${r.source === 'pos' ? 'in the POS' : 'in Bookr'} by ${r.changed_by ?? '—'}`,
      at: r.at ?? r.received_at, reason: r.reason });
    out.set(r.payment_id, x);
  }
  return out;
}

/** Bookr's own change is only for a POS day the POS has closed. */
export async function posDayClosed(db: DB, bid: string, shiftDay: string) {
  return !!(await one(db, 'SELECT 1 AS x FROM pos_shift_closes WHERE business_id = ? AND shift_day = ? LIMIT 1', bid, shiftDay));
}
