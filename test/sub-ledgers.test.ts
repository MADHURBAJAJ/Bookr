// Sub-ledgers (3 Dec 2026): a ledger under a ledger, at most three levels, always in the parent's group; rename and move,
// an old head's ledger kept when renamed, the family's withdrawals ledger. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, owner: Client, accountant: Client, staff: Client;
const P = () => `/businesses/${bid}/ledger/ledgers`;
const list = async () => (await owner.get(P())).json.ledgers as { id: string; name: string; grp: string; parentId: string | null; fixed: boolean; canHold: boolean }[];
const byName = async (n: string) => (await list()).find((l) => l.name === n)!;
const add = async (body: Record<string, unknown>, c = owner) => c.post(P(), body);

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, accountant, entry_staff: staff } = h.clients);
});

describe('sub-ledgers', () => {
  it('adds under a ledger in its group, at most three levels; renames and moves with the ledgers under it', async () => {
    expect((await add({ name: 'Rent', group: 'indirect_expenses' }, staff)).status).toBe(403);
    expect((await add({ name: 'Rent', group: 'indirect_expenses' })).status).toBe(201);
    expect((await add({ name: '  HOUSE keeping   EXP for upi ', group: 'indirect_expenses' })).status).toBe(201);
    expect((await list()).some((l) => l.name === 'House Keeping Exp for UPI')).toBe(true);
    const rent = await byName('Rent');
    expect((await add({ name: 'Goa Rent', parentId: rent.id, group: 'capital' }, accountant)).status).toBe(201);
    const goa = await byName('Goa Rent');
    expect([goa.grp, goa.parentId]).toEqual(['indirect_expenses', rent.id]);
    expect((await add({ name: 'Goa Flat 1', parentId: goa.id })).status).toBe(201);
    const flat = await byName('Goa Flat 1');
    let r = await add({ name: 'Too Deep', parentId: flat.id });
    expect([r.status, r.json.error]).toEqual([400, 'Ledgers go at most 3 levels deep.']);
    r = await add({ name: 'goa RENT', parentId: rent.id });
    expect(r.status).toBe(409);
    const cash = (await list()).find((l) => l.name === 'Cash (Counter)')!;
    expect(cash.fixed).toBe(true);
    r = await add({ name: 'Drawer 2', parentId: cash.id });
    expect([r.status, r.json.error]).toEqual([400, 'Ledgers cannot go under Cash (Counter).']);
    expect((await owner.patch(`${P()}/${cash.id}`, { name: 'Till' })).json.error).toBe('Bookr keeps this ledger as it is.');

    // Capital: a director account with a withdrawals ledger; move Rent (and what is under it) there.
    expect((await add({ name: 'Test Family (Capital)', group: 'capital' })).status).toBe(201);
    const cap = await byName('Test Family (Capital)');
    expect((await add({ name: 'Test Withdrawals', parentId: cap.id })).status).toBe(201);
    const wd = await byName('Test Withdrawals');
    r = await owner.patch(`${P()}/${rent.id}`, { parentId: wd.id });
    expect([r.status, r.json.error]).toEqual([400, 'Ledgers go at most 3 levels deep.']);
    r = await owner.patch(`${P()}/${goa.id}`, { name: 'Goa Rent (Flat)', parentId: wd.id });   // 2 levels under 2: too deep
    expect(r.json.error).toBe('Ledgers go at most 3 levels deep.');
    r = await owner.patch(`${P()}/${goa.id}`, { name: 'Goa Rent (Flat)', parentId: cap.id });
    expect(r.status).toBe(200);
    let ls = await list();
    const get = (n: string) => ls.find((l) => l.name === n)!;
    expect([get('Goa Rent (Flat)').grp, get('Goa Rent (Flat)').parentId, get('Goa Flat 1').grp]).toEqual(['capital', cap.id, 'capital']);
    expect(get('Rent').grp).toBe('indirect_expenses');
    // Not under itself or a ledger under it; back to the top of a group.
    r = await owner.patch(`${P()}/${cap.id}`, { parentId: flat.id });
    expect(r.json.error).toBe('A ledger cannot go under itself or a ledger under it.');
    expect((await owner.patch(`${P()}/${goa.id}`, { parentId: null })).json.error).toBe('Choose a group.');
    expect((await owner.patch(`${P()}/${goa.id}`, { parentId: null, group: 'direct_expenses' })).status).toBe(200);
    ls = await list();
    expect([get('Goa Rent (Flat)').parentId, get('Goa Rent (Flat)').grp, get('Goa Flat 1').grp]).toEqual([null, 'direct_expenses', 'direct_expenses']);
    expect((await owner.patch(`/businesses/${bid}/ledger/ledgers/nope`, { name: 'X' })).status).toBe(404);
  });

  it('an old head ledger renamed and moved under the withdrawals ledger stays one ledger; the line still finds it', async () => {
    await sql`INSERT INTO directors (id, business_id, family, name, created_at) VALUES (${crypto.randomUUID()}, ${bid}, 'Bajaj', 'Mohak', 1)`;
    for (const name of ['Mumbai Exp', 'BAJAJ WITHDRAWL'])
      await sql`INSERT OR IGNORE INTO heads (id, business_id, name, type, created_at) VALUES (${crypto.randomUUID()}, ${bid}, ${name}, 'expense', 1)`;
    const bank = (await owner.get(`/businesses/${bid}/ledger/bank`)).json;
    const ids = (n: string) => bank.ledgers.filter((l: { name: string }) => l.name === n).map((l: { id: string }) => l.id);
    expect(ids('BAJAJ WITHDRAWL')).toEqual([]);
    const [wd] = ids('Bajaj Withdrawals');
    const [mum] = ids('Mumbai Exp');
    expect((await owner.patch(`${P()}/${mum}`, { name: 'Mumbai Rent', parentId: wd })).status).toBe(200);
    const again = (await owner.get(`/businesses/${bid}/ledger/bank`)).json;
    const names = again.ledgers.map((l: { name: string }) => l.name);
    expect(names).toContain('Mumbai Rent');
    expect(names).not.toContain('Mumbai Exp');
    const m = again.ledgers.find((l: { name: string }) => l.name === 'Mumbai Rent');
    expect([m.grp, m.parentId]).toEqual(['capital', wd]);
    // The withdrawals ledger itself is Bookr's: not renamed, but ledgers go under it.
    expect((await byName('Bajaj Withdrawals')).fixed).toBe(true);
    expect((await byName('Bajaj Withdrawals')).canHold).toBe(true);
  });
});
