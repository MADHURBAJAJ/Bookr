// A group is one guest (1 Dec 2026): before 1 Dec, Continue could join a booking to a bed inside a group rather than its
// first room, leaving that booking and its money on the bed. The room bill and Beds missing read every bed of the group,
// and the bill lists each booking's changes email by email. All names and numbers invented.
import { afterAll, describe, expect, it } from 'vitest';
import { linkStay } from '../src/rooms';
import { diffBooking } from '../src/stay-bookings';
import { dispose, env, q, setupBusiness } from './helpers';

afterAll(dispose);
const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

describe('a group is one guest', () => {
  it('shows a booking joined to a bed inside the group, with its money, and counts its beds', async () => {
    const s = await setupBusiness();
    const { B, counter, ok, owner, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Dorm', kind: 'rooms', tables: ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'] }] }));
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const t = Date.now();
    const one = '00000000-0000-4000-8000-00000000d001';
    const two = '00000000-0000-4000-8000-00000000d002';
    await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, room_type, rooms, guests, check_in, check_out, amount_paise, paid_paise, status, created_at, updated_at, room_labels, channel)
      VALUES (?1, ?3, 'djubo', 'DJ-ONE', 'Sample Party', 'Dorm', 3, 3, ?4, ?5, 300000, 150000, 'approved', ?6, ?6, 'G1, G2, G5', 'Direct'),
             (?2, ?3, 'djubo', 'DJ-TWO', 'Sample Party', 'Dorm', 2, 2, ?4, ?5, 200000, 100000, 'approved', ?6, ?6, 'G3, G6', 'Direct')`, one, two, businessId, day, add(day, 1), t);
    // Two emails for the second booking: the bed changed, then the same email again (nothing changed).
    const v = async (mail: string, at: number, labels: string[], paid: number) => { await q(`INSERT INTO inbound_mails (id, business_id, message_id, from_addr, subject, source, received_at, r2_key, status, created_at)
      VALUES (?, ?, ?, 'djubo@example.com', 'Booking DJ-TWO', 'djubo', ?, 'x', 'read', ?)`, mail, businessId, `msg-${mail}`, at, at); await q(`INSERT INTO booking_versions (booking_id, mail_id, business_id, order_at, received_at, data, status)
      VALUES (?, ?, ?, ?, ?, ?, 'applied')`, two, mail, businessId, at, at, JSON.stringify({ extRef: 'DJ-TWO', guestName: 'Sample Party', roomLabels: labels, checkIn: day, checkOut: add(day, 1),
      guests: 2, amountPaise: 200000, paidPaise: paid, enteredBy: 'Sample Agent' })); };
    await v('m-1', t - 3000, ['G3', 'G4'], 100000);
    await v('m-2', t - 2000, ['G3', 'G6'], 100000);
    await v('m-3', t - 1000, ['G3', 'G6'], 100000);

    // The party is checked in to G1 with G2, then G3 and G4 are added; the second booking is joined to G3 (as Continue once did).
    const head = (await ok(counter.post(`${B}/stays`, { room: 'G1', rooms: ['G2'], guestName: 'Sample Party', bookingId: one }))).id;
    await ok(counter.post(`${B}/stays/${head}/add-beds`, { rooms: ['G3', 'G4'] }));
    const g3 = (await q("SELECT id FROM stays WHERE room = 'G3' AND business_id = ?", businessId))[0].id;
    await linkStay(env.DB, businessId, two, g3, false);

    // The bill shows both bookings, the second marked as kept on G3, and its rent counted.
    const bill = await ok(counter.get(`${B}/stays/${head}/bill`));
    expect(bill.bookings.map((k: any) => [k.extRef, k.bed])).toEqual([['DJ-ONE', null], ['DJ-TWO', 'G3']]);
    expect(bill.rentPaise).toBe(500_000);
    expect(bill.lines.filter((l: any) => l.kind === 'room_rent').map((l: any) => [l.bookingRef, l.bed])).toEqual([['DJ-ONE', null], ['DJ-TWO', 'G3']]);
    expect(bill.balancePaise).toBe(250_000);
    // A bed's own bill opens the group's.
    expect((await ok(counter.get(`${B}/stays/${g3}/bill`))).stay.id).toBe(head);
    // What changed: booked, then the bed G4 → G6; the repeated email adds nothing.
    expect(bill.events.map((e: any) => [e.extRef, e.kind, e.changes?.map((c: any) => `${c.what}: ${c.from} → ${c.to}`) ?? null]))
      .toEqual([['DJ-TWO', 'booked', null], ['DJ-TWO', 'changed', ['room: G3, G4 → G3, G6']]]);

    // Beds missing counts both bookings: 5 booked, 4 here.
    const mb = (await ok(counter.get(`${B}/frontdesk/today`))).missingBeds;
    expect(mb.map((x: any) => [x.room, x.booked, x.have, x.missing])).toEqual([['G1', 5, 4, 1]]);
  });

  it('says only what an email changed', () => {
    const a = { extRef: 'X', roomLabels: ['B 1'], checkIn: '2026-12-01', checkOut: '2026-12-02', guests: 1, amountPaise: 100000, paidPaise: 50000 };
    expect(diffBooking(a, { ...a })).toEqual([]);
    expect(diffBooking(a, { ...a, paidPaise: 100000, checkOut: '2026-12-03' }).map((c) => c.what)).toEqual(['dates', 'paid']);
  });
});
