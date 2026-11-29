// Move an open order to another table or room (29 Nov 2026): taken on the wrong one by mistake. Names are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('moving an order to another table or room', () => {
  it('moves everything to the right room and guest, sends nothing again, and is refused once billed or onto a busy table', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Rooms', kind: 'rooms', tables: ['101', '102'] }, { name: 'Restaurant', kind: 'other', tables: ['T1', 'T2'] }] }));
    const s101 = (await ok(counter.post(`${B}/stays`, { room: '101', guestName: 'Sample Wrong Guest' }))).id;
    const s102 = (await ok(counter.post(`${B}/stays`, { room: '102', guestName: 'Sample Right Guest' }))).id;
    // Ordered on 101 by mistake: it is 101's guest's.
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: '101' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Chai'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const kots = async () => (await q('SELECT count(*) AS n FROM kots WHERE order_id = ?', order))[0].n;
    expect(await kots()).toBe(1);
    expect((await q('SELECT stay_id FROM orders WHERE id = ?', order))[0].stay_id).toBe(s101);

    // Moved to 102: now 102's guest's; the same KOT, nothing sent again, nothing cancelled.
    const r = await ok(counter.post(`${B}/orders/${order}/move`, { place: '102' }));
    expect(r).toMatchObject({ place: '102', guest: 'Sample Right Guest' });
    expect((await q('SELECT place, stay_id, guest_name FROM orders WHERE id = ?', order))[0]).toMatchObject({ place: '102', stay_id: s102, guest_name: 'Sample Right Guest' });
    expect(await kots()).toBe(1);
    expect((await q("SELECT count(*) AS n FROM pos_events WHERE business_id = ? AND kind = 'kot_cancel'", businessId))[0].n).toBe(0);
    expect((await q("SELECT count(*) AS n FROM audit_log WHERE business_id = ? AND action = 'order.move'", businessId))[0].n).toBe(1);

    // To a restaurant table: no longer a room guest's.
    await ok(counter.post(`${B}/orders/${order}/move`, { place: 'T1' }));
    expect((await q('SELECT place, stay_id FROM orders WHERE id = ?', order))[0]).toMatchObject({ place: 'T1', stay_id: null });

    // Refused: unknown place, the same place, a table with an order, a printed bill.
    expect((await counter.post(`${B}/orders/${order}/move`, { place: 'Z9' })).status).toBe(400);
    expect((await counter.post(`${B}/orders/${order}/move`, { place: 't1' })).status).toBe(400);
    const other = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T2' }))).id;
    expect((await counter.post(`${B}/orders/${order}/move`, { place: 'T2' })).status).toBe(409);
    await ok(counter.post(`${B}/orders/${other}/cancel`, {})).catch(() => null);
    await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }));
    expect((await counter.post(`${B}/orders/${order}/move`, { place: '101' })).status).toBe(409);
  });
});
