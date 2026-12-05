import { afterAll, describe, expect, it } from 'vitest';
import { dispose, setupBusiness } from './helpers';

afterAll(dispose);

const SECTIONS = [
  { name: 'Private Rooms', kind: 'rooms', tables: ['Room 101', 'Room 102'] },
  { name: 'Dorms', kind: 'dorms', dorms: [{ name: 'Dorm A', beds: 2 }] },
];
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe('extra person and extra bed', () => {
  it('adds a person with an extra bed, each night its own price, charged as each night begins', async () => {
    const s = await setupBusiness();
    const B = s.B;
    await s.owner.put(`${B}/tables`, { sections: SECTIONS });
    const stay = (await s.counter.post(`${B}/stays`, { room: 'Room 101', guestName: 'Mr. Test Guest', phone: '9800003333' })).json.id;
    const today = (await s.counter.get(`${B}/stays/${stay}/bill`)).json.stay.checkIn;

    // The ID is needed, and a price for each night.
    expect((await s.counter.post(`${B}/stays/${stay}/people`, { name: 'Mr. Extra Person' })).status).toBe(400);
    const r = await s.counter.post(`${B}/stays/${stay}/people`, { name: 'Mr. Extra Person', idDoc: { type: 'Driving licence', last4: '4410' }, extraBed: true,
      nights: [{ night: today, price: '500' }, { night: addDays(today, 1), price: '500' }, { night: addDays(today, 2), price: '700' }] });
    expect(r.status).toBe(201);
    expect(r.json.people).toEqual([expect.objectContaining({ name: 'Mr. Extra Person', extraBed: true, idDocs: [{ type: 'Driving licence', last4: '4410' }] })]);
    expect(r.json.extraBeds.map((n: any) => [n.night, n.pricePaise, n.posted])).toEqual([[today, 50000, true], [addDays(today, 1), 50000, false], [addDays(today, 2), 70000, false]]);
    // Tonight is on the bill at once; the later nights wait for their own night.
    expect(r.json.lines.filter((l: any) => /^Extra bed/.test(l.note ?? '')).map((l: any) => l.amountPaise)).toEqual([50000]);
    expect(r.json.balancePaise).toBe(50000);

    // The same night twice is refused; a night taken off needs a manager.
    expect((await s.counter.post(`${B}/stays/${stay}/extra-beds`, { personId: r.json.people[0].id, nights: [{ night: today, price: '500' }] })).status).toBe(409);
    const later = r.json.extraBeds[2].id;
    expect((await s.counter.post(`${B}/stays/${stay}/extra-beds/${later}/remove`, { reason: 'Not used' })).status).toBe(403);
    const off = await s.counter.post(`${B}/stays/${stay}/extra-beds/${later}/remove`, { ...s.mgr, reason: 'Not used' });
    expect(off.json.extraBeds.length).toBe(2);
    // Tonight's taken off: a minus line on the bill.
    const off2 = await s.counter.post(`${B}/stays/${stay}/extra-beds/${r.json.extraBeds[0].id}/remove`, { ...s.mgr, reason: 'Guest shared' });
    expect(off2.json.balancePaise).toBe(0);

    // In the register with their own ID line.
    const reg = (await s.counter.get(`${B}/frontdesk/register?q=room 101`)).json.stays.find((x: any) => x.id === stay);
    expect(reg.people).toEqual([expect.objectContaining({ name: 'Mr. Extra Person', idDocs: [{ type: 'Driving licence', last4: '4410' }] })]);

    // Check-out: nights not begun are dropped, the person leaves too.
    expect((await s.counter.post(`${B}/stays/${stay}/check-out`, { ...s.mgr })).status).toBe(200);
    const after = (await s.counter.get(`${B}/stays/${stay}/bill`)).json;
    expect(after.extraBeds).toEqual([]);
    expect(after.people[0].leftAt).toBeTruthy();
  });

  it('tells housekeeping to set up and take away the extra bed, and shows "+1 extra" on the tile', async () => {
    const s = await setupBusiness();
    const B = s.B;
    await s.owner.put(`${B}/tables`, { sections: SECTIONS });
    const stay = (await s.counter.post(`${B}/stays`, { room: 'Room 102', guestName: 'Ms. Test Guest' })).json.id;
    const today = (await s.counter.get(`${B}/stays/${stay}/bill`)).json.stay.checkIn;
    await s.counter.post(`${B}/stays/${stay}/people`, { name: 'Ms. Extra Person', idDoc: { type: 'Aadhaar', last4: '1186' }, extraBed: true, nights: [{ night: today, price: '400' }] });
    const hk = (await s.counter.get(`${B}/frontdesk/housekeeping`)).json;
    expect(hk.extras).toEqual([expect.objectContaining({ room: 'Room 102', kind: 'set' })]);
    expect(hk.sections.flatMap((x: any) => x.rooms).find((r: any) => r.room === 'Room 102').extra).toMatchObject({ kind: 'set', n: 1 });
    const fd = (await s.counter.get(`${B}/frontdesk/today`)).json;
    expect(fd.inHouse.find((x: any) => x.id === stay).extraPeople).toBe(1);
    await s.counter.post(`${B}/debtors/${fd.inHouse.find((x: any) => x.id === stay).accountId}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '400' }] });
    expect((await s.counter.post(`${B}/stays/${stay}/check-out`, { ...s.mgr })).status).toBe(200);
    const hk2 = (await s.counter.get(`${B}/frontdesk/housekeeping`)).json;
    expect(hk2.extras).toEqual([expect.objectContaining({ room: 'Room 102', kind: 'remove' })]);
    // Once the room is inspected, the job is done.
    await s.counter.post(`${B}/frontdesk/housekeeping`, { rooms: ['Room 102'], status: 'clean' });
    await s.owner.post(`${B}/frontdesk/housekeeping`, { rooms: ['Room 102'], status: 'inspected' });
    expect((await s.counter.get(`${B}/frontdesk/housekeeping`)).json.extras).toEqual([]);
  });

  it('checks a guest in on an extra mattress in a full dorm', async () => {
    const s = await setupBusiness();
    const B = s.B;
    await s.owner.put(`${B}/tables`, { sections: SECTIONS });
    await s.counter.post(`${B}/stays`, { room: 'Dorm A · Bed 1', guestName: 'Guest One' });
    await s.counter.post(`${B}/stays`, { room: 'Dorm A · Bed 2', guestName: 'Guest Two' });
    const one = await s.counter.post(`${B}/stays`, { extraIn: 'Dorm A', guestName: 'Guest Three' });
    expect(one.status).toBe(201);
    const two = await s.counter.post(`${B}/stays`, { extraIn: 'Dorm A', guestName: 'Guest Four' });
    const stays = (await s.counter.get(`${B}/stays`)).json.stays.map((x: any) => x.room);
    expect(stays).toEqual(expect.arrayContaining(['Dorm A · extra 1', 'Dorm A · extra 2']));
    expect(two.status).toBe(201);
    expect((await s.counter.post(`${B}/stays`, { extraIn: 'No Such Dorm', guestName: 'Guest Five' })).status).toBe(400);
  });
});
