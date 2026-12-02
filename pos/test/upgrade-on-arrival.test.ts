// A room changed on arrival (owner, 2 Dec 2026): reception marks the OTA booking No Show in Djubo, takes the difference
// and makes a new Direct booking. The POS reads the No Show, matches the new booking (same guest, same day, within 30
// minutes), keeps the OTA booking off Arrivals, and puts its rent and the OTA's payment on the new room's bill. When the
// OTA room was checked in by mistake, it is flagged and freed with one step. Names and numbers invented.
import { afterAll, describe, expect, it } from 'vitest';
import { noShowRef, noShowsFromMails } from '../src/upgrades';
import { dispose, env, q, setupBusiness } from './helpers';

afterAll(dispose);
const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

async function setup() {
  const s = await setupBusiness();
  const { B, owner, ok, businessId } = s;
  await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Boutique', kind: 'rooms', tables: ['XXIII'] }, { name: 'Hexa', kind: 'dorms', dorms: [{ name: 'VIII', beds: 6, letters: true }] }] }));
  const day = (await ok(owner.get('/me'))).business.shiftDay;
  const t = Date.now();
  const bk = async (id: string, ref: string, channel: string, labels: string, ci: string, co: string, amount: number, paid: number | null, made: number) => {
    await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, phone, room_type, room_labels, rooms, guests, check_in, check_out, status, amount_paise, paid_paise, channel, created_at, updated_at)
      VALUES (?, ?, 'djubo', ?, 'Sample Upgrader', '91- 9800055555', 'Mixed', ?, 1, 1, ?, ?, 'approved', ?, ?, ?, ?, ?)`, id, businessId, ref, labels, ci, co, amount, paid, channel, made, made);
    await q(`INSERT INTO inbound_mails (id, business_id, message_id, from_addr, subject, source, received_at, r2_key, status, created_at) VALUES (?, ?, ?, 'djubo@example.com', ?, 'djubo', ?, 'x', 'read', ?)`,
      `m-${id}`, businessId, `msg-${id}`, `Booking ${ref}`, made, made);
    await q(`INSERT INTO booking_versions (booking_id, mail_id, business_id, order_at, received_at, data, status) VALUES (?, ?, ?, ?, ?, ?, 'applied')`, id, `m-${id}`, businessId, made, made,
      JSON.stringify({ extRef: ref, roomLabels: labels.split(', '), checkIn: ci, checkOut: co, amountPaise: amount, paidPaise: paid, guests: 1 }));
  };
  const ota = crypto.randomUUID(); const up1 = crypto.randomUUID(); const up2 = crypto.randomUUID();
  await bk(ota, 'XOX9100001', 'MAKE MY TRIP', 'VIII A', day, add(day, 2), 143068, 143068, t - 86_400_000);
  const noShow = async (at: number) => q(`INSERT INTO inbound_mails (id, business_id, message_id, from_addr, subject, source, received_at, r2_key, status, created_at)
    VALUES (?, ?, ?, 'notifications@djubo.com', 'No Show - XOXO HOSTEL - XOX9100001', 'djubo', ?, 'x', 'ignored', ?)`, `ns-${at}`, businessId, `ns-${at}`, at, at);
  return { s, day, t, ota, up1, up2, bk, noShow };
}

describe('room changed on arrival', () => {
  it('reads the No Show subject', () => {
    expect(noShowRef('No Show - XOXO HOSTEL - XOX0022409')).toBe('XOX0022409');
    expect(noShowRef('Booking Confirmed - XOX0022409')).toBeNull();
  });

  it('keeps the OTA booking off Arrivals and puts its money on the new room\'s bill', async () => {
    const { s, day, t, ota, up1, up2, bk, noShow } = await setup();
    const { B, counter, ok, businessId } = s;
    await noShow(t - 60_000);
    await bk(up1, 'XOX9100002', 'Direct', 'XXIII', day, add(day, 1), 350000, 350000, t);
    await bk(up2, 'XOX9100003', 'Direct', 'XXIII', add(day, 1), add(day, 2), 0, null, t + 60_000);
    expect(await noShowsFromMails(env.DB, businessId)).toEqual(['XOX9100001']);
    expect((await q('SELECT upgraded_to, status FROM bookings WHERE id = ?', ota))[0]).toEqual({ upgraded_to: up1, status: 'cancelled' });
    let fd = await ok(counter.get(`${B}/frontdesk/today`));
    expect(fd.arrivals.map((x: any) => x.id)).not.toContain(ota);
    expect(fd.upgrades).toEqual([expect.objectContaining({ extRef: 'XOX9100001', toRef: 'XOX9100002', fromRooms: 'VIII A', toRooms: 'XXIII' })]);

    // Checked in to XXIII: the MakeMyTrip booking joins, its rent and payment on this bill.
    const stay = (await ok(counter.post(`${B}/stays`, { room: 'XXIII', guestName: 'Sample Upgrader', bookingId: up1 }))).id;
    const bill = await ok(counter.get(`${B}/stays/${stay}/bill`));
    expect(bill.rentPaise).toBe(350000 + 143068);
    expect(bill.bookings.find((k: any) => k.extRef === 'XOX9100001')).toMatchObject({ upgradedTo: up1, status: 'checked_in' });
    expect(bill.events.some((e: any) => e.kind === 'upgraded')).toBe(true);
    fd = await ok(counter.get(`${B}/frontdesk/today`));
    expect(fd.upgradeClashes).toEqual([]);
    expect(fd.missingBeds).toEqual([]);
  });

  it('frees an OTA room checked in by mistake, moving its money to the new room', async () => {
    const { s, day, t, ota, up1, bk, noShow } = await setup();
    const { B, counter, ok, businessId } = s;
    await bk(up1, 'XOX9100002', 'Direct', 'XXIII', day, add(day, 1), 350000, 350000, t);
    const real = (await ok(counter.post(`${B}/stays`, { room: 'XXIII', guestName: 'Sample Upgrader', bookingId: up1 }))).id;
    const wrong = (await ok(counter.post(`${B}/stays`, { room: 'VIII A', guestName: 'Sample Upgrader', bookingId: ota }))).id;
    await noShow(t + 30_000);
    await noShowsFromMails(env.DB, businessId);
    let fd = await ok(counter.get(`${B}/frontdesk/today`));
    expect(fd.upgradeClashes).toEqual([expect.objectContaining({ bookingId: ota, room: 'VIII A', toRoom: 'XXIII', toStayId: real })]);
    const r = await ok(counter.post(`${B}/bookings/${ota}/upgrade-move`, {}));
    expect(r).toMatchObject({ freed: 'VIII A', to: 'XXIII' });
    expect((await q('SELECT checked_out_at IS NOT NULL AS out FROM stays WHERE id = ?', wrong))[0].out).toBe(1);
    const sumOf = async (stayId: string) => (await q('SELECT coalesce(sum(e.amount_paise), 0) AS s FROM debtor_entries e JOIN debtor_accounts a ON a.id = e.account_id WHERE a.stay_id = ?', stayId))[0].s;
    expect(await sumOf(wrong)).toBe(0);
    const bill = await ok(counter.get(`${B}/stays/${real}/bill`));
    expect(bill.rentPaise).toBe(350000 + 143068);
    expect(bill.balancePaise).toBe(0);
    fd = await ok(counter.get(`${B}/frontdesk/today`));
    expect(fd.upgradeClashes).toEqual([]);
  });

  it('does not match a booking made long after the No Show, or for another guest', async () => {
    const { s, day, t, ota, up1, bk, noShow } = await setup();
    await noShow(t - 3 * 3_600_000);
    await bk(up1, 'XOX9100002', 'Direct', 'XXIII', day, add(day, 1), 350000, 350000, t);
    expect(await noShowsFromMails(env.DB, s.businessId)).toEqual([]);
    expect((await q('SELECT upgraded_to, dj_no_show_at IS NOT NULL AS ns FROM bookings WHERE id = ?', ota))[0]).toEqual({ upgraded_to: null, ns: 1 });
  });
});
