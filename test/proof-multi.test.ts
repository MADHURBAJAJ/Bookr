// Booking advances on one screenshot, several screenshots on one advance, and search finding what already has a
// screenshot (POS session request, 4 Dec 2026). Invented data only; Claude is mocked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/claude', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/claude')>();
  return { ...real, readWithClaude: vi.fn() };
});

import { OcrError, readWithClaude } from '../src/claude';
import { runProofQueue, decide, decideAdvance } from '../src/proof';
import { app } from '../src/app';
import { shiftDayOf, addDays } from '../src/time';
import { businessWithAllRoles, Client, env, resetDb, sql } from './helpers';

const mocked = vi.mocked(readWithClaude);
vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const T = Date.now();
const DAY = shiftDayOf(T);
const reads = (rupees: string, utr = '400011112222', o: { status?: string; transfer?: 'upi' | 'bank' | null; payee?: string } = {}) => ({
  kind: 'upi', legible: 'clear', bill: null, card: null, unclear: [], transfer: o.transfer === undefined ? 'upi' : o.transfer,
  upi: { amount: rupees, date: null, time: null, utr, app: 'GPay', payer_name: null, payer_vpa: null, payer_bank: null,
    payee_name: 'Test Hostel', payee_vpa: o.payee ?? 'test@icici', status: (o.status ?? 'success') as 'success' },
}) as any;
const env2 = { ...env, ANTHROPIC_API_KEY: 'test' } as any;
const slip = (rupees: string, appr = 'A1B2C3', status: 'approved' | 'declined' = 'approved') => ({
  kind: 'card', legible: 'clear', bill: null, upi: null, unclear: [], transfer: null,
  card: { source: 'slip', amount: rupees, date: null, time: null, approval_code: appr, last4: '4321', status },
}) as any;

let bid: string;
let owner: Client, accountant: Client, staff: Client;
let key: string;
const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });
const who = (name = 'Ravi (test)', phone = '9000000001') => `businessId=${bid}&staff=${encodeURIComponent(name)}&staffPhone=${phone}`;
const sa = async (method: string, path: string, o: { body?: unknown; raw?: Uint8Array; type?: string; name?: string; k?: string } = {}) => {
  const sep = path.includes('?') ? '&' : '?';
  const res = await app.request(`/api${path}${sep}${who(o.name)}`, {
    method, headers: { Authorization: `Bearer ${o.k ?? key}`, ...(o.raw ? { 'Content-Type': o.type ?? 'image/png' } : o.body ? { 'Content-Type': 'application/json' } : {}) },
    ...(o.raw ? { body: o.raw as any } : o.body ? { body: JSON.stringify(o.body) } : {}),
  }, env);
  const text = await res.text();
  return { status: res.status, json: text && text.startsWith('{') ? JSON.parse(text) : null };
};
const add = (items: string[], how = 'upload', raw = PNG) => sa('POST', `/pos/staff-proof/uploads?items=${encodeURIComponent(items.join(','))}&how=${how}`, { raw });
/** A PNG told apart by its last byte, so a read can be answered by file however the parallel reads are ordered. */
const png = (n: number) => new Uint8Array([...PNG.slice(0, -1), n]);
const view = () => sa('GET', '/pos/staff-proof');

const settled = async (no: string, tenders: [string, number, string?][], paidAt: number, day = DAY, place: string | null = 'T4', guest: string | null = null) => {
  const msg = crypto.randomUUID();
  const id = 'pb-' + no;
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${T})`;
  const total = tenders.reduce((s, t) => s + t[1], 0);
  await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, printed_at, settled_at, shift_day, gross_paise, discount_paise,
      cgst_paise, sgst_paise, round_off_paise, total_paise, guest_name) VALUES (${id}, ${bid}, ${msg}, ${no}, 'Test Co', 1, ${place}, ${paidAt - 60_000}, ${paidAt}, ${day}, ${total * 100}, 0, 0, 0, 0, ${total * 100}, ${guest})`;
  let k = 0;
  for (const [mode, r, debtor] of tenders) {
    k++;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
      VALUES (${'l-' + id + k}, ${bid}, ${msg}, ${id}, ${'pay-' + id + k}, 'bill', ${mode}, ${r * 100}, ${r * 100}, ${debtor ?? null}, ${paidAt}, ${day})`;
  }
  return id;
};
const receipt = async (o: { no: string; rupees: number; name: string; phone?: string; at: number; mode?: string; kind?: string; extra?: Record<string, unknown> }) => {
  const paymentId = 'rp-' + o.no;
  const r = await pos([{ id: crypto.randomUUID(), kind: 'receipt', body: { kind: o.kind ?? 'receipt', receiptNo: o.no, at: o.at, account: { name: o.name, ...(o.phone ? { phone: o.phone } : {}) },
    payments: [{ paymentId, mode: o.mode ?? 'upi', amountPaise: o.rupees * 100, utr: 'UTR' + o.no.slice(-4) }], ...(o.extra ?? {}) } }]);
  expect(r.json.results[0]).toMatchObject({ result: 'stored' });
  return paymentId;
};
const advance = async (advanceId: string, rupees: number, more: Record<string, unknown> = {}) => {
  const r = await pos([{ id: crypto.randomUUID(), kind: 'booking_advance', body: { advanceId, bookingNo: 'XOX9' + advanceId.slice(0, 4), guestName: 'Test Guest (test)',
    guestPhone: '9100000000', stayFrom: addDays(DAY, 3), stayTo: addDays(DAY, 4), amountPaise: rupees * 100, takenBy: 'Booking Person (test)', takenByPhone: '',
    enteredAt: T - 60_000, ...more } }]);
  return r.json.results[0];
};

beforeEach(async () => {
  await resetDb();
  mocked.mockReset();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, accountant, entry_staff: staff } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

const shot = (id: string, raw: Uint8Array) => sa('POST', `/pos/staff-proof/uploads/${id}/shots?how=camera`, { raw });
const advOf = async (id: string) => (await view()).json.advances.find((a: any) => a.id === id);
const confirmed = async () => (await sa('GET', '/pos/advances/confirmed')).json.confirmed;
/** Answers each read by the PNG's last byte. */
const byFile = (m: Record<number, any>) => mocked.mockImplementation(async (_env: any, img: any) => ({ data: m[img.bytes[img.bytes.length - 1]], model: 'test' }));

describe('several bookings on one screenshot', () => {
  it('two that match: both confirmed, one receipt each with the same UTR and payee', async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await advance(a, 1500); await advance(b, 2500);
    expect((await add([`a:${a}`, 'b:x'])).json.error).toBe('Tick booking advances apart from bills and receipts.');
    const u = await add([`a:${a}`, `a:${b}`]);
    expect(u).toMatchObject({ status: 201, json: { tickedPaise: 400000 } });
    expect((await add([`a:${a}`])).status).toBe(409);
    mocked.mockResolvedValueOnce({ data: reads('4000', 'TWO1'), model: 'test' });
    await runProofQueue(env2);
    expect(await advOf(a)).toMatchObject({ status: 'confirmed', uploadId: u.json.id });
    expect(await advOf(b)).toMatchObject({ status: 'confirmed', uploadId: u.json.id });
    const c = (await confirmed()).sort((x: any, y: any) => x.amountPaise - y.amountPaise);
    expect(c.map((x: any) => [x.advanceId, x.amountPaise, x.utr, x.payee])).toEqual([[a, 150000, 'TWO1', 'test@icici'], [b, 250000, 'TWO1', 'test@icici']]);
  });

  it("two that don't: both pending with the bookings note; a Djubo correction on one makes them match", async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await advance(a, 1500); await advance(b, 2500);
    const u = await add([`a:${a}`, `a:${b}`]);
    mocked.mockResolvedValueOnce({ data: reads('4200', 'TWO2'), model: 'test' });
    await runProofQueue(env2);
    const note = 'Screenshot ₹4,200, bookings ₹4,000. Correct an amount in Djubo or add another screenshot.';
    expect(await advOf(a)).toMatchObject({ status: 'pending', note, uploadId: u.json.id, readPaise: 420000, shots: [{ amountPaise: 420000, status: 'read' }] });
    expect(await advOf(b)).toMatchObject({ status: 'pending', note, uploadId: u.json.id });
    expect(await confirmed()).toEqual([]);
    await advance(b, 2700);
    expect((await advOf(a)).status).toBe('confirmed');
    expect((await confirmed()).map((x: any) => x.amountPaise).sort()).toEqual([150000, 270000]);
  });

  it('one of two bookings cancelled: the other is compared alone', async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await advance(a, 1500); await advance(b, 2500);
    await add([`a:${a}`, `a:${b}`]);
    mocked.mockResolvedValueOnce({ data: reads('1500', 'TWO3'), model: 'test' });
    await runProofQueue(env2);
    expect((await advOf(a)).status).toBe('pending');
    await advance(b, 2500, { cancelled: true });
    expect((await advOf(a)).status).toBe('confirmed');
    expect((await confirmed()).map((x: any) => [x.advanceId, x.amountPaise])).toEqual([[a, 150000]]);
  });

  it('Wrong screenshot on a two-booking upload puts both back in Waiting', async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await advance(a, 1500); await advance(b, 2500);
    const u = await add([`a:${a}`, `a:${b}`]);
    mocked.mockResolvedValueOnce({ data: reads('900', 'TWO4'), model: 'test' });
    await runProofQueue(env2);
    expect((await sa('POST', `/pos/staff-proof/uploads/${u.json.id}/reason`, { body: { reason: 'wrong' } })).json.status).toBe('removed');
    expect([(await advOf(a)).status, (await advOf(b)).status]).toEqual(['waiting', 'waiting']);
  });
});

describe('several screenshots on one booking', () => {
  it('two that add up confirm it; the same screenshot twice does not count', async () => {
    const a = crypto.randomUUID();
    await advance(a, 5000);
    const u = await add([`a:${a}`], 'upload', png(1));
    byFile({ 1: reads('3000', 'PART1'), 2: reads('2000', 'PART2'), 3: reads('2000', 'PART2') });
    await runProofQueue(env2);
    expect(await advOf(a)).toMatchObject({ status: 'pending', note: 'Correct the amount in Djubo to ₹3,000.' });
    expect((await shot(u.json.id, png(2))).status).toBe(201);
    expect((await advOf(a)).status).toBe('reading');
    await runProofQueue(env2);
    expect(await advOf(a)).toMatchObject({ status: 'confirmed' });
    expect((await confirmed())[0]).toMatchObject({ advanceId: a, amountPaise: 500000 });

    const b = crypto.randomUUID();
    await advance(b, 4000);
    const v = await add([`a:${b}`], 'upload', png(4));
    byFile({ 4: reads('2000', 'PART4'), 5: reads('2000', 'PART4') });
    await runProofQueue(env2);
    await shot(v.json.id, png(5));
    await runProofQueue(env2);
    const x = await advOf(b);
    expect(x.status).toBe('needs');
    expect(x.note).toContain('Screenshot 2: The same UPI reference is on an earlier screenshot.');
    expect(x.shots).toHaveLength(2);
  });
});

describe('search finds what already has a screenshot', () => {
  it('a receipt in Needs you from yesterday, by guest, room, receipt number and its own amount', async () => {
    const pid = await receipt({ no: 'RCPT/26-27/0300', rupees: 1499, name: 'R.12 · Meera Test', phone: '+91 98200 33344', at: T - 86_400_000, extra: { account: { name: 'R.12 · Meera Test', kind: 'room', phone: '+91 98200 33344' } } });
    const day = (await sql`SELECT shift_day FROM pos_payment_lines WHERE payment_id = ${pid}`)[0].shift_day;
    await sql`UPDATE pos_payment_lines SET shift_day = ${addDays(DAY, -1)} WHERE payment_id = ${pid}`;
    expect(day).toBeTruthy();
    await settled('S1', [['upi', 1664]], T - 80_000_000, addDays(DAY, -1), 'T2', 'Meera Test');
    const u = await add([`r:${pid}`, 'b:pb-S1']);
    expect(u.status).toBe(201);
    mocked.mockResolvedValueOnce({ data: reads('3000', 'SRCH1'), model: 'test' });
    await runProofQueue(env2);
    for (const q of ['meera', 'R.12', '0300', '1499', '1664', '3000']) {
      const r = await sa('GET', `/pos/staff-proof/search?q=${encodeURIComponent(q)}`);
      const p = r.json.groups.flatMap((g: any) => g.proved);
      expect(p, q).toEqual([expect.objectContaining({ uploadId: u.json.id, status: 'needs', diffPaise: -16300, by: 'Ravi (test)',
        items: expect.arrayContaining([{ kind: 'receipt', no: 'RCPT/26-27/0300', place: 'R.12', guest: 'Meera Test', amountPaise: 149900, shiftDay: addDays(DAY, -1) }]) })]);
      expect(r.json.groups.flatMap((g: any) => g.items), q).toEqual([]);
    }
    // Wrong screenshot: it is back in the open items, no longer under proved.
    await sa('POST', `/pos/staff-proof/uploads/${u.json.id}/reason`, { body: { reason: 'wrong' } });
    const r = await sa('GET', '/pos/staff-proof/search?q=meera');
    expect(r.json.groups.flatMap((g: any) => g.proved)).toEqual([]);
    expect(r.json.groups.flatMap((g: any) => g.items).length).toBe(2);
  });
});
