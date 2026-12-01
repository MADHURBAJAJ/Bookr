// Payment proof notes and threads (owner approved 1 Dec 2026; POS side fc8084e). Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/claude', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/claude')>();
  return { ...real, readWithClaude: vi.fn() };
});

import { app } from '../src/app';
import { addDays, shiftDayOf } from '../src/time';
import { businessWithAllRoles, Client, env, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2]);
const T = Date.now();
const DAY = shiftDayOf(T);

let bid: string;
let owner: Client, accountant: Client, staffClient: Client;
let key: string;
const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });
const who = (name: string, phone: string) => `businessId=${bid}&staff=${encodeURIComponent(name)}&staffPhone=${phone}`;
type Opts = { body?: unknown; raw?: Uint8Array; name?: string; phone?: string; k?: string };
const sa = async (method: string, path: string, o: Opts = {}) => {
  const sep = path.includes('?') ? '&' : '?';
  const res = await app.request(`/api${path}${sep}${who(o.name ?? 'Ravi (test)', o.phone ?? '9000000001')}`, {
    method, headers: { Authorization: `Bearer ${o.k ?? key}`, ...(o.raw ? { 'Content-Type': 'image/png' } : o.body ? { 'Content-Type': 'application/json' } : {}) },
    ...(o.raw ? { body: o.raw as any } : o.body ? { body: JSON.stringify(o.body) } : {}),
  }, env);
  const text = await res.text();
  return { status: res.status, json: text && text.startsWith('{') ? JSON.parse(text) : null, type: res.headers.get('Content-Type') as string | null };
};
const bookr = (c: Client, path: string, raw: Uint8Array<ArrayBuffer>) => c.upload(`/businesses/${bid}${path}`, raw, 'image/jpeg');

const settled = async (no: string, rupees: number) => {
  const msg = crypto.randomUUID();
  const id = 'pb-' + no;
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${T})`;
  await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, printed_at, settled_at, shift_day, gross_paise, discount_paise,
      cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${id}, ${bid}, ${msg}, ${no}, 'Test Co', 1, 'T4', ${T - 120_000}, ${T - 60_000}, ${DAY}, ${rupees * 100}, 0, 0, 0, 0, ${rupees * 100})`;
  await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
    VALUES (${'l-' + id}, ${bid}, ${msg}, ${id}, ${'pay-' + id}, 'bill', 'upi', ${rupees * 100}, ${rupees * 100}, ${T - 60_000}, ${DAY})`;
  return id;
};
const addProof = async (billId: string) => {
  const r = await sa('POST', `/pos/staff-proof/uploads?items=${encodeURIComponent('b:' + billId)}&how=camera`, { raw: PNG });
  expect(r.status).toBe(201);
  return r.json.id as string;
};
const advance = async (advanceId: string, rupees: number) => {
  const r = await pos([{ id: crypto.randomUUID(), kind: 'booking_advance', body: { advanceId, bookingNo: 'XOX9' + advanceId.slice(0, 4), guestName: 'Test Guest (test)',
    guestPhone: '9100000000', stayFrom: addDays(DAY, 3), stayTo: addDays(DAY, 4), amountPaise: rupees * 100, takenBy: 'Booking Person (test)', takenByPhone: '',
    enteredAt: T - 60_000 } }]);
  expect(r.json.results[0]).toMatchObject({ result: 'stored' });
};

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, accountant, entry_staff: staffClient } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

describe('notes and remarks', () => {
  it('staff write a note on a screenshot, kept apart from Bookr\'s reading note; it can be replaced and cleared', async () => {
    const id = await addProof(await settled('C1', 500));
    let r = await sa('POST', `/pos/staff-proof/uploads/${id}/note`, { body: { note: 'Guest paid from his brother\'s phone' } });
    expect(r).toMatchObject({ status: 200, json: { ok: true, staffNote: 'Guest paid from his brother\'s phone' } });
    let v = (await sa('GET', '/pos/staff-proof')).json;
    expect(v.threads).toBe(true);
    expect(v.reading[0]).toMatchObject({ id, staffNote: 'Guest paid from his brother\'s phone', note: null, remark: null, threadCount: 0, unread: 0 });
    r = await sa('POST', `/pos/staff-proof/uploads/${id}/note`, { body: { note: '  ' } });
    expect(r.json.staffNote).toBeNull();
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/note`, { body: { note: 'x'.repeat(201) } })).status).toBe(400);
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/note`, { body: {} })).status).toBe(400);
    expect((await sa('POST', `/pos/staff-proof/uploads/${crypto.randomUUID()}/note`, { body: { note: 'a' } })).status).toBe(404);
    v = (await owner.get(`/businesses/${bid}/proof`)).json;
    expect(v.reading[0]).toMatchObject({ id, staffNote: null });
  });

  it('a reason can carry a remark, saved with it', async () => {
    const id = await addProof(await settled('C2', 500));
    await sql`UPDATE proof_uploads SET read_status = 'read', status = 'needs', amount_paise = 30000, diff_paise = -20000 WHERE id = ${id}`;
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/reason`, { body: { reason: 'part_cash', remark: 'r'.repeat(201) } })).status).toBe(400);
    const r = await sa('POST', `/pos/staff-proof/uploads/${id}/reason`, { body: { reason: 'part_cash', remark: '₹200 in cash, in the drawer' } });
    expect(r).toMatchObject({ status: 200, json: { status: 'explained' } });
    const v = (await owner.get(`/businesses/${bid}/proof`)).json;
    expect(v.needs[0]).toMatchObject({ id, reason: 'part_cash', remark: '₹200 in cash, in the drawer' });
  });
});

describe('threads', () => {
  it('staff and Bookr talk on a screenshot: words, a photo, or both; unread counts each side\'s new messages', async () => {
    const id = await addProof(await settled('C3', 500));
    let r = await sa('POST', `/pos/staff-proof/uploads/${id}/thread`, { body: { text: 'Is this the right screenshot?' } });
    expect(r).toMatchObject({ status: 201, json: { from: 'staff', by: 'Ravi (test)', text: 'Is this the right screenshot?', photo: false } });

    // Bookr sees one unread; opening the thread marks it read.
    expect((await owner.get(`/businesses/${bid}/proof`)).json.reading[0]).toMatchObject({ threadCount: 1, unread: 1 });
    expect((await accountant.get(`/businesses/${bid}/proof`)).json.reading[0]).toMatchObject({ threadCount: 1, unread: 1 });
    let t = await owner.get(`/businesses/${bid}/proof/uploads/${id}/thread`);
    expect(t.json.messages).toEqual([expect.objectContaining({ from: 'staff', by: 'Ravi (test)', text: 'Is this the right screenshot?', photo: false })]);
    expect((await owner.get(`/businesses/${bid}/proof`)).json.reading[0]).toMatchObject({ unread: 0 });
    expect((await accountant.get(`/businesses/${bid}/proof`)).json.reading[0]).toMatchObject({ unread: 1 });   // each login reads for itself

    // The owner replies with a photo and words.
    const o = await owner.upload(`/businesses/${bid}/proof/uploads/${id}/thread?text=${encodeURIComponent('Yes, this one')}`, JPG, 'image/jpeg');
    expect(o.status).toBe(201);
    expect(o.json).toMatchObject({ from: 'bookr', text: 'Yes, this one', photo: true });
    const mid = o.json.id;

    // The staff member who wrote sees it unread; another staff member sees it too (everyone with Payment proof).
    expect((await sa('GET', '/pos/staff-proof')).json.reading[0]).toMatchObject({ threadCount: 2, unread: 1 });
    expect((await sa('GET', '/pos/staff-proof', { name: 'Sita (test)', phone: '9000000002' })).json.reading[0]).toMatchObject({ threadCount: 2, unread: 1 });
    const st = await sa('GET', `/pos/staff-proof/uploads/${id}/thread`);
    expect(st.json.messages.map((m: any) => [m.from, m.text ?? null, m.photo])).toEqual([['staff', 'Is this the right screenshot?', false], ['bookr', 'Yes, this one', true]]);
    expect((await sa('GET', '/pos/staff-proof')).json.reading[0]).toMatchObject({ unread: 0 });
    expect((await sa('GET', '/pos/staff-proof', { name: 'Sita (test)', phone: '9000000002' })).json.reading[0]).toMatchObject({ unread: 1 });

    // The photo, from both sides; a message without one is a 404.
    const p = await sa('GET', `/pos/staff-proof/uploads/${id}/thread/${mid}/photo`);
    expect(p).toMatchObject({ status: 200, type: 'image/jpeg' });
    expect((await owner.raw(`/businesses/${bid}/proof/uploads/${id}/thread/${mid}/photo`)).status).toBe(200);
    expect((await sa('GET', `/pos/staff-proof/uploads/${id}/thread/${st.json.messages[0].id}/photo`)).status).toBe(404);

    // Staff send a photo alone.
    r = await sa('POST', `/pos/staff-proof/uploads/${id}/thread`, { raw: PNG });
    expect(r).toMatchObject({ status: 201, json: { photo: true } });
    expect(r.json.text).toBeUndefined();
  });

  it('refuses empty, too long, a PDF, a wrong key, another business and someone without Payment proof', async () => {
    const id = await addProof(await settled('C4', 500));
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/thread`, { body: { text: '  ' } })).status).toBe(400);
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/thread`, { body: { text: 'x'.repeat(1001) } })).status).toBe(400);
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/thread`, { raw: PDF })).status).toBe(400);
    expect((await sa('GET', `/pos/staff-proof/uploads/${id}/thread`, { k: 'wrong' })).status).toBe(401);
    expect((await sa('GET', `/pos/staff-proof/uploads/${crypto.randomUUID()}/thread`)).status).toBe(404);
    expect((await staffClient.get(`/businesses/${bid}/proof/uploads/${id}/thread`)).status).toBe(403);
    const other = await businessWithAllRoles('Other (test)');
    expect((await other.clients.owner.get(`/businesses/${other.bid}/proof/uploads/${id}/thread`)).status).toBe(404);
    expect((await sql`SELECT COUNT(*) AS n FROM proof_messages`)[0].n).toBe(0);
  });

  it('a booking advance has its own thread, and its list carries the note and counts', async () => {
    await advance('adv-test-1', 4000);
    expect((await sa('GET', '/pos/staff-proof/advances/adv-nope/thread', { name: 'Booking Person (test)', phone: '9000000009' })).status).toBe(404);
    const r = await sa('POST', '/pos/staff-proof/advances/adv-test-1/thread', { body: { text: 'Guest will pay the rest at check-in' }, name: 'Booking Person (test)', phone: '9000000009' });
    expect(r.status).toBe(201);
    let v = (await owner.get(`/businesses/${bid}/proof`)).json;
    expect(v.advances[0]).toMatchObject({ id: 'adv-test-1', staffNote: null, threadCount: 1, unread: 1 });
    expect((await bookr(owner, '/proof/advances/adv-test-1/thread', JPG)).status).toBe(201);
    v = (await sa('GET', '/pos/staff-proof', { name: 'Booking Person (test)', phone: '9000000009' })).json;
    expect(v.advances[0]).toMatchObject({ threadCount: 2, unread: 1 });
  });
});
