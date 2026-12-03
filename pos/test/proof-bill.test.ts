// A bill opened from Payment proof in the Staff app (owner, 3 Dec 2026): read only, only for staff ticked for Payment proof,
// only this business's bills, and no phone numbers. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, Client, dispose, setupBusiness } from './helpers';

afterAll(dispose);

async function phone(businessId: string, mobile: string, pin: string) {
  const p = new Client();
  const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': '203.0.113.41' });
  expect(r.status).toBe(200);
  return p;
}

describe('payment proof bill view', () => {
  it('shows a bill and a receipt to desk staff only', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Desk', phone: '9800044411', pin: '582914', access: ['payment_proof'] }));
    await ok(owner.post(`${B}/servers`, { name: 'Sample Booking', phone: '9800044412', pin: '582915', access: ['booking_advances'] }));
    const { bill } = await billed(s, [['Masala Chai', 2]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [bill.id], payments: [{ mode: 'cash', amount: String(bill.totalPaise / 100) }] }));
    const desk = await phone(businessId, '9800044411', '582914');
    const v = await ok(desk.get(`/serve/proof/bill?no=${encodeURIComponent(bill.billNo)}`));
    expect(v).toMatchObject({ kind: 'bill', billNo: bill.billNo, totalPaise: bill.totalPaise, items: [expect.objectContaining({ name: 'Masala Chai', qty: 2 })], payments: [expect.objectContaining({ mode: 'cash' })] });
    expect(JSON.stringify(v)).not.toMatch(/phone/i);
    expect((await desk.get('/serve/proof/bill?no=NOPE123')).status).toBe(404);
    const booking = await phone(businessId, '9800044412', '582915');
    expect((await booking.get(`/serve/proof/bill?no=${encodeURIComponent(bill.billNo)}`)).status).toBe(403);
  });
});
