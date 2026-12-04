// The bell (4 Dec 2026): what needs someone now, each group only for a role that can act on it. Invented data.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('the bell', () => {
  it('shows a waiting purchase bill to the owner, not to the cashier', async () => {
    const { B, owner, counter, ok } = await setupBusiness();
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const lager = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'case', packSize: 12 }))).id;
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, vendor: 'Sample Traders', invoiceNo: 'ST-9', lines: [{ itemId: lager, packs: 1, costPerPack: '1200' }] }));
    const mine = await ok(owner.get(`${B}/attention`));
    expect(mine.groups.find((g: { name: string }) => g.name === 'Approvals').items).toEqual([expect.objectContaining({ title: 'Purchase bill · Sample Traders ST-9', href: '#/stock/purchases' })]);
    expect(mine.count).toBeGreaterThan(0);
    const theirs = await ok(counter.get(`${B}/attention`));
    expect(theirs.groups.map((g: { name: string }) => g.name)).not.toContain('Approvals');
  });
  it('drops a rejected day close that a later one for the same day put right', async () => {
    const { B, owner, ok, businessId } = await setupBusiness();
    const t = Date.now();
    const add = (id: string, day: string, at: number, err: string | null) => q(`INSERT INTO outbox (id, business_id, kind, body, created_at, sent_at, last_error)
      VALUES (?, ?, 'shift_closed', json_object('shiftDay', ?), ?, ?, ?)`, id, businessId, day, at, at, err);
    const dup = 'Rejected by Bookr: Already have this bill, void or shift close under another message.';
    await add('00000000-0000-4000-8000-0000000000a1', '2026-12-02', t - 60_000, dup);
    await add('00000000-0000-4000-8000-0000000000a2', '2026-12-02', t - 30_000, null);   // the correction, stored
    await add('00000000-0000-4000-8000-0000000000a3', '2026-12-03', t - 20_000, dup);    // not put right yet
    const bookr = (await ok(owner.get(`${B}/attention`))).groups.find((g: { name: string }) => g.name === 'Bookr');
    expect(bookr.items).toHaveLength(1);
  });
  it('is only for staff of that business', async () => {
    const a = await setupBusiness();
    const b = await setupBusiness();
    expect((await a.owner.get(`${b.B}/attention`)).status).toBe(404);
  });
});
