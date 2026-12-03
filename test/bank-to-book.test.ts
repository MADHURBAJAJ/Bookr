// Bank to book (3 Dec 2026): payments out of the bank from 1 Dec 2026, each with Bookr's ledger; a person books them into
// the new books. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, owner: Client, staff: Client, bank: string, yes: string;
let n = 0;
const heads: Record<string, string> = {};
const line = async (o: { acct?: string; dir?: 'DR' | 'CR'; rupees: number; at: number; desc: string; vpa?: string; remark?: string; kind?: string; bookedTo?: string }) => {
  n++;
  const id = 'br-' + n;
  let tx: string | null = null;
  if (o.bookedTo) {
    tx = crypto.randomUUID();
    await sql`INSERT INTO transactions (id, business_id, day, amount_paise, type, head_id, source, status, created_at)
      VALUES (${tx}, ${bid}, '2026-11-20', ${o.rupees * 100}, 'expense', ${heads[o.bookedTo]}, 'bank_sheet', 'approved', 1)`;
  }
  const day = new Date(o.at + 19_800_000).toISOString().slice(0, 10);
  await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, vpa, remark, status, transaction_id, created_at)
    VALUES (${id}, ${bid}, ${o.acct ?? bank}, ${'t' + n}, ${day}, ${o.at}, ${day}, ${o.desc}, ${o.dir ?? 'DR'}, ${o.rupees * 100}, ${o.kind ?? 'upi_out'}, ${o.vpa ?? null},
      ${o.remark ?? null}, ${o.bookedTo ? 'booked' : 'unmatched'}, ${tx}, 1)`;
  return id;
};
const nov = (d: number, h = 12) => istToMs(2026, 11, d, h);
const dec = (d: number, h = 12, m = 0) => istToMs(2026, 12, d, h, m);
const list = async () => (await owner.get(`/businesses/${bid}/ledger/bank`)).json;
const ledger = (r: { ledgers: { id: string; name: string }[] }, name: string) => r.ledgers.find((l) => l.name === name)!.id;
const nameOf = (r: { ledgers: { id: string; name: string }[] }, id: string | null) => r.ledgers.find((l) => l.id === id)?.name ?? null;

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, entry_staff: staff } = h.clients);
  bank = crypto.randomUUID(); yes = crypto.randomUUID();
  await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${bank}, ${bid}, 'Test Icici Hostel', 'bank', 0, '2026-04-01', 1),
    (${yes}, ${bid}, 'Yes Bank Hostelco Private Limited', 'bank', 0, '2026-04-01', 1)`;
  for (const name of ['GROCERY', 'VEGETABLE', 'Water Tanker', 'Salaries', 'REPAIR & MAINTAINANCE', 'UPI charges', 'BAJAJ WITHDRAWL', 'GENERAL EXP']) {
    await sql`INSERT OR IGNORE INTO heads (id, business_id, name, type, created_at) VALUES (${crypto.randomUUID()}, ${bid}, ${name}, 'expense', 1)`;
    heads[name] = (await sql`SELECT id FROM heads WHERE business_id = ${bid} AND type = 'expense' AND lower(name) = lower(${name})`)[0].id;
  }
  await sql`INSERT INTO directors (id, business_id, family, name, created_at) VALUES (${crypto.randomUUID()}, ${bid}, 'Bajaj', 'Mohak', 1)`;
});

describe('bank to book', () => {
  it('makes ledgers from the old heads and suggests each line: sure, check, ask, transfer, UPI charges by day', async () => {
    // Booked before 1 Dec: the same UPI ID twice to VEGETABLE (usual ₹2,000), once to Water Tanker; a card shop twice.
    await line({ rupees: 2000, at: nov(20), desc: 'UPI/1/UPI Pay/xxveg@okaxis', vpa: 'xxveg@okaxis', remark: 'UPI Pay', bookedTo: 'VEGETABLE' });
    await line({ rupees: 2000, at: nov(21), desc: 'UPI/2/UPI Pay/xxveg@okaxis', vpa: 'xxveg@okaxis', remark: 'UPI Pay', bookedTo: 'VEGETABLE' });
    await line({ rupees: 1500, at: nov(21), desc: 'UPI/3/UPI Pay/xxwat@ybl', vpa: 'xxwat@ybl', remark: 'UPI Pay', bookedTo: 'Water Tanker' });
    await line({ rupees: 900, at: nov(22), desc: 'VPS/TEST FUELS /2026/1/GOA', remark: 'TEST FUELS', kind: 'card_purchase', bookedTo: 'GENERAL EXP' });
    await line({ rupees: 700, at: nov(23), desc: 'VPS/TEST FUELS /2026/2/GOA', remark: 'TEST FUELS', kind: 'card_purchase', bookedTo: 'GENERAL EXP' });
    // From 1 Dec.
    await line({ rupees: 1800, at: dec(1, 10), desc: 'UPI/4/UPI Pay/xxveg@okaxis', vpa: 'xxveg@okaxis', remark: 'UPI Pay' });           // sure
    await line({ rupees: 5000, at: dec(1, 11), desc: 'UPI/5/UPI Pay/xxveg@okaxis', vpa: 'xxveg@okaxis', remark: 'UPI Pay' });           // 2.5× usual: check
    await line({ rupees: 1500, at: dec(1, 12), desc: 'UPI/6/UPI Pay/xxwat@ybl', vpa: 'xxwat@ybl', remark: 'UPI Pay' });                 // once before: check
    await line({ rupees: 650, at: dec(1, 13), desc: 'VPS/TEST FUELS /2026/3/GOA', remark: 'TEST FUELS', kind: 'card_purchase' });       // sure (shop)
    await line({ rupees: 2500, at: dec(1, 14), desc: 'UPI/7/xoac/xxnew@oksbi', vpa: 'xxnew@oksbi', remark: 'xoac' });                   // word: check
    await line({ rupees: 300, at: dec(1, 15), desc: 'UPI/8/UPI Pay/xxzz@ybl', vpa: 'xxzz@ybl', remark: 'UPI Pay' });                    // ask
    await line({ rupees: 10000, at: dec(1, 16), desc: 'IMPS/NA/XXXX2480/RRN:1/HDFC BANK/mohak b', kind: 'other' });                      // director
    await line({ rupees: 36000, at: dec(2, 11), desc: 'MMT/IMPS/633611552650/hostelcoyesbank/YESB0001475', kind: 'other' });             // transfer (by name)
    await line({ rupees: 5.5, at: dec(1, 9), desc: 'EZY/UPICCMDR_~1', kind: 'upi_fee' });
    await line({ rupees: 1, at: dec(1, 18), desc: 'EZY/UPICCMDR_~2', kind: 'upi_fee' });
    await line({ rupees: 2, at: dec(1, 20), desc: 'EZY/UPICCMDR_~3', kind: 'upi_fee' });
    await line({ rupees: 3, at: dec(2, 9), desc: 'EZY/UPICCMDR_~4', kind: 'upi_fee' });
    await line({ rupees: 999, at: nov(30, 20), desc: 'UPI/9/old/xxold@ybl', vpa: 'xxold@ybl', remark: 'old' });                        // before the start: not listed
    await line({ rupees: 400, dir: 'CR', at: dec(1, 10), desc: 'UPI/10/in/xxin@ybl', vpa: 'xxin@ybl' });                              // money in: not listed

    expect((await staff.get(`/businesses/${bid}/ledger/bank`)).status).toBe(403);
    const r = await list();
    const groups = new Map(r.ledgers.map((l: { name: string; grp: string }) => [l.name, l.grp]));
    expect(groups.get('VEGETABLE')).toBe('direct_expenses');
    expect(groups.get('GROCERY')).toBe('direct_expenses');
    expect(groups.get('Water Tanker')).toBe('indirect_expenses');
    expect(groups.get('Bajaj family (capital)')).toBe('capital');
    expect(groups.has('BAJAJ WITHDRAWL')).toBe(false);
    expect(groups.get('Bajaj withdrawals')).toBe('capital');
    const w = r.ledgers.find((l: { name: string }) => l.name === 'Bajaj withdrawals');
    expect(nameOf(r, w.parentId)).toBe('Bajaj family (capital)');
    const got = r.items.map((i: any) => [i.paidTo, i.paise, i.s.state, nameOf(r, i.s.ledgerId), i.s.why]);
    expect(got).toEqual([
      ['3 lines · UPI charges', 850, 'sure', 'UPI charges', 'UPI charges'],
      ['UPI Pay', 180000, 'sure', 'VEGETABLE', 'same ID 2×'],
      ['UPI Pay', 500000, 'check', 'VEGETABLE', '2.5× usual 2,000'],
      ['UPI Pay', 150000, 'check', 'Water Tanker', 'same ID 1×'],
      ['Card · TEST FUELS', 65000, 'sure', 'GENERAL EXP', 'same shop 2×'],
      ['xoac', 250000, 'check', 'REPAIR & MAINTAINANCE', '"xoac" · new ID'],
      ['UPI Pay', 30000, 'ask', null, 'no clue'],
      ['IMPS · NA', 1000000, 'check', 'Bajaj withdrawals', 'name: Mohak'],
      ['1 line · UPI charges', 300, 'sure', 'UPI charges', 'UPI charges'],
      ['MMT · IMPS', 3600000, 'transfer', 'Yes Bank Hostelco Private Limited', 'own account'],
    ]);
  });

  it('one UPI ID paid for two things: the remark picks the ledger; a new remark is asked', async () => {
    await line({ rupees: 30000, at: nov(1), desc: 'UPI/11/sales/xxsc@okicici', vpa: 'xxsc@okicici', remark: 'sales', bookedTo: 'GENERAL EXP' });
    await line({ rupees: 46000, at: nov(8), desc: 'UPI/12/delhi/xxsc@okicici', vpa: 'xxsc@okicici', remark: 'delhi', bookedTo: 'Water Tanker' });
    await line({ rupees: 34000, at: dec(1, 10), desc: 'UPI/13/sales/xxsc@okicici', vpa: 'xxsc@okicici', remark: 'sales' });
    await line({ rupees: 45000, at: dec(1, 11), desc: 'UPI/14/Delhi /xxsc@okicici', vpa: 'xxsc@okicici', remark: 'Delhi ' });
    await line({ rupees: 5000, at: dec(1, 12), desc: 'UPI/15/misc/xxsc@okicici', vpa: 'xxsc@okicici', remark: 'misc' });
    const r = await list();
    expect(r.items.map((i: any) => [i.paidTo.trim(), i.s.state, nameOf(r, i.s.ledgerId), i.s.why])).toEqual([
      ['sales', 'check', 'GENERAL EXP', 'same ID "sales" 1×'],
      ['Delhi', 'check', 'Water Tanker', 'same ID "Delhi" 1×'],
      ['misc', 'ask', null, 'ID used for 2 ledgers'],
    ]);
  });

  it('books a line (Payment), a split, a transfer (Contra), the day\'s UPI charges together; saves a rule; skip and undo', async () => {
    const a = await line({ rupees: 2500, at: dec(1, 14), desc: 'UPI/7/xoac/xxnew@oksbi', vpa: 'xxnew@oksbi', remark: 'xoac' });
    const b = await line({ rupees: 1000, at: dec(1, 15), desc: 'UPI/8/UPI Pay/xxzz@ybl', vpa: 'xxzz@ybl', remark: 'UPI Pay' });
    const c = await line({ rupees: 36000, at: dec(2, 11), desc: 'MMT/IMPS/633611552650/hostelcoyesbank/YESB0001475', kind: 'other' });
    const f1 = await line({ rupees: 1, at: dec(1, 18), desc: 'EZY/UPICCMDR_~2', kind: 'upi_fee' });
    const f2 = await line({ rupees: 2, at: dec(1, 20), desc: 'EZY/UPICCMDR_~3', kind: 'upi_fee' });
    const d = await line({ rupees: 50, at: dec(2, 12), desc: 'UPI/9/refund/xxr@ybl', vpa: 'xxr@ybl', remark: 'refund' });
    let r = await list();
    const L = (name: string) => ledger(r, name);
    const book = (items: unknown[]) => owner.post(`/businesses/${bid}/ledger/bank/book`, { items });

    expect((await staff.post(`/businesses/${bid}/ledger/bank/book`, { items: [] })).status).toBe(403);
    const res = (await book([
      { rowIds: [a], lines: [{ ledgerId: L('REPAIR & MAINTAINANCE'), paise: 250000 }], remember: true },
      { rowIds: [b], lines: [{ ledgerId: L('VEGETABLE'), paise: 60000 }, { ledgerId: L('GROCERY'), paise: 40000 }] },
      { rowIds: [c], lines: [{ ledgerId: L('Yes Bank Hostelco Private Limited'), paise: 3600000 }] },
      { rowIds: [f1, f2], lines: [{ ledgerId: L('UPI charges'), paise: 300 }] },
      { rowIds: [d], lines: [{ ledgerId: L('GROCERY'), paise: 4000 }] },
      { rowIds: [a], lines: [{ ledgerId: L('GROCERY'), paise: 250000 }] },
      { rowIds: [d], lines: [{ ledgerId: L('Test Icici Hostel'), paise: 5000 }] },
    ])).json.results;
    expect(res.map((x: { error?: string }) => x.error ?? 'ok')).toEqual(['ok', 'ok', 'ok', 'ok', 'The ledgers do not add up to the bank lines.',
      'A bank line is already booked.', 'Choose a ledger other than this bank.']);

    const b1 = (await owner.get(`/businesses/${bid}/ledger/day/2026-12-01`)).json;
    const shape = (v: any) => v.lines.map((l: any) => `${l.ledger} ${l.drPaise ? 'Dr' : 'Cr'} ${l.drPaise || l.crPaise}`).sort();
    expect(b1.counts).toEqual({ payment: 3 });
    expect(b1.vouchers.map(shape)).toEqual(expect.arrayContaining([
      ['REPAIR & MAINTAINANCE Dr 250000', 'Test Icici Hostel Cr 250000'],
      ['GROCERY Dr 40000', 'Test Icici Hostel Cr 100000', 'VEGETABLE Dr 60000'],
      ['Test Icici Hostel Cr 300', 'UPI charges Dr 300'],
    ]));
    const b2 = (await owner.get(`/businesses/${bid}/ledger/day/2026-12-02`)).json;
    expect(b2.counts).toEqual({ contra: 1 });

    // The rule: the next line to the same UPI ID is sure.
    const e = await line({ rupees: 900, at: dec(3, 10), desc: 'UPI/11/xoac/xxnew@oksbi', vpa: 'xxnew@oksbi', remark: 'xoac' });
    r = await list();
    expect(r.items.map((i: any) => [i.rowIds[0], i.s.state, nameOf(r, i.s.ledgerId), i.s.why])).toEqual([[d, 'ask', null, 'no clue'], [e, 'sure', 'REPAIR & MAINTAINANCE', 'your rule']]);
    expect(r.done).toHaveLength(5);

    expect((await owner.post(`/businesses/${bid}/ledger/bank/skip`, { rowId: d, note: '' })).status).toBe(400);
    expect((await owner.post(`/businesses/${bid}/ledger/bank/skip`, { rowId: d, note: 'refund to a guest (test)' })).status).toBe(200);
    expect((await list()).items.map((i: any) => i.rowIds[0])).toEqual([e]);
    // Undo one UPI charge line: the whole day's voucher goes and both lines come back.
    expect((await owner.post(`/businesses/${bid}/ledger/bank/undo`, { rowId: f2 })).status).toBe(200);
    expect((await owner.post(`/businesses/${bid}/ledger/bank/undo`, { rowId: d })).status).toBe(200);
    r = await list();
    expect(r.items.map((i: any) => i.rowIds)).toEqual([[f1, f2], [d], [e]]);
    expect((await owner.get(`/businesses/${bid}/ledger/day/2026-12-01`)).json.counts).toEqual({ payment: 2 });

    // Another business's line cannot be booked from here.
    const other = await businessWithAllRoles('Other Hostel');
    expect((await other.clients.owner.post(`/businesses/${other.bid}/ledger/bank/book`, { items: [{ rowIds: [e], lines: [{ ledgerId: L('GROCERY'), paise: 90000 }] }] })).json.results[0].error)
      .toBe('A bank line is not a payment of this business.');
  });
});
