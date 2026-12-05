// Desk advances to Bookr (5 Dec 2026): each advance or deposit taken at the hotel with its booking, dates and status, sent
// when first seen and again when any of them changes. All names, numbers and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, env, q, setupBusiness } from './helpers';
import { receiveMail } from '../src/mail';
import { setReader } from '../src/booking-readers';
import { shiftDayAt } from '../src/billing';
import { queueDeskAdvances } from '../src/desk-advance-messages';

afterAll(dispose);

const mailEnv = (businessId: string) => ({ ...env, MAIL_ROUTES: JSON.stringify({ 'bookings@mail.example.test': businessId }),
  BOOKING_MAIL_FROM: JSON.stringify({ djubo: 'reports@djubo.example.test' }) });
let minute = 0;
const send = (businessId: string, id: string, line: string, subject = 'Booking') => {
  minute += 1;
  // In today's shift (9 am India time plus a minute each), so the test does not depend on the day it runs.
  const today = shiftDayAt(Date.now(), 8);
  const date = new Date(Date.parse(today + 'T00:00:00Z') + 9 * 3_600_000 - 19_800_000 + minute * 60_000).toUTCString();
  const raw = `From: reports@djubo.example.test\r\nTo: bookings@mail.example.test\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.test>\r\nDate: ${date}\r\nContent-Type: text/plain\r\n\r\n${line}\r\n`;
  return receiveMail({ to: 'bookings@mail.example.test', raw: new Response(raw).body!, setReject: () => undefined } as unknown as ForwardableEmailMessage, mailEnv(businessId) as never);
};
// "Booking REF | Name | phone | type | in | out | total ₹ | advance ₹ | entered by | room no".
const fake = (m: { text?: string; subject?: string }) => (m.text ?? '').split('\n').filter((l) => l.startsWith('Booking ')).map((l) => {
  const [extRef, guestName, phone, roomType, checkIn, checkOut, total, paid, enteredBy, room] = l.slice(8).split('|').map((x) => x.trim());
  return { extRef, guestName, phone, roomType, checkIn, checkOut, amountPaise: Math.round(Number(total) * 100), paidPaise: Math.round(Number(paid) * 100), channel: 'Direct',
    enteredBy, roomLabels: room ? [room] : undefined, hold: /hold/i.test(m.subject ?? '') || undefined };
});

async function hostel() {
  const s = await setupBusiness();
  setReader('djubo', fake);
  await s.ok(s.owner.call('PUT', `${s.B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['X', 'XI', 'XII'] }] }));
  await s.ok(s.owner.call('PUT', `${s.B}/bookings/auto`, { from: '2026-01-01' }));
  // Money anyone but the booking team enters in Djubo needs a POS receipt (24 Nov 2026).
  await s.ok(s.owner.call('PUT', `${s.B}/bookings/booking-team`, { users: ['Sample Team'] }));
  const day = (await s.ok(s.owner.get('/me'))).business.shiftDay;
  const plus = (n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
  return { ...s, day, plus };
}

const sent = async (bid: string) => (await q("SELECT body FROM outbox WHERE business_id = ? AND kind = 'desk_advance' ORDER BY created_at, rowid", bid)).map((r: any) => JSON.parse(r.body));

describe('desk advances to Bookr', () => {
  it('sends each one with its booking and dates, again only when something changes', async () => {
    const s = await hostel();
    const { B, counter, owner, ok, day, plus, businessId } = s;
    await send(businessId, 'a1', `Booking DJ-D1 | Later Guest | 9800033333 | Deluxe | ${plus(5)} | ${plus(7)} | 6000 | 0 | Sample Team | X`);
    const bk = (await q("SELECT id FROM bookings WHERE ext_ref = 'DJ-D1' AND business_id = ?", businessId))[0].id;
    const r = await ok(counter.post(`${B}/desk-advances`, { bookingId: bk, payments: [{ mode: 'upi', amount: '2000', payAccountId: s.upiCompany }] }));
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(1);
    let m = await sent(businessId);
    expect(m[0]).toMatchObject({ v: 1, kind: 'advance', receiptNo: r.receipt.receiptNo, bookingNo: 'DJ-D1', reservationId: null, stayId: null,
      checkIn: plus(5), checkOut: plus(7), status: 'held', paymentId: expect.any(String), settlementId: expect.any(String), at: expect.any(Number) });
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(0);   // nothing changed

    // Dates moved in Djubo: sent again.
    await q("UPDATE bookings SET check_in = ?, check_out = ? WHERE id = ?", plus(6), plus(8), bk);
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(1);
    expect((await sent(businessId)).at(-1)).toMatchObject({ checkIn: plus(6), checkOut: plus(8), status: 'held' });

    // Checked in: applied, with the stay and its dates.
    await q("UPDATE bookings SET check_in = ?, check_out = ? WHERE id = ?", day, plus(2), bk);
    const stay = (await ok(counter.post(`${B}/stays`, { room: 'X', guestName: 'Later Guest', bookingId: bk }))).id;
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(1);
    m = await sent(businessId);
    expect(m.at(-1)).toMatchObject({ paymentId: m[0].paymentId, status: 'applied', stayId: stay, bookingNo: 'DJ-D1', checkIn: day, checkOut: plus(2) });

    // A deposit taken in house: its own line; cancelled later: sent as cancelled.
    const acc = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId;
    const dep = await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'deposit', payments: [{ mode: 'upi', amount: '500', payAccountId: s.upiCompany }] }));
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(1);
    expect((await sent(businessId)).at(-1)).toMatchObject({ kind: 'deposit', status: 'applied', stayId: stay, bookingNo: 'DJ-D1', receiptNo: dep.receipt.receiptNo });
    const sid = (await q('SELECT id FROM settlements WHERE receipt_no = ?', dep.receipt.receiptNo))[0].id;
    await ok(owner.post(`${B}/receipts/${sid}/cancel`, { reason: 'Typed twice' }));
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(1);
    expect((await sent(businessId)).at(-1)).toMatchObject({ kind: 'deposit', status: 'cancelled' });
    expect(await queueDeskAdvances(env.DB, businessId)).toBe(0);

    // Held in the outbox until Bookr stores them.
    expect((await q("SELECT count(*) AS n FROM outbox WHERE business_id = ? AND kind = 'desk_advance' AND sent_at IS NULL", businessId))[0].n).toBe(5);
  });
});
