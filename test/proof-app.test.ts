// Payment proof (30 Nov 2026): the XOXO Staff app calls Bookr through the POS key; desk staff tick UPI bills and receipts
// and add one screenshot, the booking team adds the screenshot for a Djubo booking advance. Invented data only; Claude
// is mocked.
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

describe('the desk list (Staff app)', () => {
  it('this shift: UPI bills and UPI receipts without proof, latest first; cash, card, credit and room are not listed', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    await settled('C2', [['cash', 300]], T - 40_000);
    await settled('C3', [['upi', 200], ['cash', 100]], T - 30_000);
    await settled('C4', [['credit', 900, 'Asha Rao (test)']], T - 20_000);
    await settled('C5', [['room', 700, 'R.12 Test Guest']], T - 15_000);
    await settled('C0', [['upi', 999]], T - 60_000, addDays(DAY, -1));
    await receipt({ no: 'RCPT/26-27/0001', rupees: 900, name: 'Asha Rao (test)', phone: '+91 98200 11122', at: T - 10_000 });
    await receipt({ no: 'RCPT/26-27/0002', rupees: 400, name: 'Cash guest (test)', at: T - 5_000, mode: 'cash' });
    const r = await view();
    expect(r.status).toBe(200);
    expect(r.json.waiting.map((i: any) => [i.kind, i.id, i.no, i.amountPaise])).toEqual([
      ['receipt', 'rp-RCPT/26-27/0001', 'RCPT/26-27/0001', 90000], ['bill', 'pb-C3', 'C3', 20000], ['bill', 'pb-C1', 'C1', 50000]]);
    expect(r.json.waiting[0]).toMatchObject({ label: 'Asha Rao (test)', phone: '9820011122', shiftDay: DAY });
    expect(r.json.advances).toEqual([]);
  });

  it('refuses a wrong key, and a Bookr staff login no longer has the Bookr screen', async () => {
    expect((await sa('GET', '/pos/staff-proof', { k: 'wrong' })).status).toBe(401);
    expect((await staff.get(`/businesses/${bid}/proof`)).status).toBe(403);
    expect((await accountant.get(`/businesses/${bid}/proof`)).status).toBe(200);
  });

  it('search is guest-wise, finds earlier shifts up to 7 days, and shows credit and room bills for information', async () => {
    await settled('C10', [['credit', 900, 'Asha Rao (test)']], T - 3 * 86400_000, addDays(DAY, -3));
    await settled('C11', [['upi', 450]], T - 2 * 86400_000, addDays(DAY, -2), 'Asha Rao (test)');
    await settled('C12', [['upi', 450]], T - 9 * 86400_000, addDays(DAY, -9));
    const pid = await receipt({ no: 'RCPT/26-27/0005', rupees: 900, name: 'Asha Rao (test)', phone: '9820011122', at: T - 1000 });
    for (const q of ['asha', '98200 11122', '0005']) {
      const r = await sa('GET', `/pos/staff-proof/search?q=${encodeURIComponent(q)}`);
      expect(r.json.groups).toHaveLength(1);
      const g = r.json.groups[0];
      expect(g.name).toBe('Asha Rao (test)');
      expect(g.items.map((i: any) => i.id)).toEqual(expect.arrayContaining([pid]));
      expect(g.owe).toEqual([expect.objectContaining({ info: true, tickable: false, no: 'C10', mode: 'credit', amountPaise: 90000 })]);
    }
    expect((await sa('GET', '/pos/staff-proof/search?q=C11')).json.groups[0].items[0]).toMatchObject({ no: 'C11', shiftDay: addDays(DAY, -2) });
    expect((await sa('GET', '/pos/staff-proof/search?q=C12')).json.groups).toEqual([]);
  });

  it('each item says its place and guest; search finds the amount typed as on the screenshot (1 Dec 2026)', async () => {
    await settled('C20', [['upi', 1020]], T - 30_000, DAY, 'OH 7', 'Sample Guest A (test)');
    await settled('C21', [['upi', 640]], T - 20_000, DAY, 'T2', null);
    const room = await receipt({ no: 'RCPT/26-27/0031', rupees: 1020, name: '204 · Sample Guest B (test)', at: T - 10_000,
      extra: { account: { kind: 'room', name: '204 · Sample Guest B (test)' } } });
    const credit = await receipt({ no: 'RCPT/26-27/0032', rupees: 300, name: 'Test Traders (test)', at: T - 5_000, extra: { account: { kind: 'credit', name: 'Test Traders (test)' } } });
    const w = (await view()).json.waiting;
    const by = (id: string) => w.find((i: any) => i.id === id);
    expect(by('pb-C20')).toMatchObject({ place: 'OH 7', guest: 'Sample Guest A (test)', label: 'OH 7' });
    expect(by('pb-C21')).toMatchObject({ place: 'T2', guest: null, label: 'T2' });
    expect(by(room)).toMatchObject({ place: '204', guest: 'Sample Guest B (test)', label: '204 · Sample Guest B (test)' });
    expect(by(credit)).toMatchObject({ place: null, guest: 'Test Traders (test)' });

    for (const q of ['1020', '1,020', '₹1020', '₹ 1,020.00']) {
      const ids = (await sa('GET', `/pos/staff-proof/search?q=${encodeURIComponent(q)}`)).json.groups.flatMap((g: any) => g.items.map((i: any) => i.id)).sort();
      expect(ids).toEqual(['pb-C20', room].sort());
    }
    expect((await sa('GET', '/pos/staff-proof/search?q=640')).json.groups.flatMap((g: any) => g.items.map((i: any) => i.no))).toEqual(['C21']);
    expect((await sa('GET', '/pos/staff-proof/search?q=999')).json.groups).toEqual([]);
    expect((await sa('GET', '/pos/staff-proof/search?q=sample guest a')).json.groups[0]).toMatchObject({ name: 'Sample Guest A (test)' });
  });
});

describe('desk screenshots', () => {
  it('matched, round-off, and a difference that asks why; the accountant closes it in Bookr', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    await settled('C2', [['upi', 300]], T - 40_000);
    await settled('C3', [['upi', 1000]], T - 30_000);
    const a = await add(['b:pb-C1', 'b:pb-C2'], 'camera');
    expect(a).toMatchObject({ status: 201, json: { tickedPaise: 80000 } });
    expect((await add(['b:pb-C1'])).status).toBe(409);
    await add(['b:pb-C3'], 'upload', png(9));
    expect((await view()).json.reading).toHaveLength(2);
    expect((await sql`SELECT created_by, staff_name, staff_phone FROM proof_uploads WHERE id = ${a.json.id}`)[0]).toEqual({ created_by: null, staff_name: 'Ravi (test)', staff_phone: '9000000001' });

    const byFile = async (_e: unknown, f: { bytes: Uint8Array }) => ({ data: f.bytes.at(-1) === 9 ? reads('1030', '222') : reads('800', '111'), model: 'test' });
    mocked.mockImplementationOnce(byFile as any).mockImplementationOnce(byFile as any);
    expect(await runProofQueue(env2)).toEqual({ read: 2, failed: 0 });
    let r = await view();
    expect(r.json.waiting).toEqual([]);
    expect(r.json.done.map((u: any) => [u.status, u.diffPaise, u.items.map((i: any) => i.no), u.by])).toEqual(expect.arrayContaining([
      ['matched', 0, ['C1', 'C2'], 'Ravi (test)'], ['roundoff', 3000, ['C3'], 'Ravi (test)']]));

    await settled('C4', [['upi', 1000]], T - 20_000);
    const c = await add(['b:pb-C4']);
    mocked.mockResolvedValueOnce({ data: reads('1200', '333'), model: 'test' });
    await runProofQueue(env2);
    r = await view();
    expect(r.json.needs).toEqual([expect.objectContaining({ id: c.json.id, status: 'needs', diffPaise: 20000, amountPaise: 120000 })]);
    expect((await sa('POST', `/pos/staff-proof/uploads/${c.json.id}/reason`, { body: { reason: 'tip' } })).json).toEqual({ ok: true, status: 'explained' });
    expect((await view()).json.needs).toEqual([]);
    expect((await accountant.get(`/businesses/${bid}/proof`)).json.needs.map((u: any) => [u.status, u.reason])).toEqual([['explained', 'tip']]);
    expect((await accountant.post(`/businesses/${bid}/proof/uploads/${c.json.id}/close`, { note: 'Tip to staff' })).json).toEqual({ ok: true });
    expect((await accountant.get(`/businesses/${bid}/proof`)).json.needs).toEqual([]);
    expect((await sa('GET', `/pos/staff-proof/uploads/${c.json.id}/file`)).status).toBe(200);
  });

  it('a wrong screenshot puts its ticks back; a UTR seen before needs a look', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    await settled('C2', [['upi', 700]], T - 40_000);
    const a = await add(['b:pb-C1']);
    mocked.mockResolvedValueOnce({ data: reads('250', '999'), model: 'test' });
    await runProofQueue(env2);
    expect((await view()).json.needs[0]).toMatchObject({ diffPaise: -25000 });
    expect((await sa('POST', `/pos/staff-proof/uploads/${a.json.id}/reason`, { body: { reason: 'wrong' } })).json.status).toBe('removed');
    const back = (await view()).json.waiting;
    expect(back.map((i: any) => i.no)).toEqual(['C2', 'C1']);
    const marked = (await sql`SELECT reason_by, reason_at FROM proof_uploads WHERE id = ${a.json.id}`)[0] as any;
    expect(marked.reason_by).toBeTruthy();
    expect(back[1]).toMatchObject({ wrongBy: marked.reason_by, wrongAt: Number(marked.reason_at) });
    expect(back[0].wrongBy).toBeUndefined();

    const b = await add(['b:pb-C1']);
    const c = await add(['b:pb-C2'], 'upload', png(9));
    await sql`UPDATE proof_uploads SET created_at = created_at + 1 WHERE id = ${c.json.id}`;   // c is the later one, even within one millisecond
    const byFile = async (_e: unknown, f: { bytes: Uint8Array }) => ({ data: f.bytes.at(-1) === 9 ? reads('700', '555') : reads('500', '555'), model: 'test' });
    mocked.mockImplementationOnce(byFile as any).mockImplementationOnce(byFile as any);
    await runProofQueue(env2);
    const st = Object.fromEntries((await sql`SELECT id, status, read_note FROM proof_uploads`).map((x: any) => [x.id, x]));
    expect(st[b.json.id].status).toBe('matched');
    expect(st[c.json.id]).toMatchObject({ status: 'needs', read_note: 'The same UPI reference is on an earlier screenshot.' });

    expect(decide({ amountPaise: 50000, failed: true, kind: 'upi', notes: [] }, 50000, false).status).toBe('needs');
    expect(decide({ amountPaise: 50000, failed: false, kind: 'other', notes: [] }, 50000, false).status).toBe('needs');
    expect(decide({ amountPaise: 55000, failed: false, kind: 'upi', notes: [] }, 50000, false)).toEqual({ status: 'roundoff', diff: 5000, note: null });
    expect(decide({ amountPaise: 55100, failed: false, kind: 'upi', notes: [] }, 50000, false).status).toBe('needs');
  });

  it('reading that fails three times needs a look; a busy reader does not count', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    const a = await add(['b:pb-C1']);
    mocked.mockRejectedValueOnce(new OcrError(503, 'Busy', true));
    await runProofQueue(env2);
    expect((await sql`SELECT read_status, read_tries FROM proof_uploads`)[0]).toEqual({ read_status: 'waiting', read_tries: 0 });
    for (let k = 0; k < 3; k++) { mocked.mockRejectedValueOnce(new OcrError(502, 'Could not read')); await runProofQueue(env2); }
    expect((await sql`SELECT read_status, status FROM proof_uploads WHERE id = ${a.json.id}`)[0]).toEqual({ read_status: 'failed', status: 'needs' });
  });

  it('refuses what is not in the list, a file that is not an image, and a missing staff name', async () => {
    await settled('C1', [['cash', 500]], T - 50_000);
    await settled('C2', [['credit', 500, 'Asha Rao (test)']], T - 40_000);
    await settled('C3', [['upi', 500]], T - 30_000);
    expect((await add(['b:pb-C1'])).status).toBe(409);
    expect((await add(['b:pb-C2'])).status).toBe(409);
    expect((await add(['r:nope'])).status).toBe(409);
    expect((await add([])).status).toBe(400);
    expect((await sa('POST', '/pos/staff-proof/uploads?items=b:pb-C3', { raw: new Uint8Array([1, 2, 3]) })).status).toBe(400);
    expect((await sa('POST', '/pos/staff-proof/uploads?items=b:pb-C3', { raw: PNG, name: '' })).status).toBe(400);
    expect(Number((await sql`SELECT count(*) AS n FROM proof_uploads`)[0].n)).toBe(0);
  });
});

describe('booking advances (Djubo)', () => {
  it('exact match confirms; the POS issues the receipt, which never shows on the desk list', async () => {
    const id = crypto.randomUUID();
    expect(await advance(id, 2250)).toMatchObject({ result: 'stored' });
    let v = await view();
    expect(v.json.advances).toEqual([expect.objectContaining({ kind: 'advance', id, guestName: 'Test Guest (test)', amountPaise: 225000, status: 'waiting',
      stayFrom: addDays(DAY, 3), stayTo: addDays(DAY, 4) })]);
    expect((await add([`a:${id}`, 'b:x'])).status).toBe(400);
    const u = await add([`a:${id}`]);
    expect(u).toMatchObject({ status: 201, json: { tickedPaise: 225000 } });
    expect((await view()).json.advances[0]).toMatchObject({ status: 'reading', uploadId: u.json.id });
    expect((await view()).json.reading).toEqual([]);
    mocked.mockResolvedValueOnce({ data: reads('2250', 'ADV1', { payee: 'test@icici' }), model: 'test' });
    await runProofQueue(env2);
    v = await view();
    // The Done tab opens the screenshot (2 Dec 2026).
    expect(v.json.advances[0]).toMatchObject({ status: 'confirmed', mode: 'upi', uploadId: u.json.id });
    const conf = await sa('GET', '/pos/advances/confirmed');
    expect(conf.json.confirmed).toEqual([expect.objectContaining({ advanceId: id, amountPaise: 225000, mode: 'upi', payee: 'test@icici', utr: 'ADV1' })]);

    await receipt({ no: 'RCPT/26-27/0100', rupees: 2250, name: 'Test Guest (test)', at: T, kind: 'advance',
      extra: { advanceId: id, source: 'djubo', takenBy: 'Booking Person (test)', takenByPhone: '' } });
    expect((await sa('GET', '/pos/advances/confirmed')).json.confirmed).toEqual([]);
    v = await view();
    expect(v.json.waiting).toEqual([]);
    expect(v.json.advances[0].status).toBe('confirmed');
    expect((await sql`SELECT receipt_no FROM pos_booking_advances`)[0].receipt_no).toBe('RCPT/26-27/0100');
  });

  it('any difference waits for Djubo; the corrected amount confirms against the same screenshot', async () => {
    const id = crypto.randomUUID();
    await advance(id, 2000);
    const u = await add([`a:${id}`]);
    mocked.mockResolvedValueOnce({ data: reads('2010', 'ADV2'), model: 'test' });
    await runProofQueue(env2);
    let a = (await view()).json.advances[0];
    expect(a).toMatchObject({ status: 'pending', note: 'Correct the amount in Djubo to ₹2,010.', uploadId: u.json.id });
    expect((await sa('GET', '/pos/advances/confirmed')).json.confirmed).toEqual([]);
    expect((await sa('POST', `/pos/staff-proof/uploads/${u.json.id}/reason`, { body: { reason: 'tip' } })).status).toBe(400);
    await advance(id, 2010);
    a = (await view()).json.advances[0];
    expect(a).toMatchObject({ status: 'confirmed', amountPaise: 201000 });
    expect((await sa('GET', '/pos/advances/confirmed')).json.confirmed[0]).toMatchObject({ advanceId: id, amountPaise: 201000 });
    // Changed again before the receipt: pending again, and off the confirmed list.
    await advance(id, 2500);
    expect((await view()).json.advances[0]).toMatchObject({ status: 'pending', note: 'Correct the amount in Djubo to ₹2,010.' });
    expect((await sa('GET', '/pos/advances/confirmed')).json.confirmed).toEqual([]);
  });

  it('a bank transfer slip; wrong screenshot; cancelled advances leave the list', async () => {
    const id = crypto.randomUUID();
    await advance(id, 5000);
    const u = await add([`a:${id}`]);
    mocked.mockResolvedValueOnce({ data: reads('4000', 'NEFT1', { transfer: 'bank' }), model: 'test' });
    await runProofQueue(env2);
    expect((await sa('POST', `/pos/staff-proof/uploads/${u.json.id}/reason`, { body: { reason: 'wrong' } })).json.status).toBe('removed');
    expect((await view()).json.advances[0].status).toBe('waiting');
    await add([`a:${id}`]);
    mocked.mockResolvedValueOnce({ data: reads('5000', 'NEFT2', { transfer: 'bank', payee: 'ICICI 1234' }), model: 'test' });
    await runProofQueue(env2);
    expect((await sa('GET', '/pos/advances/confirmed')).json.confirmed[0]).toMatchObject({ mode: 'bank', payee: 'ICICI 1234', utr: 'NEFT2' });
    await receipt({ no: 'RCPT/26-27/0101', rupees: 5000, name: 'Test Guest (test)', at: T, kind: 'advance', mode: 'bank', extra: { advanceId: id, source: 'djubo' } });
    expect((await sql`SELECT mode FROM pos_payment_lines WHERE advance_id = ${id}`)[0].mode).toBe('bank');

    const gone = crypto.randomUUID();
    await advance(gone, 1000);
    await advance(gone, 1000, { cancelled: true });
    expect((await view()).json.advances.map((x: any) => x.id)).toEqual([id]);
    expect((await advance(crypto.randomUUID(), 100, { stayFrom: '5 Dec' }))).toMatchObject({ result: 'rejected', error: 'stayFrom must be a date.' });
    expect(decideAdvance({ amountPaise: 100, failed: false, kind: 'upi', notes: [] }, 100, true).status).toBe('needs');
  });
});

describe('card slips (1 Dec 2026)', () => {
  it('card bills and card receipts are listed; a part-UPI part-card bill shows each part; UPI and card are ticked apart', async () => {
    await settled('K1', [['card', 2252]], T - 50_000, DAY, 'OH 7');
    await settled('K2', [['upi', 300], ['card', 700]], T - 40_000, DAY, 'T2');
    const cr = await receipt({ no: 'RCPT/26-27/0041', rupees: 1500, name: 'Test Traders (test)', at: T - 30_000, mode: 'card' });
    const w = (await view()).json.waiting;
    expect(w.map((i: any) => [i.key, i.mode, i.amountPaise])).toEqual([
      [`cr:${cr}`, 'card', 150000], ['b:pb-K2', 'upi', 30000], ['cb:pb-K2', 'card', 70000], ['cb:pb-K1', 'card', 225200]]);
    expect((await add(['b:pb-K2', 'cb:pb-K1'])).json.error).toMatch(/UPI and card apart/);
    expect((await add(['cb:pb-K2'])).status).toBe(201);
    // The card part has proof; the UPI part is still waiting.
    expect((await view()).json.waiting.map((i: any) => i.key)).toEqual([`cr:${cr}`, 'b:pb-K2', 'cb:pb-K1']);
    expect((await sa('GET', '/pos/staff-proof/search?q=2252')).json.groups[0].items.map((i: any) => i.key)).toEqual(['cb:pb-K1']);
  });

  it('matched as UPI is (₹50 round-off); declined, a UPI screenshot for a card, and the same slip twice need a look', async () => {
    for (const [no, r] of [['K10', 2252], ['K11', 4987], ['K12', 544], ['K13', 408], ['K14', 366], ['K15', 366], ['K16', 640]] as const) {
      await settled(no, [['card', r]], T - 60_000, DAY, 'OH 7');
    }
    const ids: Record<string, string> = {};
    const answers: Record<number, any> = {
      1: slip('2252', 'AP0001'), 2: slip('5287', 'AP0002'), 3: slip('544.40', 'AP0003'), 4: slip('408', 'AP0004', 'declined'),
      5: reads('366', '555'), 6: slip('366', 'AP0006'), 7: slip('366', 'AP0006'),
    };
    const order = ['K10', 'K11', 'K12', 'K13', 'K14', 'K15', 'K16'];
    for (const [k, no] of order.entries()) {
      const r = await add([`cb:pb-${no}`], 'camera', png(k + 1));
      ids[no] = r.json.id;
      await sql`UPDATE proof_uploads SET created_at = created_at + ${k} WHERE id = ${r.json.id}`;
    }
    const byFile = async (_e: unknown, f: { bytes: Uint8Array }) => ({ data: answers[f.bytes.at(-1)!], model: 'test' });
    for (let k = 0; k < 7; k++) mocked.mockImplementationOnce(byFile as any);
    for (let k = 0; k < 3; k++) await runProofQueue(env2);
    const st = Object.fromEntries((await sql`SELECT id, status, diff_paise, read_note, card_approval, card_last4, utr, transfer FROM proof_uploads`).map((x: any) => [x.id, x]));
    expect(st[ids.K10]).toMatchObject({ status: 'matched', diff_paise: 0, card_approval: 'AP0001', card_last4: '4321', utr: null, transfer: null });
    expect(st[ids.K11]).toMatchObject({ status: 'needs', diff_paise: 30000 });
    expect(st[ids.K12]).toMatchObject({ status: 'roundoff', diff_paise: 40 });
    expect(st[ids.K13]).toMatchObject({ status: 'needs', read_note: 'The slip shows a declined charge. Take the payment again.' });
    expect(st[ids.K14]).toMatchObject({ status: 'needs', read_note: 'This is a UPI screenshot, not a card slip.' });
    expect(st[ids.K15]).toMatchObject({ status: 'matched' });
    expect(st[ids.K16]).toMatchObject({ status: 'needs', diff_paise: null, read_note: 'The same approval code and amount are on an earlier slip.' });
    // The three card notes come with no difference: only Wrong slip is offered.
    expect([st[ids.K13].diff_paise, st[ids.K14].diff_paise]).toEqual([null, null]);
    const needs = (await view()).json.needs;
    expect(needs.find((u: any) => u.id === ids.K16)).toMatchObject({ mode: 'card', diffPaise: null });
    // K16 was ₹640 ticked but the slip read ₹366: the same slip as K15, so it needs a look whatever the amount.
    expect((await sa('POST', `/pos/staff-proof/uploads/${ids.K11}/reason`, { body: { reason: 'tip' } })).json.status).toBe('explained');
    expect((await sa('POST', `/pos/staff-proof/uploads/${ids.K13}/reason`, { body: { reason: 'wrong' } })).json.status).toBe('removed');
    expect((await view()).json.waiting.map((i: any) => i.no)).toEqual(['K13']);
    const done = (await view()).json.done.find((u: any) => u.id === ids.K10);
    expect(done).toMatchObject({ mode: 'card', cardLast4: '4321', cardApproval: 'AP0001', items: [expect.objectContaining({ mode: 'card', no: 'K10', place: 'OH 7', guest: null, label: 'OH 7' })] });
  });
});

describe('POS phone number', () => {
  it('keeps the last 10 digits of the phone on a credit bill payment', async () => {
    const r = await pos([{ id: crypto.randomUUID(), kind: 'bill_settled', body: {
      billId: 'b-ph', settledAt: T - 1000,
      bill: { id: 'b-ph', billNo: 'C9', entityName: 'Test Co', gstRegistered: true, place: 'T1', printedAt: T - 60_000,
        grossPaise: 10000, discountPaise: 0, cgstPaise: 0, sgstPaise: 0, roundOffPaise: 0, totalPaise: 10000 },
      payments: [{ paymentId: 'p-ph', mode: 'credit', amountPaise: 10000, debtorName: 'Asha Rao (test)', debtorPhone: '+91-98200-11122' }] } }]);
    expect(r.json.results[0]).toMatchObject({ result: 'stored' });
    expect((await sql`SELECT debtor_phone FROM pos_payment_lines WHERE payment_id = 'p-ph'`)[0]).toEqual({ debtor_phone: '9820011122' });
  });
});

describe('one payment proved by several screenshots (2 Dec 2026)', () => {
  const byFile = (answers: Record<number, any>) => async (_e: unknown, f: { bytes: Uint8Array }) => ({ data: answers[f.bytes.at(-1)!], model: 'test' });
  const shot = (id: string, raw: Uint8Array, how = 'camera') => sa('POST', `/pos/staff-proof/uploads/${id}/shots?how=${how}`, { raw });
  const upOf = async (id: string) => {
    const v = (await view()).json;
    return [...v.reading, ...v.needs, ...v.done].find((u: any) => u.id === id);
  };

  it('a short first screenshot, then the second: the sum matches; each screenshot is listed and served', async () => {
    await settled('S1', [['upi', 2000]], T - 60_000);
    const id = (await add(['b:pb-S1'], 'camera', png(1))).json.id;
    mocked.mockImplementation(byFile({ 1: reads('1200', '700001'), 2: reads('800', '700002') }) as any);
    await runProofQueue(env2);
    expect(await upOf(id)).toMatchObject({ status: 'needs', amountPaise: 120000, diffPaise: -80000, shots: [{ amountPaise: 120000, status: 'read' }] });

    const r = await shot(id, png(2));
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ id, status: 'reading', shots: [{ amountPaise: 120000, status: 'read' }, { amountPaise: null, status: 'reading' }] });
    await runProofQueue(env2);
    const u = await upOf(id);
    expect(u).toMatchObject({ status: 'matched', amountPaise: 200000, diffPaise: 0, note: null });
    expect(u.shots.map((x: any) => [x.amountPaise, x.status])).toEqual([[120000, 'read'], [80000, 'read']]);
    // Settled: no more screenshots.
    expect((await shot(id, png(3))).status).toBe(409);
    // The second screenshot's file; a third does not exist.
    expect((await app.request(`/api/pos/staff-proof/uploads/${id}/file?n=2&${who()}`, { headers: { Authorization: `Bearer ${key}` } }, env)).status).toBe(200);
    expect((await sa('GET', `/pos/staff-proof/uploads/${id}/file?n=3`)).status).toBe(404);
    mocked.mockReset();
  });

  it('within ₹50 is a round-off; more is Needs you; a second screenshot with a used UPI reference, or the same one twice, needs a look', async () => {
    await settled('S2', [['upi', 1000]], T - 60_000);
    await settled('S3', [['upi', 1000]], T - 50_000);
    await settled('S4', [['upi', 1000]], T - 40_000);
    mocked.mockImplementation(byFile({ 1: reads('600', '710001'), 2: reads('430', '710002'), 3: reads('500', '720001'), 4: reads('500', '710001'),
      5: reads('500', '730001'), 6: reads('500', '730001') }) as any);
    const a = (await add(['b:pb-S2'], 'camera', png(1))).json.id;
    const b = (await add(['b:pb-S3'], 'camera', png(3))).json.id;
    const c = (await add(['b:pb-S4'], 'camera', png(5))).json.id;
    await runProofQueue(env2);
    await shot(a, png(2));
    await shot(b, png(4));   // the UTR of a's first screenshot
    await shot(c, png(6));   // the same screenshot again
    await runProofQueue(env2);
    expect(await upOf(a)).toMatchObject({ status: 'roundoff', amountPaise: 103000, diffPaise: 3000 });
    const ub = await upOf(b);
    expect(ub.status).toBe('needs');
    expect(ub.note).toMatch(/Screenshot 2: The same UPI reference/);
    expect((await upOf(c)).note).toMatch(/Screenshot 2: The same UPI reference/);
    mocked.mockReset();
  });

  it('six screenshots at most; a booking advance takes more too (4 Dec 2026); refused for another business and a wrong key; Bookr can add one too', async () => {
    await settled('S5', [['upi', 9000]], T - 60_000);
    const id = (await add(['b:pb-S5'], 'camera', png(1))).json.id;
    for (let n = 2; n <= 6; n++) expect((await shot(id, png(n))).status).toBe(201);
    expect((await shot(id, png(7))).json.error).toMatch(/At most 6/);
    expect((await shot(crypto.randomUUID(), png(2))).status).toBe(404);
    expect((await sa('POST', `/pos/staff-proof/uploads/${id}/shots`, { raw: png(2), k: 'wrong' })).status).toBe(401);
    await advance('adv-shots', 4000);
    const adv = (await add(['a:adv-shots'], 'upload', png(8))).json.id;
    expect((await shot(adv, png(9))).status).toBe(201);
    await settled('S6', [['upi', 500]], T - 50_000);
    const own = (await add(['b:pb-S6'], 'camera', png(10))).json.id;
    const r = await owner.upload(`/businesses/${bid}/proof/uploads/${own}/shots?how=upload`, png(11), 'image/png');
    expect(r.status).toBe(201);
    expect(r.json.shots).toHaveLength(2);
    expect((await staff.upload(`/businesses/${bid}/proof/uploads/${own}/shots`, png(12), 'image/png')).status).toBe(403);
  });
});
