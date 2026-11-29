// One night's rooms and their money (29 Nov 2026): which money paid each room's rent for a night. All names, rooms and
// amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, q, setupBusiness } from './helpers';

afterAll(dispose);
const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

describe('a night\'s rooms and their money', () => {
  it('shows each night\'s rent and what paid it: OTA, advance, desk; leaves out deposits, cancelled money and stand-in rents', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['101', '102', '103', '104'] },
      { name: 'Dorm', kind: 'dorms', dorms: [{ name: 'D', beds: 4, letters: true }] }] }));
    const today = (await ok(owner.get('/me'))).business.shiftDay;
    const night = add(today, -1);
    const t = Date.now();
    const booking = async (ref: string, guest: string, channel: string, from: string, to: string, amount: number, paid: number) => {
      const id = crypto.randomUUID();
      await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, room_type, check_in, check_out, status, amount_paise, paid_paise, channel, booked_at, created_at, updated_at)
        VALUES (?, ?, 'djubo', ?, ?, 'Deluxe', ?, ?, 'approved', ?, ?, ?, '2026-11-01 10:00', ?, ?)`, id, businessId, ref, guest, from, to, amount, paid, channel, t, t);
      return id;
    };
    const checkIn = async (room: string, guest: string, bookingId: string, rooms?: string[]) => {
      const stay = (await ok(counter.post(`${B}/stays`, { room, guestName: guest, bookingId, ...(rooms ? { rooms } : {}) }))).id;
      return { stay, acc: (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId as string };
    };
    const entry = (acc: string, kind: string, paise: number, note: string | null) => q(`INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, crypto.randomUUID(), businessId, acc, kind, paise, note, Date.now());

    // 101: prepaid on MakeMyTrip, ₹6,300 for 3 nights.
    await checkIn('101', 'Sample Ota Guest', await booking('DJ-N1', 'Sample Ota Guest', 'MAKE MY TRIP', add(today, -2), add(today, 1), 630_000, 630_000));
    // 102: direct, ₹9,000 for 4 nights, ₹5,000 advance to the booking team; a ₹7,450 deposit (not rent).
    const b102 = await checkIn('102', 'Sample Direct Guest', await booking('DJ-N2', 'Sample Direct Guest', 'Direct', add(today, -2), add(today, 2), 900_000, 500_000));
    await entry(b102.acc, 'deposit', -745_000, null);
    // 103: rent ₹1 in Djubo: a stand-in, not the real rent.
    await checkIn('103', 'Sample Unknown Guest', await booking('DJ-N3', 'Sample Unknown Guest', 'Direct', add(today, -1), add(today, 1), 100, 100));
    // 104: prepaid, left early today: tonight is paid but the room is empty.
    const b104 = await checkIn('104', 'Sample Early Guest', await booking('DJ-N4', 'Sample Early Guest', 'GOIBIBO', add(today, -2), add(today, 2), 800_000, 800_000));
    // Dorm D A + D B, one booking, ₹4,000 for 2 nights: ₹1,000 paid before the POS (typed as minus rent), the rest by UPI
    // at the desk; a cash receipt typed twice and cancelled.
    const dorm = await checkIn('D A', 'Sample Dorm Guest', await booking('DJ-N5', 'Sample Dorm Guest', 'Direct', add(today, -1), add(today, 1), 400_000, 0), ['D B']);
    await entry(dorm.acc, 'room_rent', -100_000, 'PAID 25 NOV');
    await ok(counter.post(`${B}/debtors/${dorm.acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'upi', amount: '3000', payAccountId: s.upiCompany }] }));
    await entry(dorm.acc, 'receipt', -50_000, null);
    await entry(dorm.acc, 'receipt', 50_000, 'Cancelled RCPT/X: Typed twice');

    const r = await ok(owner.get(`${B}/reports/rooms/night?day=${night}`));
    const by = (room: string) => r.bookings.find((x: any) => x.units.some((u: any) => u.name === room));
    // Prepaid to the OTA: the guest paid the site; its own kind, so it is never mistaken for money in hand.
    expect(by('101')).toMatchObject({ via: 'MakeMyTrip', nightPaise: 210_000, nightNo: 2, nights: 3, leftPaise: 0, unknown: false });
    expect(by('101').covered).toEqual([expect.objectContaining({ kind: 'ota', paise: 210_000, label: 'Prepaid to MakeMyTrip' })]);
    // The advance pays the first nights; the deposit is not rent.
    expect(by('102')).toMatchObject({ via: 'Direct', nightPaise: 225_000, leftPaise: 0, stayLeftPaise: 400_000 });
    expect(by('102').covered).toEqual([expect.objectContaining({ kind: 'adv', paise: 225_000 })]);
    // ₹1 for the stay: rent not known, nothing shown as owed.
    expect(by('103')).toMatchObject({ unknown: true, leftPaise: 0, covered: [] });
    // Two beds, one bill: the minus-rent payment is money, not less rent; the cancelled receipt counts for nothing.
    expect(by('D A').units.map((u: any) => u.name)).toEqual(['D A', 'D B']);
    expect(by('D A')).toMatchObject({ nightPaise: 200_000, rentPaise: 400_000, leftPaise: 0, stayLeftPaise: 0 });
    expect(by('D A').covered).toEqual([expect.objectContaining({ kind: 'desk', paise: 100_000, label: 'Paid before the POS (PAID 25 NOV)' }),
      expect.objectContaining({ kind: 'desk', paise: 100_000 })]);
    expect(by('D A').covered[1].label).toMatch(/^Desk · UPI · /);

    // Tonight (today): 102's advance runs out: ₹500 paid, ₹1,750 not yet. 104 left early: empty, but the night was paid.
    await q('UPDATE stays SET checked_out_at = ? WHERE id = ?', Date.now(), b104.stay);
    const tn = await ok(owner.get(`${B}/reports/rooms/night?day=${today}`));
    const t102 = tn.bookings.find((x: any) => x.units[0].name === '102');
    expect(t102).toMatchObject({ nightPaise: 225_000, leftPaise: 175_000 });
    expect(t102.covered).toEqual([expect.objectContaining({ kind: 'adv', paise: 50_000 })]);
    const t104 = tn.bookings.find((x: any) => x.units[0].name === '104');
    expect(t104).toMatchObject({ nightPaise: 200_000, leftPaise: 0 });
    expect(t104.leftEarly).toBeTruthy();
    expect(t104.units[0].slept).toBe(false);

    // Room revenue by day: a payment typed in as minus rent is not less rent (the dorm earns its full ₹2,000 a night).
    const rv = (await ok(owner.get(`${B}/reports/rooms?from=${night}&to=${night}`))).byDay.days[0];
    expect(rv.bedsPaise).toBe(200_000);
    // A night still to come is not shown.
    expect((await ok(owner.get(`${B}/reports/rooms/night?day=${add(today, 3)}`))).bookings).toEqual([]);
    expect((await counter.get(`${B}/reports/rooms/night?day=${night}`)).status).toBe(403);
  });
});
