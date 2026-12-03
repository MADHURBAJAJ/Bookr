// Give credit (owner, 3 Dec 2026): a cashier puts a bill on credit with their own PIN only when ticked, up to the amount
// set; otherwise a manager's PIN. Owners and managers always may, with no PIN. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('give credit', () => {
  it('needs the tick or a manager; the tick has an amount; managers always may', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok, mgr, cashierId } = s;
    const acct = { name: 'Sample Travels', phone: '9800077001' };
    const pay = (bill: any, extra: Record<string, unknown> = {}) => ({ billIds: [bill.id], ...extra, payments: [{ mode: 'credit', amount: String(bill.totalPaise / 100), newCredit: acct }] });
    // Not ticked: a manager's PIN.
    const a = (await billed(s, [['Masala Chai', 1]])).bill;
    expect((await counter.post(`${B}/settlements`, pay(a))).json.code).toBe('approval');
    await ok(counter.post(`${B}/settlements`, pay(a, mgr)));
    // Ticked up to ₹100: the cashier's own PIN within it; above it, a manager.
    await ok(owner.call('PUT', `${B}/staff/${cashierId}/approves`, { keys: { new_credit: { cap: '100' } } }));
    const pin = (await q('SELECT id FROM staff WHERE id = ?', cashierId))[0].id;
    const small = (await billed(s, [['Masala Chai', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, pay(small, { approverId: pin, approverPin: '2468' })));
    const big = (await billed(s, [['Masala Dosa', 3]])).bill;
    expect(big.totalPaise).toBeGreaterThan(10000);
    expect((await counter.post(`${B}/settlements`, pay(big, { approverId: pin, approverPin: '2468' }))).status).toBe(403);
    await ok(counter.post(`${B}/settlements`, pay(big, mgr)));
    // The owner: no PIN.
    const o = (await billed(s, [['Masala Chai', 1]])).bill;
    await ok(owner.post(`${B}/settlements`, pay(o)));
  });
});
