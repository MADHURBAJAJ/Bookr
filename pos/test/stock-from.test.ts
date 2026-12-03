// Take stock from (owner, 3 Dec 2026): the store a dish's recipe comes out of, apart from the station its KOT prints at.
// All names and amounts invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';
import { stockRule } from '../src/stock';

afterAll(dispose);

describe('take stock from', () => {
  it('takes a kitchen-station dish out of the store its category or the item names', async () => {
    const saved = stockRule.kotFrom;
    stockRule.kotFrom = 0;
    try {
      const s = await setupBusiness();
      const { B, counter, ok, owner, businessId } = s;
      const t = Date.now();
      await q("INSERT INTO stock_stores (id, business_id, name, kind, created_at) VALUES ('sf-bar', ?, 'Sample Bar', 'bar', ?), ('sf-kit', ?, 'Sample Kitchen', 'kitchen', ?)", businessId, t, businessId, t + 1);
      await q("INSERT INTO stock_items (id, business_id, name, unit, pack_size, created_at) VALUES ('sf-cola', ?, 'Sample Cola', 'pcs', 24, ?), ('sf-flour', ?, 'Sample Flour', 'g', 1000, ?)", businessId, t, businessId, t);
      await q("INSERT INTO recipes (menu_item_id, stock_item_id, business_id, qty) VALUES (?, 'sf-cola', ?, 1), (?, 'sf-flour', ?, 100)", s.items['Masala Chai'], businessId, s.items['Butter Naan'], businessId);
      const storeOf = async (item: string) => (await q('SELECT store_id, sum(qty) AS n FROM stock_moves WHERE item_id = ? GROUP BY store_id', item));
      const menu = await ok(owner.get(`${B}/menu`));
      expect(menu.stockStores.map((x: any) => x.name)).toEqual(['Sample Bar', 'Sample Kitchen']);
      const food = menu.categories.find((c: any) => c.name === 'Food');
      // The category takes stock from the Bar; the naan says Kitchen for itself.
      await ok(owner.put(`${B}/menu-categories/${food.id}`, { stockStoreId: 'sf-bar' }));
      const naan = menu.items.find((i: any) => i.id === s.items['Butter Naan']);
      await ok(owner.put(`${B}/menu/${naan.id}`, { name: naan.name, category: naan.category, price: '60', stationId: naan.stationId ?? '', stockStoreId: 'sf-kit' }));
      expect((await ok(owner.get(`${B}/menu`))).items.find((i: any) => i.id === naan.id).stockStoreId).toBe('sf-kit');
      expect((await owner.put(`${B}/menu-categories/${food.id}`, { stockStoreId: 'nope' })).status).toBe(400);

      const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T7' }))).id;
      await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Chai'], delta: 2 }));
      await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Butter Naan'], delta: 3 }));
      await ok(counter.post(`${B}/orders/${order}/kot`));
      expect(await storeOf('sf-cola')).toEqual([{ store_id: 'sf-bar', n: -2 }]);       // kitchen station, Bar stock
      expect(await storeOf('sf-flour')).toEqual([{ store_id: 'sf-kit', n: -300 }]);    // the item's own choice

      // Back to "same as station": the chai's KOT station (kitchen) picks the Kitchen store again.
      await ok(owner.put(`${B}/menu-categories/${food.id}`, { stockStoreId: '' }));
      await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Chai'], delta: 1 }));
      await ok(counter.post(`${B}/orders/${order}/kot`));
      expect(await storeOf('sf-cola')).toEqual(expect.arrayContaining([{ store_id: 'sf-bar', n: -2 }, { store_id: 'sf-kit', n: -1 }]));
      // Consumption by store follows the stock moves: the 2 taken from the Bar stay with the Bar.
      const day = (await ok(owner.get('/me'))).business.shiftDay;
      expect((await ok(owner.get(`${B}/stock/consumption?from=${day}&to=${day}&storeId=sf-bar`))).items.find((i: any) => i.name === 'Sample Cola')).toMatchObject({ sold: 2 });
    } finally { stockRule.kotFrom = saved; }
  });
});
