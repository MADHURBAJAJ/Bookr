// The bell (owner, 4 Dec 2026): one list of what needs someone now, from checks the screens already make. Each group is
// read only when the person's role may act on it (the same rule as the screen it opens), so a waiter's bell shows the
// restaurant and nothing about money or Bookr. Red: do it now; amber: today; blue: for information.
import { Hono } from 'hono';
import { all, one } from '../../../src/db';
import { fail, isUuid } from '../../../src/http';
import { requireStaff } from '../auth';
import { ACTION_KEY, approvesOf } from '../approvals';
import { can, type Action } from '../permissions';
import { bizOf, clock } from '../util';
import { approvalLists } from '../purchase-approval';
import { notInDjubo } from './frontdesk';
import type { AppEnv } from '../types';

const B = '/businesses/:businessId';
export const attentionRoutes = new Hono<AppEnv>();
attentionRoutes.use(`${B}/*`, requireStaff);

type Item = { tone: 'bad' | 'warn' | 'info'; title: string; sub: string; href: string; go: string };

attentionRoutes.get(`${B}/attention`, async (c) => {
  const bid = c.req.param('businessId');
  const staff = c.get('staff');
  if (!isUuid(bid) || bid !== staff.businessId) fail(404, 'Business not found.');
  c.set('businessId', bid);
  const db = c.env.DB;
  const lim = staff.role === 'manager' ? await approvesOf(db, staff.id) : null;
  const may = (a: Action) => can(staff.role, a) && !(lim?.limited && ACTION_KEY[a] && !lim.keys[ACTION_KEY[a]]);
  const b = bizOf(c);
  const { shiftDay: today, t } = clock(b);
  const groups: { name: string; items: Item[] }[] = [];

  if (may('stays.edit')) {
    const [nd, over] = await Promise.all([notInDjubo(db, bid, today, t),
      all<{ id: string; room: string; guestName: string; plan: string }>(db, `SELECT s.id, s.room, s.guest_name AS guestName,
          coalesce(s.check_out_plan, (SELECT max(k.check_out) FROM bookings k WHERE k.stay_id = s.id)) AS plan
        FROM stays s WHERE s.business_id = ? AND s.checked_out_at IS NULL`, bid)]);
    const items: Item[] = [
      ...over.filter((s) => s.plan && s.plan < today).map((s) => ({ tone: 'bad' as const, title: `Past check-out · ${s.room} · ${s.guestName}`, sub: `Due out ${s.plan}`, href: '#/rooms', go: 'Rooms' })),
      ...nd.map((x) => ({ tone: x.level === 'red' ? 'bad' as const : 'warn' as const,
        title: `Not in Djubo yet · ${x.guestName}`, sub: `${x.rooms} · from ${x.checkIn}`, href: '#/rooms', go: 'Rooms' })),
    ];
    if (items.length) groups.push({ name: 'Rooms', items });
  }
  if (may('pos.view')) {
    const old = await all<{ id: string; place: string; since: string }>(db, `SELECT id, place, opened_shift_day AS since FROM orders
      WHERE business_id = ? AND status IN ('open', 'billed') AND opened_shift_day < ? ORDER BY opened_at LIMIT 20`, bid, today);
    if (old.length) groups.push({ name: 'Restaurant', items: old.map((o) => ({ tone: 'bad', title: `Open since an earlier day · ${o.place}`, sub: `Since ${o.since}`, href: `#/order/${o.id}`, go: 'Open' })) });
  }
  if (may('stock.edit')) {
    const [{ waiting }, counts] = await Promise.all([approvalLists(db, bid, t),
      all<{ store: string; at: number }>(db, `SELECT s.name AS store, k.sent_at AS at FROM stock_counts k JOIN stock_stores s ON s.id = k.store_id
        WHERE k.business_id = ? AND k.status = 'waiting' ORDER BY k.sent_at LIMIT 10`, bid)]);
    const items: Item[] = [
      ...waiting.slice(0, 10).map((w) => ({ tone: 'warn' as const, title: `Purchase bill · ${w.vendor ?? 'Supplier'}${w.invoiceNo ? ` ${w.invoiceNo}` : ''}`,
        sub: `₹${Math.round(w.totalPaise / 100).toLocaleString('en-IN')} · waiting for approval`, href: '#/stock/purchases', go: 'Approve' })),
      ...waiting.filter((w) => w.bookr?.state === 'rejected').map((w) => ({ tone: 'bad' as const, title: `Bookr rejected · ${w.vendor ?? 'bill'}`, sub: w.bookr?.error ?? '', href: '#/stock/purchases', go: 'See why' })),
      ...counts.map((k) => ({ tone: 'warn' as const, title: `${k.store} count waiting for approval`, sub: 'Sent from the phone', href: '#/stock/count', go: 'Approve' })),
    ];
    if (items.length) groups.push({ name: 'Approvals', items });
  }
  if (may('shift.close')) {
    const [rej, fail_] = await Promise.all([
      // A rejected day close that a later one for the same day put right (stored by Bookr) is no longer a problem.
      all<{ kind: string; err: string }>(db, `SELECT r.kind, r.last_error AS err FROM outbox r WHERE r.business_id = ? AND r.sent_at > ? AND r.last_error LIKE 'Rejected%'
        AND NOT (r.kind = 'shift_closed' AND EXISTS (SELECT 1 FROM outbox o WHERE o.business_id = r.business_id AND o.kind = 'shift_closed' AND o.created_at > r.created_at
          AND o.sent_at IS NOT NULL AND o.last_error IS NULL AND json_extract(o.body, '$.shiftDay') = json_extract(r.body, '$.shiftDay')))
        ORDER BY r.sent_at DESC LIMIT 5`, bid, t - 3 * 86_400_000),
      one<{ n: number }>(db, 'SELECT count(*) AS n FROM outbox WHERE business_id = ? AND sent_at IS NULL AND attempts > 2', bid)]);
    const items: Item[] = [
      ...rej.map((r) => ({ tone: 'bad' as const, title: 'A message was rejected by Bookr', sub: r.err.replace(/^Rejected by Bookr:\s*/, ''), href: '#/shift', go: 'See why' })),
      ...(fail_?.n ? [{ tone: 'info' as const, title: `${fail_.n} message${fail_.n === 1 ? '' : 's'} not sent to Bookr yet`, sub: 'They retry by themselves every 5 minutes', href: '#/shift', go: 'Open' }] : []),
    ];
    if (items.length) groups.push({ name: 'Bookr', items });
  }
  // Counts on the top menu (front mock): running orders on Tables, Bookr problems on Money, approvals on Back office.
  const running = may('pos.view') ? (await one<{ n: number }>(db, `SELECT count(*) AS n FROM orders WHERE business_id = ? AND status IN ('open', 'billed')`, bid))?.n ?? 0 : 0;
  const n = (name: string) => groups.find((g) => g.name === name)?.items.length ?? 0;
  return c.json({ groups, count: groups.reduce((t, g) => t + g.items.length, 0), menu: { tables: running, money: n('Bookr'), back: n('Approvals') } });
});
