// What a cashier may approve with their own PIN (owner, 1 Dec 2026): the night cashier closes the day before the manager
// comes, so the owner ticks steps person by person, each with an optional limit, and night hours only if wanted. Every
// such approval is on the Daily check. Names and amounts invented.
import { afterAll, describe, expect, it } from 'vitest';
import { covers, isNight, readApproves } from '../src/approvals';
import { billed, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('staff approvals', () => {
  it('lets a ticked cashier void a bill and cancel a KOT line with their own PIN, within the limit, and lists it on the Daily check', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, cashierId, managerId, businessId } = s;
    const small = await billed(s, [['Beer 650 ml', 1]]);
    const big = await billed(s, [['Beer 650 ml', 4]]);
    // Not ticked: a cashier may not void at all.
    expect((await counter.post(`${B}/bills/${small.bill.id}/void`, { reasonId: s.reasons.void })).status).toBe(403);
    expect((await ok(counter.get('/me'))).actions).not.toContain('bills.void');

    // The owner ticks void, up to a limit between the two bills, and cancelling a KOT line.
    const cap = (small.bill.totalPaise + big.bill.totalPaise) / 2 / 100;
    await ok(owner.put(`${B}/staff/${cashierId}/approves`, { keys: { bill_void: { cap: String(cap) }, kot_line: {} } }));
    expect((await owner.put(`${B}/staff/${managerId}/approves`, { keys: { bill_void: {} } })).status).toBe(409);   // a manager approves everything already
    expect((await owner.put(`${B}/staff/${cashierId}/approves`, { keys: { nonsense: {} } })).status).toBe(400);
    expect((await ok(counter.get('/me'))).actions).toContain('bills.void');
    const staff = (await ok(owner.get(`${B}/staff`))).staff.find((x: any) => x.id === cashierId);
    expect(staff.approves).toEqual({ keys: { bill_void: { capPaise: Math.round(cap * 100) }, kot_line: { capPaise: null } }, nightOnly: false });

    // Asked for a PIN: the screen is told the cashier may approve this one themselves; "Me" is offered.
    const ask = await counter.post(`${B}/bills/${small.bill.id}/void`, { reasonId: s.reasons.void });
    expect(ask.status).toBe(403); expect(ask.json).toMatchObject({ code: 'approval', self: '1' });
    expect((await ok(counter.get(`${B}/approvers`))).self).toMatchObject({ id: cashierId });
    // Wrong PIN, and above the limit: refused.
    expect((await counter.post(`${B}/bills/${small.bill.id}/void`, { reasonId: s.reasons.void, approverId: cashierId, approverPin: '1111' })).status).toBe(403);
    const over = await counter.post(`${B}/bills/${big.bill.id}/void`, { reasonId: s.reasons.void, approverId: cashierId, approverPin: '2468' });
    expect(over.status).toBe(403); expect(over.json.error).toMatch(/above your limit/);
    // Within it: voided, and on the Daily check.
    await ok(counter.post(`${B}/bills/${small.bill.id}/void`, { reasonId: s.reasons.void, approverId: cashierId, approverPin: '2468' }));
    // A manager's PIN still works for the big one.
    await ok(counter.post(`${B}/bills/${big.bill.id}/void`, { reasonId: s.reasons.void, ...s.mgr }));
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const dc = await ok(owner.get(`${B}/reports/daily-check?day=${day}`));
    expect(dc.selfApprovals).toEqual([expect.objectContaining({ by: 'Ravi', what: 'Voiding a bill', paise: small.bill.totalPaise })]);
    expect((await q("SELECT count(*) AS n FROM audit_log WHERE business_id = ? AND action = 'staff.approves'", businessId))[0].n).toBe(1);

    // Not ticked for something else (a receipt cancel): still a manager's.
    expect((await counter.get(`${B}/receipts/12345678-aaaa-4aaa-8aaa-123456789012/cancel`)).status).toBe(403);
    // Untick all: back to the manager.
    await ok(owner.put(`${B}/staff/${cashierId}/approves`, { keys: {} }));
    expect((await ok(counter.get('/me'))).actions).not.toContain('bills.void');
  });

  it('keeps night-only ticks to night hours and checks each step and limit', () => {
    const a = readApproves({ keys: { discount: { capPaise: 50000 }, kot_line: {} }, nightOnly: true })!;
    const ist = (h: number) => Date.UTC(2026, 11, 1, h, 0) - 330 * 60_000;   // that hour in India
    expect([isNight(ist(23), 8), isNight(ist(2), 8), isNight(ist(8), 8), isNight(ist(15), 8)]).toEqual([true, true, false, false]);
    expect(covers(a, [{ key: 'kot_line' }], ist(23), 8).ok).toBe(true);
    expect(covers(a, [{ key: 'kot_line' }], ist(15), 8)).toMatchObject({ ok: false, why: expect.stringMatching(/only from 10 pm to 8 am/) });
    expect(covers(a, [{ key: 'discount', paise: 60000 }], ist(23), 8)).toMatchObject({ ok: false, why: expect.stringMatching(/above your limit of ₹500/) });
    expect(covers(a, [{ key: 'bill_void' }], ist(23), 8)).toMatchObject({ ok: false, why: expect.stringMatching(/may not approve "Void a bill"/) });
    expect(readApproves('not json')).toBeNull();
  });
});
