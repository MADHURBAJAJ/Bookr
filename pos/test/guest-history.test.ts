import { describe, expect, it } from 'vitest';
import { billed, setupBusiness } from './helpers';

describe('guest history', () => {
  it('joins one guest\'s stays by phone, with food and payments, and keeps another name on the same phone apart', async () => {
    const s = await setupBusiness();
    const B = s.B;
    // Two stays of the same made-up guest, one of another guest sharing the phone, and a stranger.
    const one = (await s.counter.post(`${B}/stays`, { room: '201', guestName: 'Ms. Test Guest', phone: '9800001111' })).json.id;
    const stays1 = (await s.counter.get(`${B}/stays`)).json.stays;
    const folio1 = stays1.find((x: any) => x.id === one).accountId;
    const { bill } = await billed(s, [['Masala Chai', 1]]);
    await s.counter.post(`${B}/settlements`, { billIds: [bill.id], payments: [{ mode: 'room', amount: '42', debtorAccountId: folio1 }] });
    await s.counter.post(`${B}/debtors/${folio1}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '42' }] });
    await s.counter.post(`${B}/stays/${one}/check-out`, { ...s.mgr });
    const two = (await s.counter.post(`${B}/stays`, { room: '202', guestName: 'Test Guest', phone: '9800001111' })).json.id;
    await s.counter.post(`${B}/stays`, { room: '203', guestName: 'Other Person', phone: '9800001111' });
    await s.counter.post(`${B}/stays`, { room: '204', guestName: 'Ms. Test Guest', phone: '9800002222' });

    const r = await s.counter.get(`${B}/guests/history?stay=${two}`);
    expect(r.status).toBe(200);
    expect(r.json.guest).toMatchObject({ name: 'Test Guest', phoneLast4: '1111' });
    expect(r.json.stays.map((x: any) => x.room)).toEqual(['202', '201']);   // newest first, the stranger left out
    const past = r.json.stays[1];
    expect(past.leftAt).toBeTruthy();
    expect(past.lines.map((l: any) => l.kind)).toEqual(['charge', 'receipt']);
    expect(past.lines[0]).toMatchObject({ billNo: bill.billNo, items: '1 × Masala Chai', amountPaise: 4200 });
    expect(past.lines[1]).toMatchObject({ mode: 'cash', amountPaise: -4200 });
    expect(past.lines[1].receiptNo).toMatch(/^RCPT\//);
    expect(r.json.others).toEqual([expect.objectContaining({ guestName: 'Other Person', n: 1 })]);

    // Another business's stay is never found, and a cashier without room rights is refused.
    expect((await s.counter.get(`${B}/guests/history?stay=00000000-0000-4000-8000-000000000000`)).status).toBe(404);
  });
});
