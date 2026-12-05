// MakeMyTrip payouts and the 30 Nov opening to Bookr (5 Dec 2026). A payout mail becomes one ota_payout message per brand,
// each booking with the breakdown from its voucher mail (or breakdown 'missing'); the opening lists what was open on the
// night of the as-of day. Both wait with the room messages until BOOKR_ROOMS = '1'. All names, ids and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import type { Email } from 'postal-mime';
import { dispose, env, q, setupBusiness } from './helpers';
import { receiveMail } from '../src/mail';
import { readMmt, setReader } from '../src/booking-readers';
import { readPayout, readVoucherMoney } from '../src/ota-payouts';
import { openingAll, openingLines, openingTotals } from '../src/room-opening';
import { sendOutbox } from '../src/sync';

afterAll(dispose);

const tr = (...cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
const page = (rows: string[]) => `<html><body><table><tr><td>${rows.map((r) => `<table>${r}</table>`).join('')}</td></tr></table></body></html>`;

/** An invented host voucher with its money part. */
function voucher(ref: string, gross: string, comm: string, gst: string, tcs: string, tds: string, payable: string) {
  return { subject: `New Booking Received for Sample Stay Hostel on MakeMyTrip - ${ref}`, html: page([
    tr('Host Voucher'), tr('PRIMARY GUEST DETAILS'), tr('Sample Guest'), tr('CHECK-IN', 'CHECK-OUT'), tr("05 Dec &#39;26 1:00 PM", "06 Dec &#39;26 (1 Night) 11:00 AM"),
    tr('Booking ID'), tr(ref), tr('Booking Status'), tr('Confirmed'), tr('Payment Status'), tr('Paid Online'), tr('Booked Via'), tr('MakeMyTrip'), tr('PNR'), tr('0000000077'),
    tr('1 Room(s)'), tr('1 x DELUXE ROOM'), tr('1 Adult', '&#8226;', 'Room Only'),
    tr('Property Gross Charges'), tr(`&#8377; ${gross}`), tr('Payable to Property'), tr(`&#8377; ${payable}`),
    tr('Final Calculation'), tr('1.', ''), tr('Room Charges', '&#8377; 1.00'),
    tr('(A)', 'Property Gross Charges (1+2+3+4)', `&#8377; ${gross}`), tr('5.', ''), tr('Go-MMT Commission', `&#8377; ${comm}`),
    tr('6.', ''), tr('GST on Commission @ 18.0% (Includes IGST/CGST/SGST)', `&#8377; ${gst}`), tr('(B)', 'Go-MMT Commission (including GST) (5+6)', '&#8377; 9.99'),
    tr('7.', ''), tr('TCS @ 0.5%', `&#8377; ${tcs}`), tr('8.', ''), tr('TDS @ 0.1%', `&#8377; ${tds}`),
    tr('Payable to Property (A-B-C)', `&#8377; ${payable}`)]) };
}
/** An invented payout mail: the bank line, then one row per booking. */
function payout(utr: string, day: string, total: string, rows: [string, string, string, string][]) {
  const [y, m, d] = day.split('-');
  return { subject: `MMT Payment(Wire) Confirmation For SAMPLE1 And Payment Date : ${day}`, html: page([
    tr('Payment Released (Wire)'), tr('Transferred Details'),
    tr('Bank Name', 'Beneficiary Name', 'Account Number', 'Total Amount Transferred (Rs.)', 'Transaction Date', 'Transaction No'),
    tr('SAMPLE BANK', 'SAMPLE STAY PVT LTD', '000000000099', total, `${d}/${m}/${y}`, utr),
    tr('Payment Details'),
    tr('Booking ID', 'Booking PNR', 'Client Name', 'Hotel Name', 'Hotel City', 'Check-in', 'Check-Out', 'Original Cost', 'Payable', 'Booking Type', 'Brand'),
    ...rows.map(([id, pnr, net, brand]) => tr(id, pnr, 'Sample Guest', 'Sample Stay', 'GOA', '05/12/2026', '06/12/2026', net, net, 'Booked', brand)),
    tr('Total:' + total)]) };
}

describe('readers', () => {
  it('reads a voucher\'s money part and a payout mail', () => {
    expect(readVoucherMoney(voucher('NH10000000000001', '1,180.00', '170.00', '30.60', '5.62', '1.12', '972.66') as unknown as Email))
      .toEqual({ grossPaise: 118000, commissionPaise: 17000, gstOnCommissionPaise: 3060, tcsPaise: 562, tdsPaise: 112, payablePaise: 97266 });
    const p = readPayout(payout('SAMPLEUTR1', '2026-12-07', '1,473.00', [['NH10000000000001', '0000000077', '973.00', 'MMTINDIA'],
      ['GH10000000000002', '0000000078,0000000079', '500.00', 'GOIBIBO']]) as unknown as Email);
    expect(p).toMatchObject({ payoutDay: '2026-12-07', utr: 'SAMPLEUTR1', amountPaise: 147300, bankAccount: '000000000099' });
    expect(p!.rows.map((r) => [r.otaBookingId, r.ota, r.netPaise, r.checkIn])).toEqual([['NH10000000000001', 'MakeMyTrip', 97300, '2026-12-05'], ['GH10000000000002', 'Goibibo', 50000, '2026-12-05']]);
  });
});

describe('payout mails to Bookr', () => {
  it('one ota_payout per brand, with each voucher\'s breakdown or breakdown missing, once, held until Bookr is ready', async () => {
    setReader('mmt', readMmt);
    const s = await setupBusiness();
    const e = { ...env, MAIL_ROUTES: JSON.stringify({ 'bookings@mail.example.test': s.businessId }),
      BOOKING_MAIL_FROM: JSON.stringify({ mmt: 'no-reply@mmt.example.test', payout: 'payouts@mmt.example.test' }) };
    const send = (from: string, id: string, m: { subject: string; html: string }) => receiveMail({ to: 'bookings@mail.example.test',
      raw: new Response(`From: ${from}\r\nTo: bookings@mail.example.test\r\nSubject: ${m.subject}\r\nMessage-ID: <${id}@example.test>\r\nDate: Mon, 07 Dec 2026 10:00:00 +0530\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${m.html}\r\n`).body!,
      setReject: (r: string) => { throw new Error(r); } } as unknown as ForwardableEmailMessage, e as never);
    await send('no-reply@mmt.example.test', 'v1', voucher('NH10000000000001', '1,180.00', '170.00', '30.60', '5.62', '1.12', '972.66'));
    const mail = payout('SAMPLEUTR1', '2026-12-07', '1,473.00', [['NH10000000000001', '0000000077', '973.00', 'MMTINDIA'], ['GH10000000000002', '0000000078', '500.00', 'GOIBIBO']]);
    await send('payouts@mmt.example.test', 'p1', mail);
    await send('payouts@mmt.example.test', 'p2', mail);   // the same payout again (another Message-ID): no second message
    const ms = (await q("SELECT body FROM outbox WHERE business_id = ? AND kind = 'ota_payout' ORDER BY json_extract(body, '$.ota') DESC", s.businessId)).map((r) => JSON.parse(r.body));
    expect(ms).toHaveLength(2);
    expect(ms[0]).toMatchObject({ ref: 'payout:SAMPLEUTR1:MakeMyTrip', ota: 'MakeMyTrip', payoutDay: '2026-12-07', utr: 'SAMPLEUTR1', amountPaise: 97300, bankAmountPaise: 147300,
      lines: [{ otaBookingId: 'NH10000000000001', grossPaise: 118000, commissionPaise: 17000, gstOnCommissionPaise: 3060, tcsPaise: 562, tdsPaise: 112, netPaise: 97300 }] });
    expect(ms[1]).toMatchObject({ ota: 'Goibibo', amountPaise: 50000, lines: [{ otaBookingId: 'GH10000000000002', grossPaise: null, netPaise: 50000, breakdown: 'missing' }] });
    expect((await q("SELECT status, note FROM inbound_mails WHERE business_id = ? AND from_addr = 'payouts@mmt.example.test' ORDER BY created_at", s.businessId))[0])
      .toMatchObject({ status: 'read', note: 'Payout SAMPLEUTR1 of 2026-12-07: 2 lines (MakeMyTrip, Goibibo), 1 with no voucher here; 2 to Bookr.' });
    // Held until Bookr stores it; then sent.
    const seen: string[] = [];
    const bookr = async (_u: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      seen.push(...b.messages.map((m: any) => m.kind));
      return new Response(JSON.stringify({ results: b.messages.map((m: any) => ({ id: m.id, result: 'stored' })) }));
    };
    const link = { ...e, BOOKR_URL: 'https://bookr.example.test', BOOKR_KEYS: JSON.stringify({ [s.businessId]: 'k' }) };
    while ((await sendOutbox(link as never, s.businessId, bookr as never)).sent) { /* until only held ones are left */ }
    expect(seen).not.toContain('ota_payout');
    while ((await sendOutbox({ ...link, BOOKR_ROOMS: '1' } as never, s.businessId, bookr as never)).sent) { /* now they go */ }
    expect(seen.filter((k) => k === 'ota_payout')).toHaveLength(2);
  });
});

describe('the opening for Bookr', () => {
  it('lists booking-team money, deposits, the room balance in house and booking-team money for stays not arrived', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    setReader('djubo', (m: { text?: string }) => (m.text ?? '').split('\n').filter((l) => l.startsWith('Booking ')).map((l) => {
      const [extRef, guestName, phone, roomType, checkIn, checkOut, total, paid, channel] = l.slice(8).split('|').map((x) => x.trim());
      return { extRef, guestName, phone, roomType, checkIn, checkOut, amountPaise: Math.round(Number(total) * 100), paidPaise: Math.round(Number(paid) * 100), channel };
    }) as never);
    const e = { ...env, MAIL_ROUTES: JSON.stringify({ 'bookings@mail.example.test': businessId }), BOOKING_MAIL_FROM: JSON.stringify({ djubo: 'reports@djubo.example.test' }) };
    const send = (id: string, line: string) => receiveMail({ to: 'bookings@mail.example.test', raw: new Response(
      `From: reports@djubo.example.test\r\nTo: bookings@mail.example.test\r\nSubject: Booking\r\nMessage-ID: <${id}@example.test>\r\nDate: Mon, 23 Nov 2026 10:00:00 +0530\r\nContent-Type: text/plain\r\n\r\n${line}\r\n`).body!,
      setReject: () => undefined } as unknown as ForwardableEmailMessage, e as never);
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['XII', 'XIV'] }] }));
    await ok(owner.call('PUT', `${B}/bookings/auto`, { from: '2026-01-01' }));
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const plus = (n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
    await send('o1', `Booking DJ-1 | Sample Guest | 9800012345 | Deluxe | ${day} | ${plus(2)} | 4000 | 1000 | Direct`);
    await send('o2', `Booking DJ-2 | Later Guest | 9800012346 | Deluxe | ${plus(3)} | ${plus(4)} | 1500 | 700 | Direct`);
    const arr = (await ok(counter.get(`${B}/bookings/arrivals?day=${day}`))).arrivals;
    const st = (await ok(counter.post(`${B}/stays`, { room: 'XII', guestName: 'Sample Guest', phone: '9800012345', bookingId: arr.find((a: any) => a.extRef === 'DJ-1').id }))).id;
    const acc = (await ok(counter.get(`${B}/stays/${st}/bill`))).stay.accountId;
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T9' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const food = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [food.id], payments: [{ mode: 'room', amount: String(food.totalPaise / 100), debtorAccountId: acc }] }));
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '300' }] }));
    const dep = await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'deposit', payments: [{ mode: 'cash', amount: '500' }] }));
    const depPay = (await q('SELECT p.id FROM payments p JOIN settlements t ON t.id = p.settlement_id WHERE t.receipt_no = ?', dep.receipt.receiptNo))[0].id;

    const lines = await openingLines(env.DB, businessId, day, new Map());
    const pick = lines.map((l) => [l.status, l.kind, l.bookingNo, l.room, l.amountPaise, l.paymentId]);
    expect(pick).toEqual(expect.arrayContaining([
      ['in_house', 'booking_team', 'DJ-1', 'XII', 100_000, null],
      ['in_house', 'deposit', 'DJ-1', 'XII', 50_000, depPay],
      ['in_house', 'room_balance', 'DJ-1', 'XII', food.totalPaise - 30_000, null],
      ['future', 'booking_team', 'DJ-2', null, 70_000, null]]));
    expect(lines).toHaveLength(4);
    // v2: each line has its stay's dates (in house: the stay's; not arrived: the booking's) and whether it checked out.
    expect(lines.find((l) => l.kind === 'deposit')).toMatchObject({ checkIn: day, checkOut: plus(2), checkedOutOn: null });
    expect(lines.find((l) => l.status === 'future')).toMatchObject({ checkIn: plus(3), checkOut: plus(4), checkedOutOn: null });
    expect(openingTotals(lines).booking_team).toEqual({ count: 2, paise: 170_000, plus: 170_000, minus: 0 });
  });
});

describe('an opening left behind by a payout', () => {
  it('is rebuilt on the timer when a payout up to the opening day came after it was made, and only then', async () => {
    const s = await setupBusiness();
    const ins = (kind: string, body: object, at: number) => env.DB.prepare('INSERT INTO outbox (id, business_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), s.businessId, kind, JSON.stringify(body), at).run();
    const madeAt = async () => JSON.parse((await q("SELECT body FROM outbox WHERE business_id = ? AND kind = 'room_opening'", s.businessId))[0].body).madeAt;
    await ins('room_opening', { v: 2, asOf: '2026-11-30', madeAt: 1000, lines: [] }, 1000);
    await ins('ota_payout', { v: 1, ref: 'payout:LATER:MakeMyTrip', payoutDay: '2026-12-07', lines: [] }, 2000);   // after the opening day: no rebuild
    await openingAll(env.DB);
    expect(await madeAt()).toBe(1000);
    await ins('ota_payout', { v: 1, ref: 'payout:CUT:MakeMyTrip', payoutDay: '2026-11-27', lines: [] }, 3000);
    await openingAll(env.DB);
    expect(await madeAt()).toBeGreaterThan(3000);
    expect(await q("SELECT id FROM outbox WHERE business_id = ? AND kind = 'room_opening'", s.businessId)).toHaveLength(1);
  });
});

describe('an opening sent before it had stay dates', () => {
  it('is sent once more whole, with them', async () => {
    const s = await setupBusiness();
    await env.DB.prepare('UPDATE businesses SET bookings_auto_from = 1 WHERE id = ?').bind(s.businessId).run();
    await env.DB.prepare("INSERT INTO stays (id, business_id, room, guest_name, check_in, created_at) VALUES (?, ?, 'XII', 'Sample Guest', '2026-11-20', 1)")
      .bind(crypto.randomUUID(), s.businessId).run();
    await env.DB.prepare("INSERT INTO outbox (id, business_id, kind, body, created_at, sent_at) VALUES (?, ?, 'room_opening', ?, 1000, 2000)")
      .bind(crypto.randomUUID(), s.businessId, JSON.stringify({ v: 1, asOf: '2026-11-30', madeAt: 1000, lines: [] })).run();
    await openingAll(env.DB);
    const all = await q("SELECT body, sent_at FROM outbox WHERE business_id = ? AND kind = 'room_opening' ORDER BY created_at", s.businessId);
    expect(all).toHaveLength(2);
    expect(JSON.parse(all[1].body).v).toBe(2);
    expect(all[1].sent_at).toBeNull();
    await openingAll(env.DB);
    expect(await q("SELECT id FROM outbox WHERE business_id = ? AND kind = 'room_opening'", s.businessId)).toHaveLength(2);   // once only
  });
});

describe('which businesses get an opening', () => {
  it('only one that takes room bookings', async () => {
    const s = await setupBusiness();
    await env.DB.prepare("INSERT INTO stays (id, business_id, room, guest_name, check_in, created_at) VALUES (?, ?, 'XII', 'Sample Guest', '2026-11-20', 1)")
      .bind(crypto.randomUUID(), s.businessId).run();
    const has = async () => (await q("SELECT id FROM outbox WHERE business_id = ? AND kind = 'room_opening'", s.businessId)).length;
    await env.DB.prepare('UPDATE businesses SET bookings_auto_from = NULL WHERE id = ?').bind(s.businessId).run();
    await openingAll(env.DB);
    expect(await has()).toBe(0);
    await env.DB.prepare('UPDATE businesses SET bookings_auto_from = 1 WHERE id = ?').bind(s.businessId).run();
    await openingAll(env.DB);
    expect(await has()).toBe(1);
  });
});

describe('card statements to Bookr', () => {
  it('keeps each statement\'s files as one card_report, once, held until Bookr is ready', async () => {
    const s = await setupBusiness();
    const e = { ...env, MAIL_ROUTES: JSON.stringify({ 'bookings@mail.example.test': s.businessId }), BOOKING_MAIL_FROM: JSON.stringify({ card: 'statements@bank.example.test' }) };
    const zip = 'UEsDBBQAAAAIAAAAIQBTYW1wbGU=';   // invented bytes
    const raw = (id: string) => [`From: Sample Bank <statements@bank.example.test>`, 'To: bookings@mail.example.test', 'Subject: MerchantStatement-07-DEC-2026',
      `Message-ID: <${id}@bank.example.test>`, 'Date: Mon, 07 Dec 2026 09:15:00 +0530', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b1"', '',
      '--b1', 'Content-Type: text/plain', '', 'Please find attached the statement.', '--b1',
      'Content-Type: application/zip; name="000000000001_SAMPLE_07122026_POS.zip"', 'Content-Disposition: attachment; filename="000000000001_SAMPLE_07122026_POS.zip"',
      'Content-Transfer-Encoding: base64', '', zip, '--b1--', ''].join('\r\n');
    const send = (id: string) => receiveMail({ to: 'bookings@mail.example.test', raw: new Response(raw(id)).body!,
      setReject: (r: string) => { throw new Error(r); } } as unknown as ForwardableEmailMessage, e as never);
    await send('c1');
    await send('c1');   // the same mail again: kept once
    const ms = (await q("SELECT body FROM outbox WHERE business_id = ? AND kind = 'card_report'", s.businessId)).map((r) => JSON.parse(r.body));
    expect(ms).toEqual([expect.objectContaining({ v: 1, ref: 'c1@bank.example.test', subject: 'MerchantStatement-07-DEC-2026', receivedAt: Date.parse('2026-12-07T09:15:00+05:30'),
      files: [{ name: '000000000001_SAMPLE_07122026_POS.zip', contentType: 'application/zip', base64: zip }] })]);
    const seen: string[] = [];
    const bookr = async (_u: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      seen.push(...b.messages.map((m: any) => m.kind));
      return new Response(JSON.stringify({ results: b.messages.map((m: any) => ({ id: m.id, result: 'stored' })) }));
    };
    const link = { ...e, BOOKR_URL: 'https://bookr.example.test', BOOKR_KEYS: JSON.stringify({ [s.businessId]: 'k' }) };
    while ((await sendOutbox(link as never, s.businessId, bookr as never)).sent) { /* until only held ones are left */ }
    expect(seen).not.toContain('card_report');
    while ((await sendOutbox({ ...link, BOOKR_CARDS: '1' } as never, s.businessId, bookr as never)).sent) { /* now it goes */ }
    expect(seen).toContain('card_report');
  });
});
