// The Cash book (owner, 2 Dec 2026): cash in and out that is not a bill, held deposits, total-only counts, and a manager
// holding the drawer when no cashier does. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

describe('cash book', () => {
  it('records cash in and out by kind and head, keeps deposits held until given back, and counts the total', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok, mgr, businessId } = s;
    const b = await billed(s, [['Masala Chai', 2]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [b.bill.id], payments: [{ mode: 'cash', amount: String(b.bill.totalPaise / 100) }] }));
    let cb = await ok(counter.get(`${B}/cashbook`));
    expect(cb.heads.map((h: any) => h.name)).toEqual(['Groceries', 'Gas', 'Maintenance', 'Transport', 'Other']);
    const groceries = cb.heads[0].id;

    // Wrong entries are refused: an expense needs a head and what for; other income needs what it is.
    expect((await counter.post(`${B}/cashbook/entries`, { kind: 'expense', amount: '120', note: 'Milk' })).status).toBe(400);
    expect((await counter.post(`${B}/cashbook/entries`, { kind: 'other_income', amount: '200' })).status).toBe(400);
    expect((await counter.post(`${B}/cashbook/entries`, { kind: 'deposit', amount: '1000' })).status).toBe(400);   // from whom
    await ok(counter.post(`${B}/cashbook/entries`, { kind: 'money_added', amount: '500', person: 'Owner' }));
    await ok(counter.post(`${B}/cashbook/entries`, { kind: 'expense', amount: '120', note: 'Milk and bread', headId: groceries }));
    await ok(counter.post(`${B}/cashbook/entries`, { kind: 'other_income', amount: '200', note: 'Scrap sold' }));
    await ok(counter.post(`${B}/cashbook/entries`, { kind: 'deposit', amount: '1000', person: 'Sample Planner', note: 'Party on 6 Dec' }));
    // A new head, once.
    await ok(counter.post(`${B}/cashbook/heads`, { name: 'Laundry' }));
    expect((await counter.post(`${B}/cashbook/heads`, { name: ' laundry ' })).status).toBe(409);

    cb = await ok(counter.get(`${B}/cashbook`));
    const inAll = b.bill.totalPaise + 50000 + 20000 + 100000;
    expect(cb.closing).toBe(cb.opening + inAll - 12000);
    expect(cb.list.at(-1).balancePaise).toBe(cb.opening + inAll - 12000);
    expect(cb.byHead).toEqual([{ head: 'Groceries', paise: 12000 }]);
    expect(cb.totals.other_income).toMatchObject({ inPaise: 20000, n: 1 });
    expect(cb.held).toEqual([expect.objectContaining({ person: 'Sample Planner', amountPaise: 100000 })]);
    expect(cb.heads.map((h: any) => h.name)).toContain('Laundry');

    // Giving the deposit back: a manager approves.
    const dep = cb.held[0].id;
    expect((await counter.post(`${B}/cashbook/deposits/${dep}/back`, {})).json.code).toBe('approval');
    await ok(counter.post(`${B}/cashbook/deposits/${dep}/back`, { ...mgr }));
    cb = await ok(counter.get(`${B}/cashbook`));
    expect(cb.held).toEqual([]);
    expect(cb.closing).toBe(cb.opening + inAll - 12000 - 100000);

    // The count is the total only; it agrees with what the drawer should hold.
    const count = await ok(counter.post(`${B}/drawer/count`, { counted: { loose: String(cb.closing / 100) } }));
    expect(count).toMatchObject({ differencePaise: 0, expectedPaise: cb.closing });
    // Each entry goes to Bookr (held in the outbox until Bookr stores them).
    expect((await q("SELECT count(*) AS n FROM outbox WHERE business_id = ? AND kind = 'cash_entry'", businessId))[0].n).toBe(5);
    expect(owner).toBeTruthy();
  });

  it('signs the next cashier in on the counter when the drawer is handed to them', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok } = s;
    const meeraId = (await ok(owner.post(`${B}/staff`, { name: 'Meera', role: 'cashier', pin: '1122' }))).id;
    const b = await billed(s, [['Masala Chai', 1]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [b.bill.id], payments: [{ mode: 'cash', amount: String(b.bill.totalPaise / 100) }] }));
    expect((await ok(counter.get('/me'))).staff.name).toBe('Ravi');
    const h = await ok(counter.post(`${B}/drawer/handover`, { toId: meeraId, toPin: '1122', counted: { loose: String(b.bill.totalPaise / 100) } }));
    expect(h).toMatchObject({ to: 'Meera', signedIn: 'Meera' });
    const me = await ok(counter.get('/me'));
    expect(me.staff.name).toBe('Meera');
    expect(me.drawer).toMatchObject({ holder: 'Meera' });
  });

  it('asks a manager when the cashier signed out holding the drawer, and marks cash taken by someone else', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok } = s;
    const a = await billed(s, [['Masala Chai', 1]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [a.bill.id], payments: [{ mode: 'cash', amount: String(a.bill.totalPaise / 100) }] }));
    // Ravi is signed in: the owner's cash goes into Ravi's drawer, marked as taken by the owner.
    const b = await billed(s, [['Masala Chai', 2]]);
    await ok(owner.post(`${B}/settlements`, { billIds: [b.bill.id], payments: [{ mode: 'cash', amount: String(b.bill.totalPaise / 100) }] }));
    const c = await billed(s, [['Butter Naan', 1]]);
    // Ravi signs out holding the drawer: noted.
    await ok(counter.post('/auth/logout', { leftDrawer: true }));
    // Now the owner is asked first; adding knowingly works.
    const pay = { billIds: [c.bill.id], payments: [{ mode: 'cash', amount: String(c.bill.totalPaise / 100) }] };
    const asked = await owner.post(`${B}/settlements`, pay);
    expect(asked.status).toBe(409);
    expect(asked.json).toMatchObject({ code: 'drawer_absent', holder: 'Ravi' });
    await ok(owner.call('POST', `${B}/settlements`, pay, { 'X-Drawer-Add': '1' }));
    const cb = await ok(owner.get(`${B}/cashbook`));
    const other = cb.list.filter((r: any) => r.other).map((r: any) => r.who);
    expect(other).toEqual([expect.stringContaining("taken by Owner into Ravi's drawer"), expect.stringContaining("taken by Owner into Ravi's drawer")]);
    expect(cb.signOuts).toEqual([expect.objectContaining({ name: 'Ravi' })]);
  });

  it('lets a manager hold the drawer when no cashier does', async () => {
    const s = await setupBusiness();
    const { B, owner, ok } = s;
    const b = await billed(s, [['Masala Chai', 1]]);
    await ok(owner.post(`${B}/settlements`, { billIds: [b.bill.id], payments: [{ mode: 'cash', amount: String(b.bill.totalPaise / 100) }] }));
    expect((await ok(owner.get('/me'))).drawer).toMatchObject({ holder: 'Owner' });
  });
});
