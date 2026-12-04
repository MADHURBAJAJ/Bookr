// The bell (4 Dec 2026): what needs someone now, each group only for a role that can act on it. Invented data.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, setupBusiness } from './helpers';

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
  it('is only for staff of that business', async () => {
    const a = await setupBusiness();
    const b = await setupBusiness();
    expect((await a.owner.get(`${b.B}/attention`)).status).toBe(404);
  });
});
