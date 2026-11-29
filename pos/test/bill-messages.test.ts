// Bills for Bookr's reconciliation (29 Nov 2026): a bill printed again, or billed again after a void, goes to Bookr as
// bill_changed (before → after, line by line, who, when, why); a shift closed with nothing sent is sent late. Names and
// amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, db, dispose, q, setupBusiness } from './helpers';
import { sendMissedCloses } from '../src/routes/shifts';

afterAll(dispose);
const msgs = async (bid: string, kind: string) => (await q('SELECT body FROM outbox WHERE business_id = ? AND kind = ? ORDER BY created_at, rowid', bid, kind)).map((r: any) => JSON.parse(r.body));

describe('bill messages for Bookr', () => {
  it('sends a reprint, and a re-bill after a void with what changed', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    const { order, bill } = await billed(s, [['Masala Dosa', 2], ['Masala Chai', 1]]);
    await ok(counter.post(`${B}/bills/${bill.id}/reprint`, { reason: 'Guest copy' }));
    expect(await msgs(businessId, 'bill_changed')).toEqual([expect.objectContaining({ change: 'reprint', billNo: bill.billNo, beforePaise: bill.totalPaise,
      afterPaise: bill.totalPaise, reason: 'Guest copy', by: expect.any(String) })]);

    // Voided, one dosa taken off, billed again: the old and new bills, the line that changed, the void's reason.
    await ok(owner.post(`${B}/bills/${bill.id}/void`, { reasonId: s.reasons.void }));
    await ok(owner.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: -1, reasonId: s.reasons.kot_cancel }));
    const again = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    const rebill = (await msgs(businessId, 'bill_changed')).find((m: any) => m.change === 'rebill');
    expect(rebill).toMatchObject({ billNo: again.billNo, beforeBillNo: bill.billNo, beforePaise: bill.totalPaise, afterPaise: again.totalPaise, reason: expect.any(String) });
    expect(rebill.lines).toEqual([expect.objectContaining({ name: 'Masala Dosa', beforeQty: 2, afterQty: 1 })]);
    expect(again.totalPaise).toBeLessThan(bill.totalPaise);
    // A later bill on the same order is not a re-bill of that void again.
    expect((await msgs(businessId, 'bill_changed')).filter((m: any) => m.change === 'rebill')).toHaveLength(1);
  });

  it('sends a shift closed with nothing sent, once, as at its close', async () => {
    const s = await setupBusiness();
    const { businessId } = s;
    const { bill } = await billed(s, [['Masala Chai', 2]]);
    const day = bill.shiftDay as string;
    const closedAt = Date.now();
    await q(`INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise, difference_reason, totals,
      closed_by, closed_at, counted_at, auto) VALUES (?, ?, ?, 0, '{}', 0, 0, 0, NULL, '{"noCount":true}', NULL, ?, NULL, 1)`, crypto.randomUUID(), businessId, day, closedAt);
    expect(await sendMissedCloses(db)).toBeGreaterThanOrEqual(1);
    const [m] = (await msgs(businessId, 'shift_closed'));
    expect(m).toMatchObject({ shiftDay: day, auto: true, drawerCounted: false, sentLate: true, billsPrinted: 1, billsSettled: 0,
      modeTotalsPaise: { cash: 0, upi: 0, card: 0, room: 0, credit: 0, comp: 0, advance: 0 } });
    expect(m.openBills.map((b: any) => b.billNo)).toEqual([bill.billNo]);
    expect((await msgs(businessId, 'bill_open')).map((b: any) => [b.billNo, b.asOfShiftDay])).toEqual([[bill.billNo, day]]);
    await sendMissedCloses(db);
    expect(await msgs(businessId, 'shift_closed')).toHaveLength(1);   // once only
  });
});
