// A ledger with ledgers under it (4 Dec 2026, "keep both"): its own entries are its "Other" pile; the page shows a summary
// for the days, every entry with its ledger, and suggestions to move each own entry under it. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, owner: Client, viewer: Client;
const P = () => `/businesses/${bid}/ledger/ledgers`;
const byName = async (n: string) => ((await owner.get(P())).json.ledgers as { id: string; name: string }[]).find((l) => l.name === n)!;
const any = async () => ((await owner.get(P())).json.ledgers as { id: string; name: string; grp: string }[]).find((l) => l.name === 'Cash (Counter)')!;
async function voucher(day: string, src: string, narration: string, ledgerId: string, paise: number, other: string) {
  const v = crypto.randomUUID();
  await sql`INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_at, updated_at)
    VALUES (${v}, ${bid}, ${day}, 'payment', ${'T-' + v.slice(0, 4)}, ${narration}, ${src}, ${v}, 1, 1)`;
  const l = crypto.randomUUID();
  await sql`INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (${l}, ${v}, ${bid}, ${ledgerId}, ${paise}, 0)`;
  await sql`INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (${crypto.randomUUID()}, ${v}, ${bid}, ${other}, 0, ${paise})`;
  return l;
}

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, entry_staff: viewer } = h.clients);
});

describe('a ledger with ledgers under it', () => {
  it('shows the summary, all entries and the pile with suggestions; moves, refuses POS entries, and undoes', async () => {
    await owner.post(P(), { name: 'Rent', group: 'indirect_expenses' });
    const rent = await byName('Rent');
    const cash = (await any()).id;
    const own1 = await voucher('2026-12-02', 'bank', 'GOA FLAT RENT NOV', rent.id, 3000000, cash);
    // A plain ledger has no family view.
    expect((await owner.get(`${P()}/${rent.id}?from=2026-12-01&to=2026-12-05`)).json.under).toBeUndefined();
    await owner.post(P(), { name: 'Goa Rent', parentId: rent.id });
    await owner.post(P(), { name: 'Mumbai Rent', parentId: rent.id });
    const goa = await byName('Goa Rent'), mum = await byName('Mumbai Rent');
    await voucher('2026-11-28', 'manual', 'old', mum.id, 100000, cash);
    await voucher('2026-12-01', 'bank', 'room andheri', mum.id, 200000, cash);
    await voucher('2026-12-03', 'bank', 'andheri room dec', mum.id, 250000, cash);
    const own2 = await voucher('2026-12-04', 'manual', 'advance andheri', rent.id, 500000, cash);
    const own3 = await voucher('2026-12-04', 'bank', 'RENT 2000', rent.id, 200000, cash);
    const pos = await voucher('2026-12-04', 'pos_bill', 'bill 12', rent.id, 10000, cash);

    let r = (await owner.get(`${P()}/${rent.id}?from=2026-12-01&to=2026-12-05`)).json;
    expect(r.own).toEqual({ bfPaise: 0, drPaise: 3710000, crPaise: 0 });
    expect(r.under.map((k: { name: string; depth: number; bfPaise: number; drPaise: number }) => [k.name, k.depth, k.bfPaise, k.drPaise]))
      .toEqual([['Goa Rent', 1, 0, 0], ['Mumbai Rent', 1, 100000, 450000]]);
    expect(r.allBroughtForwardPaise).toBe(100000);
    expect(r.allEntries.length).toBe(6);
    expect(r.allEntries.at(-1).balancePaise).toBe(100000 + 450000 + 3710000);
    const s = Object.fromEntries(r.pile.map((p: { lineId: string; suggest: unknown; movable: boolean; from: string | null }) => [p.lineId, [p.movable, p.from, p.suggest]]));
    expect(s[own1]).toEqual([true, null, { ledgerId: goa.id, why: '"goa" in the details' }]);
    expect(s[own2]).toEqual([true, null, { ledgerId: mum.id, why: '"andheri" booked to Mumbai Rent 2 times' }]);
    expect(s[own3]).toEqual([true, null, null]);
    expect(s[pos]).toEqual([false, 'from a POS bill', null]);

    // Who may move, and what.
    expect((await viewer.post(`${P()}/${rent.id}/move`, { moves: [{ lineId: own1, toLedgerId: goa.id }] })).status).toBe(403);
    let m = await owner.post(`${P()}/${rent.id}/move`, { moves: [{ lineId: pos, toLedgerId: goa.id }] });
    expect([m.status, m.json.error]).toEqual([400, 'An entry from a POS bill is changed where it comes from.']);
    m = await owner.post(`${P()}/${rent.id}/move`, { moves: [{ lineId: own1, toLedgerId: cash }] });
    expect(m.json.error).toBe('Move it to a ledger under this one.');
    m = await owner.post(`${P()}/${goa.id}/move`, { moves: [{ lineId: own1, toLedgerId: goa.id }] });
    expect(m.json.error).toBe('This ledger has no ledgers under it.');

    m = await owner.post(`${P()}/${rent.id}/move`, { moves: [{ lineId: own1, toLedgerId: goa.id }, { lineId: own2, toLedgerId: mum.id }] });
    expect([m.status, m.json.moved]).toEqual([200, 2]);
    r = (await owner.get(`${P()}/${rent.id}?from=2026-12-01&to=2026-12-05`)).json;
    expect(r.own.drPaise).toBe(210000);
    expect(r.pile.length).toBe(2);
    expect(r.allEntries.at(-1).balancePaise).toBe(100000 + 450000 + 3710000);   // the total does not change
    const log = await sql`SELECT before, after FROM audit_log WHERE business_id = ${bid} AND action = 'voucher_line.move' AND row_id = ${own1}`;
    expect(log.length).toBe(1);
    expect(JSON.parse(String(log[0].after)).ledgerId).toBe(goa.id);

    // Undo: back to Rent.
    m = await owner.post(`${P()}/${rent.id}/move`, { moves: [{ lineId: own1, toLedgerId: rent.id }, { lineId: own2, toLedgerId: rent.id }] });
    expect(m.json.moved).toBe(2);
    expect((await owner.get(`${P()}/${rent.id}`)).json.pile.length).toBe(4);
  });

  it('deletes an unused ledger or group only', async () => {
    await owner.post(P(), { name: 'Rent', group: 'indirect_expenses' });
    const rent = await byName('Rent');
    await owner.post(P(), { name: 'Goa Rent', parentId: rent.id });
    const goa = await byName('Goa Rent');
    const cash = await any();
    expect((await viewer.del(`${P()}/${goa.id}`)).status).toBe(403);
    let d = await owner.del(`${P()}/${rent.id}`);
    expect([d.status, d.json.error]).toEqual([400, 'It has ledgers under it. Move them first.']);
    d = await owner.del(`${P()}/${cash.id}`);
    expect(d.json.error).toBe('Bookr keeps this ledger as it is.');
    await voucher('2026-12-02', 'bank', 'x', goa.id, 100, cash.id);
    d = await owner.del(`${P()}/${goa.id}`);
    expect(d.json.error).toBe('It has entries, so it stays.');
    await owner.post(P(), { name: 'Mumbai Rent', parentId: rent.id });
    const mum = await byName('Mumbai Rent');
    expect((await owner.del(`${P()}/${mum.id}`)).status).toBe(200);
    expect(await byName('Mumbai Rent')).toBeUndefined();
  });
});
