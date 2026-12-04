// Slips not printed (owner, 4 Dec 2026): the counter notes each one on the server, for its own business only; the owner
// sees the last week's. Invented data only.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('print failures', () => {
  it('saves what the counter sends, for its own business, and the owner reads them', async () => {
    const s = await setupBusiness();
    const r = await s.counter.post(`${s.B}/print-failures`, { items: [
      { kind: 'kot', station: 'Kitchen', label: 'KOT 12 · T4', printer: 'KOT', error: 'KOT: The printer did not answer in 20 seconds.', at: Date.now() - 60_000 },
      { kind: 'nonsense', label: 'x'.repeat(500), error: '', at: Date.now() + 9e9 },
    ] });
    expect(r.status).toBe(200);
    expect(r.json.saved).toBe(2);
    const rows = await q('SELECT kind, station, label, printer, error, at, device_id FROM print_failures WHERE business_id = ? ORDER BY at', s.businessId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'kot', station: 'Kitchen', label: 'KOT 12 · T4', printer: 'KOT' });
    expect(rows[0].device_id).toBeTruthy();
    expect(rows[1].kind).toBe('bill');
    expect(rows[1].label).toHaveLength(120);
    expect(rows[1].error).toBe('not printed');
    expect(rows[1].at).toBeLessThanOrEqual(Date.now());
    const list = await s.owner.get(`${s.B}/print-failures`);
    expect(list.status).toBe(200);
    expect(list.json.failures).toHaveLength(2);
    expect(list.json.failures[0].device).toBe('Billing counter');
  });
  it('refuses another business and an empty list', async () => {
    const a = await setupBusiness(); const b = await setupBusiness();
    expect((await a.counter.post(`${b.B}/print-failures`, { items: [{ kind: 'kot', error: 'x' }] })).status).toBe(404);
    expect((await a.counter.post(`${a.B}/print-failures`, { items: [] })).status).toBe(400);
    expect((await a.counter.get(`${a.B}/print-failures`)).status).toBe(403);
  });
});
