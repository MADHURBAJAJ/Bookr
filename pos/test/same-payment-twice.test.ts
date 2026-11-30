// The same money twice (1 Dec 2026): the same total on the same room or credit account within 15 minutes needs a
// manager's or owner's PIN when a cashier takes it. All names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

async function setup() {
  const s = await setupBusiness();
  const { B, owner, counter, ok } = s;
  await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['D1', 'D2'] }] }));
  const stay = (await ok(counter.post(`${B}/stays`, { room: 'D1', guestName: 'Twice Guest' }))).id;
  await ok(counter.post(`${B}/stays/${stay}/charges`, { amount: '100', note: 'Tea' }));
  const acc = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId;
  return { ...s, stay, acc };
}

const upi = (s: { upiCompany: string }, amount: string) => [{ mode: 'upi', amount, payAccountId: s.upiCompany }];

describe('the same payment twice', () => {
  it('a cashier needs a manager PIN to take the same amount again on the same account', async () => {
    const s = await setup();
    const { B, counter, ok, acc, mgr } = s;
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: upi(s, '100') }));
    // Again as a deposit, as happened: stopped, asking for a PIN.
    const r = await counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'deposit', payments: upi(s, '100') });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('approval');
    expect(r.json.error ?? r.json.message).toMatch(/already paid ₹100 on RCPT\//);
    // A wrong PIN is refused; the manager's PIN lets it through.
    expect((await counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'deposit', payments: upi(s, '100'), approverId: mgr.approverId, approverPin: '0000' })).status).toBe(403);
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'deposit', payments: upi(s, '100'), ...mgr }));
    expect((await q("SELECT count(*) AS n FROM settlements WHERE kind = 'receipt' AND business_id = ?", s.businessId))[0].n).toBe(2);
  });

  it('a different amount, a cancelled receipt, or a manager taking it: no PIN', async () => {
    const s = await setup();
    const { B, owner, counter, ok, acc } = s;
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'advance', payments: upi(s, '500') }));
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'advance', payments: upi(s, '400') }));   // different amount
    await ok(owner.post(`${B}/debtors/${acc}/receipts`, { kind: 'advance', payments: upi(s, '400') }));     // a manager or owner
    // Cancelled: no longer counts.
    const sid = (await q("SELECT id FROM settlements WHERE kind = 'receipt' AND business_id = ? ORDER BY at, rowid LIMIT 1", s.businessId))[0].id;
    await ok(owner.post(`${B}/receipts/${sid}/cancel`, { reason: 'Typed twice' }));
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'advance', payments: upi(s, '500') }));
  });
});
