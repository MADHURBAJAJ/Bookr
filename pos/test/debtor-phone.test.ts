// The phone the POS has for a credit account or a room guest goes to Bookr (30 Nov 2026): debtorPhone on each credit or
// room payment of a settled bill, and account.phone on a receipt. Names and numbers are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);
const msgs = async (bid: string, kind: string) => (await q('SELECT body FROM outbox WHERE business_id = ? AND kind = ? ORDER BY created_at, rowid', bid, kind)).map((r: any) => JSON.parse(r.body));

describe('phone numbers sent to Bookr', () => {
  it('sends the credit account\'s and the room guest\'s phone with their payments and receipts', async () => {
    const s = await setupBusiness();
    const { B, counter, ok, businessId } = s;
    // A new credit account at payment, then a receipt on it.
    const one = (await billed(s, [['Masala Chai', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, { ...s.mgr, billIds: [one.id], payments: [{ mode: 'credit', amount: String(one.totalPaise / 100), newCredit: { name: 'Sample Credit Guest', phone: '9876500001' } }] }));
    const settled = (await msgs(businessId, 'bill_settled')).find((m: any) => m.bill.billNo === one.billNo);
    expect(settled.payments[0]).toMatchObject({ mode: 'credit', debtorName: 'Sample Credit Guest', debtorPhone: '9876500001' });
    const acc = (await q("SELECT id FROM debtor_accounts WHERE business_id = ? AND kind = 'credit'", businessId))[0].id;
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'upi', amount: String(one.totalPaise / 100), payAccountId: s.upiCompany }] }));
    expect((await msgs(businessId, 'receipt')).at(-1).account).toMatchObject({ kind: 'credit', name: 'Sample Credit Guest', phone: '9876500001' });

    // A room guest with a phone: food put on the room, then a receipt on the room bill.
    const stay = (await ok(counter.post(`${B}/stays`, { room: '204', guestName: 'Sample Room Guest', phone: '9876500002' }))).id;
    const folio = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId;
    const two = (await billed(s, [['Masala Dosa', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [two.id], payments: [{ mode: 'room', amount: String(two.totalPaise / 100), debtorAccountId: folio }] }));
    expect((await msgs(businessId, 'bill_settled')).find((m: any) => m.bill.billNo === two.billNo).payments[0]).toMatchObject({ mode: 'room', debtorPhone: '9876500002' });
    await ok(counter.post(`${B}/debtors/${folio}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: String(two.totalPaise / 100) }] }));
    expect((await msgs(businessId, 'receipt')).at(-1).account).toMatchObject({ kind: 'room', phone: '9876500002' });

    // Cash and UPI tenders carry no phone.
    const three = (await billed(s, [['Masala Chai', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [three.id], payments: [{ mode: 'cash', amount: String(three.totalPaise / 100) }] }));
    expect((await msgs(businessId, 'bill_settled')).find((m: any) => m.bill.billNo === three.billNo).payments[0].debtorPhone).toBeNull();
  });
});
