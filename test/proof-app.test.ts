// Payment proof app (30 Nov 2026): staff tick UPI bills and receipts from the list, add one screenshot, Bookr reads it
// and compares. Invented data only; Claude is mocked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/claude', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/claude')>();
  return { ...real, readWithClaude: vi.fn() };
});

import { OcrError, readWithClaude } from '../src/claude';
import { runProofQueue, decide } from '../src/proof';
import { shiftDayOf, addDays } from '../src/time';
import type { WaReading } from '../src/waRead';
import { addMember, businessWithAllRoles, Client, env, makeUser, resetDb, signIn, sql } from './helpers';

const mocked = vi.mocked(readWithClaude);
vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const T = Date.now();
const DAY = shiftDayOf(T);
const reads = (rupees: string, utr = '400011112222', status = 'success'): WaReading => ({
  kind: 'upi', legible: 'clear', bill: null, card: null, unclear: [],
  upi: { amount: rupees, date: null, time: null, utr, app: 'GPay', payer_name: null, payer_vpa: null, payer_bank: null,
    payee_name: 'Test Hostel', payee_vpa: 'test@icici', status: status as 'success' },
});
const env2 = { ...env, ANTHROPIC_API_KEY: 'test' } as any;

let bid: string;
let owner: Client, accountant: Client, staff: Client, viewer: Client;
let key: string;
const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });

const settled = async (no: string, tenders: [string, number, string?][], paidAt: number, day = DAY, place = 'T4') => {
  const msg = crypto.randomUUID();
  const id = 'pb-' + no;
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${T})`;
  const total = tenders.reduce((s, t) => s + t[1], 0);
  await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, printed_at, settled_at, shift_day, gross_paise, discount_paise,
      cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${id}, ${bid}, ${msg}, ${no}, 'Test Co', 1, ${place}, ${paidAt - 60_000}, ${paidAt}, ${day}, ${total * 100}, 0, 0, 0, 0, ${total * 100})`;
  let k = 0;
  for (const [mode, r, debtor] of tenders) {
    k++;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
      VALUES (${'l-' + id + k}, ${bid}, ${msg}, ${id}, ${'pay-' + id + k}, 'bill', ${mode}, ${r * 100}, ${r * 100}, ${debtor ?? null}, ${paidAt}, ${day})`;
  }
  return id;
};
const receipt = async (o: { no: string; rupees: number; name: string; phone?: string; at: number; mode?: string; takenBy?: string; kind?: string }) => {
  const paymentId = 'rp-' + o.no;
  const r = await pos([{ id: crypto.randomUUID(), kind: 'receipt', body: { kind: o.kind ?? 'receipt', receiptNo: o.no, at: o.at, account: { name: o.name, ...(o.phone ? { phone: o.phone } : {}) },
    payments: [{ paymentId, mode: o.mode ?? 'upi', amountPaise: o.rupees * 100 }], ...(o.takenBy ? { source: 'djubo', takenBy: o.takenBy } : {}) } }]);
  expect(r.json.results[0].result).toBe('stored');
  return paymentId;
};
const P = () => `/businesses/${bid}/proof`;
const add = (c: Client, items: string[], how = 'upload') => c.upload(`${P()}/uploads?items=${encodeURIComponent(items.join(','))}&how=${how}`, PNG, 'image/png');

beforeEach(async () => {
  await resetDb();
  mocked.mockReset();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, accountant, entry_staff: staff, viewer } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

describe('the list', () => {
  it('this shift: UPI bills and UPI receipts without proof, latest first; cash, card, credit and room are not listed', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    await settled('C2', [['cash', 300]], T - 40_000);
    await settled('C3', [['upi', 200], ['cash', 100]], T - 30_000);
    await settled('C4', [['credit', 900, 'Asha Rao (test)']], T - 20_000);
    await settled('C5', [['room', 700, 'R.12 Test Guest']], T - 15_000);
    await settled('C0', [['upi', 999]], T - 60_000, addDays(DAY, -1));
    await receipt({ no: 'RCPT/26-27/0001', rupees: 900, name: 'Asha Rao (test)', phone: '+91 98200 11122', at: T - 10_000 });
    await receipt({ no: 'RCPT/26-27/0002', rupees: 400, name: 'Cash guest (test)', at: T - 5_000, mode: 'cash' });
    const r = await staff.get(P());
    expect(r.status).toBe(200);
    expect(r.json.waiting.map((i: any) => [i.kind, i.no, i.amountPaise])).toEqual([
      ['receipt', 'RCPT/26-27/0001', 90000], ['bill', 'C3', 20000], ['bill', 'C1', 50000]]);
    expect(r.json.waiting[0]).toMatchObject({ label: 'Asha Rao (test)', phone: '9820011122' });
    expect((await viewer.get(P())).status).toBe(403);
  });

  it('search is guest-wise, finds earlier shifts up to 7 days, and shows credit and room bills for information', async () => {
    await settled('C10', [['credit', 900, 'Asha Rao (test)']], T - 3 * 86400_000, addDays(DAY, -3));
    await settled('C11', [['upi', 450]], T - 2 * 86400_000, addDays(DAY, -2), 'Asha Rao (test)');
    await settled('C12', [['upi', 450]], T - 9 * 86400_000, addDays(DAY, -9));
    const pid = await receipt({ no: 'RCPT/26-27/0005', rupees: 900, name: 'Asha Rao (test)', phone: '9820011122', at: T - 1000 });
    for (const q of ['asha', '98200 11122', '0005']) {
      const r = await staff.get(`${P()}/search?q=${encodeURIComponent(q)}`);
      expect(r.json.groups).toHaveLength(1);
      const g = r.json.groups[0];
      expect(g.name).toBe('Asha Rao (test)');
      expect(g.items.map((i: any) => i.key)).toEqual(expect.arrayContaining([pid]));
      expect(g.owe).toEqual([expect.objectContaining({ billNo: 'C10', mode: 'credit', amountPaise: 90000 })]);
    }
    expect((await staff.get(`${P()}/search?q=C11`)).json.groups[0].items[0]).toMatchObject({ no: 'C11', shiftDay: addDays(DAY, -2) });
    expect((await staff.get(`${P()}/search?q=C12`)).json.groups).toEqual([]);
  });
});

describe('ticking and reading', () => {
  it('matched, round-off and a difference that asks why', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    await settled('C2', [['upi', 300]], T - 40_000);
    await settled('C3', [['upi', 1000]], T - 30_000);
    const a = await add(staff, ['b:pb-C1', 'b:pb-C2'], 'camera');
    expect(a).toMatchObject({ status: 201, json: { tickedPaise: 80000 } });
    // Ticked already: not in the list any more.
    expect((await add(staff, ['b:pb-C1'])).status).toBe(409);
    const b = await add(staff, ['b:pb-C3']);
    expect((await staff.get(P())).json.reading).toHaveLength(2);

    mocked.mockResolvedValueOnce({ data: reads('800', '111'), model: 'test' }).mockResolvedValueOnce({ data: reads('1030', '222'), model: 'test' });
    expect(await runProofQueue(env2)).toEqual({ read: 2, failed: 0 });
    let r = await staff.get(P());
    expect(r.json.waiting).toEqual([]);
    expect(r.json.done.map((u: any) => [u.status, u.diffPaise, u.items.map((i: any) => i.no)])).toEqual(expect.arrayContaining([
      ['matched', 0, ['C1', 'C2']], ['roundoff', 3000, ['C3']]]));

    await settled('C4', [['upi', 1000]], T - 20_000);
    const c = await add(staff, ['b:pb-C4']);
    mocked.mockResolvedValueOnce({ data: reads('1200', '333'), model: 'test' });
    await runProofQueue(env2);
    r = await staff.get(P());
    expect(r.json.needs).toEqual([expect.objectContaining({ id: c.json.id, status: 'needs', diffPaise: 20000, amountPaise: 120000 })]);
    expect((await staff.post(`${P()}/uploads/${c.json.id}/reason`, { reason: 'tip' })).json).toEqual({ ok: true, status: 'explained' });
    // The accountant sees it to close; staff see it done.
    expect((await staff.get(P())).json.needs).toEqual([]);
    expect((await accountant.get(P())).json.needs.map((u: any) => [u.status, u.reason])).toEqual([['explained', 'tip']]);
    expect((await staff.post(`${P()}/uploads/${c.json.id}/close`, {})).status).toBe(403);
    expect((await accountant.post(`${P()}/uploads/${c.json.id}/close`, { note: 'Tip to staff' })).json).toEqual({ ok: true });
    expect((await accountant.get(P())).json.needs).toEqual([]);
    expect(b.status).toBe(201);
  });

  it('a wrong screenshot puts its ticks back in the list; a UTR seen before and a failed payment need a look', async () => {
    await settled('C1', [['upi', 500]], T - 50_000);
    await settled('C2', [['upi', 700]], T - 40_000);
    const a = await add(staff, ['b:pb-C1']);
    mocked.mockResolvedValueOnce({ data: reads('250', '999'), model: 'test' });
    await runProofQueue(env2);
    expect((await staff.get(P())).json.needs[0]).toMatchObject({ diffPaise: -25000 });
    expect((await staff.post(`${P()}/uploads/${a.json.id}/reason`, { reason: 'wrong' })).json.status).toBe('removed');
    expect((await staff.get(P())).json.waiting.map((i: any) => i.no)).toEqual(['C2', 'C1']);

    const b = await add(staff, ['b:pb-C1']);
    const c = await add(staff, ['b:pb-C2']);
    mocked.mockResolvedValueOnce({ data: reads('500', '555'), model: 'test' }).mockResolvedValueOnce({ data: reads('700', '555'), model: 'test' });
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
    const a = await add(staff, ['b:pb-C1']);
    mocked.mockRejectedValueOnce(new OcrError(503, 'Busy', true));
    await runProofQueue(env2);
    expect((await sql`SELECT read_status, read_tries FROM proof_uploads`)[0]).toEqual({ read_status: 'waiting', read_tries: 0 });
    for (let k = 0; k < 3; k++) { mocked.mockRejectedValueOnce(new OcrError(502, 'Could not read')); await runProofQueue(env2); }
    expect((await sql`SELECT read_status, status FROM proof_uploads WHERE id = ${a.json.id}`)[0]).toEqual({ read_status: 'failed', status: 'needs' });
  });

  it('refuses what is not in the list: cash bills, credit bills, unknown keys, and a file that is not an image', async () => {
    await settled('C1', [['cash', 500]], T - 50_000);
    await settled('C2', [['credit', 500, 'Asha Rao (test)']], T - 40_000);
    await settled('C3', [['upi', 500]], T - 30_000);
    expect((await add(staff, ['b:pb-C1'])).status).toBe(409);
    expect((await add(staff, ['b:pb-C2'])).status).toBe(409);
    expect((await add(staff, ['r:nope'])).status).toBe(409);
    expect((await add(staff, [])).status).toBe(400);
    const bad = await staff.upload(`${P()}/uploads?items=b:pb-C3`, new Uint8Array([1, 2, 3]), 'image/png');
    expect(bad.status).toBe(400);
    expect(Number((await sql`SELECT count(*) AS n FROM proof_uploads`)[0].n)).toBe(0);
  });
});

describe("a booking person's own list (Djubo advances)", () => {
  it('receipts taken by Varun show only in the login with that POS name', async () => {
    const varunUser = await makeUser('varun');
    await addMember(bid, varunUser.id, 'entry_staff');
    const varun = await signIn(varunUser.email);
    expect((await owner.patch(`/businesses/${bid}/members/${varunUser.id}/pos-name`, { posName: 'Varun' })).json).toEqual({ ok: true, posName: 'Varun' });
    expect((await staff.patch(`/businesses/${bid}/members/${varunUser.id}/pos-name`, { posName: 'X' })).status).toBe(403);

    await settled('C1', [['upi', 500]], T - 50_000);
    const adv = await receipt({ no: 'RCPT/26-27/0009', rupees: 2000, name: 'Booking guest (test)', at: T - 1000, kind: 'advance', takenBy: 'Varun' });
    expect((await sql`SELECT source, taken_by FROM pos_payment_lines WHERE payment_id = ${adv}`)[0]).toEqual({ source: 'djubo', taken_by: 'Varun' });
    expect((await staff.get(P())).json.waiting.map((i: any) => i.no)).toEqual(['C1']);
    expect((await varun.get(P())).json.waiting.map((i: any) => i.no)).toEqual(['RCPT/26-27/0009']);
    expect((await varun.get(`${P()}/search?q=C1`)).json.groups).toEqual([]);
    expect((await add(varun, ['b:pb-C1'])).status).toBe(409);
    expect((await add(staff, [`r:${adv}`])).status).toBe(409);
    const v = await add(varun, [`r:${adv}`]);
    expect(v.status).toBe(201);
    expect((await staff.raw(`${P()}/uploads/${v.json.id}/file`)).status).toBe(200);
    const s = await add(staff, ['b:pb-C1']);
    expect((await varun.raw(`${P()}/uploads/${s.json.id}/file`)).status).toBe(404);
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
