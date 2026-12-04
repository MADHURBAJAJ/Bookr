// Slips the Windows app could not print (owner, 4 Dec 2026). The counter sends each "Not printed" here as it happens, so a
// printing problem can be looked into later: when, which slip, which printer, and why. It is only a note: the slip itself
// is still printed again from the counter.
import { Hono } from 'hono';
import { all, newId, now, stmt } from '../../../src/db';
import { body, fail } from '../../../src/http';
import { requireAction, requireStaff } from '../auth';
import type { AppEnv } from '../types';

export const printFailureRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
printFailureRoutes.use(`${B}/print-failures`, requireStaff);
const KINDS = ['bill', 'kot', 'report', 'warn'] as const;
const txt = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

printFailureRoutes.post(`${B}/print-failures`, requireAction('pos.view'), async (c) => {
  const bid = c.get('businessId');
  const b = await body(c);
  const items = Array.isArray(b.items) ? b.items.slice(0, 20) : [];
  if (!items.length) fail(400, 'Nothing to note.');
  const t = now();
  const rows = items.map((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const kind = KINDS.includes(r.kind as (typeof KINDS)[number]) ? (r.kind as string) : 'bill';
    // When it happened on the counter: not in the future, and not more than a day back.
    const at = typeof r.at === 'number' && r.at <= t && r.at > t - 86_400_000 ? Math.floor(r.at) : t;
    return { kind, at, station: txt(r.station, 60), label: txt(r.label, 120), printer: txt(r.printer, 120), error: txt(r.error, 300) ?? 'not printed' };
  });
  await c.env.DB.batch(rows.map((r) => stmt(c.env.DB, 'INSERT INTO print_failures (id, business_id, device_id, staff_id, at, kind, station, label, printer, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(), bid, c.get('deviceId') ?? null, c.get('staff').id, r.at, r.kind, r.station, r.label, r.printer, r.error)));
  return c.json({ ok: true, saved: rows.length });
});

// For the owner and managers: the last week's notes, newest first.
printFailureRoutes.get(`${B}/print-failures`, requireAction('reports.view'), async (c) => {
  const rows = await all(c.env.DB, `SELECT p.at, p.kind, p.station, p.label, p.printer, p.error, d.name AS device, s.name AS byName FROM print_failures p
    LEFT JOIN devices d ON d.id = p.device_id LEFT JOIN staff s ON s.id = p.staff_id WHERE p.business_id = ? AND p.at > ? ORDER BY p.at DESC LIMIT 200`, c.get('businessId'), now() - 7 * 86_400_000);
  return c.json({ failures: rows });
});
