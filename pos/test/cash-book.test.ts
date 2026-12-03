// The Cash book (owner, 2 Dec 2026): cash in and out that is not a bill, held deposits, total-only counts, and a manager
// holding the drawer when no cashier does. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { billed, Client, db, dispose, q, setupBusiness } from './helpers';
import { autoCloseAll } from '../src/routes/shifts';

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

  it('a late count asks which cash: at the day close, it is checked up to the close and the next drawer starts there', async () => {
    const s = await setupBusiness();
    const { B, counter, ok } = s;
    const cash = (bill: any) => ({ billIds: [bill.id], payments: [{ mode: 'cash', amount: String(bill.totalPaise / 100) }] });
    const a = (await billed(s, [['Masala Dosa', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, cash(a)));
    const day = a.shiftDay;
    const mid = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    const b = (await billed(s, [['Masala Chai', 2]])).bill;
    await ok(counter.post(`${B}/settlements`, cash(b)));
    // The day closed by itself between the two payments (its close time set there, for the test).
    await autoCloseAll(db, Date.parse(new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10) + 'T00:00:00Z') + 8 * 3_600_000 + 300_000 - 19_800_000);
    await q('UPDATE shift_closes SET closed_at = ? WHERE business_id = ? AND shift_day = ?', mid, s.businessId, day);
    const asked = await counter.post(`${B}/drawer/count`, { counted: { loose: String(a.totalPaise / 100) } });
    expect(asked.json).toMatchObject({ code: 'which_cash', shiftDay: day, closedAt: String(mid) });
    // Cash at the day close: only a's cash was in the drawer then.
    const c = await ok(counter.post(`${B}/drawer/count`, { counted: { loose: String(a.totalPaise / 100) }, which: 'close' }));
    expect(c).toMatchObject({ differencePaise: 0, expectedPaise: a.totalPaise });
    expect((await q('SELECT counted_paise, expected_paise FROM shift_closes WHERE business_id = ? AND shift_day = ?', s.businessId, day))[0])
      .toEqual({ counted_paise: a.totalPaise, expected_paise: a.totalPaise });
    // The next drawer starts at the close with the count, and b's cash is in it.
    const open = (await q('SELECT opened_at, opening_paise FROM drawers WHERE business_id = ? AND closed_at IS NULL', s.businessId))[0];
    expect(open).toEqual({ opened_at: mid, opening_paise: a.totalPaise });
    expect((await counter.post(`${B}/drawer/count`, { counted: { loose: '0' } })).json).toMatchObject({ code: 'count_differs', expectedPaise: String(a.totalPaise + b.totalPaise) });
  });

  it('changes cashier when the holder has left: the person taking over types their PIN, a manager confirms unless they are one', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok, mgr, managerId, businessId } = s;
    const meeraId = (await ok(owner.post(`${B}/staff`, { name: 'Meera', role: 'cashier', pin: '1122' }))).id;
    const a = (await billed(s, [['Masala Chai', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [a.id], payments: [{ mode: 'cash', amount: String(a.totalPaise / 100) }] }));
    // Ravi has left; Meera, signed in, takes over: a manager confirms.
    const meera = new Client();
    meera.cookies = new Map(counter.cookies);
    meera.cookies.delete('pos_session');
    await ok(meera.post('/auth/pin', { staffId: meeraId, pin: '1122' }));
    const body = { counted: { loose: String(a.totalPaise / 100) } };
    expect((await meera.post(`${B}/drawer/takeover`, body)).json.code).toBe('approval');
    // Naming someone else needs their PIN.
    expect((await meera.post(`${B}/drawer/takeover`, { ...body, toId: managerId, toPin: '0000' })).status).toBe(403);
    const r = await ok(meera.post(`${B}/drawer/takeover`, { ...body, ...mgr }));
    expect(r).toMatchObject({ to: 'Meera', differencePaise: 0 });
    expect((await q('SELECT held_by FROM drawers WHERE business_id = ? AND closed_at IS NULL', businessId))[0].held_by).toBe(meeraId);
    // Meera has left too: the manager takes it with their own PIN, nobody else asked.
    const m = await ok(owner.post(`${B}/drawer/takeover`, { toId: managerId, toPin: mgr.approverPin, counted: { loose: String(a.totalPaise / 100) } }));
    expect(m.message).toMatch(/not present, confirmed by/);
    expect((await q('SELECT held_by, approved_by FROM drawers WHERE business_id = ? ORDER BY opened_at DESC LIMIT 2', businessId)).map((x: any) => x.held_by)).toContain(managerId);
  });

  it('records cash taken out with who took it, shows the drawer on its own, and resets the balance at a change of cashier', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok } = s;
    const meeraId = (await ok(owner.post(`${B}/staff`, { name: 'Meera', role: 'cashier', pin: '1122' }))).id;
    const a = (await billed(s, [['Masala Dosa', 2]])).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [a.id], payments: [{ mode: 'cash', amount: String(a.totalPaise / 100) }] }));
    // Taken out: who took it is needed; it is not an expense.
    expect((await counter.post(`${B}/cashbook/entries`, { kind: 'taken_out', amount: '100' })).status).toBe(400);
    await ok(counter.post(`${B}/cashbook/entries`, { kind: 'taken_out', amount: '100', person: 'Owner', note: 'To the safe' }));
    let cb = await ok(counter.get(`${B}/cashbook`));
    expect(cb.byHead).toEqual([]);
    expect(cb.totals.taken_out).toMatchObject({ outPaise: 10000, n: 1 });
    expect(cb.drawer).toMatchObject({ holder: 'Ravi', inPaise: a.totalPaise, outPaise: 10000, holdsPaise: cb.drawer.openingPaise + a.totalPaise - 10000 });
    // Ravi hands to Meera, counting ₹5 over: a row sets the balance to the count, and Meera's drawer starts there.
    const holds = cb.drawer.holdsPaise;
    await ok(counter.post(`${B}/drawer/handover`, { toId: meeraId, toPin: '1122', counted: { loose: String((holds + 500) / 100) }, reason: 'Extra change found' }));
    cb = await ok(counter.get(`${B}/cashbook`));
    const reset = cb.list.at(-1);
    expect(reset).toMatchObject({ group: 'count', what: 'Ravi → Meera', setTo: holds + 500, differencePaise: 500, balancePaise: holds + 500 });
    expect(cb.drawer).toMatchObject({ holder: 'Meera', openingPaise: holds + 500, inPaise: 0, outPaise: 0, holdsPaise: holds + 500 });
  });

  it('refuses a blank count and a reason that is only numbers; no cash is typed as 0 (3 Dec 2026)', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok } = s;
    const meeraId = (await ok(owner.post(`${B}/staff`, { name: 'Meera', role: 'cashier', pin: '1122' }))).id;
    const a = (await billed(s, [['Masala Chai', 1]])).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [a.id], payments: [{ mode: 'cash', amount: String(a.totalPaise / 100) }] }));
    const ho = (x: Record<string, unknown>) => counter.post(`${B}/drawer/handover`, { toId: meeraId, toPin: '1122', ...x });
    for (const counted of [{}, { loose: '' }, { loose: '  ' }]) expect((await ho({ counted })).json.error).toMatch(/Type the cash counted.*type 0/);
    // 0 typed: a real count of nothing, short by the whole amount; the reason must be words.
    expect((await ho({ counted: { loose: '0' } })).json.code).toBe('count_differs');
    expect((await ho({ counted: { loose: '0' }, reason: '654' })).json.error).toMatch(/in words/);
    expect(await ok(ho({ counted: { loose: '0' }, reason: 'Cash given to owner' }))).toMatchObject({ differencePaise: -a.totalPaise });
  });

  it('lets a manager hold the drawer when no cashier does', async () => {
    const s = await setupBusiness();
    const { B, owner, ok } = s;
    const b = await billed(s, [['Masala Chai', 1]]);
    await ok(owner.post(`${B}/settlements`, { billIds: [b.bill.id], payments: [{ mode: 'cash', amount: String(b.bill.totalPaise / 100) }] }));
    expect((await ok(owner.get('/me'))).drawer).toMatchObject({ holder: 'Owner' });
  });
});
