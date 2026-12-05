// "No stock needed" on menu items (approved 5 Dec 2026, owner): hidden from No recipe yet, Make recipes and the profit
// report's "No recipe" count; never on an item with a recipe; a recipe saved later clears it. All names invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('no stock needed', () => {
  it('hides an item from the recipe lists and counts, and comes off when a recipe is saved', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, items } = s;
    const cover = (await ok(owner.post(`${B}/menu`, { name: 'Sample Cover Charge', category: 'Others', station: 'bar', price: '500' }))).id;
    s.items['Sample Cover Charge'] = cover;
    await billed(s, [['Beer 650 ml', 2], ['Sample Cover Charge', 1]]);

    const menu = await ok(owner.get(`${B}/stock/recipes/menu`));
    expect(menu.items.find((x: any) => x.id === items['Beer 650 ml'])).toEqual({ id: items['Beer 650 ml'], noStock: false, copiedFrom: null, sold: 2 });
    expect(menu.items.find((x: any) => x.id === cover)).toEqual({ id: cover, noStock: false, copiedFrom: null, sold: 1 });
    const day = menu.to;
    const barNoRecipe = async () => (await ok(owner.get(`${B}/reports/profit?from=${day}&to=${day}`))).stations.find((x: any) => x.station === 'bar').notCosted;
    expect(await barNoRecipe()).toBe(2);
    const others = async () => (await ok(owner.get(`${B}/stock/recipes/sections`))).sections.find((x: any) => x.category === 'Others');
    expect(await others()).toMatchObject({ n: 1 });

    // Only the stock role may mark it; then it leaves Make recipes, the sections and the profit report's count.
    expect((await counter.put(`${B}/stock/recipes/${cover}/no-stock`, { noStock: true })).status).toBe(403);
    expect((await owner.put(`${B}/stock/recipes/${cover}/no-stock`, { noStock: 'yes' })).status).toBe(400);
    await ok(owner.put(`${B}/stock/recipes/${cover}/no-stock`, { noStock: true }));
    expect((await ok(owner.get(`${B}/stock/recipes/menu`))).items.find((x: any) => x.id === cover).noStock).toBe(true);
    expect(await others()).toBeUndefined();
    expect((await ok(owner.post(`${B}/stock/recipes/suggest`, {}))).proposals.map((x: any) => x.menuItem)).not.toContain('Sample Cover Charge');
    expect(await barNoRecipe()).toBe(1);
    const dish = (await ok(owner.get(`${B}/reports/profit?from=${day}&to=${day}`))).dishes.find((x: any) => x.id === cover);
    expect(dish.noStock).toBe(true);
    expect((await q("SELECT count(*) AS n FROM audit_log WHERE business_id = ? AND action = 'menu.no_stock'", s.businessId))[0].n).toBe(1);

    // Another business cannot touch it.
    const other = await setupBusiness();
    expect((await other.owner.put(`${other.B}/stock/recipes/${cover}/no-stock`, { noStock: false })).status).toBe(404);

    // Shown again; an item with a recipe cannot be marked; saving a recipe on a marked item clears the mark.
    await ok(owner.put(`${B}/stock/recipes/${cover}/no-stock`, { noStock: false }));
    expect(await others()).toMatchObject({ n: 1 });
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Beer 650 ml', unit: 'pcs', packSize: 1 }))).id;
    await ok(owner.put(`${B}/stock/recipes/${items['Beer 650 ml']}`, { lines: [{ stockItemId: beer, qty: 1 }] }));
    const refused = await owner.put(`${B}/stock/recipes/${items['Beer 650 ml']}/no-stock`, { noStock: true });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toContain('has a recipe');
    await ok(owner.put(`${B}/stock/recipes/${cover}/no-stock`, { noStock: true }));
    await ok(owner.put(`${B}/stock/recipes/${cover}`, { lines: [{ stockItemId: beer, qty: 1 }] }));
    expect((await q('SELECT no_stock FROM menu_items WHERE id = ?', cover))[0].no_stock).toBe(0);
  });

  it('remembers where a copied recipe came from until it is changed', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, items } = s;
    const event = (await ok(owner.post(`${B}/menu`, { name: 'Beer 650 ml', category: 'Event', station: 'bar', price: '250' }))).id;
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Beer 650 ml', unit: 'pcs', packSize: 1 }))).id;
    await ok(owner.put(`${B}/stock/recipes/${items['Beer 650 ml']}`, { lines: [{ stockItemId: beer, qty: 1 }] }));
    const from = async () => (await ok(owner.get(`${B}/stock/recipes/menu`))).items.find((x: any) => x.id === event).copiedFrom;

    // The lines must match the source's; another business's item or a stale copy is refused.
    expect((await owner.put(`${B}/stock/recipes/${event}`, { lines: [{ stockItemId: beer, qty: 2 }], copiedFrom: items['Beer 650 ml'] })).status).toBe(400);
    const other = await setupBusiness();
    expect((await owner.put(`${B}/stock/recipes/${event}`, { lines: [{ stockItemId: beer, qty: 1 }], copiedFrom: other.items['Beer 650 ml'] })).status).toBe(400);
    await ok(owner.put(`${B}/stock/recipes/${event}`, { lines: [{ stockItemId: beer, qty: 1 }], copiedFrom: items['Beer 650 ml'] }));
    expect(await from()).toBe(items['Beer 650 ml']);

    // A change to the source leaves the copy alone; a change to the copy clears the note.
    await ok(owner.put(`${B}/stock/recipes/${items['Beer 650 ml']}`, { lines: [{ stockItemId: beer, qty: 2 }] }));
    expect((await q('SELECT qty FROM recipes WHERE menu_item_id = ?', event))[0].qty).toBe(1);
    expect(await from()).toBe(items['Beer 650 ml']);
    await ok(owner.put(`${B}/stock/recipes/${event}`, { lines: [{ stockItemId: beer, qty: 1 }] }));
    expect(await from()).toBeNull();
  });
});
