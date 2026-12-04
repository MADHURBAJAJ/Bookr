// Room invoices to Bookr (4 Dec 2026): each room invoice, room credit note and check-out with no invoice is queued once,
// with the stay's bookings and its room account line by line, and waits in the outbox until Bookr stores them
// (BOOKR_ROOMS = '1'). All names, numbers and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, env, q, setupBusiness } from './helpers';
import { receiveMail } from '../src/mail';
import { setReader } from '../src/booking-readers';
import { queueRoomMessages } from '../src/room-messages';
import { sendOutbox } from '../src/sync';

afterAll(dispose);

const mailEnv = (businessId: string) => ({ ...env, MAIL_ROUTES: JSON.stringify({ 'bookings@mail.example.test': businessId }),
  BOOKING_MAIL_FROM: JSON.stringify({ djubo: 'reports@djubo.example.test' }) });
const raw = (id: string, bodyText: string) =>
  `From: reports@djubo.example.test\r\nTo: bookings@mail.example.test\r\nSubject: Booking\r\nMessage-ID: <${id}@example.test>\r\nDate: Mon, 23 Nov 2026 10:00:00 +0530\r\nContent-Type: text/plain\r\n\r\n${bodyText}\r\n`;
const send = (businessId: string, id: string, line: string) => receiveMail({ to: 'bookings@mail.example.test', raw: new Response(raw(id, line)).body!,
  setReject: () => undefined } as unknown as ForwardableEmailMessage, mailEnv(businessId) as never);
// An invented layout: "Booking REF | Name | phone | type | in | out | total ₹ | advance ₹ | channel".
const fake = (m: { text?: string }) => (m.text ?? '').split('\n').filter((l) => l.startsWith('Booking ')).map((l) => {
  const [extRef, guestName, phone, roomType, checkIn, checkOut, total, paid, channel] = l.slice(8).split('|').map((x) => x.trim());
  return { extRef, guestName, phone, roomType, checkIn, checkOut, amountPaise: Math.round(Number(total) * 100), paidPaise: Math.round(Number(paid) * 100), channel };
});
const msgs = async (bid: string, kind: string) => (await q('SELECT body FROM outbox WHERE business_id = ? AND kind = ? ORDER BY created_at, rowid', bid, kind)).map((r) => JSON.parse(r.body));

describe('room invoices to Bookr', () => {
  it('sends each invoice with its room account, each credit note and each check-out with no invoice, once, held until Bookr is ready', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, mgr, businessId } = s;
    setReader('djubo', fake);
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['XII', 'XIV', 'XV'] }] }));
    await ok(owner.call('PUT', `${B}/bookings/auto`, { from: '2026-01-01' }));
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const plus = (n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

    // 1. A booking team booking: rent and advance from Djubo, a food bill on the room, the balance and a deposit at the desk.
    await send(businessId, 'm1', `Booking DJ-1 | Sample Guest | 9800012345 | Deluxe | ${day} | ${plus(1)} | 2100 | 1000 | Direct`);
    let arr = (await ok(counter.get(`${B}/bookings/arrivals?day=${day}`))).arrivals;
    const st1 = (await ok(counter.post(`${B}/stays`, { room: 'XII', guestName: 'Sample Guest', phone: '9800012345', bookingId: arr.find((a: any) => a.extRef === 'DJ-1').id }))).id;
    const acc1 = (await ok(counter.get(`${B}/stays/${st1}/bill`))).stay.accountId;
    const order = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T9' }))).id;
    await ok(counter.post(`${B}/orders/${order}/items`, { itemId: s.items['Masala Dosa'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${order}/kot`));
    const food = (await ok(counter.post(`${B}/orders/${order}/bill`, { entityId: s.company }))).bill;
    await ok(counter.post(`${B}/settlements`, { billIds: [food.id], payments: [{ mode: 'room', amount: String(food.totalPaise / 100), debtorAccountId: acc1 }] }));
    const owed = (await ok(counter.get(`${B}/stays/${st1}/bill`))).balancePaise;
    const r1 = await ok(counter.post(`${B}/debtors/${acc1}/receipts`, { kind: 'receipt', payments: [{ mode: 'upi', amount: String(owed / 100), payAccountId: s.upiCompany }] }));
    const r2 = await ok(counter.post(`${B}/debtors/${acc1}/receipts`, { kind: 'deposit', payments: [{ mode: 'cash', amount: '500' }] }));
    await ok(counter.post(`${B}/debtors/${acc1}/refund`, { mode: 'cash', amount: '500', ...mgr }));
    await ok(counter.post(`${B}/stays/${st1}/check-out`));

    const inv = await msgs(businessId, 'room_invoice');
    expect(inv).toHaveLength(1);
    const invNo = (await q('SELECT invoice_no FROM room_invoices WHERE stay_id = ?', st1))[0].invoice_no;
    expect(inv[0]).toMatchObject({ invoiceNo: invNo, stayId: st1, source: 'djubo', channel: 'Direct', bookingNos: ['DJ-1'], guestName: 'Sample Guest', room: 'XII',
      checkIn: day, checkOut: plus(1), nights: 1, gstRateBp: 500, taxablePaise: 200_000, cgstPaise: 5_000, sgstPaise: 5_000, totalPaise: 210_000,
      lines: [{ name: 'Room XII · 1 night', amountPaise: 210_000 }] });
    const pay1 = (await q('SELECT p.id FROM payments p JOIN settlements t ON t.id = p.settlement_id WHERE t.receipt_no = ?', r1.receipt.receiptNo))[0].id;
    const lines = inv[0].account.lines.map((l: any) => [l.kind, l.amountPaise, l.bookingNo ?? l.billNo ?? l.receiptNo ?? null]);
    expect(lines).toEqual([
      ['rent', 210_000, 'DJ-1'],
      ['booking_team_before', -100_000, 'DJ-1'],
      ['bill', food.totalPaise, food.billNo],
      ['receipt', -owed, r1.receipt.receiptNo],
      ['deposit', -50_000, r2.receipt.receiptNo],
      ['refund', 50_000, null],
    ]);
    expect(inv[0].account.lines[3]).toMatchObject({ paymentId: pay1, mode: 'upi', room: 'XII' });
    expect(inv[0].account.balancePaise).toBe(0);

    // 2. An OTA booking paid in full online: one net "paid to OTA" line naming the OTA.
    await send(businessId, 'm2', `Booking DJ-2 | Sample Traveller | 9800012346 | Deluxe | ${day} | ${plus(1)} | 1800 | 1800 | MakeMyTrip`);
    arr = (await ok(counter.get(`${B}/bookings/arrivals?day=${day}`))).arrivals;
    const st2 = (await ok(counter.post(`${B}/stays`, { room: 'XIV', guestName: 'Sample Traveller', phone: '9800012346', bookingId: arr.find((a: any) => a.extRef === 'DJ-2').id }))).id;
    await ok(counter.post(`${B}/stays/${st2}/check-out`));
    const ota = (await msgs(businessId, 'room_invoice')).find((m: any) => m.stayId === st2);
    expect(ota.account.lines.map((l: any) => [l.kind, l.amountPaise, l.ota ?? null])).toEqual([['rent', 180_000, null], ['paid_to_ota', -180_000, 'MakeMyTrip']]);
    expect(ota).toMatchObject({ source: 'djubo', channel: 'MakeMyTrip', bookings: [{ bookingNo: 'DJ-2', ota: 'MakeMyTrip', otaBookingId: null }] });
    expect(inv[0].bookings[0]).toMatchObject({ bookingNo: 'DJ-1', ota: null, otaBookingId: null });

    // 3. A room credit note.
    const invId = (await q('SELECT id FROM room_invoices WHERE stay_id = ?', st1))[0].id;
    const cn = await ok(counter.post(`${B}/room-invoices/${invId}/credit-note`, { amount: '210', reason: 'AC not working', refundMode: 'cash', ...mgr }));
    expect(await msgs(businessId, 'room_credit_note')).toMatchObject([{ cnNo: cn.cnNo, invoiceId: invId, invoiceNo: invNo, stayId: st1, shiftDay: day, reason: 'AC not working',
      gstRateBp: 500, taxablePaise: 20_000, cgstPaise: 500, sgstPaise: 500, totalPaise: 21_000, refundMode: 'cash', creditTo: 'guest_refund', movedTo: [] }]);

    // 4. A walk-in with no rent on the bill (a manager approves): no invoice, so a room_no_invoice message, source desk.
    const st3 = (await ok(counter.post(`${B}/stays`, { room: 'XV', guestName: 'Sample Walk In' }))).id;
    await ok(counter.post(`${B}/stays/${st3}/check-out`, { ...mgr }));
    expect(await msgs(businessId, 'room_no_invoice')).toMatchObject([{ stayId: st3, source: 'desk', bookingNos: [], room: 'XV', guestName: 'Sample Walk In', checkIn: day,
      why: 'no_rent', approvedBy: 'Sample Manager', shiftDay: day, account: { lines: [], balancePaise: 0 } }]);

    // Each goes once, however often the sweep runs.
    expect(await queueRoomMessages(env.DB, businessId)).toBe(0);
    expect(await msgs(businessId, 'room_invoice')).toHaveLength(2);

    // Held until Bookr stores them; then sent.
    const seen: string[] = [];
    const bookr = async (_u: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      seen.push(...b.messages.map((m: any) => m.kind));
      return new Response(JSON.stringify({ results: b.messages.map((m: any) => ({ id: m.id, result: 'stored' })) }));
    };
    const link = { ...env, BOOKR_URL: 'https://bookr.example.test', BOOKR_KEYS: JSON.stringify({ [businessId]: 'k' }) };
    while ((await sendOutbox(link as never, businessId, bookr as never)).sent) { /* until only held ones are left */ }
    expect(seen.filter((k) => k.startsWith('room_'))).toEqual([]);
    while ((await sendOutbox({ ...link, BOOKR_ROOMS: '1' } as never, businessId, bookr as never)).sent) { /* now they go */ }
    expect(seen.filter((k) => k.startsWith('room_')).sort()).toEqual(['room_credit_note', 'room_invoice', 'room_invoice', 'room_no_invoice']);
  });

  it('a credit note with no money back after the bill went to a company: credit to nobody, the company named', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, mgr, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['X'] }] }));
    const st = (await ok(counter.post(`${B}/stays`, { room: 'X', guestName: 'Sample Company Guest' }))).id;
    await ok(counter.post(`${B}/stays/${st}/charges`, { amount: '2100', note: 'Room rent' }));
    await ok(counter.post(`${B}/stays/${st}/transfer`, { to: 'credit', newCredit: { name: 'Sample Travels', phone: '9800070707' }, ...mgr }));
    await ok(counter.post(`${B}/stays/${st}/check-out`));
    const travels = (await q("SELECT id FROM debtor_accounts WHERE business_id = ? AND name = 'Sample Travels'", businessId))[0].id;
    expect((await msgs(businessId, 'room_invoice'))[0].account.lines.at(-1)).toMatchObject({ kind: 'moved', amountPaise: -210_000,
      account: { id: travels, name: 'Sample Travels', kind: 'credit' } });
    const invId = (await q('SELECT id FROM room_invoices WHERE stay_id = ?', st))[0].id;
    await ok(counter.post(`${B}/room-invoices/${invId}/credit-note`, { amount: '210', reason: 'Rate agreed lower', refundMode: 'none', ...mgr }));
    expect(await msgs(businessId, 'room_credit_note')).toMatchObject([{ refundMode: 'none', creditTo: 'nobody',
      movedTo: [{ id: travels, name: 'Sample Travels', kind: 'credit', amountPaise: 210_000 }] }]);
  });

  it('queues invoices made before (the backfill) once', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['X'] }] }));
    const st = (await ok(counter.post(`${B}/stays`, { room: 'X', guestName: 'Sample Earlier Guest' }))).id;
    await ok(counter.post(`${B}/stays/${st}/charges`, { amount: '1500', note: 'Room rent' }));
    const acc = (await ok(counter.get(`${B}/stays/${st}/bill`))).stay.accountId;
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '1500' }] }));
    await ok(counter.post(`${B}/stays/${st}/check-out`));
    // As if made before this was built: its message is not there yet.
    await q("DELETE FROM outbox WHERE business_id = ? AND kind LIKE 'room_%'", businessId);
    expect(await queueRoomMessages(env.DB, businessId)).toBe(1);
    expect(await queueRoomMessages(env.DB, businessId)).toBe(0);
    expect(await msgs(businessId, 'room_invoice')).toMatchObject([{ stayId: st, source: 'desk', totalPaise: 150_000,
      account: { lines: [{ kind: 'rent', amountPaise: 150_000, note: 'Room rent', byHand: true, enteredBy: 'Ravi', at: expect.any(Number) },
        { kind: 'receipt', amountPaise: -150_000, mode: 'cash' }], balancePaise: 0 } }]);
    // A held message from before who-entered-it was sent (v 1) is rebuilt once; a sent one is left as it went.
    await q("UPDATE outbox SET body = json_remove(json_remove(body, '$.v'), '$.account') WHERE business_id = ? AND kind = 'room_invoice'", businessId);
    expect(await queueRoomMessages(env.DB, businessId)).toBe(1);
    expect(await queueRoomMessages(env.DB, businessId)).toBe(0);
    expect((await msgs(businessId, 'room_invoice'))[0]).toMatchObject({ v: 3, account: { lines: [{ kind: 'rent', byHand: true, enteredBy: 'Ravi' }, { kind: 'receipt' }] } });
  });
});

describe('otaOf', () => {
  it('names the OTA from the channel, else from the OTA booking id', async () => {
    const { otaOf } = await import('../src/room-messages');
    expect(otaOf('MAKE MY TRIP', null)).toBe('MakeMyTrip');
    expect(otaOf('MyBiz', 'NH1')).toBe('MakeMyTrip');
    expect(otaOf('GOIBIBO', null)).toBe('Goibibo');
    expect(otaOf('CLEARTRIP', null)).toBe('Cleartrip');
    expect(otaOf('Direct', null)).toBe(null);
    expect(otaOf('HOSTEL WORLD/BOOKER', null)).toBe(null);
    expect(otaOf(null, 'GH123')).toBe('Goibibo');
  });
});
