// Purchases (3 Dec 2026): a supplier bill approved in the POS is booked as a Purchase (Dr bar purchases, Cr the supplier);
// the bank payment of the same amount is suggested to the supplier. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, key: string, owner: Client, bank: string;
const send = (body: Record<string, unknown>) => new Client().call('POST', '/pos/messages',
  { businessId: bid, messages: [{ id: crypto.randomUUID(), kind: 'purchase_bill', body }] }, { Authorization: `Bearer ${key}` });
const bill = (o: Partial<Record<string, unknown>> = {}) => ({ billId: 'pb-1', status: 'approved', vendor: 'TEST WINES 26-27', invoiceNo: '101', billDate: '2026-12-02',
  totalPaise: 4811000, lines: [{ description: 'Test Scotch Qts', amountPaise: 4811000 }], approvedBy: 'Admin', approvedAt: istToMs(2026, 12, 3, 15), ...o });
const day = async (d: string) => (await owner.get(`/businesses/${bid}/ledger/day/${d}`)).json;
const purchases = async (d: string) => (await day(d)).vouchers.filter((v: { type: string }) => v.type === 'purchase');
const lines = (v: { lines: { ledger: string; drPaise: number; crPaise: number }[] }) => v.lines.map((l) => `${l.ledger} ${l.drPaise ? 'Dr' : 'Cr'} ${l.drPaise || l.crPaise}`).sort();

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
  await sql`INSERT OR IGNORE INTO heads (id, business_id, name, type, created_at) VALUES (${crypto.randomUUID()}, ${bid}, 'ALCHOHAL PURCHASE', 'expense', 1)`;
  bank = crypto.randomUUID();
  await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${bank}, ${bid}, 'Test Icici Hostel', 'bank', 0, '2026-04-01', 1)`;
});

describe('purchases from the POS', () => {
  it('books an approved bill against the supplier; a resend replaces it, cancelled takes it out, before the start is not booked', async () => {
    let r = await send(bill());
    expect(r.json.results[0].result).toBe('stored');
    let v = await purchases('2026-12-02');
    expect(v.map(lines)).toEqual([['ALCHOHAL PURCHASE Dr 4811000', 'Test Wines Cr 4811000']]);
    expect(v[0].ref).toBe('101');
    const sup = (await owner.get(`/businesses/${bid}/ledger/ledgers`)).json.ledgers.find((l: { name: string }) => l.name === 'Test Wines');
    expect(sup.grp).toBe('sundry_creditors');

    r = await send(bill({ totalPaise: 4800000 }));                      // the admin corrected it
    v = await purchases('2026-12-02');
    expect(v.map(lines)).toEqual([['ALCHOHAL PURCHASE Dr 4800000', 'Test Wines Cr 4800000']]);

    // Renamed, the supplier keeps its bills; another spelling of the year finds it too.
    expect((await owner.patch(`/businesses/${bid}/ledger/ledgers/${sup.id}`, { name: 'Test Wines (Goa)' })).status).toBe(200);
    await send(bill({ billId: 'pb-2', vendor: 'Test Wines 2026-27', invoiceNo: '102', totalPaise: 100000 }));
    v = await purchases('2026-12-02');
    expect(v.map(lines)).toContainEqual(['ALCHOHAL PURCHASE Dr 100000', 'Test Wines (Goa) Cr 100000']);

    await send(bill({ status: 'cancelled' }));
    v = await purchases('2026-12-02');
    expect(v.map((x: { ref: string }) => x.ref)).toEqual(['102']);
    await send(bill({ billId: 'pb-3', billDate: '2026-11-28', totalPaise: 9473000 }));
    expect(await purchases('2026-11-28')).toEqual([]);

    r = await send(bill({ billId: 'pb-4', status: 'received' }));
    expect(r.json.results[0]).toMatchObject({ result: 'rejected', error: 'status must be approved or cancelled.' });
  });

  it('Bank to book suggests the supplier for a payment of the same amount; once paid it does not', async () => {
    await send(bill());
    const row = 'br-p1';
    const at = istToMs(2026, 12, 2, 17);
    await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, vpa, remark, status, created_at)
      VALUES (${row}, ${bid}, ${bank}, 't1', '2026-12-02', ${at}, '2026-12-02', 'UPI/1/xoalcohol/xxwin@okhdfcb', 'DR', 4811000, 'upi_out', 'xxwin@okhdfcb', 'xoalcohol', 'unmatched', 1)`;
    let b = (await owner.get(`/businesses/${bid}/ledger/bank`)).json;
    const name = (id: string) => b.ledgers.find((l: { id: string }) => l.id === id)?.name;
    expect([b.items[0].s.state, name(b.items[0].s.ledgerId), b.items[0].s.why]).toEqual(['check', 'Test Wines', 'bill 101 same amount']);
    const r = await owner.post(`/businesses/${bid}/ledger/bank/book`, { items: [{ rowIds: [row], lines: [{ ledgerId: b.items[0].s.ledgerId, paise: 4811000 }], remember: true }] });
    expect(r.json.results[0].voucherId).toBeTruthy();
    const sup = (await owner.get(`/businesses/${bid}/ledger/ledgers`)).json.ledgers.find((l: { name: string }) => l.name === 'Test Wines');
    expect(sup.balancePaise).toBe(0);
    // A second payment of the same amount is not that bill any more.
    await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, vpa, remark, status, created_at)
      VALUES ('br-p2', ${bid}, ${bank}, 't2', '2026-12-03', ${at + 86_400_000}, '2026-12-03', 'UPI/2/xoalcohol/xxwin@okhdfcb', 'DR', 4811000, 'upi_out', 'xxwin@okhdfcb', 'xoalcohol', 'unmatched', 1)`;
    b = (await owner.get(`/businesses/${bid}/ledger/bank`)).json;
    expect([b.items[0].s.state, b.items[0].s.why]).toEqual(['sure', 'your rule']);
  });
});
