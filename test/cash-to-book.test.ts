// Cash to book (4 Dec 2026): cash paid out of the POS drawer from the books start, suggested and booked like bank lines.
// Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, owner: Client, staff: Client;
const P = () => `/businesses/${bid}/ledger`;
let n = 0;
async function entry(day: string, kind: string, head: string | null, note: string, paise: number, by = 'Asha') {
  const id = `e${++n}`;
  await sql`INSERT INTO pos_cash_entries (business_id, entry_id, shift_day, at, dir, kind, head, person, amount_paise, note, by_name, message_id, updated_at)
    VALUES (${bid}, ${id}, ${day}, ${Date.parse(day + 'T10:00:00Z') + n}, 'out', ${kind}, ${head}, NULL, ${paise}, ${note}, ${by}, ${'m' + n}, 1)`;
  return id;
}
const ledgerId = async (name: string) => ((await owner.get(`${P()}/ledgers`)).json.ledgers as { id: string; name: string }[]).find((l) => l.name === name)?.id;

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, entry_staff: staff } = h.clients);
  await sql`INSERT INTO directors (id, business_id, family, name, created_at) VALUES ('d1', ${bid}, 'Mehra', 'Ravi', 1)`;
});

describe('cash to book', () => {
  it('suggests, books Cr Cash (counter), learns, flags twins, skips and undoes', async () => {
    await owner.post(`${P()}/ledgers`, { name: 'Grocery', group: 'direct_expenses' });
    await owner.post(`${P()}/ledgers`, { name: 'Staff Exp', group: 'indirect_expenses' });
    const old = await entry('2026-11-30', 'expense', 'Groceries', 'MILK', 5000);
    const groc = await entry('2026-12-02', 'expense', 'Groceries', 'FRESHMART', 165000);
    const staffE = await entry('2026-12-02', 'expense', 'Groceries', 'STAFF CHICKEN', 100000);
    const twinA = await entry('2026-12-02', 'expense', 'Other', 'RAVI SIR', 150000);
    const twinB = await entry('2026-12-03', 'taken_out', null, 'RAVI SIR', 150000);
    const odd = await entry('2026-12-03', 'expense', 'Other', 'Licence', 250000);
    await entry('2026-12-03', 'other_income', null, 'scrap sold', 9000);

    let r = (await owner.get(`${P()}/cash`)).json;
    const by = (id: string) => r.items.find((i: { rowIds: string[] }) => i.rowIds[0] === id);
    expect(by(old)).toBeUndefined();                         // before the books start
    expect(r.items.length).toBe(5);                          // money in is not here
    expect(by(groc).s).toEqual({ state: 'sure', ledgerId: await ledgerId('Grocery'), why: 'POS head Groceries = Grocery' });
    expect(by(staffE).s).toEqual({ state: 'check', ledgerId: await ledgerId('Staff Exp'), why: '"staff" in the note, head Groceries' });
    const wd = await ledgerId('Mehra Withdrawals');
    expect(by(twinA).s.state).toBe('own');
    expect(by(twinA).s.ledgerId).toBe(wd);
    expect(by(twinA).s.why).toBe('name: Ravi · same ₹1,500 on 3 Dec');
    expect(by(twinB).s.why).toBe('taken out · name: Ravi · same ₹1,500 on 2 Dec');
    expect(by(odd).s).toEqual({ state: 'ask', ledgerId: null, why: 'no Licence ledger yet' });

    // Book: Dr Grocery, Cr Cash (counter), dated the shift day, marked pos_cash.
    expect((await staff.post(`${P()}/cash/book`, { items: [] })).status).toBe(403);
    const cash = await ledgerId('Cash (Counter)');
    let b = await owner.post(`${P()}/cash/book`, { items: [{ rowIds: [groc], lines: [{ ledgerId: await ledgerId('Grocery'), paise: 165000 }] },
      { rowIds: [staffE], lines: [{ ledgerId: await ledgerId('Staff Exp'), paise: 99000 }] },
      { rowIds: [odd], lines: [{ ledgerId: cash, paise: 250000 }] },
      { rowIds: [staffE], lines: [{ ledgerId: await ledgerId('Staff Exp'), paise: 100000 }], remember: true }] });
    expect(b.json.results.map((x: { error?: string; voucherId?: string }) => x.error ?? 'ok')).toEqual(['ok', 'The ledgers do not add up to the cash line.',
      'Choose a ledger other than Cash (counter).', 'ok']);
    const v = await sql`SELECT v.day, v.type, v.source_kind, v.narration, l.ledger_id, l.dr_paise, l.cr_paise FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id
      WHERE v.id = ${b.json.results[0].voucherId} ORDER BY l.dr_paise DESC`;
    expect(v.map((x) => [x.day, x.type, x.source_kind, x.ledger_id, x.dr_paise, x.cr_paise])).toEqual([
      ['2026-12-02', 'payment', 'pos_cash', await ledgerId('Grocery'), 165000, 0], ['2026-12-02', 'payment', 'pos_cash', cash, 0, 165000]]);
    expect(v[0].narration).toBe('FRESHMART · head Groceries · by Asha');
    b = await owner.post(`${P()}/cash/book`, { items: [{ rowIds: [groc], lines: [{ ledgerId: await ledgerId('Grocery'), paise: 165000 }] }] });
    expect(b.json.results[0].error).toBe('This cash line is already booked.');

    // The rule: head Groceries + "staff" → Staff Exp, Sure next time.
    const again = await entry('2026-12-04', 'expense', 'Groceries', 'staff dinner', 80000);
    r = (await owner.get(`${P()}/cash`)).json;
    expect(by(again).s).toEqual({ state: 'sure', ledgerId: await ledgerId('Staff Exp'), why: 'your rule' });
    expect(r.done.map((d: { rowId: string }) => d.rowId).sort()).toEqual([groc, staffE].sort());

    // Skip needs a reason; undo puts lines back.
    expect((await owner.post(`${P()}/cash/skip`, { rowId: twinB, note: ' ' })).status).toBe(400);
    expect((await owner.post(`${P()}/cash/skip`, { rowId: twinB, note: 'entered twice' })).status).toBe(200);
    expect((await owner.post(`${P()}/cash/undo`, { rowId: groc })).status).toBe(200);
    r = (await owner.get(`${P()}/cash`)).json;
    expect(by(groc)).toBeDefined();
    expect(by(twinB)).toBeUndefined();
    expect((await sql`SELECT count(*) AS n FROM vouchers WHERE business_id = ${bid} AND source_kind = 'pos_cash'`)[0].n).toBe(1);
    expect((await owner.post(`${P()}/cash/undo`, { rowId: groc })).json.error).toBe('This cash line is not booked.');
  });
});
