// Full accounts (3 Dec 2026): POS bills and receipts posted as vouchers from 1 Dec 2026, the Day book, Ledgers, the opening
// as at 30 Nov and Sales sections. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

const DAY = '2026-12-05';
const at = (h: number, m = 0) => istToMs(2026, 12, 5, h, m);
let bid: string, key: string, owner: Client, accountant: Client, staff: Client;
const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });

type Item = { name: string; category?: string; amountPaise: number };
const bill = (no: string, o: { items: Item[]; discount?: number; sc?: number | null; cgst?: number; sgst?: number; round?: number;
  pays: { mode: string; paise: number; debtor?: string }[]; settledAt?: number; resend?: boolean; total?: number }) => {
  const gross = o.items.reduce((s, i) => s + i.amountPaise, 0);
  const sc = o.sc ?? 0;
  const total = o.total ?? gross - (o.discount ?? 0) + sc + (o.cgst ?? 0) + (o.sgst ?? 0) + (o.round ?? 0);
  const t = o.settledAt ?? at(13);
  return { id: crypto.randomUUID(), kind: 'bill_settled', body: { billId: 'b-' + no, settledAt: t, ...(o.resend ? { resend: true } : {}),
    bill: { id: 'b-' + no, billNo: no, entityName: 'Test Hostel', gstRegistered: true, place: 'T1', guestName: 'Test Guest', printedAt: t - 60_000,
      grossPaise: gross, discountPaise: o.discount ?? 0, cgstPaise: o.cgst ?? 0, sgstPaise: o.sgst ?? 0, roundOffPaise: o.round ?? 0, totalPaise: total,
      ...(o.sc == null ? {} : { serviceChargePaise: sc }),
      items: o.items.map((i) => ({ name: i.name, qty: 1, ratePaise: i.amountPaise, amountPaise: i.amountPaise, ...(i.category ? { category: i.category } : {}) })) },
    payments: o.pays.map((p, k) => ({ paymentId: `p-${no}-${k}`, mode: p.mode, amountPaise: p.paise, ...(p.debtor ? { debtorName: p.debtor } : {}) })) } };
};
const book = async (day = DAY, c = owner) => (await c.get(`/businesses/${bid}/ledger/day/${day}`)).json;
/** A voucher's lines as "Ledger Dr/Cr amount". */
const shape = (v: { lines: { ledger: string; drPaise: number; crPaise: number }[] }) =>
  v.lines.map((l) => `${l.ledger} ${l.drPaise ? 'Dr' : 'Cr'} ${l.drPaise || l.crPaise}`).sort();

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, accountant, entry_staff: staff } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

describe('POS bills in the books', () => {
  it('posts a bill as a Sales voucher: paid by, discount, sales by section, service charge, GST and round off', async () => {
    const r = await pos([bill('C1', { items: [{ name: 'Paneer (test)', category: 'Main Course', amountPaise: 100000 }, { name: 'Beer (test)', category: 'Bar Menu', amountPaise: 50000 }],
      discount: 10000, sc: 7000, cgst: 3675, sgst: 3675, round: 50, pays: [{ mode: 'cash', paise: 54400 }, { mode: 'upi', paise: 100000 }] })]);
    expect(r.json.results[0]).toMatchObject({ result: 'stored' });
    const b = await book();
    expect(b.vouchers).toHaveLength(1);
    expect(b.vouchers[0]).toMatchObject({ type: 'sales', ref: 'C1', narration: 'T1 · Test Guest' });
    expect(shape(b.vouchers[0])).toEqual(['Cash (Counter) Dr 54400', 'Discount Allowed Dr 10000', 'Output CGST Cr 3675', 'Output SGST Cr 3675', 'Round Off Cr 50',
      'Sales: Bar Cr 50000', 'Sales: Food Cr 100000', 'Service Charge Cr 7000', 'UPI to Clear Dr 100000'].sort());
    const dr = b.totals.sales.reduce((s: number, l: { drPaise: number }) => s + l.drPaise, 0);
    const cr = b.totals.sales.reduce((s: number, l: { crPaise: number }) => s + l.crPaise, 0);
    expect(dr).toBe(cr);
    expect(b).toMatchObject({ unmappedPaise: 0, suspenseLines: 0, counts: { sales: 1 } });
  });

  it('credit, room and complimentary bills go to their ledgers with the party; a bill with no section to Sales: unmapped', async () => {
    await pos([
      bill('C2', { items: [{ name: 'Thali (test)', amountPaise: 30000 }], pays: [{ mode: 'credit', paise: 30000, debtor: 'Test Travels' }] }),
      bill('C3', { items: [{ name: 'Tea (test)', category: 'Beverages', amountPaise: 5000 }], pays: [{ mode: 'room', paise: 5000, debtor: 'Room 4' }] }),
      bill('C4', { items: [{ name: 'Soup (test)', category: 'Soups', amountPaise: 8000 }], pays: [{ mode: 'comp', paise: 8000 }] }),
    ]);
    const b = await book();
    const by = Object.fromEntries(b.vouchers.map((v: { ref: string }) => [v.ref, v]));
    expect(shape(by.C2)).toEqual(['Guest Credit Accounts Dr 30000', 'Sales: Unmapped Cr 30000']);
    expect(by.C2.lines.find((l: { drPaise: number }) => l.drPaise).party).toBe('Test Travels');
    expect(shape(by.C3)).toEqual(['Room Accounts Dr 5000', 'Sales: Beverages Cr 5000']);
    expect(shape(by.C4)).toEqual(['Complimentary Dr 8000', 'Sales: Food Cr 8000']);
    expect(b.unmappedPaise).toBe(30000);
  });

  it('a bill that does not add up puts the difference in Suspense; no service charge sent is worked out', async () => {
    // No serviceChargePaise: what is left of the total is service charge.
    await pos([bill('C5', { items: [{ name: 'Rice (test)', category: 'Mains', amountPaise: 20000 }], sc: null, total: 21000, pays: [{ mode: 'cash', paise: 21000 }] })]);
    // Items short of the gross: the rest to Sales: unmapped. Service charge sent wrong: Suspense.
    const odd = bill('C6', { items: [{ name: 'Dal (test)', category: 'Mains', amountPaise: 10000 }], sc: 500, pays: [{ mode: 'cash', paise: 10500 }] });
    (odd.body.bill as Record<string, unknown>).serviceChargePaise = 900;
    await pos([odd]);
    const b = await book();
    const by = Object.fromEntries(b.vouchers.map((v: { ref: string }) => [v.ref, v]));
    expect(shape(by.C5)).toEqual(['Cash (Counter) Dr 21000', 'Sales: Food Cr 20000', 'Service Charge Cr 1000']);
    expect(shape(by.C6)).toEqual(['Cash (Counter) Dr 10500', 'Sales: Food Cr 10000', 'Service Charge Cr 900', 'Suspense Dr 400']);
    expect(by.C6.lines.find((l: { ledger: string }) => l.ledger === 'Suspense').note).toBe('Bill C6 does not add up');
    expect(b.suspenseLines).toBe(1);
  });

  it('a bill before 1 Dec 2026 is not posted; a voided bill loses its voucher', async () => {
    await pos([bill('C7', { items: [{ name: 'Old (test)', category: 'Mains', amountPaise: 1000 }], pays: [{ mode: 'cash', paise: 1000 }], settledAt: istToMs(2026, 11, 30, 13) })]);
    const old = await owner.get(`/businesses/${bid}/ledger/day/2026-11-30`);
    expect(old.status, JSON.stringify(old.json)).toBe(200);
    expect(old.json.vouchers).toEqual([]);
    await pos([bill('C8', { items: [{ name: 'Void (test)', category: 'Mains', amountPaise: 1000 }], pays: [{ mode: 'cash', paise: 1000 }] })]);
    expect((await book()).vouchers).toHaveLength(1);
    const v = await pos([{ id: crypto.randomUUID(), kind: 'bill_void', body: { billNo: 'C8', totalPaise: 1000, reason: 'test', voidedAt: at(14) } }]);
    expect(v.json.results[0]).toMatchObject({ result: 'stored' });
    expect((await book()).vouchers).toEqual([]);
  });

  it('a resent bill brings in its sections; a resent bill with another total is refused', async () => {
    await pos([bill('C9', { items: [{ name: 'Wine (test)', amountPaise: 40000 }], pays: [{ mode: 'card', paise: 40000 }] })]);
    expect(shape((await book()).vouchers[0])).toEqual(['Card to Clear Dr 40000', 'Sales: Unmapped Cr 40000']);
    const again = await pos([bill('C9', { items: [{ name: 'Wine (test)', category: 'Bar', amountPaise: 40000 }], pays: [{ mode: 'card', paise: 40000 }], resend: true })]);
    expect(again.json.results[0]).toMatchObject({ result: 'stored' });
    expect(shape((await book()).vouchers[0])).toEqual(['Card to Clear Dr 40000', 'Sales: Bar Cr 40000']);
    const wrong = await pos([bill('C9', { items: [{ name: 'Wine (test)', category: 'Bar', amountPaise: 41000 }], pays: [{ mode: 'card', paise: 41000 }], resend: true })]);
    expect(wrong.json.results[0]).toMatchObject({ result: 'rejected', error: 'A resent bill has a different total from the one Bookr has.' });
    // Without resend the same bill is still "already have".
    const dup = await pos([bill('C9', { items: [{ name: 'Wine (test)', amountPaise: 40000 }], pays: [{ mode: 'card', paise: 40000 }] })]);
    expect(dup.json.results[0].result).toBe('rejected');
    expect((await book()).vouchers).toHaveLength(1);
  });

  it('receipts and advances are Receipt vouchers; a cancelled receipt loses its voucher', async () => {
    const rc = (paymentId: string, o: { kind?: string; mode: string; paise: number; name: string; accKind?: string; no: string }) => ({ id: crypto.randomUUID(), kind: 'receipt',
      body: { kind: o.kind ?? 'receipt', receiptNo: o.no, at: at(15), account: { name: o.name, ...(o.accKind ? { kind: o.accKind } : {}) },
        payments: [{ paymentId, mode: o.mode, amountPaise: o.paise }] } });
    await pos([rc('r1', { mode: 'upi', paise: 5000, name: 'Room 4', accKind: 'room', no: 'RCPT 1' }), rc('r2', { mode: 'cash', paise: 30000, name: 'Test Travels', no: 'RCPT 2' }),
      rc('r3', { kind: 'advance', mode: 'card', paise: 20000, name: 'Test Guest', no: 'RCPT 3' })]);
    let b = await book();
    const by = Object.fromEntries(b.vouchers.map((v: { ref: string }) => [v.ref, v]));
    expect(shape(by['RCPT 1'])).toEqual(['Room Accounts Cr 5000', 'UPI to Clear Dr 5000']);
    expect(shape(by['RCPT 2'])).toEqual(['Cash (Counter) Dr 30000', 'Guest Credit Accounts Cr 30000']);
    expect(shape(by['RCPT 3'])).toEqual(['Advances from Guests Cr 20000', 'Card to Clear Dr 20000']);
    expect(b.counts).toEqual({ receipt: 3 });
    await pos([{ id: crypto.randomUUID(), kind: 'receipt', body: { kind: 'cancel', at: at(16), paymentIds: ['r2'] } }]);
    b = await book();
    expect(b.vouchers.map((v: { ref: string }) => v.ref).sort()).toEqual(['RCPT 1', 'RCPT 3']);
  });
});

describe('catching up', () => {
  it('posts bills filed with no voucher when the Day book opens, 50 at a time, and drops a voided one', async () => {
    for (let i = 1; i <= 55; i++) {
      const m = crypto.randomUUID();
      const body = JSON.stringify({ bill: { items: [{ name: 'Tea (test)', category: 'Tea', amountPaise: 1000 }] } });
      await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${m}, ${bid}, 'bill_settled', ${body}, 'stored', 1)`;
      await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, printed_at, settled_at, shift_day, gross_paise, discount_paise,
          cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${'x' + i}, ${bid}, ${m}, ${'X' + i}, 'Test Hostel', 0, ${at(12)}, ${at(12)}, ${DAY}, 1000, 0, 0, 0, 0, 1000)`;
      await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
        VALUES (${'xl' + i}, ${bid}, ${m}, ${'x' + i}, ${'xp' + i}, 'bill', 'cash', 1000, 1000, ${at(12)}, ${DAY})`;
    }
    let b = await book();
    expect(b).toMatchObject({ left: 5 });
    expect(b.vouchers).toHaveLength(50);
    b = await book();
    expect(b).toMatchObject({ left: 0 });
    expect(b.vouchers).toHaveLength(55);
    expect(shape(b.vouchers[0])).toEqual(['Cash (Counter) Dr 1000', 'Sales: Beverages Cr 1000']);
    const m = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${m}, ${bid}, 'bill_void', '{}', 'stored', 1)`;
    await sql`INSERT INTO pos_voids (bill_no, business_id, message_id, total_paise, reason, voided_at, shift_day) VALUES ('X7', ${bid}, ${m}, 1000, 'test', ${at(13)}, ${DAY})`;
    expect((await book()).vouchers).toHaveLength(54);
  });
});

describe('Ledgers, Sales sections and the opening', () => {
  it('maps a section to another sales ledger and re-posts its bills; ledgers show balances and entries', async () => {
    await pos([bill('D1', { items: [{ name: 'Mojito (test)', category: 'Mocktails', amountPaise: 25000 }], pays: [{ mode: 'cash', paise: 25000 }] })]);
    let s = (await owner.get(`/businesses/${bid}/ledger/sections`)).json;
    const bev = s.salesLedgers.find((l: { name: string }) => l.name === 'Sales: Beverages');
    expect(s.sections).toEqual([{ section: 'Mocktails', items: 1, paise: 25000, mapped: false, ledgerId: bev.id }]);
    const bar = s.salesLedgers.find((l: { name: string }) => l.name === 'Sales: Bar');
    expect((await staff.put(`/businesses/${bid}/ledger/sections`, { section: 'Mocktails', ledgerId: bar.id })).status).toBe(403);
    expect((await accountant.put(`/businesses/${bid}/ledger/sections`, { section: 'Mocktails', ledgerId: bar.id })).json).toEqual({ reposted: 1 });
    expect(shape((await book()).vouchers[0])).toEqual(['Cash (Counter) Dr 25000', 'Sales: Bar Cr 25000']);
    s = (await owner.get(`/businesses/${bid}/ledger/sections`)).json;
    expect(s.sections[0]).toMatchObject({ mapped: true, ledgerId: bar.id });

    const l = (await owner.get(`/businesses/${bid}/ledger/ledgers?upTo=${DAY}`)).json;
    const cash = l.ledgers.find((x: { name: string }) => x.name === 'Cash (Counter)');
    expect(cash).toMatchObject({ balancePaise: 25000, entries: 1, group: 'Cash', system: true });
    expect(l.ledgers.reduce((t: number, x: { balancePaise: number }) => t + x.balancePaise, 0)).toBe(0);
    const e = (await owner.get(`/businesses/${bid}/ledger/ledgers/${cash.id}?from=${DAY}&to=${DAY}`)).json;
    expect(e).toMatchObject({ broughtForwardPaise: 0, entries: [{ day: DAY, type: 'sales', ref: 'D1', drPaise: 25000, balancePaise: 25000 }] });
    expect((await owner.post(`/businesses/${bid}/ledger/ledgers`, { name: 'Sales: Cakes (test)', group: 'sales' })).status).toBe(201);
    expect((await owner.post(`/businesses/${bid}/ledger/ledgers`, { name: 'sales: cakes (test)', group: 'sales' })).status).toBe(409);
    expect((await staff.get(`/businesses/${bid}/ledger/ledgers`)).status).toBe(403);
  });

  it('suggests the opening from the POS and the bank, and saves it with the difference to Opening difference', async () => {
    const acct = crypto.randomUUID();
    await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${acct}, ${bid}, 'Test Bank (Test)', 'bank', 0, '2026-04-01', 1)`;
    await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, balance_paise, kind, created_at)
      VALUES ('br1', ${bid}, ${acct}, 't1', '2026-11-30', ${istToMs(2026, 11, 30, 18)}, '2026-11-30', 'UPI/1/A', 'CR', 1000, 7500000, 'upi_in', 1),
             ('br2', ${bid}, ${acct}, 't2', '2026-12-01', ${istToMs(2026, 12, 1, 10)}, '2026-12-01', 'UPI/2/B', 'CR', 1000, 7501000, 'upi_in', 1)`;
    // Before the start: a credit bill ₹500 with ₹200 received, a card swipe ₹300 not paid out, an advance ₹1,000.
    const before = istToMs(2026, 11, 29, 13);
    await pos([bill('E1', { items: [{ name: 'Lunch (test)', amountPaise: 50000 }], pays: [{ mode: 'credit', paise: 50000, debtor: 'Test Travels' }], settledAt: before }),
      bill('E2', { items: [{ name: 'Dinner (test)', amountPaise: 30000 }], pays: [{ mode: 'card', paise: 30000 }], settledAt: before }),
      { id: crypto.randomUUID(), kind: 'receipt', body: { kind: 'receipt', receiptNo: 'R1', at: before, account: { name: 'Test Travels' }, payments: [{ paymentId: 'q1', mode: 'cash', amountPaise: 20000 }] } },
      { id: crypto.randomUUID(), kind: 'receipt', body: { kind: 'advance', receiptNo: 'R2', at: before, account: { name: 'Test Guest' }, payments: [{ paymentId: 'q2', mode: 'upi', amountPaise: 100000 }] } }]);
    // The first day: ₹150 cash taken in, ₹1,150 expected at the close: it started with ₹1,000.
    await pos([bill('E3', { items: [{ name: 'Tea (test)', amountPaise: 15000 }], pays: [{ mode: 'cash', paise: 15000 }], settledAt: istToMs(2026, 12, 1, 12) })]);
    const m = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${m}, ${bid}, 'shift_closed', '{}', 'stored', 1)`;
    await sql`INSERT INTO pos_shift_closes (business_id, shift_day, message_id, expected_paise, closed_at, drawer_counted, auto) VALUES (${bid}, '2026-12-01', ${m}, 115000, 1, 0, 1)`;

    const o = (await owner.get(`/businesses/${bid}/ledger/opening`)).json;
    expect(o).toMatchObject({ asAt: '2026-11-30', start: '2026-12-01', saved: null });
    const name = (id: string) => o.ledgers.find((l: { id: string }) => l.id === id).name;
    expect(o.suggested.map((x: { ledgerId: string; drPaise: number; crPaise: number }) => [name(x.ledgerId), x.drPaise, x.crPaise]).sort()).toEqual([
      ['Advances from Guests', 0, 100000], ['Card to Clear', 30000, 0], ['Cash (Counter)', 100000, 0], ['Guest Credit Accounts', 30000, 0], ['Test Bank (Test)', 7500000, 0]]);

    expect((await staff.put(`/businesses/${bid}/ledger/opening`, { lines: [] })).status).toBe(403);
    const other = await businessWithAllRoles('Other Hostel');
    await other.clients.owner.get(`/businesses/${other.bid}/ledger/ledgers`);
    const foreign = (await sql`SELECT id FROM ledgers WHERE business_id = ${other.bid} LIMIT 1`)[0].id;
    expect((await owner.put(`/businesses/${bid}/ledger/opening`, { lines: [{ ledgerId: foreign, drPaise: 1, crPaise: 0 }] })).status).toBe(400);
    const saved = (await owner.put(`/businesses/${bid}/ledger/opening`, { lines: o.suggested.map(({ ledgerId, drPaise, crPaise }: Record<string, unknown>) => ({ ledgerId, drPaise, crPaise })) })).json;
    const diff = saved.lines.find((l: { ledgerId: string }) => l.ledgerId === o.openingDiffId);
    expect(diff).toMatchObject({ drPaise: 0, crPaise: 7560000 });
    const ob = await book('2026-11-30');
    expect(ob.counts).toEqual({ opening: 1 });
    // Balances on 1 Dec: the opening and the first day, still adding up to nothing.
    const l = (await owner.get(`/businesses/${bid}/ledger/ledgers?upTo=2026-12-01`)).json;
    expect(l.ledgers.reduce((t: number, x: { balancePaise: number }) => t + x.balancePaise, 0)).toBe(0);
    expect(l.ledgers.find((x: { name: string }) => x.name === 'Cash (Counter)').balancePaise).toBe(115000);
  });
});
