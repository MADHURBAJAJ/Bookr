// A room booked twice in Djubo (owner, 1 Dec 2026): two bookings with the same room on the same night are flagged red
// until one is cancelled; a dorm counts by its beds; the same guest, the same dates, two rooms, made close together is
// amber until someone taps "Checked, keep both". All names and numbers are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);
const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

describe('double bookings', () => {
  it('flags a room or bed booked twice, and the same guest twice in two rooms', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Boutique', kind: 'rooms', tables: ['XX', '204', '205'] },
      { name: 'Quad', kind: 'dorms', dorms: [{ name: 'II', beds: 4, letters: true }] }] }));
    const today = (await ok(owner.get('/me'))).business.shiftDay;
    const t0 = Date.now();
    const bk = async (ref: string, guest: string, labels: string, inDay: string, outDay: string, minutes = 0, deskPaid = 0, status = 'approved') => {
      const id = crypto.randomUUID();
      const t = t0 + minutes * 60_000;
      await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, phone, room_type, room_labels, rooms, check_in, check_out, status, amount_paise, paid_paise, desk_paid_paise, created_at, updated_at)
        VALUES (?, ?, 'djubo', ?, ?, '9800066666', 'Boutique', ?, 1, ?, ?, ?, 180000, 180000, ?, ?, ?)`, id, s.businessId, ref, guest, labels, inDay, outDay, status, deskPaid, t, t);
      return id;
    };
    const a = await bk('DJ-1', 'Mr.Sample Guest', 'XX', today, add(today, 1), 0, 180000);
    const b = await bk('DJ-2', 'Mr.Sample Guest', 'XX', today, add(today, 1), 4, 180000);
    await bk('DJ-0', 'Sample Gone', 'XX', today, add(today, 1), 1, 0, 'cancelled');                  // cancelled: never counts
    await bk('DJ-3', 'Sample Dorm One', 'II A', today, add(today, 2));
    await bk('DJ-4', 'Sample Dorm Two', 'II B', today, add(today, 2));                               // same dorm, other bed: fine
    await bk('DJ-5', 'Sample Dorm Three', 'II A', add(today, 1), add(today, 3), 30);                   // bed II A again from tomorrow
    const f = await bk('DJ-6', 'Ms. Sample Twin', '204', add(today, 1), add(today, 3));
    const g = await bk('DJ-7', 'Sample Twin', '205', add(today, 1), add(today, 3), 12);
    await bk('DJ-8', 'Sample Twin', '205', add(today, 5), add(today, 6), 20);                          // other dates: not a duplicate

    const fd = await ok(counter.get(`${B}/frontdesk/today`));
    const twice = fd.dupes.twice.map((x: any) => ({ rooms: x.rooms, night: x.night, refs: [x.a.extRef, x.b.extRef].sort(), paidBoth: x.paidBoth }));
    expect(twice).toEqual(expect.arrayContaining([
      { rooms: ['XX'], night: today, refs: ['DJ-1', 'DJ-2'], paidBoth: true },
      { rooms: ['II A'], night: add(today, 1), refs: ['DJ-3', 'DJ-5'], paidBoth: false },
    ]));
    expect(twice).toHaveLength(2);
    expect(fd.dupes.maybe).toEqual([expect.objectContaining({ minutes: 12, checkIn: add(today, 1) })]);
    expect([fd.dupes.maybe[0].a.id, fd.dupes.maybe[0].b.id].sort()).toEqual([f, g].sort());

    // On the room bill of the guest checked in on one of them; and on Daily check.
    const stay = (await ok(counter.post(`${B}/stays`, { room: 'XX', guestName: 'Mr.Sample Guest', phone: '9800066666', bookingId: a }))).id;
    expect((await ok(counter.get(`${B}/stays/${stay}/bill`))).dupes.map((x: any) => x.rooms)).toEqual([['XX']]);
    expect((await ok(owner.get(`${B}/reports/daily-check?day=${today}`))).dupes.twice).toHaveLength(2);

    // "Checked, keep both" stops the amber note; it never clears a red one.
    expect((await counter.post(`${B}/bookings/${f}/dup-ok`, { other: f })).status).toBe(400);
    await ok(counter.post(`${B}/bookings/${f}/dup-ok`, { other: g }));
    expect((await ok(counter.get(`${B}/frontdesk/today`))).dupes.maybe).toEqual([]);
    // The wrong one cancelled in Djubo: the red warning goes by itself.
    await q("UPDATE bookings SET status = 'cancelled' WHERE id = ?", b);
    expect((await ok(counter.get(`${B}/frontdesk/today`))).dupes.twice.map((x: any) => x.rooms)).toEqual([['II A']]);
  });
});
