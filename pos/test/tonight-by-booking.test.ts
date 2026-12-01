// Tonight counted by booking, and extensions that join by themselves (owner, 1 Dec 2026). Hardly anyone booked fails to
// come and guests extend with an advance in Djubo, so tonight's Rooms report counts Djubo's bookings not checked in yet and
// extensions not joined yet; an extension for the very rooms the guest has joins the stay by itself. Invented data.
import { afterAll, describe, expect, it } from 'vitest';
import { autoExtend } from '../src/auto-extend';
import { roomNight } from '../src/routes/frontdesk';
import { loadBusiness } from '../src/util';
import { dispose, env, q, setupBusiness } from './helpers';

afterAll(dispose);
const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

describe('tonight by booking', () => {
  it('joins same-room extensions by themselves, leaves room changes and clashes to the desk, and counts the rest tonight', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['X', 'XI', 'XII'] },
      { name: 'Quad', kind: 'dorms', dorms: [{ name: 'IV', beds: 4, letters: true }] }] }));
    const today = (await ok(owner.get('/me'))).business.shiftDay;
    const party = (await ok(counter.post(`${B}/stays`, { room: 'IV C', rooms: ['IV B'], guestName: 'Sample Party', phone: '9800012121' }))).id;
    const mover = (await ok(counter.post(`${B}/stays`, { room: 'X', guestName: 'Sample Mover', phone: '9800013131' }))).id;
    await q('UPDATE stays SET check_in = ?, check_out_plan = ? WHERE business_id = ?', add(today, -1), today, businessId);
    const t = Date.now();
    const bk = async (ref: string, guest: string, phone: string, labels: string, amount: number, paid = amount, desk = 0) => {
      const id = crypto.randomUUID();
      await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, phone, room_type, room_labels, rooms, guests, check_in, check_out, status, amount_paise, paid_paise, desk_paid_paise, channel, created_at, updated_at)
        VALUES (?, ?, 'djubo', ?, ?, ?, 'Mixed', ?, 1, 2, ?, ?, 'approved', ?, ?, ?, 'Direct', ?, ?)`, id, businessId, ref, guest, phone, labels, today, add(today, 1), amount, paid, desk, t, t);
      return id;
    };
    const same = await bk('DJ-1', 'Sample Party', '9800012121', 'IV B, IV C', 120_000, 120_000, 120_000);
    const move = await bk('DJ-2', 'Sample Mover', '9800013131', 'XI', 200_000, 100_000);
    const arrive = await bk('DJ-3', 'Sample Arrival', '9800014141', 'XII', 300_000);

    // Before anything joins: tonight counts the party and the mover through their bookings, and the arrival.
    const b = await loadBusiness(env.DB, businessId);
    let n = await roomNight(env.DB, b, today);
    const pend = Object.fromEntries(n.bookings.filter((x) => x.pending).map((x) => [x.extRef, { kind: x.pending, units: x.units.map((u) => u.name).sort(), nowIn: x.nowIn }]));
    expect(pend).toEqual({ 'DJ-1': { kind: 'extension', units: ['IV B', 'IV C'], nowIn: 'IV B, IV C' }, 'DJ-2': { kind: 'extension', units: ['XI'], nowIn: 'X' },
      'DJ-3': { kind: 'arrival', units: ['XII'], nowIn: null } });
    expect(n.bookings.find((x) => x.extRef === 'DJ-2')!.leftPaise).toBe(100_000);   // half paid in Djubo: ₹1,000 still to take

    // Free tonight, rooms and beds apart: now X, XI, XII and IV B, IV C are held; after today's check-outs X frees up.
    const before = (await ok(counter.get(`${B}/frontdesk/today`))).stats;
    expect([before.freeNow, before.freeAfter]).toEqual([{ rooms: 0, beds: 2 }, { rooms: 1, beds: 2 }]);
    expect(before.freeing.map((x: any) => [x.room, x.guest])).toEqual([['X', 'Sample Mover'], ['IV A', null], ['IV D', null]]);

    // The same-room extension joins by itself; the room change and the arrival wait for the desk.
    expect(await autoExtend(env.DB, b)).toEqual(['DJ-1']);
    expect((await q('SELECT stay_id FROM bookings WHERE id IN (?, ?, ?) ORDER BY ext_ref', same, move, arrive)).map((x: any) => x.stay_id)).toEqual([party, null, null]);
    expect((await q('SELECT room, check_out_plan AS p FROM stays WHERE business_id = ? ORDER BY room', businessId)).map((x: any) => [x.room, x.p]))
      .toEqual([['IV B', add(today, 1)], ['IV C', add(today, 1)], ['X', today]]);
    expect((await q("SELECT sum(e.amount_paise) AS v FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id WHERE a.stay_id = ? AND e.kind = 'room_rent' AND e.booking_id = ?", party, same))[0].v).toBe(120_000);
    expect(await autoExtend(env.DB, b)).toEqual([]);   // once
    const fd = await ok(counter.get(`${B}/frontdesk/today`));
    expect(fd.autoExtended.length).toBeGreaterThan(0);

    // Tonight now: the party as stayed, still the mover's and the arrival's bookings; nothing twice.
    n = await roomNight(env.DB, b, today);
    const units = n.bookings.flatMap((x) => x.units.map((u) => u.name)).sort();
    expect(units).toEqual(['IV B', 'IV C', 'XI', 'XII']);
    // A booking marked "Did not arrive" drops out.
    await q('UPDATE bookings SET no_show_at = ? WHERE id = ?', Date.now(), arrive);
    expect((await roomNight(env.DB, b, today)).bookings.some((x) => x.extRef === 'DJ-3')).toBe(false);
    // A past night is as it was: no bookings added.
    expect((await roomNight(env.DB, b, add(today, -1))).bookings.some((x) => x.pending)).toBe(false);
    expect(mover).toBeTruthy();
  });

  it('never joins a booking that clashes (booked twice)', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Boutique', kind: 'rooms', tables: ['XX'] }] }));
    const today = (await ok(owner.get('/me'))).business.shiftDay;
    await ok(counter.post(`${B}/stays`, { room: 'XX', guestName: 'Sample Twice', phone: '9800015151' }));
    await q('UPDATE stays SET check_in = ?, check_out_plan = ? WHERE business_id = ?', add(today, -1), today, businessId);
    const t = Date.now();
    for (const ref of ['DJ-A', 'DJ-B']) await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, phone, room_type, room_labels, rooms, check_in, check_out, status, amount_paise, paid_paise, created_at, updated_at)
      VALUES (?, ?, 'djubo', ?, 'Sample Twice', '9800015151', 'Boutique', 'XX', 1, ?, ?, 'approved', 180000, 180000, ?, ?)`, crypto.randomUUID(), businessId, ref, today, add(today, 1), t, t);
    expect(await autoExtend(env.DB, await loadBusiness(env.DB, businessId))).toEqual([]);
  });
});
