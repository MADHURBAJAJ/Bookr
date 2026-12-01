// Cancelling several of one item already with the kitchen (owner, 1 Dec 2026): one reason, one approval, one cancel KOT,
// one line in the reports. Names are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('cancel several after the KOT', () => {
  it('takes 3 of 4 off in one go: one event for 3, one cancel KOT for 3', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T1' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: 4 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const before = (await q('SELECT count(*) AS n FROM kots WHERE order_id = ?', order))[0].n;
    // A cashier needs a manager's approval: once for all three.
    expect((await counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: -3, reasonId: s.reasons.kot_cancel })).status).toBe(403);
    const r = await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: -3, reasonId: s.reasons.kot_cancel, ...s.mgr }));
    expect(r.order.lines[0]).toMatchObject({ qty: 1, sentQty: 1 });
    expect(r.kots).toHaveLength(1);
    expect(r.kots[0].lines[0]).toMatchObject({ qty: -3 });
    const ev = await q("SELECT ref, amount_paise FROM pos_events WHERE business_id = ? AND kind = 'kot_cancel'", businessId);
    expect(ev).toHaveLength(1);
    expect(ev[0].ref).toMatch(/· 3 × Masala Dosa$/);
    expect((await q('SELECT count(*) AS n FROM kots WHERE order_id = ?', order))[0].n).toBe(before + 1);
    // A manager or owner signed in types their own PIN too (1 Dec 2026): without it, asked for it.
    const pin = owner.pin; owner.pin = null;
    const noPin = await owner.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: -1, reasonId: s.reasons.kot_cancel });
    expect(noPin).toMatchObject({ status: 403, json: { code: 'approval' } });
    expect((await owner.post(`${B}/orders/${order}/cancel`, { reasonId: s.reasons.kot_cancel })).status).toBe(403);
    owner.pin = pin;
    await ok(owner.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: -1, reasonId: s.reasons.kot_cancel }));
    expect((await q("SELECT count(*) AS n FROM pos_events WHERE business_id = ? AND kind = 'kot_cancel'", businessId))[0].n).toBe(2);
  });
});
