// A number's history (30 Nov 2026): type any part of a bill, receipt, room invoice or credit note number and see what
// happened to it, in order. Names, rooms and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('a number\'s history', () => {
  it('finds a bill by part of its number, a credit note by its own, and shows the bill\'s steps in order', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok } = s;
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T1' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Chai'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const bill = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    await ok(counter.post(`${B}/bills/${bill.id}/reprint`, { reason: 'Guest copy' }));
    await ok(counter.post(`${B}/settlements`, { billIds: [bill.id], payments: [{ mode: 'upi', amount: String(bill.totalPaise / 100), payAccountId: s.upiCompany }] }));
    const cn = (await ok(owner.post(`${B}/bills/${bill.id}/credit-note`, { full: true, reason: 'Sample: entered twice', refundMode: 'upi' }))).creditNote;

    // Everyone at the counter can search; the end of the number is enough.
    const tail = bill.billNo.slice(-3);
    const hits = (await ok(counter.get(`${B}/history/search?q=${tail}`))).hits;
    expect(hits).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'bill', id: bill.id, no: bill.billNo })]));
    const byCn = (await ok(counter.get(`${B}/history/search?q=${cn.cnNo}`))).hits;
    expect(byCn[0]).toMatchObject({ kind: 'bill', id: bill.id, via: cn.cnNo });
    expect((await ok(counter.get(`${B}/history/search?q=x`))).hits).toEqual([]);

    const h = await ok(counter.get(`${B}/history/bill/${bill.id}`));
    expect(h).toMatchObject({ no: bill.billNo, place: 'T1', state: 'Credit note · nothing left', items: ['2 × Masala Chai'] });
    const whats = h.steps.map((x: any) => x.what);
    expect(whats[0]).toBe('Order opened on T1');
    expect(whats[1]).toMatch(/^KOT \d+/);
    expect(whats.slice(2)).toEqual([`Bill printed · ₹${bill.totalPaise / 100}`, 'Printed again', `Paid · UPI ₹${bill.totalPaise / 100}`,
      `Credit note ${cn.cnNo} · ₹${bill.totalPaise / 100}`]);
    expect(h.steps.at(-1).detail).toBe('"Sample: entered twice" · given back by UPI');
    // No Bookr link in the tests: the history says so instead of waiting.
    expect(h.bookr).toEqual({ connected: false });
  });

  it('shows a voided bill and the bill made again, each linking the other', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok } = s;
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T2' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const first = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    await ok(owner.post(`${B}/bills/${first.id}/void`, { reasonId: s.reasons.void }));
    await ok(owner.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: -1, reasonId: s.reasons.kot_cancel }));
    const again = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    const h1 = await ok(counter.get(`${B}/history/bill/${first.id}`));
    expect(h1.state).toBe('Voided');
    expect(h1.bookr).toBeNull();
    expect(h1.steps.map((x: any) => x.what)).toEqual(expect.arrayContaining([expect.stringMatching(/^Voided/), `Billed again as ${again.billNo}`]));
    const h2 = await ok(counter.get(`${B}/history/bill/${again.id}`));
    const whats = h2.steps.map((x: any) => x.what);
    expect(whats[0]).toBe(`Billed again after ${first.billNo} was voided`);
    expect(whats).toEqual(expect.arrayContaining([expect.stringMatching(/^Item cancelled: 1 × Masala Dosa/)]));
    expect(whats).not.toContain('Order opened on T2');
  });

  it('shows a room receipt and a cancelled one, and a room invoice from check-in to check-out', async () => {
    const s = await setupBusiness();
    const { B, counter, ok } = s;
    const stay = (await ok(counter.post(`${B}/stays`, { room: '204', guestName: 'Sample Room Guest' }))).id;
    const acc = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId;
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T1' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Chai'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const food = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [food.id], payments: [{ mode: 'room', amount: String(food.totalPaise / 100), debtorAccountId: acc }] }));
    const paid = await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'upi', amount: String(food.totalPaise / 100 - 10), payAccountId: s.upiCompany }] }));
    const twice = await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '10' }] }));
    const twiceId = twice.settlementId ?? twice.id;
    await ok(s.owner.post(`${B}/receipts/${twiceId}/cancel`, { reason: 'Typed twice' }));
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '10' }] }));

    const rh = await ok(counter.get(`${B}/history/receipt/${twiceId}`));
    expect(rh).toMatchObject({ state: 'Cancelled', guest: 'Room 204 · Sample Room Guest', money: 'Cash ₹10', bookr: null });
    expect(rh.steps.map((x: any) => x.what)).toEqual(['Taken · Cash ₹10', 'Cancelled']);
    const ph = await ok(counter.get(`${B}/history/receipt/${paid.settlementId ?? paid.id}`));
    expect(ph.state).toBe('Taken');

    // One night's rent, paid in cash; then check-out makes the room invoice.
    await q(`INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, at) VALUES (?, ?, ?, 'room_rent', 100000, 'Sample night', ?)`, crypto.randomUUID(), s.businessId, acc, Date.now());
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '1000' }] }));
    await ok(counter.post(`${B}/stays/${stay}/check-out`, { ...s.mgr }));
    const inv = (await ok(counter.get(`${B}/stays/${stay}/bill`))).invoice;
    expect((await ok(counter.get(`${B}/history/search?q=${inv.invoiceNo.slice(-4)}`))).hits).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'invoice', id: inv.id })]));
    const ih = await ok(counter.get(`${B}/history/invoice/${inv.id}`));
    const whats = ih.steps.map((x: any) => x.what);
    expect(whats[0]).toBe('Checked in · room 204');
    expect(whats.at(-1)).toBe('Checked out');
    expect(ih.steps.find((x: any) => x.what.startsWith('Food put on the room')).link).toMatchObject({ kind: 'bill', id: food.id });
  });
});
