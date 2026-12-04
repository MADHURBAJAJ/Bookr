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
  { key: 'pay_change', group: 'Money back', label: 'Change payment mode (cash, UPI, card), also after it has gone to Bookr', cap: true },
  { key: 'receipt_cancel', group: 'Money back', label: 'Cancel a receipt', cap: true },
  { key: 'advance_keep', group: 'Money back', label: "Keep a no-show's restaurant advance", cap: false },
  { key: 'low_rate', group: 'Rooms', label: 'A room rate below the set rate', cap: false },
  { key: 'late_checkin', group: 'Rooms', label: 'Check in a booking more than 2 days late', cap: false },
  { key: 'extend_no_djubo', group: 'Rooms', label: 'Extend a stay without Djubo', cap: false },
  { key: 'rent_off', group: 'Rooms', label: 'Take rent off a room bill', cap: true },
  { key: 'no_rent_checkout', group: 'Rooms', label: 'Check out with no room rent on the bill', cap: false },
  { key: 'room_cn', group: 'Rooms', label: 'A room credit note', cap: true },
  // Give credit (owner, 3 Dec 2026): put a bill on a credit account, or open a new one. Owners and managers always may.
  { key: 'new_credit', group: 'Credit and drawer', label: 'Give credit (put a bill on credit, open a new credit account)', cap: true },
  { key: 'drawer_takeover', group: 'Credit and drawer', label: 'Take over the drawer from someone who left', cap: false },
  // A manager's own screens and actions (owner, 1 Dec 2026): ticked for every manager unless the owner unticks them.
  { key: 'reports_view', group: 'Manager screens', label: 'See reports and the Daily check', cap: false, managerOnly: true },
  { key: 'menu_edit', group: 'Manager screens', label: 'Edit the menu, prices and reason lists', cap: false, managerOnly: true },
  { key: 'stock_edit', group: 'Manager screens', label: 'Stock: items, recipes, receiving, transfers, breakage, counts', cap: false, managerOnly: true },
  { key: 'drawer_float', group: 'Manager screens', label: 'Set the drawer float', cap: false, managerOnly: true },
  { key: 'serve_manage', group: 'Manager screens', label: 'Serving: mark served, undo, see photos', cap: false, managerOnly: true },
  { key: 'whatsapp_edit', group: 'Manager screens', label: 'WhatsApp reading on or off for a group', cap: false, managerOnly: true },
] as const;
/** A manager's actions that the owner may take away (1 Dec 2026), and the tick each one follows. */
export const ACTION_KEY: Record<string, ApprovalKey> = { 'bills.void': 'bill_void', 'receipts.cancel': 'receipt_cancel', 'payments.change': 'pay_change', 'reports.view': 'reports_view',
  'menu.edit': 'menu_edit', 'stock.edit': 'stock_edit', 'drawer.float': 'drawer_float', 'serve.manage': 'serve_manage', 'whatsapp.edit': 'whatsapp_edit' };
export const isManagerOnly = (k: string) => APPROVALS.some((a) => a.key === k && 'managerOnly' in a);
export type ApprovalKey = (typeof APPROVALS)[number]['key'];
export type Need = { key: ApprovalKey; paise?: number };
/** limited: a manager the owner restricted (only the ticked keys); without it a manager may do everything. */
export type Approves = { keys: Partial<Record<ApprovalKey, { capPaise?: number | null }>>; nightOnly?: boolean; limited?: boolean };

const KEYS = new Set<string>(APPROVALS.map((a) => a.key));
export const NIGHT_FROM_HOUR = 22;

/** A person's ticks, cleaned: only known keys, caps in whole paise above zero. */
export function readApproves(raw: unknown): Approves | null {
  let v: unknown = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { return null; } }
  if (!v || typeof v !== 'object') return null;
  const o = v as { keys?: Record<string, unknown>; nightOnly?: unknown; limited?: unknown };
  const keys: Approves['keys'] = {};
  for (const [k, x] of Object.entries(o.keys ?? {})) {
    if (!KEYS.has(k)) continue;
    const cap = x && typeof x === 'object' ? (x as { capPaise?: unknown }).capPaise : null;
    keys[k as ApprovalKey] = { capPaise: typeof cap === 'number' && Number.isInteger(cap) && cap > 0 ? cap : null };
  }
  if (o.limited === true) return { keys, nightOnly: o.nightOnly === true, limited: true };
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

/** A manager's steps: everything unless the owner restricted them; then only their ticks, limits and hours. */
export function managerCovers(a: Approves | null, needs: Need[], t: number, shiftStartHour: number): { ok: true } | { ok: false; why: string } {
  if (!a || !a.limited || !needs.length) return { ok: true };
  return covers(a, needs, t, shiftStartHour);
}
