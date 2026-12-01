// A manager or owner signed in types their own PIN for every step that needs approval (1 Dec 2026, the owner's
// choice), including voiding a bill and cancelling a receipt. All names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, dispose, setupBusiness } from './helpers';

afterAll(dispose);

describe('own PIN for managers and owners', () => {
  it('voiding a bill: no PIN asks for it, a wrong PIN or another manager\'s PIN is refused, their own PIN works', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, mgr } = s;
    owner.pin = null;   // send it by hand here
    const { bill } = await billed(s, [['Masala Chai', 1]]);
    const none = await owner.post(`${B}/bills/${bill.id}/void`, { reasonId: s.reasons.void });
    expect(none.status).toBe(403);
    expect(none.json.code).toBe('approval');
    expect(none.json.error).toMatch(/needs your PIN/);
    expect((await owner.post(`${B}/bills/${bill.id}/void`, { reasonId: s.reasons.void, approverPin: '1111' })).status).toBe(403);
    // Another manager's PIN does not stand in for the person signed in.
    expect((await owner.post(`${B}/bills/${bill.id}/void`, { reasonId: s.reasons.void, ...mgr })).status).toBe(403);
    await ok(owner.post(`${B}/bills/${bill.id}/void`, { reasonId: s.reasons.void, approverPin: '8642' }));
  });

  it('a cashier still picks a manager and types that manager\'s PIN', async () => {
    const s = await setupBusiness();
    const { B, counter, ok, mgr } = s;
    const { bill } = await billed(s, [['Masala Dosa', 1]]);
    const r = await counter.post(`${B}/settlements`, { billIds: [bill.id], payments: [{ mode: 'comp', amount: String(bill.totalPaise / 100), compGuest: 'Sample Friend', reasonId: s.reasons.comp }] });
    expect(r.status).toBe(403);
    expect(r.json.error).toMatch(/manager's or owner's PIN/);
    await ok(counter.post(`${B}/settlements`, { billIds: [bill.id], payments: [{ mode: 'comp', amount: String(bill.totalPaise / 100), compGuest: 'Sample Friend', reasonId: s.reasons.comp }], ...mgr }));
  });
});
