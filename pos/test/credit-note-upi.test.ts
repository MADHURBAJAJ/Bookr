// A credit note on a bill paid by UPI (30 Nov 2026): with no UPI account chosen on the screen it takes the account the bill
// was paid into, instead of crashing on live D1. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, setupBusiness } from './helpers';
afterAll(dispose);
describe('credit note on a UPI bill', () => {
  it('credit note on a GST-inclusive, service-charged item, paid by UPI', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok } = s;
    await ok(owner.call('PUT', `${B}/service-charge`, { pct: 5 }));
    const menu = await ok(owner.get(`${B}/menu`));
    const chai = menu.items.find((m: any) => m.name === 'Masala Chai');
    await ok(owner.call('PUT', `${B}/menu/${chai.id}`, { name: chai.name, category: 'Food', price: '900', serviceCharge: 'yes', priceIncl: 'yes' }));
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T1' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: chai.id, delta: 1 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const bill = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [bill.id], payments: [{ mode: 'upi', amount: String(bill.totalPaise / 100), payAccountId: s.upiCompany }] }));
    const r = await owner.post(`${B}/bills/${bill.id}/credit-note`, { full: true, reason: 'punched room tariff in restaurant', refundMode: "upi" });
    expect(r.status).toBe(201);
    expect(r.json.creditNote).toMatchObject({ totalPaise: 94500, serviceChargePaise: 4286, refundMode: 'upi' });
  });
});
