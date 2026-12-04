// Book bank (4 Dec 2026, mock approved): a shift's UPI statement booked line by line against UPI to clear, booking
// advances found in the bank and matched late, Money in, and Today. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, owner: Client, staff: Client, icici: string, yes: string, msg: string;
let n = 0;
const P = () => `/businesses/${bid}/ledger`;
const dec = (d: number, h = 12, m = 0) => istToMs(2026, 12, d, h, m);
const dayOf = (at: number) => new Date(at + 19_800_000 - 8 * 3_600_000).toISOString().slice(0, 10);

async function bank(o: { acct?: string; dir?: 'DR' | 'CR'; rupees: number; at: number; desc: string; kind?: string; ref?: string | null }) {
  const id = 'br-' + ++n;
  const day = new Date(o.at + 19_800_000).toISOString().slice(0, 10);
  await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, upi_ref, status, created_at)
    VALUES (${id}, ${bid}, ${o.acct ?? icici}, ${'t' + n}, ${day}, ${o.at}, ${day}, ${o.desc}, ${o.dir ?? 'CR'}, ${o.rupees * 100}, ${o.kind ?? 'upi_in'}, ${o.ref ?? null}, 'unmatched', 1)`;
  return id;
}
async function pay(o: { rupees: number; at: number; bill?: string; kind?: string }) {
  const pid = 'pay-' + ++n;
  let billId: string | null = null;
  if (o.bill) {
    billId = 'bill-' + o.bill;
    await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, printed_at, settled_at, shift_day, gross_paise, discount_paise,
      cgst_paise, sgst_paise, round_off_paise, total_paise, place) VALUES (${billId}, ${bid}, ${msg}, ${o.bill}, 'Test Hostel', 0, 1, 1, ${dayOf(o.at)}, ${o.rupees * 100}, 0, 0, 0, 0, ${o.rupees * 100}, 'T 1')`;
  }
  await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, account_id, paid_at, shift_day)
    VALUES (${'pl-' + n}, ${bid}, ${msg}, ${billId}, ${pid}, ${o.kind ?? (o.bill ? 'bill' : 'receipt')}, 'upi', ${o.rupees * 100}, ${o.rupees * 100}, ${icici}, ${o.at}, ${dayOf(o.at)})`;
  return { pid, key: billId ? `bill:${billId}` : `receipt:${pid}` };
}
async function booking(no: string, rupees: number, at: number) {
  await sql`INSERT INTO pos_booking_advances (business_id, advance_id, booking_no, guest_name, amount_paise, taken_by, entered_at, message_id, updated_at)
    VALUES (${bid}, ${'adv-' + no}, ${no}, 'Asha', ${rupees * 100}, 'Varun', ${at}, ${msg}, ${at})`;
  return 'adv-' + no;
}
async function shot(o: { rupees: number; at: number; utr?: string; targets: [string, string][] }) {
  const id = crypto.randomUUID();
  await sql`INSERT INTO proof_uploads (id, business_id, staff_name, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, read_status, amount_paise,
      status, diff_paise, mode, utr, payee) VALUES (${id}, ${bid}, 'Ravi', ${o.at}, 'camera', ${'proof/' + id}, 'image/jpeg', 4, ${dayOf(o.at)}, ${o.rupees * 100}, 'read',
      ${o.rupees * 100}, 'matched', 0, 'upi', ${o.utr ?? null}, 'testhostel@icici')`;
  for (const [kind, key] of o.targets)
    await sql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (${id}, ${bid}, ${kind}, ${key}, ${o.rupees * 100}, 'upi')`;
}
type L = { key: string; paise: number; flag?: string; level?: string; ledgerId: string | null; bookingKey?: string; booked: { voucherId: string; changed: boolean } | null };
const view = async (day: string) => (await owner.get(`${P()}/upi/${day}`)).json as { agrees: boolean; toBook: number; reconciled: boolean; gone: { key: string }[];
  notInBank: { lines: L[] }; diffs: { lines: L[] }; bankOnly: { lines: L[] }; recv: { paise: number; booked: unknown }; clearLedgerId: string; ledgers: { id: string; name: string }[] };
const led = (v: { ledgers: { id: string; name: string }[] }, name: string) => v.ledgers.find((l) => l.name.toLowerCase() === name.toLowerCase())!.id;
const lines = (voucherId: string) => sql`SELECT lower(g.name) AS name, l.dr_paise AS dr, l.cr_paise AS cr FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
  WHERE l.voucher_id = ${voucherId} ORDER BY l.dr_paise DESC, g.name`;

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, entry_staff: staff } = h.clients);
  icici = crypto.randomUUID(); yes = crypto.randomUUID();
  await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${icici}, ${bid}, 'Test ICICI Hostel', 'bank', 0, '2026-04-01', 1),
    (${yes}, ${bid}, 'Yes Bank Hostelco Private Limited', 'bank', 0, '2026-04-01', 1)`;
  await sql`INSERT INTO directors (id, business_id, family, name, created_at) VALUES (${crypto.randomUUID()}, ${bid}, 'Mehra', 'Mohak', 1)`;
  msg = crypto.randomUUID();
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', 1)`;
  await owner.get(`${P()}/ledgers`);
});

describe('reconcile UPI: booking from the statement', () => {
  it('books the bank lines, each line left, a booking advance found in the bank, and undoes', async () => {
    const b1 = await pay({ rupees: 500, at: dec(2, 10), bill: 'T0001' });
    await shot({ rupees: 500, at: dec(2, 10, 1), utr: '111122223333', targets: [['bill', b1.key.slice(5)]] });
    await bank({ rupees: 500, at: dec(2, 10, 2), desc: 'UPI/111122223333/x', ref: '111122223333' });
    await pay({ rupees: 200, at: dec(2, 11), bill: 'T0002' });                                           // not in the bank, no proof
    await bank({ rupees: 300, at: dec(2, 14), desc: 'UPI/222233334444/y', ref: '222233334444' });        // no POS payment, small
    await booking('BK1', 1340, dec(2, 11));
    const adv = await bank({ rupees: 1340, at: dec(2, 11, 30), desc: 'UPI/333344445555/z', ref: '333344445555' });

    expect((await staff.get(`${P()}/upi/2026-12-02`)).status).toBe(403);
    let v = await view('2026-12-02');
    expect(v.agrees).toBe(true);
    expect(v.toBook).toBe(4);
    expect(v.recv.paise).toBe(214000);
    const nib = v.notInBank.lines[0];
    expect([nib.paise, nib.flag, nib.ledgerId]).toEqual([20000, 'no proof, not in the bank', led(v, 'Cash (Counter)')]);
    const [bAdv, bSmall] = v.bankOnly.lines;
    expect([bAdv.paise, bAdv.flag, bAdv.ledgerId, bAdv.bookingKey]).toEqual([134000, 'booking advance BK1?', led(v, 'Advances from guests'), 'advance:adv-BK1']);
    expect([bSmall.paise, bSmall.ledgerId]).toEqual([30000, led(v, 'Cash (Counter)')]);

    const book = (body: object) => owner.post(`${P()}/upi/book`, { day: '2026-12-02', ...body });
    expect((await staff.post(`${P()}/upi/book`, { day: '2026-12-02', key: 'recv', lines: [] })).status).toBe(403);
    const recv = (await book({ key: 'recv', lines: [] })).json.voucherId;
    expect(await lines(recv)).toEqual([{ name: 'test icici hostel', dr: 214000, cr: 0 }, { name: 'upi to clear', dr: 0, cr: 214000 }]);
    expect((await book({ key: 'recv', lines: [] })).status).toBe(400);
    // Paid less from UPI, taken in cash: Dr Cash, Cr UPI to clear.
    expect((await book({ key: nib.key, lines: [{ ledgerId: nib.ledgerId, paise: 10000 }] })).json.error).toBe('The parts do not add up to the line.');
    const c = (await book({ key: nib.key, lines: [{ ledgerId: nib.ledgerId, paise: 20000 }] })).json.voucherId;
    expect(await lines(c)).toEqual([{ name: 'cash (counter)', dr: 20000, cr: 0 }, { name: 'upi to clear', dr: 0, cr: 20000 }]);
    // Money in the bank with no POS payment: Dr UPI to clear, Cr the ledger; a booking's advance is remembered.
    const a = (await book({ key: bAdv.key, lines: [{ ledgerId: bAdv.ledgerId, paise: 134000 }] })).json.voucherId;
    expect(await lines(a)).toEqual([{ name: 'upi to clear', dr: 134000, cr: 0 }, { name: 'advances from guests', dr: 0, cr: 134000 }]);
    expect(await sql`SELECT bank_row_id, advance_id, booking_no FROM bank_advance_links`).toEqual([{ bank_row_id: adv, advance_id: 'adv-BK1', booking_no: 'BK1' }]);
    await book({ key: bSmall.key, lines: [{ ledgerId: bSmall.ledgerId, paise: 30000 }] });
    v = await view('2026-12-02');
    expect([v.toBook, v.reconciled]).toEqual([0, true]);
    expect(v.bankOnly.lines.every((l) => l.booked && !l.booked.changed)).toBe(true);

    // The bank lines are booked by the statement: Money out's undo will not touch them.
    expect((await owner.post(`${P()}/bank/undo`, { rowId: adv })).json.error).toMatch(/UPI statement/);
    expect((await owner.post(`${P()}/upi/undo`, { day: '2026-12-02', key: bAdv.key })).status).toBe(200);
    expect(await sql`SELECT count(*) AS n FROM bank_advance_links`).toEqual([{ n: 0 }]);
    expect((await view('2026-12-02')).toBook).toBe(1);
    await owner.post(`${P()}/upi/undo`, { day: '2026-12-02', key: 'recv' });
    expect(await sql`SELECT count(*) AS n FROM bank_row_books`).toEqual([{ n: 0 }]);
    expect((await owner.post(`${P()}/upi/undo`, { day: '2026-12-02', key: 'recv' })).status).toBe(400);
  });

  it('matches the booking screenshot of the next day late: Dr Advances from guests, Cr UPI to clear', async () => {
    await booking('BK2', 4000, dec(2, 15));
    await bank({ rupees: 4000, at: dec(2, 15, 10), desc: 'UPI/444455556666/v', ref: '444455556666' });
    const v = await view('2026-12-02');
    const l = v.bankOnly.lines[0];
    await owner.post(`${P()}/upi/book`, { day: '2026-12-02', key: 'recv', lines: [] });
    await owner.post(`${P()}/upi/book`, { day: '2026-12-02', key: l.key, lines: [{ ledgerId: l.ledgerId, paise: 400000 }] });
    // Next shift: the receipt and the screenshot with the same UTR.
    const r = await pay({ rupees: 4000, at: dec(3, 10) });
    await sql`UPDATE pos_booking_advances SET receipt_payment_id = ${r.pid} WHERE advance_id = 'adv-BK2'`;
    await shot({ rupees: 4000, at: dec(3, 10, 1), utr: '444455556666', targets: [['advance', 'adv-BK2']] });
    const v3 = await view('2026-12-03');
    const late = v3.notInBank.lines[0];
    expect([late.flag, late.level, late.ledgerId]).toEqual(['matched late ✓', 'sure', led(v3, 'Advances from guests')]);
    const id = (await owner.post(`${P()}/upi/book`, { day: '2026-12-03', key: late.key, lines: [{ ledgerId: late.ledgerId, paise: 400000 }] })).json.voucherId;
    expect(await lines(id)).toEqual([{ name: 'advances from guests', dr: 400000, cr: 0 }, { name: 'upi to clear', dr: 0, cr: 400000 }]);
    expect((await view('2026-12-03')).reconciled).toBe(true);
    // The 2 Dec line stays booked; the booking is no longer offered.
    const v2 = await view('2026-12-02');
    expect([v2.bankOnly.lines[0].booked?.changed, v2.bankOnly.lines[0].flag, v2.reconciled]).toEqual([false, 'which bill?', true]);
  });

  it('shows a booked line the statement no longer has, to undo', async () => {
    await bank({ rupees: 300, at: dec(2, 14), desc: 'UPI/222233334444/y', ref: '222233334444' });
    const l = (await view('2026-12-02')).bankOnly.lines[0];
    await owner.post(`${P()}/upi/book`, { day: '2026-12-02', key: l.key, lines: [{ ledgerId: l.ledgerId, paise: 30000 }] });
    const b = await pay({ rupees: 300, at: dec(2, 13, 58), bill: 'T0009' });
    await shot({ rupees: 300, at: dec(2, 13, 59), utr: '222233334444', targets: [['bill', b.key.slice(5)]] });
    const v = await view('2026-12-02');
    expect(v.gone.map((g) => g.key)).toEqual([l.key]);
    expect(v.reconciled).toBe(false);
  });
});

describe('book bank: money in', () => {
  it('suggests card, QR settlement, own transfer, a party and a director; books, remembers, skips and undoes', async () => {
    await bank({ rupees: 900, at: dec(2, 10), desc: 'UPI/555566667777/guest', ref: '555566667777' });      // guest UPI: not here
    const card = await bank({ rupees: 5000, at: dec(2, 11), desc: 'CARD SETTLEMENT 02-12', kind: 'card_settlement' });
    const qr = await bank({ acct: yes, rupees: 2200, at: dec(3, 12), desc: 'UPI Collection Settlement 02-12-2026', kind: 'other' });
    const out = await bank({ dir: 'DR', rupees: 10000, at: dec(2, 12), desc: 'IMPS/633611552650/TO YES', kind: 'other' });
    const inn = await bank({ acct: yes, rupees: 10000, at: dec(2, 12, 1), desc: 'IMPS/633611552650/FROM ICICI', kind: 'other' });
    const mmt = await bank({ rupees: 8000, at: dec(2, 15), desc: 'NEFT/N336/MAKEMYTRIP INDIA PVT LTD/HDFC0000001', kind: 'other' });
    const mohak = await bank({ rupees: 25000, at: dec(2, 16), desc: 'NEFT/N337/MOHAK MEHRA/HDFC0000001', kind: 'other' });
    const odd = await bank({ rupees: 77, at: dec(2, 17), desc: 'INT PD 02-12', kind: 'other' });
    // Guest UPI after midnight of 1 Dec, before the 8 am close: the old shift's, one line.
    const o1 = await bank({ rupees: 120, at: dec(1, 2), desc: 'UPI/777788889999/a', ref: '777788889999' });
    const o2 = await bank({ rupees: 80, at: dec(1, 5, 2), desc: 'UPI/777788880000/b', ref: '777788880000' });

    expect((await staff.get(`${P()}/bank-in`)).status).toBe(403);
    let r = (await owner.get(`${P()}/bank-in`)).json;
    const name = (id: string | null) => r.ledgers.find((l: { id: string; name: string }) => l.id === id)?.name.toLowerCase() ?? null;
    const by = (id: string) => r.items.find((i: { rowIds: string[] }) => i.rowIds[0] === id);
    expect(r.items.length).toBe(7);
    const old = r.items.find((i: { rowIds: string[] }) => i.rowIds.includes(o1));
    expect([old.rowIds, old.paise, old.s.state, name(old.s.ledgerId), old.description]).toEqual([[o1, o2], 20000, 'sure', 'upi to clear', '2 payments, 02:00 to 05:02']);
    const ov = (await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: old.rowIds, lines: [{ ledgerId: old.s.ledgerId, paise: 20000 }] }] })).json.results[0].voucherId;
    expect(await lines(ov)).toEqual([{ name: 'test icici hostel', dr: 20000, cr: 0 }, { name: 'upi to clear', dr: 0, cr: 20000 }]);
    expect((await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: [await bank({ rupees: 50, at: dec(2, 9) , desc: 'UPI/1/c', ref: '101010101010' })], lines: [{ ledgerId: old.s.ledgerId, paise: 5000 }] }] }))
      .json.results[0].error).toBe('Guest UPI is booked from the shift statement.');
    expect([by(card).s.state, name(by(card).s.ledgerId)]).toEqual(['sure', 'card to clear']);
    expect([by(qr).s.state, name(by(qr).s.ledgerId)]).toEqual(['sure', 'upi to clear']);
    expect([by(inn).s.state, name(by(inn).s.ledgerId), by(inn).s.pairRowId]).toEqual(['transfer', 'test icici hostel', out]);
    expect([by(mmt).s.state, name(by(mmt).s.ledgerId)]).toEqual(['check', 'make my trip']);   // no POS payout yet: the OTA debtor, to check
    expect([by(mohak).s.state, name(by(mohak).s.ledgerId)]).toEqual(['check', 'mehra family (capital)']);
    expect(by(odd).s.state).toBe('ask');

    // The transfer: one Contra, both lines booked; Money out no longer lists the line out.
    const t = (await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: [inn], lines: [{ ledgerId: by(inn).s.ledgerId, paise: 1000000 }], pairRowId: out }] })).json.results[0];
    expect(await lines(t.voucherId)).toEqual([{ name: 'yes bank hostelco private limited', dr: 1000000, cr: 0 }, { name: 'test icici hostel', dr: 0, cr: 1000000 }]);
    expect((await owner.get(`${P()}/bank`)).json.items.some((i: { rowIds: string[] }) => i.rowIds.includes(out))).toBe(false);
    // A party: a new ledger, remembered; the next payment from it is Sure.
    const mmtLedger = (await owner.post(`${P()}/ledgers`, { name: 'makemytrip', group: 'sundry_debtors' })).json.id;
    const m = (await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: [mmt], lines: [{ ledgerId: mmtLedger, paise: 800000 }], remember: true }] })).json.results[0];
    expect(await lines(m.voucherId)).toEqual([{ name: 'test icici hostel', dr: 800000, cr: 0 }, { name: 'makemytrip', dr: 0, cr: 800000 }]);
    const mmt2 = await bank({ rupees: 6000, at: dec(3, 15), desc: 'NEFT/N400/MAKEMYTRIP INDIA PVT LTD/HDFC0000001', kind: 'other' });
    r = (await owner.get(`${P()}/bank-in`)).json;
    expect([by(mmt2).s.state, by(mmt2).s.ledgerId, by(mmt2).s.why]).toEqual(['sure', mmtLedger, 'your rule']);
    expect((await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: [card], lines: [{ ledgerId: by(card).s.ledgerId, paise: 1 }] }] })).json.results[0].error)
      .toBe('The ledgers do not add up to the bank line.');
    // Skip with a note, then undo both through the bank undo.
    expect((await owner.post(`${P()}/bank-in/skip`, { rowId: odd, note: 'bank interest, booked monthly' })).status).toBe(200);
    expect((await owner.get(`${P()}/bank-in`)).json.done.map((d: { rowId: string }) => d.rowId).sort()).toEqual([inn, mmt, odd, o1, o2].sort());
    await owner.post(`${P()}/bank/undo`, { rowId: odd });
    await owner.post(`${P()}/bank/undo`, { rowId: inn });
    expect(await sql`SELECT count(*) AS n FROM bank_row_books`).toEqual([{ n: 3 }]);
  });
});

describe('today', () => {
  it('opens on the oldest day not closed, with what each step has', async () => {
    await pay({ rupees: 200, at: dec(2, 11), bill: 'T0002' });
    await bank({ rupees: 8000, at: dec(2, 15), desc: 'NEFT/N336/MAKEMYTRIP INDIA PVT LTD/HDFC0000001', kind: 'other' });
    const t = (await owner.get(`${P()}/today`)).json;
    expect(t.days[0]).toMatchObject({ day: '2026-12-01', closed: true });
    expect(t.open).toMatchObject({ day: '2026-12-02', proofs: 0, moneyIn: 1, upi: 1, agrees: true, closed: false, box: { pos: 20000, diffs: 0, bank: 0, qr: 0, notYet: 20000 } });
    expect((await staff.get(`${P()}/today`)).status).toBe(403);
  });
});
