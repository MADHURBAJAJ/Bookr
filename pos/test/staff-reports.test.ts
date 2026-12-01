// Reports in the Staff app (1 Dec 2026): only a person ticked for Reports sees them, each request checks the tick, the
// business is always the signed-in person's own, and the numbers are the PC reports' own. Also the two PC changes made with
// them: net sales after credit notes, and a cancelled dish never counted as waiting or late. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { Client, billed, dispose, q, setupBusiness } from './helpers';
import { groupKotCancels, sectionOf } from '../src/routes/staff-reports';

afterAll(dispose);

async function phone(businessId: string, mobile: string, pin: string) {
  const p = new Client();
  const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': '203.0.113.21' });
  if (r.status !== 200) throw new Error(JSON.stringify(r.json));
  return p;
}
const REPORTS = ['rooms', 'bookings', 'restaurant', 'money', 'arrivals', 'daily'];

describe('Reports in the Staff app', () => {
  it('needs the Reports tick, checked on every request, and shows only the person\'s own business', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const id = (await ok(owner.post(`${B}/servers`, { name: 'Sample Owner Phone', phone: '9800033301', pin: '614927', access: ['serve'] }))).id;
    expect((await new Client().get('/serve/reports/rooms')).status).toBe(401);           // not signed in
    const p = await phone(businessId, '9800033301', '614927');
    for (const r of REPORTS) expect((await p.get(`/serve/reports/${r}`)).status).toBe(403);
    await ok(owner.put(`${B}/servers/${id}`, { access: ['reports'] }));
    for (const r of REPORTS) expect((await p.get(`/serve/reports/${r}`)).status).toBe(200);   // same sign-in, at once
    expect((await ok(p.get('/serve/me'))).access).toEqual(['reports']);
    const today = (await ok(p.get('/serve/reports/rooms'))).today;
    const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    expect((await p.get(`/serve/reports/rooms?day=${add(today, 1)}`)).status).toBe(400);   // never ahead of today
    expect((await p.get(`/serve/reports/rooms?day=${add(today, -200)}`)).status).toBe(400);
    expect((await p.get('/serve/reports/rooms?day=yesterday')).status).toBe(400);
    expect((await ok(p.get(`/serve/reports/money?day=${add(today, -1)}`))).day).toBe(add(today, -1));

    // Another business's sales never show: the phone has no business to ask for, only its own sign-in's.
    const other = await setupBusiness();
    await billed(other, [['Masala Dosa', 3]]);
    const mine = await ok(p.get('/serve/reports/restaurant'));
    expect(mine.paid.bills).toBe(0);
    expect((await p.get(`/serve/reports/restaurant?businessId=${other.businessId}`)).json.paid.bills).toBe(0);

    // The tick taken away works at once.
    await ok(owner.put(`${B}/servers/${id}`, { access: ['serve'] }));
    expect((await p.get('/serve/reports/daily')).status).toBe(403);
  });

  it('Restaurant sales: the PC\'s Sales numbers, after credit notes, by section and payment mode, with tables open now', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Reader', phone: '9800033302', pin: '725381', access: ['reports'] }));
    const p = await phone(businessId, '9800033302', '725381');
    const a = await billed(s, [['Masala Dosa', 2], ['Beer 650 ml', 1]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [a.bill.id], payments: [{ mode: 'cash', amount: String(a.bill.totalPaise / 100) }] }));
    const b = await billed(s, [['Masala Chai', 3]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [b.bill.id], payments: [{ mode: 'upi', amount: String(b.bill.totalPaise / 100), payAccountId: s.upiCompany }] }));
    // The chai bill is given back in full: it comes off net sales, on the phone and on the PC.
    await ok(owner.post(`${B}/bills/${b.bill.id}/credit-note`, { full: true, reason: 'Sample refund', refundMode: 'upi' }));
    // A table still open with food sent.
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T9' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Butter Naan'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));

    const r = await ok(p.get('/serve/reports/restaurant'));
    const pc = await ok(owner.get(`${B}/reports/sales?from=${r.day}&to=${r.day}`));
    expect(r.paid).toEqual(pc.paid);
    expect(r.paid.netPaise).toBe(2 * 18000 + 32000 + 3 * 4000);
    expect(r.paid.creditNotePaise).toBe(3 * 4000);
    expect(r.paid.netAfterCreditNotesPaise).toBe(2 * 18000 + 32000);
    expect(r.items.map((i: any) => [i.name, i.section])).toEqual(expect.arrayContaining([['Masala Dosa', 'kitchen'], ['Beer 650 ml', 'bar']]));
    expect(r.byMode.map((m: any) => m.mode).sort()).toEqual(['cash', 'upi']);
    expect(r.bills).toHaveLength(2);
    expect(r.open).toEqual([expect.objectContaining({ place: 'T9', sentPaise: 2 * 6000 })]);
    expect(r.yesterday.netPaise).toBe(0);
  });

  it('sorts what sold into the owner\'s sections from the menu', () => {
    const at = (name: string, category: string, station = 'kitchen') => sectionOf({ name, category, station });
    expect(at('Sample Lager', 'Bar: Pegs, Beer & Wine', 'bar')).toBe('bar');
    expect(at('Sample Tonic', 'Bar: Pegs, Beer & Wine', 'bar')).toBe('bar');
    expect(at('Sample Energy Drink', 'Beverages')).toBe('bev');
    expect(at('Sample Smokes', 'Cigarettes')).toBe('smoke');
    expect(at('Hookah', 'Cocktails & Hookah', 'bar')).toBe('smoke');
    expect(at('Sample Cocktail', 'Cocktails & Hookah', 'bar')).toBe('bar');
    expect(at('Sample Can', 'Event: Club', 'bar')).toBe('bar');
    expect(at('Sample Dosa', 'Chaat & Dosa', 'bar')).toBe('kitchen');
    expect(at('Pool Table', 'Cocktails & Hookah', 'bar')).toBe('other');
    expect(at('Sample Kit', 'Room & Hotel')).toBe('other');
    expect(at('Sample Curry', 'Indian')).toBe('kitchen');
  });

  it('joins one dish cancelled one at a time into one line, and keeps the rest apart', () => {
    const t = Date.UTC(2026, 10, 30, 4, 0);
    const rows = [
      ...[0, 5, 9, 12].map((s) => ({ ref: 'T2 · 1 × Sample Paratha', amountPaise: 22900, reason: 'Guest Demand', by: 'Sample Manager', at: t + s * 1000 })),
      { ref: 'T2 · 1 × Sample Paratha', amountPaise: 22900, reason: 'Guest Demand', by: 'Sample Manager', at: t + 3_600_000 },   // an hour later: its own line
      { ref: 'T5 · 2 × Sample Kulcha', amountPaise: 39800, reason: 'Wrong item', by: 'Sample Manager', at: t + 20_000 },
    ];
    expect(groupKotCancels(rows)).toEqual([
      { place: 'T2', item: 'Sample Paratha', qty: 4, amountPaise: 91600, reason: 'Guest Demand', by: 'Sample Manager', at: t, taps: 4 },
      { place: 'T2', item: 'Sample Paratha', qty: 1, amountPaise: 22900, reason: 'Guest Demand', by: 'Sample Manager', at: t + 3_600_000, taps: 1 },
      { place: 'T5', item: 'Sample Kulcha', qty: 2, amountPaise: 39800, reason: 'Wrong item', by: 'Sample Manager', at: t + 20_000, taps: 1 },
    ]);
  });

  it('Money today and the Daily check: Day close\'s own money, and the Daily check\'s lists', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId, reasons, mgr } = s;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Reader', phone: '9800033303', pin: '836492', access: ['reports'] }));
    const p = await phone(businessId, '9800033303', '836492');
    const a = await billed(s, [['Masala Dosa', 1]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [a.bill.id], payments: [{ mode: 'cash', amount: String(a.bill.totalPaise / 100) }] }));
    // A dish cancelled after it went to the kitchen, one at a time.
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T4' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Butter Naan'], delta: 3 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const line = (await ok(counter.get(`${B}/orders/${o}`))).order.lines.find((l: any) => l.name === 'Butter Naan').id;
    for (let i = 0; i < 2; i++) await ok(counter.post(`${B}/orders/${o}/items`, { lineId: line, delta: -1, reasonId: reasons.kot_cancel, ...mgr }));

    const m = await ok(p.get('/serve/reports/money'));
    const day = await ok(owner.get(`${B}/shifts/${m.day}`));
    expect(m.cashInPaise).toBe(day.summary.cashInPaise);
    expect(m.payments).toEqual([expect.objectContaining({ mode: 'cash', kind: 'bill', amountPaise: a.bill.totalPaise })]);
    expect(m.team).toEqual([]);
    expect(m.closed).toBeNull();

    const d = await ok(p.get('/serve/reports/daily'));
    expect(d.kotCancels).toEqual([expect.objectContaining({ place: 'T4', item: 'Butter Naan', qty: 2, taps: 2 })]);
    expect(d.voidList).toEqual([]);
    expect(d.ncList).toEqual([]);
    expect(d.events).toBeUndefined();     // reprints are not on the phone
    expect(d.unpaid.map((u: any) => u.place)).toEqual(['T4']);
  });

  it('Rooms tonight: each room\'s money split into taken on the day and before it', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['101', '102'] }, { name: 'Dorm', kind: 'dorms', dorms: [{ name: 'D', beds: 2, letters: true }] }] }));
    await ok(owner.post(`${B}/servers`, { name: 'Sample Reader', phone: '9800033304', pin: '947153', access: ['reports'] }));
    const p = await phone(businessId, '9800033304', '947153');
    const today = (await ok(p.get('/serve/reports/rooms'))).today;
    const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    const t = Date.now();
    const booking = async (ref: string, guest: string, from: string, to: string, amount: number) => {
      const id = crypto.randomUUID();
      await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, room_type, check_in, check_out, status, amount_paise, paid_paise, channel, booked_at, created_at, updated_at)
        VALUES (?, ?, 'djubo', ?, ?, 'Deluxe', ?, ?, 'approved', ?, 0, 'Direct', ?, ?, ?)`, id, businessId, ref, guest, from, to, amount, `${today} 10:00`, t, t);
      return id;
    };
    // 101: two nights, ₹4,000; ₹2,000 paid at the desk yesterday, ₹2,000 today.
    const stay = (await ok(counter.post(`${B}/stays`, { room: '101', guestName: 'Sample Guest One', bookingId: await booking('DJ-R1', 'Sample Guest One', add(today, -1), add(today, 1), 400_000) }))).id;
    const acc = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId as string;
    // Yesterday's money (entries are never changed once written, so it goes in with yesterday's time), then today's.
    await q(`INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, at) VALUES (?, ?, ?, 'receipt', -200000, NULL, ?)`,
      crypto.randomUUID(), businessId, acc, Date.now() - 86_400_000);
    await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '2000' }] }));

    const r = await ok(p.get('/serve/reports/rooms'));
    const pc = await ok(owner.get(`${B}/reports/rooms/night?day=${r.day}`));
    expect(r.bookings).toHaveLength(pc.bookings.length);
    const g = r.bookings.find((x: any) => x.units === '101');
    expect(g).toMatchObject({ guest: 'Sample Guest One', night: 200_000, allBeds: false, roomsSlept: 1 });
    // Money pays the first nights first: yesterday's ₹2,000 paid last night, today's pays tonight.
    expect(g).toMatchObject({ deskToday: 200_000, deskEarlier: 0, due: 0 });
    const last = (await ok(p.get(`/serve/reports/rooms?day=${add(today, -1)}`))).bookings.find((x: any) => x.units === '101');
    expect(last).toMatchObject({ deskToday: 200_000, deskEarlier: 0 });   // taken on that day (yesterday)
    expect(r.avail).toEqual({ rooms: 2, beds: 2 });

    // Room bookings: made today, by source, and the nights ahead from the room chart.
    const bk = await ok(p.get('/serve/reports/bookings'));
    expect(bk.booked.map((x: any) => [x.guest, x.src, x.nights, x.amount])).toEqual([['Sample Guest One', 'desk', 2, 400_000]]);
    expect(bk.ahead).toHaveLength(7);
    // Arrivals and check-outs: tonight slept, the next 30 nights.
    const ar = await ok(p.get('/serve/reports/arrivals'));
    expect(ar.tonight).toEqual({ rooms: 1, beds: 0 });
    expect(ar.ahead).toHaveLength(30);
    expect(ar.tomorrowOut.map((x: any) => x.room)).toEqual(['101']);
  });
});

describe('Restaurant sales: food put on a room or on credit', () => {
  it('counts what was paid that day under how it was paid (room rent first); only what is unpaid stays room or credit', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId, mgr } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['201', '202'] }] }));
    await ok(owner.post(`${B}/servers`, { name: 'Sample Reader', phone: '9800033305', pin: '358204', access: ['reports'] }));
    const p = await phone(businessId, '9800033305', '358204');
    const today = (await ok(p.get('/serve/reports/rooms'))).today;
    const add = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    const t = Date.now();
    const booking = async (ref: string, guest: string, amount: number) => {
      const id = crypto.randomUUID();
      await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, room_type, check_in, check_out, status, amount_paise, paid_paise, channel, booked_at, created_at, updated_at)
        VALUES (?, ?, 'djubo', ?, ?, 'Deluxe', ?, ?, 'approved', ?, 0, 'Direct', ?, ?, ?)`, id, businessId, ref, guest, today, add(today, 1), amount, `${today} 10:00`, t, t);
      return id;
    };
    const room = async (no: string, guest: string, rent: number) => {
      const stay = (await ok(counter.post(`${B}/stays`, { room: no, guestName: guest, bookingId: await booking(`DJ-${no}`, guest, rent) }))).id;
      return (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId as string;
    };
    // 201: rent ₹2,000, a ₹180 dosa bill (₹189 with GST) put on the room; the guest pays ₹2,100 by UPI today:
    // ₹2,000 pays the rent, ₹100 of the food, ₹89 is still on the room bill.
    const a201 = await room('201', 'Sample Room Guest', 200_000);
    const f1 = await billed(s, [['Masala Dosa', 1]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [f1.bill.id], payments: [{ mode: 'room', amount: String(f1.bill.totalPaise / 100), debtorAccountId: a201 }] }));
    await ok(counter.post(`${B}/debtors/${a201}/receipts`, { kind: 'receipt', payments: [{ mode: 'upi', amount: '2100', payAccountId: s.upiCompany }] }));
    // 202: rent ₹1,500, food put on the room, nothing paid: all of it stays room.
    const a202 = await room('202', 'Sample Unpaid Guest', 150_000);
    const f2 = await billed(s, [['Masala Chai', 2]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [f2.bill.id], payments: [{ mode: 'room', amount: String(f2.bill.totalPaise / 100), debtorAccountId: a202 }] }));
    // Credit: a company's bill, paid in cash the same day.
    const f3 = await billed(s, [['Butter Naan', 3]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [f3.bill.id], payments: [{ mode: 'credit', amount: String(f3.bill.totalPaise / 100), newCredit: { name: 'Sample Travels', phone: '9800033399' } }], ...mgr }));
    const credit = (await q("SELECT account_id FROM debtor_entries WHERE bill_id = ? AND kind = 'charge'", f3.bill.id))[0].account_id;
    await ok(counter.post(`${B}/debtors/${credit}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: String(f3.bill.totalPaise / 100) }] }));

    const r = await ok(p.get('/serve/reports/restaurant'));
    const mode = (m: string) => r.byMode.find((x: any) => x.mode === m)?.paise ?? 0;
    expect(mode('upi')).toBe(10_000);
    expect(mode('room')).toBe(f1.bill.totalPaise - 10_000 + f2.bill.totalPaise);
    expect(mode('cash')).toBe(f3.bill.totalPaise);
    expect(mode('credit')).toBe(0);
    expect(r.bills.find((x: any) => x.billNo === f1.bill.billNo).pays).toBe(`upi:10000,room:${f1.bill.totalPaise - 10_000}`);
    // Who each bill was put on, for the Credit and Room bill lists.
    expect(r.bills.find((x: any) => x.billNo === f3.bill.billNo).toName).toBe('Sample Travels');
    expect(r.bills.find((x: any) => x.billNo === f2.bill.billNo).toName).toBe('202 · Sample Unpaid Guest');
    expect(r.bills.find((x: any) => x.billNo === f1.bill.billNo).toName).toBe('201 · Sample Room Guest');
    // The PC's Sales still shows how each bill was settled (room, credit); only the phone splits them.
    const pc = await ok(owner.get(`${B}/reports/sales?from=${r.day}&to=${r.day}`));
    expect(pc.byMode.map((m: any) => m.mode).sort()).toEqual(['credit', 'room']);
  });
});

describe('Daily check: Day close', () => {
  it('shows the day so far while it is open, and what the close saved once it closed (by itself or by hand)', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Reader', phone: '9800033306', pin: '462819', access: ['reports'] }));
    const p = await phone(businessId, '9800033306', '462819');
    // Today: one bill paid, one printed and not paid, a table still open.
    const a = await billed(s, [['Masala Dosa', 1]]);
    await ok(counter.post(`${B}/settlements`, { billIds: [a.bill.id], payments: [{ mode: 'cash', amount: String(a.bill.totalPaise / 100) }] }));
    const u = await billed(s, [['Masala Chai', 2]], {}, 'T7');
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T8' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Butter Naan'], delta: 2 }));
    const d = await ok(p.get('/serve/reports/daily'));
    expect(d.dayClose.closed).toBeNull();
    expect(d.dayClose.bills).toMatchObject({ printed: 2, settled: 1, voided: 0, first: a.bill.billNo, last: u.bill.billNo });
    expect(d.dayClose.bills.unpaid).toEqual([expect.objectContaining({ billNo: u.bill.billNo, place: 'T7', totalPaise: u.bill.totalPaise })]);
    expect(d.dayClose.left.orders).toEqual([{ place: 'T8', paise: 12_000 }]);
    expect(d.dayClose.todo).toEqual({ djuboNoMode: [], deskMissing: [], noRent: [], waitingRoom: [], notInDjubo: [] });
    expect(d.dayClose.money).toEqual({ tips: [], discountsAtPayment: { n: 0, paise: 0 }, cancelledReceipts: [] });
    expect(d.dayClose.closesAt).toBeGreaterThan(Date.now());

    // Yesterday closed by itself: what the close saved at that moment, not what is open now.
    const add = (x: string, n: number) => new Date(Date.parse(x) + n * 86_400_000).toISOString().slice(0, 10);
    const y = add(d.day, -1);
    const totals = { billed: [], tabs: [{ place: 'Sample Tab', guest: 'Sample Regular', since: add(y, -9), paise: 45_000, old: true }],
      carried: { openOrders: [{ place: 'T3', paise: 9_000 }], unpaidBills: [] }, tips: [], discountsAtPayment: { n: 0, paise: 0 },
      noRent: [{ room: '101', guestName: 'Sample Stayer', coveredTo: y }], waitingRoom: ['Sample Waiter'] };
    await q(`INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise, difference_reason, totals,
      closed_by, closed_at, counted_at, auto) VALUES (?, ?, ?, 0, '{}', 0, 0, 0, NULL, ?, NULL, ?, NULL, 1)`, crypto.randomUUID(), businessId, y, JSON.stringify(totals), Date.now() - 3_600_000);
    const c = (await ok(p.get(`/serve/reports/daily?day=${y}`))).dayClose;
    expect(c.closed).toMatchObject({ auto: true, by: null });
    expect(c.left).toEqual({ orders: [{ place: 'T3', paise: 9_000 }], tabs: [{ place: 'Sample Tab', guest: 'Sample Regular', since: add(y, -9), paise: 45_000, old: true }] });
    expect(c.todo.noRent).toEqual([{ room: '101', guest: 'Sample Stayer' }]);
    expect(c.todo.waitingRoom).toEqual(['Sample Waiter']);
  });
});

describe('a cancelled dish is never waiting or late', () => {
  it('takes a cancel off the KOT it cancelled, even when the dish is ordered again after', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, reasons, mgr } = s;
    const menu = await ok(owner.get(`${B}/menu`));
    const food = menu.categories.find((c: any) => c.name === 'Food');
    await ok(owner.put(`${B}/menu-categories/${food.id}`, { serveMins: 20 }));
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T6' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Masala Dosa'], delta: 4 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const line = (await ok(counter.get(`${B}/orders/${o}`))).order.lines.find((l: any) => l.name === 'Masala Dosa').id;
    for (let i = 0; i < 4; i++) await ok(counter.post(`${B}/orders/${o}/items`, { lineId: line, delta: -1, reasonId: reasons.kot_cancel, ...mgr }));
    // Ordered again on the same line: only the new 2 wait.
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Masala Dosa'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const day = (await ok(owner.get(`${B}/serving`))).shiftDay;
    const sv = (await ok(owner.get(`${B}/reports/daily-check?day=${day}`))).serving;
    expect(sv).toMatchObject({ timed: 1, waiting: 1 });
  });
});
