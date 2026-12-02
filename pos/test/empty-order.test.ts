// Empty orders (owner, 2 Dec 2026): an order opened and left with nothing on it is dropped by the counter, but only while it
// is still empty, so items added meanwhile on another device are never lost. Names are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('empty orders', () => {
  it('drops an order left empty, and refuses to when items were added meanwhile', async () => {
    const s = await setupBusiness();
    const { B, counter, ok } = s;
    const a = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T1' }))).id;
    await ok(counter.post(`${B}/orders/${a}/cancel`, { onlyIfEmpty: true }));
    expect((await q('SELECT status FROM orders WHERE id = ?', a))[0].status).toBe('cancelled');

    const b = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T2' }))).id;
    await ok(counter.post(`${B}/orders/${b}/items`, { itemId: s.items['Masala Chai'], delta: 1 }));
    const r = await counter.post(`${B}/orders/${b}/cancel`, { onlyIfEmpty: true });
    expect(r.status).toBe(409);
    expect((await q('SELECT status FROM orders WHERE id = ?', b))[0].status).toBe('open');
  });
});
