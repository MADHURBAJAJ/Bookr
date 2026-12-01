// Bank accounts under each branch (approved 1 Dec 2026). Invented names and numbers.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, resetDb, sql } from './helpers';

afterAll(() => sql.end());
beforeEach(resetDb);
vi.setConfig({ testTimeout: 120_000 });

describe('a bank account\'s branch', () => {
  it('is set and changed by Owner or Accountant, logged, listed with the branch, and never on a cash account', async () => {
    const h = await businessWithAllRoles('Test School Group');
    const o = h.clients.owner;
    const north = (await o.post(`/businesses/${h.bid}/branches`, { name: 'North Campus' })).json.id as string;
    const group = (await o.post(`/businesses/${h.bid}/branches`, { name: 'Test Group' })).json.id as string;
    expect((await o.put(`/businesses/${h.bid}/branches/${group}/common`, { common: true })).status).toBe(200);
    const base = { kind: 'bank', openingBalance: '0', openingDate: '2026-04-01' };
    const fees = (await o.post(`/businesses/${h.bid}/accounts`, { ...base, name: 'Test Bank Fees', branchId: north })).json.id as string;
    expect((await o.post(`/businesses/${h.bid}/accounts`, { ...base, name: 'Bad', branchId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    expect((await h.clients.entry_staff.post(`/businesses/${h.bid}/accounts`, { ...base, name: 'Staff', branchId: north })).status).toBe(403);
    // The Accountant moves it to the common branch.
    expect((await h.clients.accountant.patch(`/businesses/${h.bid}/accounts/${fees}`, { ...base, name: 'Test Bank Fees', branchId: group })).status).toBe(200);
    let r = (await o.get(`/businesses/${h.bid}/accounts`)).json;
    expect(r.accounts.find((a: { id: string }) => a.id === fees)).toMatchObject({ branchId: group, branchName: 'Test Group', branchCommon: 1 });
    expect(r.branches.map((b: { name: string }) => b.name)).toEqual(['North Campus', 'Test Group']);
    const log = await sql`SELECT before, after FROM audit_log WHERE row_table = 'accounts' AND row_id = ${fees} AND action = 'account.update'`;
    expect(JSON.parse(String(log[0].before)).branchId).toBe(north);
    expect(JSON.parse(String(log[0].after)).branchId).toBe(group);
    // A cash account takes no branch here; a bank account turned to cash loses it.
    const cash = (await o.post(`/businesses/${h.bid}/accounts`, { ...base, kind: 'cash', name: 'Petty', branchId: north })).json.id as string;
    r = (await o.get(`/businesses/${h.bid}/accounts`)).json;
    expect(r.accounts.find((a: { id: string }) => a.id === cash).branchId).toBeNull();
    await o.patch(`/businesses/${h.bid}/accounts/${fees}`, { ...base, kind: 'cash', name: 'Test Bank Fees' });
    const [row] = await sql`SELECT branch_id FROM accounts WHERE id = ${fees}`;
    expect(row.branch_id).toBeNull();
  });
});
