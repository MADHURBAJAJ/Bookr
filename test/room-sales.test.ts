// Room sales (4 Dec 2026, mock approved): the POS's room invoices, credit notes, check-outs with no invoice and OTA
// payouts, booked into the new books. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, key: string, owner: Client, staff: Client, icici: string, msg: string;
let n = 0;
const P = () => `/businesses/${bid}/ledger`;
const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });
const send = async (kind: string, body: unknown) => (await pos([{ id: crypto.randomUUID(), kind, body }])).json.results[0];
const entry = async (sourceId: string) => sql`SELECT lower(g.name) AS name, l.dr_paise AS dr, l.cr_paise AS cr, l.party FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
  JOIN vouchers v ON v.id = l.voucher_id WHERE v.business_id = ${bid} AND v.source_kind = 'pos_bill' AND v.source_id = ${sourceId} ORDER BY l.dr_paise DESC, l.cr_paise DESC, g.name`;
const plain = (rows: { name: string; dr: number; cr: number; party?: string | null }[]) => rows.map((r) => [r.name, r.dr, r.cr]);

/** A POS advance Bookr already has (booked Cr Advances from guests). */
async function advance(rupees: number, day: string) {
  const pid = 'pay-' + ++n;
  await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, account_id, paid_at, shift_day)
    VALUES (${'pl-' + n}, ${bid}, ${msg}, NULL, ${pid}, 'advance', 'upi', ${rupees * 100}, ${rupees * 100}, ${icici}, 1, ${day})`;
  return pid;
}
const invoice = (o: { id: string; no: string; day: string; total: number; lines: unknown[]; room?: string }) => ({
  v: 2, ref: `inv:${o.id}`, invoiceId: o.id, invoiceNo: o.no, shiftDay: o.day, stayId: 'stay-' + o.id, room: o.room ?? 'VII', guestName: 'Asha Test', checkIn: '2026-12-01',
  checkOut: o.day, nights: 1, gstRateBp: 500, taxablePaise: Math.round(o.total * 100 / 1.05), cgstPaise: Math.round(o.total * 100 * 0.025 / 1.05),
  sgstPaise: o.total * 100 - Math.round(o.total * 100 / 1.05) - Math.round(o.total * 100 * 0.025 / 1.05), totalPaise: o.total * 100,
  lines: [{ name: 'Room VII · 1 night', amountPaise: o.total * 100 }], account: { lines: o.lines, balancePaise: 0 },
});

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, entry_staff: staff } = h.clients);
  icici = crypto.randomUUID();
  await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${icici}, ${bid}, 'Test ICICI Hostel', 'bank', 0, '2026-04-01', 1)`;
  msg = crypto.randomUUID();
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', 1)`;
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
  await owner.get(`${P()}/ledgers`);
});

describe('room invoices', () => {
  it('books the sale and how the room bill was paid; food and desk money only checked; nothing before 1 Dec', async () => {
    const adv = await advance(1000, '2026-11-30');
    const body = invoice({ id: 'i1', no: 'CR9-0001', day: '2026-12-02', total: 4000, lines: [
      { kind: 'rent', amountPaise: 400000, bookingNo: 'B1' },
      { kind: 'bill', amountPaise: 30000, billId: 'b1', billNo: 'F1' },
      { kind: 'paid_to_ota', amountPaise: -150000, ota: 'MAKE MY TRIP', bookingNo: 'NH1' },
      { kind: 'booking_team_before', amountPaise: -50000, bookingNo: 'B1' },
      { kind: 'advance', amountPaise: -100000, paymentId: adv, receiptNo: 'R1', mode: 'upi' },
      { kind: 'receipt', amountPaise: -130000, paymentId: 'pay-x', receiptNo: 'R2', mode: 'cash' },
      { kind: 'receipt', amountPaise: -5000, paymentId: 'pay-c', cancelled: true },
    ] });
    expect((await send('room_invoice', body)).result).toBe('stored');
    expect(plain(await entry('room:i1'))).toEqual([
      ['room accounts', 400000, 0], ['make my trip', 150000, 0], ['advances from guests', 100000, 0], ['advances from guests', 50000, 0],
      ['sales: rooms', 0, 380952], ['room accounts', 0, 300000], ['output cgst', 0, 9524], ['output sgst', 0, 9524],
    ]);
    // The same message again is a duplicate; a v: 2 resend under a new id replaces the row and the voucher.
    const r2 = await pos([{ id: crypto.randomUUID(), kind: 'room_invoice', body: { ...body, room: 'VII B' } }]);
    expect(r2.json.results[0].result).toBe('stored');
    expect((await sql`SELECT count(*) AS n FROM pos_room_invoices WHERE business_id = ${bid}`)[0].n).toBe(1);
    expect((await sql`SELECT narration FROM vouchers WHERE business_id = ${bid} AND source_id = 'room:i1'`)[0].narration).toBe('Room VII B · Asha Test');
    // Before the books start: kept, not booked.
    await send('room_invoice', invoice({ id: 'i0', no: 'CR9-0000', day: '2026-11-30', total: 1000, lines: [{ kind: 'rent', amountPaise: 100000 }, { kind: 'receipt', amountPaise: -100000 }] }));
    expect(await entry('room:i0')).toHaveLength(0);
    // A refused message is kept with why.
    expect((await send('room_invoice', { invoiceId: 'bad' })).result).toBe('rejected');
    expect((await sql`SELECT outcome, note FROM pos_room_messages WHERE business_id = ${bid} AND outcome = 'rejected'`)[0].note).toMatch(/missing/);

    expect((await staff.get(`${P()}/rooms/2026-12-02`)).status).toBe(403);
    const v = (await owner.get(`${P()}/rooms/2026-12-02`)).json;
    expect(v.figures).toMatchObject({ count: 1, totalPaise: 400000, otaPaise: 150000, advancesPaise: 150000, deskPaise: 130000 });
    expect(v.invoices[0]).toMatchObject({ invoiceNo: 'CR9-0001', team: true, other: false });
    expect(v.invoices[0].entry.length).toBe(8);
    expect(v.asks).toBe(0);
  });

  it('v 3: the booking names its OTA and the OTA booking id, which becomes the party on the OTA debtor', async () => {
    const body = { ...invoice({ id: 'i3v', no: 'CR9-0031', day: '2026-12-03', total: 2000, lines: [
      { kind: 'rent', amountPaise: 200000, bookingNo: 'DJ-5' },
      { kind: 'paid_to_ota', amountPaise: -120000, bookingNo: 'DJ-5' },
      { kind: 'paid_to_ota', amountPaise: -80000, ota: 'Cleartrip', bookingNo: 'DJ-6' },
    ] }), v: 3, bookings: [{ bookingNo: 'DJ-5', ota: 'Goibibo', otaBookingId: 'GH77' }, { bookingNo: 'DJ-6', ota: 'Cleartrip', otaBookingId: null }] };
    expect((await send('room_invoice', body)).result).toBe('stored');
    const ls = (await entry('room:i3v')).filter((r) => r.dr && r.name !== 'room accounts').map((r) => [r.name, r.dr, r.party]);
    expect(ls).toEqual([['goibibo', 120000, 'GH77'], ['cleartrip', 80000, 'DJ-6']]);
  });

  it('lists rent changed by hand, a line Bookr does not know, and a moved bill; Seen clears them', async () => {
    await send('room_invoice', invoice({ id: 'i2', no: 'CR9-0002', day: '2026-12-02', total: 2000, lines: [
      { kind: 'rent', amountPaise: 300000, bookingNo: 'B2' },
      { kind: 'rent', amountPaise: -100000, byHand: true, note: 'Mistake by desk', enteredBy: 'Ravi', at: istToMs(2026, 12, 2, 13, 17) },
      { kind: 'moved', amountPaise: -150000, account: { id: 'ca1', name: 'Sample Travels', kind: 'credit' } },
      { kind: 'other', posKind: 'mystery', amountPaise: -50000 },
    ] }));
    expect(plain(await entry('room:i2'))).toEqual([
      ['room accounts', 200000, 0], ['guest credit accounts', 150000, 0], ['suspense', 50000, 0],
      ['room accounts', 0, 200000], ['sales: rooms', 0, 190476], ['output cgst', 0, 4762], ['output sgst', 0, 4762],
    ]);
    let v = (await owner.get(`${P()}/rooms/2026-12-02`)).json;
    expect(v.invoices[0].hand).toEqual([expect.objectContaining({ note: 'Mistake by desk', paise: -100000, by: 'Ravi' })]);
    expect(v.asks).toBe(1);
    const t = (await owner.get(`${P()}/today`)).json;
    expect(t.days.find((d: { day: string }) => d.day === '2026-12-02').rooms).toMatchObject({ count: 1, ask: 1 });
    expect((await staff.post(`${P()}/rooms/seen`, { kind: 'invoice', id: 'i2' })).status).toBe(403);
    expect((await owner.post(`${P()}/rooms/seen`, { kind: 'invoice', id: 'i2' })).status).toBe(200);
    v = (await owner.get(`${P()}/rooms/2026-12-02`)).json;
    expect(v.asks).toBe(0);
  });

  it('books credit notes: refunded, moved to a credit account, or left on the room (Ask); lists a check-out with rent and no invoice', async () => {
    await send('room_invoice', invoice({ id: 'i3', no: 'CR9-0003', day: '2026-12-03', total: 2100, room: 'XI', lines: [{ kind: 'rent', amountPaise: 210000 }, { kind: 'receipt', amountPaise: -210000 }] }));
    const cn = (id: string, extra: object) => ({ ref: `cn:${id}`, cnId: id, cnNo: `CN-${id}`, invoiceId: 'i3', invoiceNo: 'CR9-0003', stayId: 'stay-i3', shiftDay: '2026-12-03',
      at: 1, reason: 'Short stay', gstRateBp: 500, taxablePaise: 100000, cgstPaise: 2500, sgstPaise: 2500, totalPaise: 105000, ...extra });
    await send('room_credit_note', cn('c1', { refundMode: 'cash', creditTo: 'guest_refund' }));
    await send('room_credit_note', cn('c2', { refundMode: 'none', creditTo: 'nobody', movedTo: [{ id: 'ca1', name: 'Sample Travels', kind: 'credit', amountPaise: 105000 }] }));
    await send('room_credit_note', cn('c3', { refundMode: 'none', creditTo: 'nobody' }));
    expect(plain(await entry('roomcn:c1'))).toEqual([['sales: rooms', 100000, 0], ['output cgst', 2500, 0], ['output sgst', 2500, 0], ['cash (counter)', 0, 105000]]);
    expect(plain(await entry('roomcn:c2'))).toEqual([['sales: rooms', 100000, 0], ['output cgst', 2500, 0], ['output sgst', 2500, 0], ['guest credit accounts', 0, 105000]]);
    expect((await entry('roomcn:c3')).at(-1)).toMatchObject({ name: 'room accounts', cr: 105000, party: 'XI' });
    await send('room_no_invoice', { ref: 'ni:s9', stayId: 's9', shiftDay: '2026-12-03', why: 'rent_unknown', room: 'II A', checkIn: '2026-11-29',
      account: { lines: [{ kind: 'rent', amountPaise: 240000 }, { kind: 'advance', amountPaise: -240000 }] } });
    await send('room_no_invoice', { ref: 'ni:s8', stayId: 's8', shiftDay: '2026-12-03', why: 'no_rent', room: 'II C', account: { lines: [] } });
    const v = (await owner.get(`${P()}/rooms/2026-12-03`)).json;
    expect(v.creditNotes.map((c: { ask: boolean }) => c.ask)).toEqual([false, false, true]);
    expect(v.noInvoice.map((x: { room: string; ask: boolean }) => [x.room, x.ask])).toEqual([['II A', true], ['II C', false]]);
    expect(v.asks).toBe(2);
    expect(v.figures.creditNotesPaise).toBe(315000);
  });
});

describe('opening per booking', () => {
  it('room_opening: offered on the Opening screen; Save writes a line per booking and the owner\'s difference; invoices clear them', async () => {
    expect((await send('room_opening', { v: 1, asOf: '2026-11-29', lines: [] })).result).toBe('rejected');
    expect((await send('room_opening', { v: 1, asOf: '2026-11-30', lines: [{ bookingNo: 'B9', kind: 'tips', amountPaise: 100 }] })).result).toBe('rejected');
    const lines = [
      { bookingNo: 'B1', room: 'VII', kind: 'booking_team', amountPaise: 745100, note: 'paid 23 Nov' },
      { bookingNo: 'B1', room: 'VII', kind: 'deposit', amountPaise: 745000, paymentId: 'pay-old' },
      { bookingNo: 'B1', room: 'VII', kind: 'room_balance', amountPaise: 100000 },
      { bookingNo: 'B2', room: 'XII', kind: 'ota_due', ota: 'MakeMyTrip', otaBookingId: 'NH55', amountPaise: 160952 },
      { bookingNo: 'B3', room: 'XIX', kind: 'ota_due', ota: 'Goibibo', otaBookingId: 'GH9', amountPaise: -200000 },
    ];
    expect((await send('room_opening', { v: 1, asOf: '2026-11-30', lines })).result).toBe('stored');
    const o = (await owner.get(`${P()}/opening`)).json;
    const nm = new Map(o.ledgers.map((l: { id: string; name: string }) => [l.id, l.name.toLowerCase()]));
    const sug = Object.fromEntries(o.suggested.map((x: { ledgerId: string; drPaise: number; crPaise: number }) => [nm.get(x.ledgerId), x.drPaise - x.crPaise]));
    expect([sug['advances from guests'], sug['room accounts'], sug['make my trip'], sug['goibibo']]).toEqual([-1490100, 100000, 160952, -200000]);
    expect(o.posFile.lines).toHaveLength(5);
    // The owner keeps the file's figures but puts ₹1,000 more in Advances: that goes on a line of its own.
    const put = o.suggested.map((x: { ledgerId: string; drPaise: number; crPaise: number }) => nm.get(x.ledgerId) === 'advances from guests' ? { ...x, crPaise: x.crPaise + 100000 } : x)
      .map(({ ledgerId, drPaise, crPaise }: { ledgerId: string; drPaise: number; crPaise: number }) => ({ ledgerId, drPaise, crPaise }));
    const saved = (await owner.call('PUT', `${P()}/opening`, { lines: put })).json;
    expect(saved.lines.find((l: { ledgerId: string }) => nm.get(l.ledgerId) === 'advances from guests')).toMatchObject({ crPaise: 1590100, lines: 3 });
    const ol = await sql`SELECT lower(g.name) AS name, l.party, l.dr_paise AS dr, l.cr_paise AS cr FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
      JOIN vouchers v ON v.id = l.voucher_id WHERE v.business_id = ${bid} AND v.source_kind = 'opening' AND lower(g.name) <> 'opening difference' ORDER BY g.name, l.party NULLS LAST, l.cr_paise`;
    expect(ol.map((r) => [r.name, r.party, r.dr, r.cr])).toEqual([
      ['advances from guests', 'B1', 0, 745000], ['advances from guests', 'B1', 0, 745100], ['advances from guests', null, 0, 100000],
      ['goibibo', 'GH9', 0, 200000], ['make my trip', 'NH55', 160952, 0], ['room accounts', 'VII', 100000, 0],
    ]);
    // A newer file after saving is flagged.
    await send('room_opening', { v: 1, asOf: '2026-11-30', lines: lines.slice(0, 2) });
    expect((await owner.get(`${P()}/opening`)).json.posFile.newerThanSaved).toBe(true);
  });
});

describe('OTA payouts', () => {
  it('suggests the payout in Money in and books it from the POS breakdown; undo frees it', async () => {
    const line = (id: string, gross: number, net: number) => ({ otaBookingId: id, ourBookingNos: [], grossPaise: gross, commissionPaise: Math.round(gross * 0.17),
      gstOnCommissionPaise: Math.round(gross * 0.17 * 0.18), tcsPaise: Math.round(gross * 0.005), tdsPaise: Math.round(gross * 0.001), netPaise: net });
    // Each booking's payable is rounded down to the rupee: ₹1.83 in all to Round off.
    const body = { ref: 'po:1', ota: 'MakeMyTrip', payoutDate: '2026-12-03', utr: 'HDFCH0000123456', amountPaise: 1054800, bankAccount: 'ICICI',
      lines: [line('NH1', 1000000, 793300), line('NH2', 329700, 261500)] };
    expect((await send('ota_payout', body)).result).toBe('stored');
    expect((await send('ota_payout', { ...body, ota: 'Nobody' })).result).toBe('rejected');
    const rowId = 'br-1';
    const at = istToMs(2026, 12, 3, 17, 30);
    await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, status, created_at)
      VALUES (${rowId}, ${bid}, ${icici}, 't1', '2026-12-03', ${at}, '2026-12-03', 'NEFT-HDFCH0000123456-MAKEMYTRIP INDIA LIMITED', 'CR', 1054800, 'other', 'unmatched', 1)`;
    const it0 = (await owner.get(`${P()}/bank-in`)).json.items.find((x: { rowIds: string[] }) => x.rowIds[0] === rowId);
    expect(it0.s).toMatchObject({ state: 'sure', payoutRef: 'po:1' });
    expect(it0.s.why).toMatch(/MakeMyTrip payout · 2 bookings/);
    const res = (await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: [rowId], lines: [{ ledgerId: it0.s.ledgerId, paise: 1054800 }], payoutRef: 'po:1' }] })).json.results[0];
    expect(res.error).toBeUndefined();
    const ls = await sql`SELECT lower(g.name) AS name, l.dr_paise AS dr, l.cr_paise AS cr, l.party FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
      WHERE l.voucher_id = ${res.voucherId} ORDER BY l.dr_paise DESC, l.cr_paise DESC`;
    const sum = (f: (r: { dr: number; cr: number }) => number) => ls.reduce((a, r) => a + f(r as unknown as { dr: number; cr: number }), 0);
    expect(sum((r) => r.dr)).toBe(sum((r) => r.cr));
    expect(ls.filter((r) => r.name === 'make my trip').map((r) => [r.party, r.cr])).toEqual([['NH1', 1000000], ['NH2', 329700]]);
    expect(ls.find((r) => r.name === 'test icici hostel')?.dr).toBe(1054800);
    expect(ls.find((r) => r.name === 'round off')?.dr).toBe(183);
    expect(ls.map((r) => r.name)).toEqual(expect.arrayContaining(['ota commission', 'gst on ota commission', 'tcs receivable', 'tds receivable']));
    expect(ls.some((r) => r.name === 'suspense')).toBe(false);
    expect((await sql`SELECT voucher_id FROM pos_ota_payouts WHERE business_id = ${bid}`)[0].voucher_id).toBe(res.voucherId);
    // Booked: the POS cannot replace it; undo in Bookr frees it.
    expect((await send('ota_payout', body)).result).toBe('rejected');
    expect((await owner.post(`${P()}/bank/undo`, { rowId })).status).toBe(200);
    expect((await sql`SELECT voucher_id FROM pos_ota_payouts WHERE business_id = ${bid}`)[0].voucher_id).toBeNull();
  });

  it('a mail with two brands on one bank credit books as one voucher; a line not for a booking to Suspense; no breakdown: one line to the debtor', async () => {
    const utr = 'HDFCH0009876543';
    const ln = (id: string | null, gross: number, net: number, label?: string) => ({ otaBookingId: id, ...(label ? { label } : {}), grossPaise: gross,
      commissionPaise: id ? Math.round(gross * 0.17) : 0, gstOnCommissionPaise: id ? Math.round(gross * 0.17 * 0.18) : 0, tcsPaise: id ? Math.round(gross * 0.005) : 0,
      tdsPaise: id ? Math.round(gross * 0.001) : 0, netPaise: net });
    const both = { v: 1, utr, payoutDay: '2026-12-04', bankAmountPaise: 1059693, bankAccount: 'ICICI', mailId: 'm1' };
    expect((await send('ota_payout', { ...both, ref: `payout:${utr}:MakeMyTrip`, ota: 'MakeMyTrip', amountPaise: 793300, lines: [ln('NH7', 1000000, 793300)] })).result).toBe('stored');
    expect((await send('ota_payout', { ...both, ref: `payout:${utr}:Goibibo`, ota: 'Goibibo', amountPaise: 266500,
      lines: [ln('GH7', 329700, 261500), ln(null, 5000, 5000, 'Penalty reversal')] })).result).toBe('stored');
    await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, status, created_at)
      VALUES ('br-2', ${bid}, ${icici}, 't2', '2026-12-04', ${istToMs(2026, 12, 4, 17, 0)}, '2026-12-04', ${'NEFT-' + utr + '-MAKEMYTRIP INDIA'}, 'CR', 1059693, 'other', 'unmatched', 1)`;
    const it2 = (await owner.get(`${P()}/bank-in`)).json.items.find((x: { rowIds: string[] }) => x.rowIds[0] === 'br-2');
    expect(it2.s.state).toBe('check');
    expect(it2.s.why).toMatch(/Goibibo \+ MakeMyTrip payout · 2 bookings.*not a booking/);
    const r2 = (await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: ['br-2'], lines: [{ ledgerId: it2.s.ledgerId, paise: 1059693 }], payoutRef: it2.s.payoutRef }] })).json.results[0];
    expect(r2.error).toBeUndefined();
    const ls = await sql`SELECT lower(g.name) AS name, l.dr_paise AS dr, l.cr_paise AS cr, l.party, l.note FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = ${r2.voucherId}`;
    const cr = ls.filter((r) => r.cr).map((r) => [r.name, r.party, r.cr]).sort();
    expect(cr).toEqual([['goibibo', 'GH7', 329700], ['make my trip', 'NH7', 1000000], ['suspense', null, 5000]]);
    expect(ls.find((r) => r.name === 'round off')?.dr).toBe(290);
    expect((await sql`SELECT count(*) AS n FROM pos_ota_payouts WHERE business_id = ${bid} AND voucher_id = ${r2.voucherId}`)[0].n).toBe(2);

    // No breakdown in the mail: the OTA's debtor, one line, Check.
    expect((await send('ota_payout', { v: 1, ref: 'payout:UTR55555555:MakeMyTrip', ota: 'MakeMyTrip', payoutDay: '2026-12-04', utr: 'UTR55555555', amountPaise: 50000,
      breakdown: 'missing', lines: [{ otaBookingId: 'NH9', grossPaise: null, netPaise: null }] })).result).toBe('stored');
    await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, status, created_at)
      VALUES ('br-3', ${bid}, ${icici}, 't3', '2026-12-04', ${istToMs(2026, 12, 4, 18, 0)}, '2026-12-04', 'NEFT-UTR55555555-MAKEMYTRIP', 'CR', 50000, 'other', 'unmatched', 1)`;
    const it3 = (await owner.get(`${P()}/bank-in`)).json.items.find((x: { rowIds: string[] }) => x.rowIds[0] === 'br-3');
    expect(it3.s.state).toBe('check');
    const r3 = (await owner.post(`${P()}/bank-in/book`, { items: [{ rowIds: ['br-3'], lines: [{ ledgerId: it3.s.ledgerId, paise: 50000 }], payoutRef: it3.s.payoutRef }] })).json.results[0];
    const l3 = await sql`SELECT lower(g.name) AS name, l.cr_paise AS cr, l.note FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = ${r3.voucherId} AND l.cr_paise > 0`;
    expect(l3.map((r) => [r.name, r.cr, r.note])).toEqual([['make my trip', 50000, 'no breakdown in the payout mail']]);
  });
});
