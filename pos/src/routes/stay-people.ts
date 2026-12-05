// More people in a room than the one who checked in, and the extra bed (approved 5 Dec 2026, from the Extra person and
// extra bed mock). Each extra person has a name, phone and ID (last 4 only). An extra bed or mattress is charged only at
// the desk, never in Djubo: staff type the price, each night its own row and price; a night goes on the room bill when
// that night's shift begins (or at once, for a night already begun). Taking a night off needs a manager.
import { Hono, type Context } from 'hono';
import { all, newId, now, one, stmt, type DB } from '../../../src/db';
import { body, fail, isUuid, paise, text } from '../../../src/http';
import { approval, isManager, requireAction, requireStaff } from '../auth';
import { shiftDayAt } from '../billing';
import { audit, bizOf, clock } from '../util';
import { ID_TYPES, openStay, phoneKey, stayBill } from './settings';
import type { AppEnv } from '../types';

export const stayPeopleRoutes = new Hono<AppEnv>();
const B = '/businesses/:businessId';
stayPeopleRoutes.use(`${B}/*`, requireStaff);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const nightName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** The people and extra bed nights of a stay's bill, for the room bill. */
export async function peopleOf(db: DB, stayId: string) {
  const [people, nights] = await Promise.all([
    all<{ id: string; name: string; phone: string | null; id_docs: string | null; from_day: string; extra_bed: number; added_at: number; left_at: number | null; by: string | null }>(db,
      `SELECT p.id, p.name, p.phone, p.id_docs, p.from_day, p.extra_bed, p.added_at, p.left_at, st.name AS by FROM stay_people p LEFT JOIN staff st ON st.id = p.added_by
       WHERE p.stay_id = ? ORDER BY p.added_at`, stayId),
    all<{ id: string; personId: string | null; night: string; pricePaise: number; posted: number; removed: number }>(db,
      `SELECT id, person_id AS personId, night, price_paise AS pricePaise, entry_id IS NOT NULL AS posted, removed_at IS NOT NULL AS removed FROM extra_bed_nights
       WHERE stay_id = ? ORDER BY night`, stayId),
  ]);
  return {
    people: people.map((p) => ({ id: p.id, name: p.name, phoneLast4: p.phone ? p.phone.slice(-4) : null, idDocs: p.id_docs ? JSON.parse(p.id_docs) as { type: string; last4: string }[] : [],
      fromDay: p.from_day, extraBed: !!p.extra_bed, addedAt: p.added_at, leftAt: p.left_at, by: p.by })),
    extraBeds: nights.filter((n) => !n.removed).map((n) => ({ id: n.id, personId: n.personId, night: n.night, pricePaise: n.pricePaise, posted: !!n.posted })),
  };
}

/** Puts on the room bill each extra bed night that has begun (the shift of that night has started). */
export async function postExtraBeds(db: DB, bid: string, shiftStartHour: number, stayId?: string) {
  const today = shiftDayAt(now(), shiftStartHour);
  const due = await all<{ id: string; stay_id: string; night: string; price_paise: number; person: string | null; account_id: string; by_staff: string | null }>(db,
    `SELECT n.id, n.stay_id, n.night, n.price_paise, p.name AS person, d.id AS account_id, n.by_staff FROM extra_bed_nights n
       JOIN stays s ON s.id = n.stay_id JOIN debtor_accounts d ON d.stay_id = s.id LEFT JOIN stay_people p ON p.id = n.person_id
     WHERE n.business_id = ? AND n.entry_id IS NULL AND n.removed_at IS NULL AND n.night <= ? AND s.checked_out_at IS NULL ${stayId ? 'AND n.stay_id = ?' : ''}
     ORDER BY n.night LIMIT 200`, bid, today, ...(stayId ? [stayId] : []));
  if (!due.length) return 0;
  const t = now();
  await db.batch(due.flatMap((n) => {
    const eid = newId();
    return [
      stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, by_staff, at) VALUES (?, ?, ?, 'room_rent', ?, ?, ?, ?)",
        eid, bid, n.account_id, n.price_paise, `Extra bed · ${nightName(n.night)}${n.person ? ` · ${n.person}` : ''}`.slice(0, 120), n.by_staff, t),
      stmt(db, 'UPDATE extra_bed_nights SET entry_id = ? WHERE id = ? AND entry_id IS NULL', eid, n.id),
    ];
  }));
  return due.length;
}
/** Every business, from the 5-minute timer. */
export async function extraBedsAll(db: DB) {
  const bs = await all<{ id: string; shift_start_hour: number }>(db, "SELECT DISTINCT b.id, b.shift_start_hour FROM businesses b JOIN extra_bed_nights n ON n.business_id = b.id WHERE b.status = 'active' AND n.entry_id IS NULL AND n.removed_at IS NULL");
  for (const b of bs) await postExtraBeds(db, b.id, b.shift_start_hour);
}
/** At check-out: nights begun go on the bill first; nights not begun are dropped, and the extra people leave too. */
export async function closeExtras(db: DB, bid: string, shiftStartHour: number, stayId: string) {
  await postExtraBeds(db, bid, shiftStartHour, stayId);
}
export function leaveExtras(db: DB, stayIds: string[], t: number) {
  const J = JSON.stringify(stayIds);
  return [
    stmt(db, 'UPDATE extra_bed_nights SET removed_at = ? WHERE stay_id IN (SELECT value FROM json_each(?)) AND entry_id IS NULL AND removed_at IS NULL', t, J),
    stmt(db, 'UPDATE stay_people SET left_at = ? WHERE stay_id IN (SELECT value FROM json_each(?)) AND left_at IS NULL', t, J),
  ];
}

/** Nights and prices typed at the desk: [{night: 'YYYY-MM-DD', price: '500'}], each night once, from the stay's first day. */
function readNights(data: Record<string, unknown>, from: string) {
  const raw = Array.isArray(data.nights) ? (data.nights as Record<string, unknown>[]).slice(0, 60) : [];
  const seen = new Set<string>();
  const out = raw.map((r) => {
    const night = typeof r?.night === 'string' && DAY.test(r.night) ? r.night : fail(400, 'Each night needs its date.');
    if (night < from) fail(400, `${nightName(night)} is before the stay began.`);
    if (seen.has(night)) fail(400, `${nightName(night)} is twice.`);
    seen.add(night);
    const p = paise({ price: r.price }, 'price', `Price on ${nightName(night)}`);
    if (p <= 0 || p > 10_000_000) fail(400, `Type the extra bed price on ${nightName(night)}.`);
    return { night, pricePaise: p };
  });
  return out;
}

async function addNights(c: Context<AppEnv>, stayId: string, personId: string | null, nights: { night: string; pricePaise: number }[], staffId: string) {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const t = now();
  const clash = await all<{ night: string }>(db, `SELECT night FROM extra_bed_nights WHERE stay_id = ? AND coalesce(person_id, '') = ? AND removed_at IS NULL
    AND night IN (SELECT value FROM json_each(?))`, stayId, personId ?? '', JSON.stringify(nights.map((n) => n.night)));
  if (clash.length) fail(409, `An extra bed is already on ${clash.map((x) => nightName(x.night)).join(', ')}.`);
  return nights.map((n) => stmt(db, 'INSERT INTO extra_bed_nights (id, business_id, stay_id, person_id, night, price_paise, by_staff, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    newId(), bid, stayId, personId, n.night, n.pricePaise, staffId, t));
}

// Add a person to a room (on its bill's stay), with an extra bed or sharing a bed.
stayPeopleRoutes.post(`${B}/stays/:id/people`, requireAction('stays.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const b = bizOf(c);
  const s = await openStay(c, c.req.param('id'));
  if (s.checked_out_at) fail(409, 'This guest has checked out.');
  const data = await body(c);
  const name = text(data, 'name', 'Name', { max: 80 })!;
  const phone = phoneKey(data.phone);
  const d = (data.idDoc ?? {}) as Record<string, unknown>;
  const docs = d.type ? [{ type: ID_TYPES.includes(String(d.type)) ? String(d.type) : fail(400, 'Choose the ID type.'),
    last4: (String(d.last4 ?? d.number ?? '').replace(/[^0-9A-Za-z]/g, '').slice(-4).toUpperCase() || fail(400, 'Type the last 4 of the ID.')) as string }] : [];
  if (!docs.length) fail(400, 'Add the ID type and its last 4, as at check-in.');
  const today = clock(b).shiftDay;
  const from = typeof data.fromDay === 'string' && DAY.test(data.fromDay) ? data.fromDay : today;
  if (from < s.check_in) fail(400, 'That is before the stay began.');
  const extraBed = data.extraBed === true;
  const nights = extraBed ? readNights(data, s.check_in) : [];
  if (extraBed && !nights.length) fail(400, 'Type the extra bed price for at least one night.');
  const id = newId();
  const t = now();
  const staff = c.get('staff');
  await db.batch([
    stmt(db, 'INSERT INTO stay_people (id, business_id, stay_id, name, phone, id_docs, from_day, extra_bed, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, bid, s.id, name, phone, JSON.stringify(docs), from, extraBed ? 1 : 0, staff.id, t),
    ...(await addNights(c, s.id, id, nights, staff.id)),
    audit(db, bid, staff.id, 'stay.person_add', 'stays', s.id, null, { name, extraBed, nights: nights.map((n) => [n.night, n.pricePaise]) }),
  ]);
  await postExtraBeds(db, bid, b.shift_start_hour, s.id);
  return c.json(await stayBill(c, s.id), 201);
});

// More extra bed nights: for a person (an extension), or a bed on its own.
stayPeopleRoutes.post(`${B}/stays/:id/extra-beds`, requireAction('stays.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const s = await openStay(c, c.req.param('id'));
  if (s.checked_out_at) fail(409, 'This guest has checked out.');
  const data = await body(c);
  let personId: string | null = null;
  if (data.personId) {
    personId = typeof data.personId === 'string' && isUuid(data.personId) ? data.personId : fail(400, 'Choose the person.');
    if (!(await one(db, 'SELECT 1 FROM stay_people WHERE id = ? AND stay_id = ? AND business_id = ? AND left_at IS NULL', personId, s.id, bid))) fail(404, 'That person is not in this room.');
  }
  const nights = readNights(data, s.check_in);
  if (!nights.length) fail(400, 'Type the extra bed price for at least one night.');
  const staff = c.get('staff');
  await db.batch([
    ...(await addNights(c, s.id, personId, nights, staff.id)),
    ...(personId ? [stmt(db, 'UPDATE stay_people SET extra_bed = 1 WHERE id = ?', personId)] : []),
    audit(db, bid, staff.id, 'stay.extra_bed', 'stays', s.id, null, { personId, nights: nights.map((n) => [n.night, n.pricePaise]) }),
  ]);
  await postExtraBeds(db, bid, bizOf(c).shift_start_hour, s.id);
  return c.json(await stayBill(c, s.id), 201);
});

// An extra bed night taken off (not used): a manager approves. A night on the bill already is taken off the bill.
stayPeopleRoutes.post(`${B}/stays/:id/extra-beds/:nightId/remove`, requireAction('stays.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const s = await openStay(c, c.req.param('id'));
  if (s.checked_out_at) fail(409, 'This guest has checked out.');
  const nid = c.req.param('nightId');
  const n = isUuid(nid) ? await one<{ id: string; night: string; price_paise: number; entry_id: string | null }>(db,
    'SELECT id, night, price_paise, entry_id FROM extra_bed_nights WHERE id = ? AND stay_id = ? AND business_id = ? AND removed_at IS NULL', nid, s.id, bid) : null;
  if (!n) fail(404, 'That extra bed night is not on this bill.');
  const data = await body(c);
  const why = text(data, 'reason', 'Why', { max: 80 })!;
  const approver = await approval(c, data, 'Taking an extra bed night off', n.entry_id ? { key: 'rent_off', paise: n.price_paise } : undefined);
  const staff = c.get('staff');
  const t = now();
  await db.batch([
    stmt(db, 'UPDATE extra_bed_nights SET removed_at = ? WHERE id = ?', t, n.id),
    ...(n.entry_id ? [stmt(db, "INSERT INTO debtor_entries (id, business_id, account_id, kind, amount_paise, note, by_staff, at) VALUES (?, ?, ?, 'room_rent', ?, ?, ?, ?)",
      newId(), bid, s.account_id, -n.price_paise, `Extra bed off · ${nightName(n.night)} · ${why}${isManager(c) ? '' : ` · Approved by ${approver.name}`}`.slice(0, 120), staff.id, t)] : []),
    audit(db, bid, staff.id, 'stay.extra_bed_off', 'stays', s.id, null, { night: n.night, pricePaise: n.price_paise, reason: why }),
  ]);
  return c.json(await stayBill(c, s.id));
});

// A person leaves before the room's guest: their extra bed nights not begun are dropped.
stayPeopleRoutes.post(`${B}/stays/:id/people/:pid/leave`, requireAction('stays.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const s = await openStay(c, c.req.param('id'));
  const pid = c.req.param('pid');
  if (!isUuid(pid) || !(await one(db, 'SELECT 1 FROM stay_people WHERE id = ? AND stay_id = ? AND business_id = ? AND left_at IS NULL', pid, s.id, bid))) fail(404, 'That person is not in this room.');
  await postExtraBeds(db, bid, bizOf(c).shift_start_hour, s.id);
  const t = now();
  await db.batch([
    stmt(db, 'UPDATE stay_people SET left_at = ? WHERE id = ?', t, pid),
    stmt(db, 'UPDATE extra_bed_nights SET removed_at = ? WHERE person_id = ? AND entry_id IS NULL AND removed_at IS NULL', t, pid),
    audit(db, bid, c.get('staff').id, 'stay.person_left', 'stays', s.id, null, { personId: pid }),
  ]);
  return c.json(await stayBill(c, s.id));
});

export { nextDay };
