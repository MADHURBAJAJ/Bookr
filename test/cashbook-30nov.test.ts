// School cash book changes agreed on 30 Nov 2026: a rejected expense goes back to the cashier, cash short and cash extra in
// place of counting, who changes what after approval, "Ask owner to fix", heads changed after approval and heads learnt
// again. Invented books, names and amounts.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, resetDb, sql } from './helpers';

afterAll(() => sql.end());
beforeEach(resetDb);
vi.setConfig({ testTimeout: 120_000 });

const ist = (n: number) => new Date(Date.now() + 5.5 * 3600000 - n * 86400000).toISOString().slice(0, 10);
const TODAY = ist(0);
const YEST = ist(1);
const OLD = ist(4);

async function setup() {
  const h = await businessWithAllRoles('Test School Group');
  const o = h.clients.owner;
  const acc = h.clients.accountant;
  const cashier = h.clients.entry_staff;
  const north = (await o.post(`/businesses/${h.bid}/branches`, { name: 'North Campus' })).json.id as string;
  const south = (await o.post(`/businesses/${h.bid}/branches`, { name: 'South Campus' })).json.id as string;
  const book = (await o.post(`/businesses/${h.bid}/cashbooks`, { name: 'Cashier North', branchId: north, cashierUserId: h.users.entry_staff.id, openingBalance: '10,000', openingDate: ist(9) })).json.id as string;
  const base = `/businesses/${h.bid}/cashbooks/${book}`;
  const lines = `/businesses/${h.bid}/cashbook-lines`;
  const add = async (day: string, x: Record<string, unknown>) => (await cashier.post(`${base}/entries`, { day, ...x })).json.id as string;
  const dayOf = async (day: string) => (await o.get(`${base}/day/${day}`)).json;
  const line = async (day: string, id: string) => (await dayOf(day)).entries.find((e: { id: string }) => e.id === id);
  const heads = (await o.get(`/businesses/${h.bid}/heads`)).json.heads as { id: string; type: string; name: string }[];
  const ex = heads.filter((x) => x.type === 'expense' && x.name !== 'Cash shortage');
  const approve = async (id: string, headId = ex[0].id) => {
    await acc.put(`${lines}/${id}/head`, { headId });
    expect((await o.post(`${lines}/${id}/review`, { status: 'approved' })).status).toBe(200);
  };
  return { ...h, o, acc, cashier, north, south, book, base, lines, add, dayOf, line, ex, approve };
}

describe('a rejected expense', () => {
  it('goes back into the cashier\'s cash, shows under the balance for 30 days, and comes off again when reopened', async () => {
    const s = await setup();
    const tea = await s.add(YEST, { kind: 'expense', amount: '260', narration: 'Tea for staff meeting' });
    expect((await s.dayOf(YEST)).shouldPaise).toBe(1000000 - 26000);
    await s.acc.put(`${s.lines}/${tea}/head`, { headId: s.ex[0].id });
    expect((await s.o.post(`${s.lines}/${tea}/review`, { status: 'rejected', note: 'Not a school expense' })).status).toBe(200);
    const d = await s.dayOf(YEST);
    expect(d.shouldPaise).toBe(1000000);
    expect(d.outPaise).toBe(0);
    expect(d.rejected).toMatchObject([{ id: tea, amountPaise: 26000, narration: 'Tea for staff meeting', reviewNote: 'Not a school expense' }]);
    expect((await s.dayOf(TODAY)).rejected).toHaveLength(1);
    expect((await s.cashier.get(`/businesses/${s.bid}/cashbooks`)).json.books[0].inHandPaise).toBe(1000000);
    // Reopened: it counts again.
    await s.o.post(`${s.lines}/${tea}/review`, { status: null });
    expect((await s.dayOf(YEST)).shouldPaise).toBe(1000000 - 26000);
  });
});

describe('cash short and cash extra', () => {
  it('written by the cashier with why; its head is set; both wait for the Owner; a rejected one changes the balance back', async () => {
    const s = await setup();
    // The tea was rejected, but the money was spent: the cashier writes it as cash short.
    const tea = await s.add(OLD, { kind: 'expense', amount: '260', narration: 'Tea for staff meeting' });
    await s.acc.put(`${s.lines}/${tea}/head`, { headId: s.ex[0].id });
    await s.o.post(`${s.lines}/${tea}/review`, { status: 'rejected', note: 'Not a school expense' });
    expect((await s.cashier.post(`${s.base}/entries`, { day: TODAY, kind: 'other_in', amount: '260', cashDiff: 'short', narration: 'x' })).status).toBe(400);
    expect((await s.cashier.post(`${s.base}/entries`, { day: TODAY, kind: 'expense', amount: '260', cashDiff: 'lost', narration: 'x' })).status).toBe(400);
    const short = await s.add(TODAY, { kind: 'expense', amount: '260', cashDiff: 'short', narration: 'Tea rejected, money was spent' });
    const extra = await s.add(TODAY, { kind: 'other_in', amount: '40', cashDiff: 'extra', narration: 'Found in fee drawer' });
    let d = await s.dayOf(TODAY);
    expect(d.shouldPaise).toBe(1000000 - 26000 + 4000);
    expect(d.entries.find((e: { id: string }) => e.id === short)).toMatchObject({ cashDiff: 'short', headName: 'Cash shortage', reviewStatus: null });
    expect(d.entries.find((e: { id: string }) => e.id === extra)).toMatchObject({ cashDiff: 'extra', headName: 'Cash extra', reviewStatus: null });
    // Both wait on the Owner; the cash short shows the expense rejected before it.
    const look = (await s.o.get(`/businesses/${s.bid}/owner-look`)).json;
    expect(look.expenses.map((e: { id: string }) => e.id).sort()).toEqual([short, extra].sort());
    expect(look.expenses.find((e: { id: string }) => e.id === short).rejectedBefore).toMatchObject([{ id: tea, amountPaise: 26000, narration: 'Tea for staff meeting' }]);
    expect(look.expenses.find((e: { id: string }) => e.id === extra).rejectedBefore).toEqual([]);
    expect((await s.acc.get(`/businesses/${s.bid}/cashbook-reviews`)).json.lines.map((e: { id: string }) => e.id).sort()).toEqual([short, extra].sort());
    // A second cash short uses the same head (not a new one).
    await s.add(TODAY, { kind: 'expense', amount: '10', cashDiff: 'short', narration: 'Coins' });
    const heads = (await s.o.get(`/businesses/${s.bid}/heads`)).json.heads as { name: string }[];
    expect(heads.filter((x) => x.name === 'Cash shortage')).toHaveLength(1);
    // Approve the short in a batch with the extra; reject a cash extra: it comes off the balance.
    expect((await s.o.post(`${s.lines}/review-many`, { ids: [short, extra], status: 'approved' })).status).toBe(200);
    await s.o.post(`${s.lines}/review-many`, { ids: [extra], status: null });
    expect((await s.o.post(`${s.lines}/${extra}/review`, { status: 'rejected', note: 'Count again' })).status).toBe(200);
    d = await s.dayOf(TODAY);
    expect(d.shouldPaise).toBe(1000000 - 26000 - 1000);
    // An ordinary receipt is still not approved by the Owner.
    const form = await s.add(TODAY, { kind: 'other_in', amount: '600', narration: 'Admission form' });
    expect((await s.o.post(`${s.lines}/${form}/review`, { status: 'approved' })).status).toBe(400);
  });
});

describe('changing a line after the Owner approved or rejected it', () => {
  it('the Owner changes anything and it stays approved; the Accountant never the amount; the cashier nothing', async () => {
    const s = await setup();
    const plumber = await s.add(TODAY, { kind: 'expense', amount: '800', narration: 'Plumber, girls\' toilet' });
    await s.approve(plumber);
    expect((await s.cashier.patch(`${s.base}/entries/${plumber}`, { narration: 'Plumber' })).status).toBe(409);
    expect((await s.cashier.put(`${s.lines}/${plumber}/branch`, { branchId: s.south })).status).toBe(409);
    expect((await s.acc.patch(`${s.base}/entries/${plumber}`, { amount: '850' })).json.error).toMatch(/Only the owner changes an amount/);
    // The Owner fixes the amount: still approved, marked changed after approval, the cashier sees who.
    expect((await s.o.patch(`${s.base}/entries/${plumber}`, { amount: '850' })).json).toMatchObject({ changed: true });
    const l = await s.line(TODAY, plumber);
    expect(l).toMatchObject({ amountPaise: 85000, reviewStatus: 'approved', lastEdit: { afterReview: 1, byId: s.users.owner.id, before: { amountPaise: 80000 }, after: { amountPaise: 85000 } } });
    expect((await s.dayOf(TODAY)).shouldPaise).toBe(1000000 - 85000);
    // The Accountant changes what it was for and the school after approval: the Owner gets a notice and can change it back.
    expect((await s.acc.patch(`${s.base}/entries/${plumber}`, { narration: 'Plumber, boys\' toilet', forBranchId: s.south })).status).toBe(200);
    let n = (await s.o.get(`/businesses/${s.bid}/notices`)).json.notices;
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ kind: 'head_after_approval', entryId: plumber, detail: { status: 'approved', edit: { before: { narration: 'Plumber, girls\' toilet', forBranchId: s.north }, after: { narration: 'Plumber, boys\' toilet', forBranchId: s.south } } } });
    expect((await s.line(TODAY, plumber))).toMatchObject({ narration: 'Plumber, boys\' toilet', forBranchId: s.south, reviewStatus: 'approved' });
    expect((await s.o.post(`/businesses/${s.bid}/notices/${n[0].id}/change-back`, {})).status).toBe(200);
    expect((await s.line(TODAY, plumber))).toMatchObject({ narration: 'Plumber, girls\' toilet', forBranchId: s.north, amountPaise: 85000, reviewStatus: 'approved' });
    expect((await s.o.get(`/businesses/${s.bid}/notices`)).json.notices).toHaveLength(0);
    // The school chip after approval: the Accountant may, with a notice.
    expect((await s.acc.put(`${s.lines}/${plumber}/branch`, { branchId: s.south })).status).toBe(200);
    n = (await s.o.get(`/businesses/${s.bid}/notices`)).json.notices;
    expect(n[0].detail.edit).toMatchObject({ before: { forBranchId: s.north }, after: { forBranchId: s.south } });
    // A waiting expense: the Accountant still cannot change its amount; the cashier can (today).
    const chalk = await s.add(TODAY, { kind: 'expense', amount: '120', narration: 'Chalk' });
    expect((await s.acc.patch(`${s.base}/entries/${chalk}`, { amount: '150' })).status).toBe(403);
    expect((await s.acc.patch(`${s.base}/entries/${chalk}`, { narration: 'Chalk box' })).status).toBe(200);
    expect((await s.cashier.patch(`${s.base}/entries/${chalk}`, { amount: '150' })).status).toBe(200);
    // A rejected one stays rejected when the Owner changes it, and still does not count.
    await s.acc.put(`${s.lines}/${chalk}/head`, { headId: s.ex[0].id });
    await s.o.post(`${s.lines}/${chalk}/review`, { status: 'rejected', note: 'Bought twice' });
    expect((await s.o.patch(`${s.base}/entries/${chalk}`, { amount: '100' })).status).toBe(200);
    expect(await s.line(TODAY, chalk)).toMatchObject({ amountPaise: 10000, reviewStatus: 'rejected' });
    expect((await s.dayOf(TODAY)).shouldPaise).toBe(1000000 - 85000);
    // A reviewed line is still not removed (Reopen first).
    expect((await s.o.del(`${s.base}/entries/${plumber}`)).status).toBe(409);
  });

  it('"Ask owner to fix": the Accountant or the cashier; every Owner gets it; the Owner fixes the amount', async () => {
    const s = await setup();
    const diesel = await s.add(TODAY, { kind: 'expense', amount: '1,200', narration: 'Diesel, generator' });
    await s.approve(diesel);
    const ask = (who: typeof s.o, note?: string) => who.post(`${s.lines}/${diesel}/ask-fix`, note === undefined ? {} : { note });
    expect((await ask(s.o, 'x')).status).toBe(400);
    expect((await ask(s.clients.viewer, 'x')).status).toBe(403);
    expect((await ask(s.acc)).status).toBe(400);
    expect((await ask(s.acc, 'Bill says ₹ 1,250')).status).toBe(200);
    expect((await ask(s.cashier, 'I wrote ₹ 1,200, the bill is ₹ 1,250')).status).toBe(200);
    const n = (await s.o.get(`/businesses/${s.bid}/notices`)).json.notices;
    expect(n).toHaveLength(2);
    expect(n.find((x: { detail: { note: string } }) => x.detail.note === 'Bill says ₹ 1,250')).toMatchObject({ kind: 'owner_change', entryId: diesel,
      detail: { askFix: true, note: 'Bill says ₹ 1,250', amountPaise: 120000, accountId: s.book, bookName: 'Cashier North' } });
    // Another cashier's line: not found for this cashier.
    const other = (await s.o.post(`/businesses/${s.bid}/cashbooks`, { name: 'Cashier South', branchId: s.south, openingBalance: '0', openingDate: ist(9) })).json.id;
    const x = (await s.o.post(`/businesses/${s.bid}/cashbooks/${other}/entries`, { day: TODAY, kind: 'expense', amount: '50', narration: 'Pins' })).json.id;
    expect((await s.cashier.post(`${s.lines}/${x}/ask-fix`, { note: 'x' })).status).toBe(404);
    expect((await s.o.patch(`${s.base}/entries/${diesel}`, { amount: '1,250' })).status).toBe(200);
    expect((await s.line(TODAY, diesel)).amountPaise).toBe(125000);
  });
});

describe('heads', () => {
  it('a head changed after approval is marked on the line; it stays approved', async () => {
    const s = await setup();
    const paper = await s.add(TODAY, { kind: 'expense', amount: '340', narration: 'Chart paper and markers' });
    await s.acc.put(`${s.lines}/${paper}/head`, { headId: s.ex[0].id });
    expect((await s.line(TODAY, paper)).headChange).toBeNull();
    await s.o.post(`${s.lines}/${paper}/review`, { status: 'approved' });
    expect((await s.line(TODAY, paper)).headChange).toBeNull();
    await s.acc.put(`${s.lines}/${paper}/head`, { headId: s.ex[1].id });
    expect(await s.line(TODAY, paper)).toMatchObject({ reviewStatus: 'approved', headChange: { from: s.ex[0].name, to: s.ex[1].name, byName: expect.any(String) } });
    // The Owner's own change is marked too.
    await s.o.put(`${s.lines}/${paper}/head`, { headId: s.ex[2].id });
    expect((await s.line(TODAY, paper)).headChange).toMatchObject({ from: s.ex[1].name, to: s.ex[2].name, byName: expect.any(String) });
  });

  it('a corrected head moves waiting lines with the same words whose head was only learnt; a head picked by hand stays', async () => {
    const s = await setup();
    const a = await s.add(YEST, { kind: 'expense', amount: '200', narration: 'Newspaper bill' });
    await s.acc.put(`${s.lines}/${a}/head`, { headId: s.ex[0].id });
    const b = await s.add(TODAY, { kind: 'expense', amount: '210', narration: 'Newspaper bill Nov' });
    const c = await s.add(TODAY, { kind: 'expense', amount: '220', narration: 'Newspaper bill' });
    expect(await s.line(TODAY, b)).toMatchObject({ headId: s.ex[0].id });
    await s.acc.put(`${s.lines}/${c}/head`, { headId: s.ex[2].id });
    // c was picked by hand (ex[2]) and the change on c re-learns the words: b (learnt) moves to ex[2] too.
    expect((await s.line(TODAY, b)).headId).toBe(s.ex[2].id);
    // Correct it once more on a: b (still learnt) follows; c (picked by hand) stays.
    await s.acc.put(`${s.lines}/${a}/head`, { headId: s.ex[1].id });
    expect((await s.line(TODAY, b)).headId).toBe(s.ex[1].id);
    expect((await s.line(TODAY, c)).headId).toBe(s.ex[2].id);
    // A cash short teaches nothing.
    const sh = await s.add(TODAY, { kind: 'expense', amount: '30', cashDiff: 'short', narration: 'Newspaper bill change' });
    expect((await s.line(TODAY, sh)).headName).toBe('Cash shortage');
    const d = await s.add(TODAY, { kind: 'expense', amount: '15', narration: 'Newspaper bill change' });
    expect((await s.line(TODAY, d)).headId).toBeNull();
  });
});
