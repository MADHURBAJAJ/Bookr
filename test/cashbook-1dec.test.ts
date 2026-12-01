// Cash book layout of 1 Dec 2026: the owner's Cash shows each book's day (fee, spending, lines), and Days marks days with
// an expense waiting or rejected. Invented books, names and amounts.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, resetDb, sql } from './helpers';

afterAll(() => sql.end());
beforeEach(resetDb);
vi.setConfig({ testTimeout: 120_000 });

const ist = (n: number) => new Date(Date.now() + 5.5 * 3600000 - n * 86400000).toISOString().slice(0, 10);
const TODAY = ist(0);
const YEST = ist(1);

describe('a day at a glance', () => {
  it('gives each book its fee, spending, lines and waiting for the day asked; only for those who see every book', async () => {
    const h = await businessWithAllRoles('Test School Group');
    const o = h.clients.owner;
    const cashier = h.clients.entry_staff;
    const north = (await o.post(`/businesses/${h.bid}/branches`, { name: 'North Campus' })).json.id as string;
    const south = (await o.post(`/businesses/${h.bid}/branches`, { name: 'South Campus' })).json.id as string;
    const nb = (await o.post(`/businesses/${h.bid}/cashbooks`, { name: 'Cashier North', branchId: north, cashierUserId: h.users.entry_staff.id, openingBalance: '5,000', openingDate: ist(5) })).json.id as string;
    const sb = (await o.post(`/businesses/${h.bid}/cashbooks`, { name: 'Cashier South', branchId: south, openingBalance: '1,000', openingDate: ist(5) })).json.id as string;
    const base = `/businesses/${h.bid}/cashbooks/${nb}`;
    expect((await cashier.put(`${base}/fee/${YEST}`, { amount: '12,500' })).status).toBe(200);
    const pens = (await cashier.post(`${base}/entries`, { day: YEST, kind: 'expense', amount: '300', narration: 'Pens · paid to Gupta Stationers' })).json.id as string;
    const tea = (await cashier.post(`${base}/entries`, { day: YEST, kind: 'expense', amount: '200', narration: 'Tea' })).json.id as string;
    await cashier.post(`${base}/entries`, { day: YEST, kind: 'other_in', amount: '100', narration: 'Admission form' });
    const heads = (await o.get(`/businesses/${h.bid}/heads`)).json.heads as { id: string; type: string; name: string }[];
    const ex = heads.find((x) => x.type === 'expense' && x.name !== 'Cash shortage')!;
    await o.put(`/businesses/${h.bid}/cashbook-lines/${tea}/head`, { headId: ex.id });
    expect((await o.post(`/businesses/${h.bid}/cashbook-lines/${tea}/review`, { status: 'rejected', note: 'Not school' })).status).toBe(200);

    const r = (await o.get(`/businesses/${h.bid}/cashbooks?day=${YEST}`)).json;
    expect(r.day).toBe(YEST);
    expect(r.dayStats[nb]).toEqual({ fee: true, feePaise: 1250000, spentPaise: 30000, inPaise: 10000, lines: 3, waiting: 1 });
    expect(r.dayStats[sb]).toEqual({ fee: false, feePaise: 0, spentPaise: 0, inPaise: 0, lines: 0, waiting: 0 });
    expect(r.books.find((b: { id: string }) => b.id === nb).used).toBe(true);
    expect(r.books.find((b: { id: string }) => b.id === sb).used).toBe(false);
    // Without a day, or a bad one: nothing extra. A cashier never gets it.
    expect((await o.get(`/businesses/${h.bid}/cashbooks`)).json.dayStats).toBeNull();
    expect((await o.get(`/businesses/${h.bid}/cashbooks?day=yesterday`)).json.dayStats).toBeNull();
    expect((await cashier.get(`/businesses/${h.bid}/cashbooks?day=${YEST}`)).json.dayStats).toBeNull();

    // Days: yesterday has one waiting and one rejected; today nothing.
    const days = (await cashier.get(`${base}/days`)).json.days as { day: string; waiting: number; rejected: number }[];
    expect(days.find((x) => x.day === YEST)).toMatchObject({ waiting: 1, rejected: 1 });
    expect(days.find((x) => x.day === TODAY)).toMatchObject({ waiting: 0, rejected: 0 });
    expect(pens).toBeTruthy();
  });
});
