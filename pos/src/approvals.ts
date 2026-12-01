// What a cashier or captain may approve with their own PIN (owner, 1 Dec 2026). Every step below otherwise needs a
// manager's or owner's PIN. The owner ticks them person by person in Settings › Staff, each with an optional amount cap,
// and the person's ticks can be limited to night hours (10 pm to the shift's start). Managers and owners approve all of
// them, as before. Each approval made with a tick is in the audit log ('approval.self') and on the Daily check.
import { one, type DB } from '../../src/db';

export const APPROVALS = [
  { key: 'kot_line', group: 'Restaurant', label: 'Cancel an item already sent to the kitchen', cap: false },
  { key: 'kot_order', group: 'Restaurant', label: 'Cancel a whole order already sent to the kitchen', cap: false },
  { key: 'bill_void', group: 'Restaurant', label: 'Void a bill', cap: true },
  { key: 'discount', group: 'Restaurant', label: 'A discount above the limit', cap: true },
  { key: 'free_item', group: 'Restaurant', label: 'Make an item free', cap: true },
  { key: 'comp_bill', group: 'Restaurant', label: 'A complimentary (NC) bill', cap: true },
  { key: 'short_pay', group: 'Restaurant', label: 'Take less than the bill (beyond the discount limit)', cap: true },
  { key: 'bill_refund', group: 'Money back', label: 'Money back on a paid bill (credit note)', cap: true },
  { key: 'refund', group: 'Money back', label: 'Refund an advance, deposit or account balance', cap: true },
  { key: 'pay_change', group: 'Money back', label: 'Change how a bill was paid (cash, UPI, card)', cap: true },
  { key: 'receipt_cancel', group: 'Money back', label: 'Cancel a receipt', cap: true },
  { key: 'advance_keep', group: 'Money back', label: "Keep a no-show's restaurant advance", cap: false },
  { key: 'low_rate', group: 'Rooms', label: 'A room rate below the set rate', cap: false },
  { key: 'late_checkin', group: 'Rooms', label: 'Check in a booking more than 2 days late', cap: false },
  { key: 'extend_no_djubo', group: 'Rooms', label: 'Extend a stay without Djubo', cap: false },
  { key: 'rent_off', group: 'Rooms', label: 'Take rent off a room bill', cap: true },
  { key: 'no_rent_checkout', group: 'Rooms', label: 'Check out with no room rent on the bill', cap: false },
  { key: 'room_cn', group: 'Rooms', label: 'A room credit note', cap: true },
  { key: 'new_credit', group: 'Credit and drawer', label: 'Open a new credit account', cap: false },
  { key: 'drawer_takeover', group: 'Credit and drawer', label: 'Take over the drawer from someone who left', cap: false },
] as const;
export type ApprovalKey = (typeof APPROVALS)[number]['key'];
export type Need = { key: ApprovalKey; paise?: number };
export type Approves = { keys: Partial<Record<ApprovalKey, { capPaise?: number | null }>>; nightOnly?: boolean };

const KEYS = new Set<string>(APPROVALS.map((a) => a.key));
export const NIGHT_FROM_HOUR = 22;

/** A person's ticks, cleaned: only known keys, caps in whole paise above zero. */
export function readApproves(raw: unknown): Approves | null {
  let v: unknown = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { return null; } }
  if (!v || typeof v !== 'object') return null;
  const o = v as { keys?: Record<string, unknown>; nightOnly?: unknown };
  const keys: Approves['keys'] = {};
  for (const [k, x] of Object.entries(o.keys ?? {})) {
    if (!KEYS.has(k)) continue;
    const cap = x && typeof x === 'object' ? (x as { capPaise?: unknown }).capPaise : null;
    keys[k as ApprovalKey] = { capPaise: typeof cap === 'number' && Number.isInteger(cap) && cap > 0 ? cap : null };
  }
  return Object.keys(keys).length ? { keys, nightOnly: o.nightOnly === true } : null;
}

export async function approvesOf(db: DB, staffId: string): Promise<Approves | null> {
  return readApproves((await one<{ approves: string | null }>(db, 'SELECT approves FROM staff WHERE id = ?', staffId))?.approves ?? null);
}

/** India time's hour now (the POS works in IST). */
const istHour = (t: number) => new Date(t + 330 * 60_000).getUTCHours();
/** Night hours: 10 pm to the shift's start hour (8 am at XOXO). */
export const isNight = (t: number, shiftStartHour: number) => { const h = istHour(t); return h >= NIGHT_FROM_HOUR || h < shiftStartHour; };

const rs = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const label = (k: ApprovalKey) => APPROVALS.find((a) => a.key === k)!.label;

/** Whether these ticks cover every step asked for; the reason when not. */
export function covers(a: Approves | null, needs: Need[], t: number, shiftStartHour: number): { ok: true } | { ok: false; why: string } {
  if (!a || !needs.length) return { ok: false, why: 'a manager or owner must approve' };
  for (const n of needs) {
    const tick = a.keys[n.key];
    if (!tick) return { ok: false, why: `you may not approve "${label(n.key)}"` };
    if (tick.capPaise != null && n.paise != null && n.paise > tick.capPaise) return { ok: false, why: `${rs(n.paise)} is above your limit of ${rs(tick.capPaise)}` };
  }
  if (a.nightOnly && !isNight(t, shiftStartHour)) return { ok: false, why: `your approvals work only from ${NIGHT_FROM_HOUR - 12} pm to ${shiftStartHour} am` };
  return { ok: true };
}
