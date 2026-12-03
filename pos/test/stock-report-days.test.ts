// Stock › Report, day by day (owner, 3 Dec 2026): each count of an item with what led up to it. Names and numbers are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);
const ist = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);

describe('stock report day by day', () => {
  it('lists each count with the last count, received, sold, should be and the difference', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'box', packSize: 24, costPerPack: '2400', category: 'Beer' }))).id;
    await ok(owner.post(`${B}/stock/items`, { name: 'Sample Uncounted', unit: 'pcs', packName: 'box', packSize: 24 }));
    const t = Date.now();
    const move = (kind: string, qty: number, at: number, vendor: string | null = null) => q('INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, vendor, shift_day, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      crypto.randomUUID(), businessId, beer, bar, kind, qty, vendor, ist(at), at);
    await move('purchase', 100, t - 50 * 3_600_000, 'Opening stock');
    const count = async (at: number, counted: number) => { const id = crypto.randomUUID();
      await q("INSERT INTO stock_counts (id, business_id, store_id, mode, counted_at, status, sent_at, created_at) VALUES (?, ?, ?, 'after_shift', ?, 'waiting', ?, ?)", id, businessId, bar, at, at, at);
      await q('INSERT INTO stock_count_lines (count_id, item_id, business_id, place1, place2, at) VALUES (?, ?, ?, ?, 0, ?)', id, beer, businessId, counted, at);
      await ok(owner.post(`${B}/stock/count-sessions/${id}/approve`, {})); };
    await count(t - 40 * 3_600_000, 98);
    await move('sale', -10, t - 30 * 3_600_000);
    await move('purchase', 24, t - 28 * 3_600_000, 'Sample Traders');
    await count(t - 20 * 3_600_000, 112);
    await count(t - 2 * 3_600_000, 109);
    const d = await ok(owner.get(`${B}/stock/report/days?from=${ist(t - 4 * 86_400_000)}&to=${ist(t + 86_400_000)}&storeId=${bar}`));
    expect(d.items.map((i: any) => i.name)).toEqual(['Sample Lager']);
    const i = d.items[0];
    expect(i).toMatchObject({ category: 'Beer', unit: 'pcs', packName: 'box', packSize: 24, total: -5, totalValuePaise: -50000 });
    expect(Object.values(i.byDay).reduce((a: number, b: any) => a + b, 0)).toBe(-5);
    expect(i.counts.map((c: any) => [c.last, c.received, c.sold, c.shouldBe, c.counted, c.diff])).toEqual([[null, 100, 0, 100, 98, -2], [98, 24, 10, 112, 112, 0], [112, 0, 0, 112, 109, -3]]);
    // The Total view's Variance is the same count moves.
    const r = await ok(owner.get(`${B}/stock/report?from=${ist(t - 4 * 86_400_000)}&to=${ist(t + 86_400_000)}&storeId=${bar}`));
    expect(r.items.find((x: any) => x.id === beer)).toMatchObject({ variance: -5, packName: 'box', packSize: 24 });
    expect((await owner.get(`${B}/stock/report/days?from=${ist(t)}&to=${ist(t - 86_400_000)}&storeId=${bar}`)).status).toBe(400);
  });
});
