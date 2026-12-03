// Units the business names itself (owner, 3 Dec 2026): cigarettes counted in packets, a box of 20. Names are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('stock units', () => {
  it('takes a unit of its own, in lower case, and refuses anything but letters', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const id = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Smokes', unit: ' Packet ', packName: 'box', packSize: 20, category: 'Cigarettes' }))).id;
    expect(await q('SELECT unit, unit_name, pack_name, pack_size FROM stock_items WHERE id = ?', id)).toEqual([{ unit: 'pcs', unit_name: 'packet', pack_name: 'box', pack_size: 20 }]);
    expect((await ok(owner.get(`${B}/stock`))).items.find((i: any) => i.id === id)).toMatchObject({ unit: 'packet', packName: 'box', packSize: 20 });
    expect((await owner.post(`${B}/stock/items`, { name: 'Sample Two', unit: 'pieces', packSize: 1 })).status).toBe(201);
    expect((await q("SELECT unit FROM stock_items WHERE business_id = ? AND name = 'Sample Two'", businessId))[0].unit).toBe('pcs');
    for (const bad of ['', 'box of 20', '10s', 'averyveryverylongunit']) expect((await owner.post(`${B}/stock/items`, { name: `Sample ${bad}x`, unit: bad, packSize: 1 })).status).toBe(400);
    // Counted and sold in packets: what is typed is what is kept.
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, vendor: 'Sample Traders', lines: [{ itemId: id, packs: 5, loose: 3 }] }));
    expect((await q('SELECT sum(qty) AS n FROM stock_moves WHERE item_id = ?', id))[0].n).toBe(103);
    // With stock moved, pieces can be renamed (packet to pcs and back) but not turned into ml.
    const item = { name: 'Sample Smokes', packName: 'box', packSize: 20, category: 'Cigarettes' };
    await ok(owner.put(`${B}/stock/items/${id}`, { ...item, unit: 'pcs' }));
    expect(await q('SELECT unit, unit_name FROM stock_items WHERE id = ?', id)).toEqual([{ unit: 'pcs', unit_name: null }]);
    await ok(owner.put(`${B}/stock/items/${id}`, { ...item, unit: 'packet' }));
    expect((await owner.put(`${B}/stock/items/${id}`, { ...item, unit: 'ml' })).status).toBe(409);
    expect((await q('SELECT unit_name FROM stock_items WHERE id = ?', id))[0].unit_name).toBe('packet');
  });
});
