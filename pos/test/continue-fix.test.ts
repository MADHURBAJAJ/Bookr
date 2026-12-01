// Extending a stay from a Djubo booking, fixed 1 Dec 2026 (owner): only the ticked beds run on, the rent goes on the bill
// of their group (never a bed inside a group), beds on two bills need the bill chosen, and several guests can move into one
// room together (the other beds are checked out). A party in two groups, like a real one on 1 Dec; names are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);
const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

describe('continuing a stay (fixed)', () => {
  it('extends only the ticked beds, rents the group\'s bill, and moves guests into one room together', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['X', 'XI'] },
      { name: 'Quad', kind: 'dorms', dorms: [{ name: 'I', beds: 4, letters: true }, { name: 'IV', beds: 4, letters: true }] },
      { name: 'Hexa', kind: 'dorms', dorms: [{ name: 'VIII', beds: 8, letters: true }] }] }));
    const today = (await ok(owner.get('/me'))).business.shiftDay;
    const g1 = (await ok(counter.post(`${B}/stays`, { room: 'VIII H', rooms: ['I D', 'IV A'], guestName: 'Sample Party', phone: '9800077777' }))).id;
    const g2 = (await ok(counter.post(`${B}/stays`, { room: 'IV C', rooms: ['IV B'], guestName: 'Sample Party', phone: '9800077777' }))).id;
    // They came yesterday and are due out today.
    await q('UPDATE stays SET check_in = ?, check_out_plan = ? WHERE guest_name = ?', add(today, -1), today, 'Sample Party');
    const stay = async (room: string) => (await q('SELECT id, checked_out_at AS out, check_out_plan AS plan, room FROM stays WHERE guest_name = ? AND room = ?', 'Sample Party', room))[0];
    const t = Date.now();
    const bk = async (ref: string, labels: string, amount: number) => {
      const id = crypto.randomUUID();
      await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, phone, room_type, room_labels, rooms, guests, check_in, check_out, status, amount_paise, paid_paise, created_at, updated_at)
        VALUES (?, ?, 'djubo', ?, 'Sample Party', '9800077777', 'Mixed', ?, 1, 2, ?, ?, 'approved', ?, ?, ?, ?)`, id, s.businessId, ref, labels, today, add(today, 1), amount, amount, t, t);
      return id;
    };
    const beds = await bk('DJ-58', 'IV B, IV C', 120_000);
    const room = await bk('DJ-59', 'X', 170_000);
    const arr = (await ok(counter.get(`${B}/bookings/arrivals`))).arrivals.find((a: any) => a.extRef === 'DJ-58');
    expect(arr.continues.map((x: any) => [x.room, x.billRoom]).sort()).toEqual([['I D', 'VIII H'], ['IV A', 'VIII H'], ['IV B', 'IV C'], ['IV C', 'IV C'], ['VIII H', 'VIII H']]);

    // Same beds: only IV B and IV C run on; the rent is on IV C's bill, not on a bed inside it.
    const ivb = await stay('IV B');
    const r1 = await ok(counter.post(`${B}/bookings/${beds}/continue`, { stays: [{ id: ivb.id }, { id: g2 }] }));
    expect(r1.stay.id).toBe(g2);
    expect((await q("SELECT sum(e.amount_paise) AS v FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id WHERE a.stay_id = ? AND e.kind = 'room_rent' AND e.booking_id = ?", g2, beds))[0].v).toBe(120_000);
    expect([(await stay('IV B')).plan, (await stay('IV C')).plan, (await stay('VIII H')).plan, (await stay('I D')).plan]).toEqual([add(today, 1), add(today, 1), today, today]);

    // Beds from two bills need the bill chosen; moving in together needs one bill.
    const id_ = await stay('I D');
    expect((await counter.post(`${B}/bookings/${room}/continue`, { stays: [{ id: g1 }, { id: (await stay('IV A')).id }, { id: ivb.id }] })).status).toBe(400);
    expect((await counter.post(`${B}/bookings/${room}/continue`, { stays: [{ id: g1 }, { id: ivb.id }], together: 'X', billStayId: g1 })).status).toBe(400);

    // Two guests (VIII H and I D) into Deluxe X together: VIII H's stay moves to X and keeps the bill; I D is checked out.
    const r2 = await ok(counter.post(`${B}/bookings/${room}/continue`, { stays: [{ id: id_.id }, { id: g1 }], together: 'X' }));
    expect(r2.stay).toMatchObject({ id: g1, room: 'X' });
    expect((await stay('X')).plan).toBe(add(today, 1));
    expect((await q('SELECT checked_out_at IS NOT NULL AS out FROM stays WHERE id = ?', id_.id))[0].out).toBe(1);
    expect((await q("SELECT status FROM room_status WHERE room = 'I D' AND business_id = ?", s.businessId))[0].status).toBe('dirty');
    expect((await stay('IV A')).plan).toBe(today);   // not in any booking tonight: due out today
    expect((await q("SELECT sum(e.amount_paise) AS v FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id WHERE a.stay_id = ? AND e.kind = 'room_rent' AND e.booking_id = ?", g1, room))[0].v).toBe(170_000);
  });
});
