// Changing a POS payment's method (owner approved 4 Dec 2026): the POS sends payment_method_changed while its day is
// open. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { businessWithAllRoles, Client, env, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

const T = Date.now();
let bid: string, key: string, owner: Client, accountant: Client, staff: Client, viewer: Client;
const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const staffApp = async (method: string, path: string, raw?: Uint8Array) => {
  const res = await app.request(`/api${path}${path.includes('?') ? '&' : '?'}businessId=${bid}&staff=Ravi%20(test)&staffPhone=9000000001`,
    { method, headers: { Authorization: `Bearer ${key}`, ...(raw ? { 'Content-Type': 'image/png' } : {}) }, ...(raw ? { body: raw as any } : {}) }, env);
  const text = await res.text();
  return { status: res.status, json: text.startsWith('{') ? JSON.parse(text) : null };
};

const bill = (no: string, mode: string, paise: number) => ({ id: crypto.randomUUID(), kind: 'bill_settled', body: { billId: 'b-' + no, settledAt: T - 60_000,
  bill: { id: 'b-' + no, billNo: no, entityName: 'Test Hostel', gstRegistered: true, place: 'T1', guestName: 'Test Guest', printedAt: T - 120_000,
    grossPaise: paise, discountPaise: 0, cgstPaise: 0, sgstPaise: 0, roundOffPaise: 0, totalPaise: paise, serviceChargePaise: 0,
    items: [{ name: 'Tea (test)', qty: 1, ratePaise: paise, amountPaise: paise, category: 'Beverages' }] },
  payments: [{ paymentId: `p-${no}`, mode, amountPaise: paise }] } });
const receipt = (no: string, mode: string, paise: number) => ({ id: crypto.randomUUID(), kind: 'receipt', body: { kind: 'receipt', receiptNo: no, at: T - 30_000,
  account: { name: 'Test Travels' }, payments: [{ paymentId: `rp-${no}`, mode, amountPaise: paise }] } });
const change = (o: Record<string, unknown>) => ({ id: crypto.randomUUID(), kind: 'payment_method_changed', body: { billId: null, receiptNo: null, bookrAccountId: null,
  payAccountName: null, cardApproval: null, cardLast4: null, reason: 'pressed cash by mistake', changedBy: 'Ravi (test)', at: T, ...o } });
const voucherOf = async (ref: string) => {
  const v = (await sql`SELECT v.id FROM vouchers v WHERE v.business_id = ${bid} AND v.ref = ${ref}`)[0];
  const lines = await sql`SELECT l.dr_paise, l.cr_paise, g.name FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = ${v.id}`;
  return lines.map((l: any) => `${l.name} ${l.dr_paise ? 'Dr' : 'Cr'} ${l.dr_paise || l.cr_paise}`).sort();
};

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, accountant, entry_staff: staff, viewer } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

describe('payment_method_changed from the POS', () => {
  it('cash → UPI on a bill: the line, the books and Payment proof follow; history shows on the payment; a resend is a no-op', async () => {
    expect((await pos([bill('C1', 'cash', 41800)])).json.results[0].result).toBe('stored');
    expect(await voucherOf('C1')).toContain('Cash (Counter) Dr 41800');
    expect((await staffApp('GET', '/pos/staff-proof')).json.waiting).toEqual([]);
    const msg = change({ paymentId: 'p-C1', billId: 'b-C1', fromMode: 'cash', toMode: 'upi', amountPaise: 41800, payAccountName: 'ICICI Test' });
    expect((await pos([msg])).json.results[0]).toEqual({ id: msg.id, result: 'stored' });
    expect((await sql`SELECT mode, pay_account FROM pos_payment_lines WHERE payment_id = 'p-C1'`)[0]).toMatchObject({ mode: 'upi', pay_account: 'ICICI Test' });
    expect(await voucherOf('C1')).toContain('UPI to Clear Dr 41800');
    expect((await staffApp('GET', '/pos/staff-proof')).json.waiting.map((i: any) => i.no)).toEqual(['C1']);
    const day = (await sql`SELECT shift_day FROM pos_bills WHERE id = 'b-C1'`)[0].shift_day;
    const p = (await owner.get(`/businesses/${bid}/pos?day=${day}`)).json.bills[0].payments[0];
    expect(p).toMatchObject({ paymentId: 'p-C1', mode: 'upi', changes: [{ text: 'changed cash → UPI in the POS by Ravi (test)', reason: 'pressed cash by mistake' }] });
    // The same message again: duplicate. The same change in a new message: stored, nothing moves.
    expect((await pos([msg])).json.results[0].result).toBe('duplicate');
    expect((await pos([change({ paymentId: 'p-C1', billId: 'b-C1', fromMode: 'cash', toMode: 'upi', amountPaise: 41800 })])).json.results[0].result).toBe('stored');
    expect((await sql`SELECT outcome FROM pos_payment_changes ORDER BY received_at`).map((r: any) => r.outcome)).toEqual(['changed', 'same']);
  });

  it('UPI → bank on a receipt; refused: amount differs, wrong fromMode, bank on a bill, room, unknown payment', async () => {
    await pos([receipt('R1', 'upi', 500000), bill('C2', 'upi', 20000)]);
    expect((await pos([change({ paymentId: 'rp-R1', receiptNo: 'R1', fromMode: 'upi', toMode: 'bank', amountPaise: 500000, payAccountName: 'HDFC Test' })])).json.results[0].result).toBe('stored');
    expect((await sql`SELECT mode FROM pos_payment_lines WHERE payment_id = 'rp-R1'`)[0].mode).toBe('bank');
    const refused = async (o: Record<string, unknown>) => (await pos([change(o)])).json.results[0];
    expect(await refused({ paymentId: 'p-C2', fromMode: 'upi', toMode: 'cash', amountPaise: 20100 })).toMatchObject({ result: 'rejected', error: 'amountPaise differs from the payment.' });
    expect(await refused({ paymentId: 'p-C2', fromMode: 'card', toMode: 'cash', amountPaise: 20000 })).toMatchObject({ result: 'rejected', error: 'The payment is UPI in Bookr, not card.' });
    expect(await refused({ paymentId: 'p-C2', fromMode: 'upi', toMode: 'bank', amountPaise: 20000 })).toMatchObject({ error: 'A bill is paid by cash, UPI or card, not bank.' });
    expect(await refused({ paymentId: 'p-C2', fromMode: 'upi', toMode: 'room', amountPaise: 20000 })).toMatchObject({ error: 'Only cash, UPI, card and bank can be changed.' });
    expect(await refused({ paymentId: 'nope', fromMode: 'upi', toMode: 'cash', amountPaise: 20000 })).toMatchObject({ error: 'No payment with that paymentId.' });
    expect(await refused({ paymentId: 'p-C2', fromMode: 'upi', toMode: 'cash', amountPaise: 20000, reason: '' })).toMatchObject({ error: 'reason is missing.' });
    expect(Number((await sql`SELECT count(*) AS n FROM pos_payment_changes WHERE outcome = 'rejected'`)[0].n)).toBe(6);
    expect((await sql`SELECT mode FROM pos_payment_lines WHERE payment_id = 'p-C2'`)[0].mode).toBe('upi');
  });

  it('UPI → cash on a bill with a screenshot: the screenshot comes off', async () => {
    await pos([bill('C3', 'upi', 30000)]);
    const up = await staffApp('POST', '/pos/staff-proof/uploads?items=b:b-C3&how=upload', PNG);
    expect(up.status).toBe(201);
    await pos([change({ paymentId: 'p-C3', billId: 'b-C3', fromMode: 'upi', toMode: 'cash', amountPaise: 30000 })]);
    expect((await sql`SELECT status, close_note FROM proof_uploads WHERE id = ${up.json.id}`)[0]).toMatchObject({ status: 'removed',
      close_note: 'Payment changed UPI → cash in the POS by Ravi (test).' });
    expect(await voucherOf('C3')).toContain('Cash (Counter) Dr 30000');
  });
});

describe("Bookr's own change, once the POS day is closed", () => {
  const closeDay = async (day: string) => {
    const m = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${m}, ${bid}, 'shift_closed', '{}', 'stored', ${T})`;
    await sql`INSERT INTO pos_shift_closes (business_id, shift_day, message_id, closed_at) VALUES (${bid}, ${day}, ${m}, ${T})`;
  };
  it('owner or accountant only, closed days only; UPI needs the account; history, books and Undo', async () => {
    await pos([bill('C9', 'cash', 41800)]);
    const day = (await sql`SELECT shift_day FROM pos_bills WHERE id = 'b-C9'`)[0].shift_day;
    const acct = (await owner.post(`/businesses/${bid}/accounts`, { name: 'ICICI Test', kind: 'bank', openingBalance: '0', openingDate: '2026-04-01' })).json.id;
    const path = `/businesses/${bid}/pos/payments/p-C9/method`;
    const go = (c: Client, b: Record<string, unknown>) => c.post(path, b);
    expect((await go(owner, { toMode: 'upi', accountId: acct, reason: 'guest paid by UPI' })).json.error).toBe(`The ${day} POS day is still open. Change it in the POS.`);
    await closeDay(day);
    expect((await go(staff, { toMode: 'upi', accountId: acct, reason: 'x' })).status).toBe(403);
    expect((await go(viewer, { toMode: 'upi', accountId: acct, reason: 'x' })).status).toBe(403);
    expect((await go(owner, { toMode: 'upi', reason: 'x' })).json.error).toBe('Choose the account the money went into.');
    expect((await go(owner, { toMode: 'upi', accountId: acct, reason: ' ' })).json.error).toBe('Say why the method changes.');
    expect((await go(owner, { toMode: 'bank', accountId: acct, reason: 'x' })).json.error).toBe('A bill is paid by cash, UPI or card, not bank.');
    const r = await go(accountant, { toMode: 'upi', accountId: acct, reason: 'guest paid by UPI' });
    expect(r.json).toMatchObject({ result: 'changed', from: 'cash', to: 'upi' });
    expect(await voucherOf('C9')).toContain('UPI to Clear Dr 41800');
    const v = (await owner.get(`/businesses/${bid}/pos?day=${day}`)).json;
    expect(v.payAccounts).toEqual([{ id: acct, name: 'ICICI Test' }]);
    expect(v.bills[0].payments[0]).toMatchObject({ mode: 'upi', account: 'ICICI Test', accountId: acct,
      changes: [expect.objectContaining({ text: expect.stringMatching(/^changed cash → UPI in Bookr by /), reason: 'guest paid by UPI' })] });
    // Undo is the same change back, with its own history line.
    expect((await go(owner, { toMode: 'cash', reason: 'Undo: guest paid by UPI' })).json.result).toBe('changed');
    expect(await voucherOf('C9')).toContain('Cash (Counter) Dr 41800');
    expect((await owner.get(`/businesses/${bid}/pos?day=${day}`)).json.bills[0].payments[0].changes).toHaveLength(2);
    expect((await owner.post(`/businesses/${bid}/pos/payments/nope/method`, { toMode: 'cash', reason: 'x' })).status).toBe(404);
  });
});
