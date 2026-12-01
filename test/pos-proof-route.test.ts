// Payment proof list (24 Nov 2026): Bookr's answer to the POS, and the same list in Bookr from the bills the POS sent.
// From 1 Dec 2026 it is matched from Staff app proof only; the Guest payment WhatsApp group is not matched.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());
const at = (h: number, m: number) => istToMs(2026, 11, 24, h, m);

let bid: string;
let owner: Client, viewer: Client;
let key: string;
let groupId: string;
let n = 0;

const add = async (o: { kind: 'upi' | 'bill' | 'card' | 'other'; amount?: number; sent: number; billNo?: string; caption?: string; read?: string; group?: string; status?: string }) => {
  const id = crypto.randomUUID();
  n++;
  await sql`INSERT INTO wa_items (id, business_id, group_id, wa_message_id, sender_name, sent_at, media_type, file_key, content_sha256, size_bytes,
      caption, kind, read_status, amount_paise, bill_no, status, created_at)
    VALUES (${id}, ${bid}, ${o.group ?? groupId}, ${'m-' + id}, 'Reception', ${o.sent}, 'image/jpeg', ${'wa/' + id}, ${'s' + n + id}, 4,
      ${o.caption ?? null}, ${o.kind}, ${o.read ?? 'read'}, ${o.amount == null ? null : o.amount * 100}, ${o.billNo ?? null}, ${o.status ?? 'pending'}, ${Date.now() + n})`;
  return id;
};
/** A Staff app photo, already read, ticked against bills or receipts (b:<key>, r:<key>, a:<advanceId>). */
const upload = async (o: { ticks: string[]; ticked: number; read?: number | null; status: string; mode?: 'upi' | 'card'; readStatus?: string; reason?: string; note?: string; at?: number }) => {
  const id = crypto.randomUUID();
  n++;
  const read = o.read === undefined ? o.ticked : o.read;
  await sql`INSERT INTO proof_uploads (id, business_id, staff_name, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, read_status,
      amount_paise, status, diff_paise, reason, read_note, mode)
    VALUES (${id}, ${bid}, 'Reception', ${o.at ?? at(12, 5) + n}, 'camera', ${'proof/' + id}, 'image/jpeg', 4, '2026-11-24', ${o.ticked * 100}, ${o.readStatus ?? 'read'},
      ${read == null ? null : read * 100}, ${o.status}, ${read == null ? null : (read - o.ticked) * 100}, ${o.reason ?? null}, ${o.note ?? null}, ${o.mode ?? 'upi'})`;
  for (const t of o.ticks) {
    const [k, key] = t.split(':');
    await sql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode)
      VALUES (${id}, ${bid}, ${({ b: 'bill', r: 'receipt', a: 'advance' } as Record<string, string>)[k]}, ${key}, ${o.ticked * 100}, ${o.mode ?? 'upi'})`;
  }
  return id;
};
const ask = (body: unknown, k = key) => new Client().call('POST', '/pos/proof', body, { Authorization: `Bearer ${k}` });
const bill = (no: string, rupees: number, mode: string, paidAt: number, state = 'settled', more: { mode: string; rupees: number }[] = []) => ({
  key: `b-${no}`, billNo: no, kind: 'bill', state, totalPaise: (rupees + more.reduce((t, x) => t + x.rupees, 0)) * 100, at: paidAt, label: 'T4',
  tenders: state === 'printed' ? [] : [{ paymentId: `p-${no}`, mode, amountPaise: rupees * 100, totalPaise: rupees * 100, paidAt },
    ...more.map((x, i) => ({ paymentId: `p-${no}-${i}`, mode: x.mode, amountPaise: x.rupees * 100, totalPaise: x.rupees * 100, paidAt }))],
});
const receipt = (key: string, rupees: number, mode: string, paidAt: number) => ({ key, billNo: null, receiptNo: 'RCPT/26-27/0108', kind: 'receipt', state: 'settled',
  totalPaise: rupees * 100, at: paidAt, label: 'Advance · Guest', tenders: [{ paymentId: key, mode, amountPaise: rupees * 100, totalPaise: rupees * 100, paidAt }] });

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('XOXO');
  bid = h.bid;
  ({ owner, viewer } = h.clients);
  key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
  groupId = crypto.randomUUID();
  await sql`INSERT INTO wa_groups (id, business_id, wa_group_id, name, active, pos_proof, created_at) VALUES (${groupId}, ${bid}, '120363000000000001@g.us', 'Guest payment', 1, 1, ${Date.now()})`;
});

describe('POST /pos/proof (Staff app proof only, 1 Dec 2026)', () => {
  it('answers each bill from the photos added in the Staff app; WhatsApp photos are not matched', async () => {
    // A WhatsApp screenshot that would have matched C261124009: not counted any more.
    await add({ kind: 'upi', amount: 400, sent: at(13, 31), caption: 'C261124009' });
    await upload({ ticks: ['b:b-C261124007'], ticked: 2497, status: 'matched' });
    await upload({ ticks: ['b:b-C261124011'], ticked: 635, read: 639, status: 'roundoff' });
    await upload({ ticks: ['b:b-C261124012'], ticked: 1085, read: null, status: 'needs', note: 'This does not look like a payment screenshot.' });
    await upload({ ticks: ['b:b-C261124013'], ticked: 900, read: 700, status: 'explained', reason: 'part_cash' });
    await upload({ ticks: ['b:b-C261124014'], ticked: 300, read: 4227, status: 'removed', reason: 'wrong' });
    await upload({ ticks: ['b:b-C261124015'], ticked: 250, read: null, status: 'reading', readStatus: 'waiting' });

    const r = await ask({ businessId: bid, shiftDay: '2026-11-24', startHour: 8, bills: [
      bill('C261124007', 2497, 'upi', at(12, 0)), bill('C261124008', 950, 'cash', at(12, 55)), bill('C261124009', 400, 'upi', at(13, 30)),
      bill('C261124010', 800, 'upi', at(16, 0), 'printed'), bill('C261124011', 635, 'upi', at(12, 1)), bill('C261124012', 1085, 'upi', at(14, 47)),
      bill('C261124013', 900, 'upi', at(14, 50)), bill('C261124014', 300, 'upi', at(15, 0)), bill('C261124015', 250, 'upi', at(15, 10)),
    ] });
    expect(r.status).toBe(200);
    const rows = Object.fromEntries(r.json.rows.map((x: any) => [x.billNo, x]));
    expect(r.json.rows.map((x: any) => [x.billNo, x.status])).toEqual([
      ['C261124007', 'matched'], ['C261124008', 'not_needed'], ['C261124009', 'missing'], ['C261124010', 'waiting'], ['C261124011', 'matched'],
      ['C261124012', 'difference'], ['C261124013', 'difference'], ['C261124014', 'missing'], ['C261124015', 'missing']]);
    expect(r.json.source).toBe('app');
    expect(r.json.extras).toEqual([]);
    expect(rows.C261124007.proof).toEqual([expect.objectContaining({ kind: 'upi', amountPaise: 249700, how: 'app', by: 'Reception', status: 'matched', uploadId: expect.any(String) })]);
    expect(rows.C261124009.missing).toEqual(['No UPI screenshot']);
    expect(rows.C261124011.roundOff).toEqual([expect.objectContaining({ mode: 'upi', diffPaise: 400 })]);
    expect(rows.C261124012.differences).toEqual(['This does not look like a payment screenshot. Staff to retake it or give a reason.']);
    expect(rows.C261124013.differences).toEqual(['Staff: Part paid in cash. The accountant closes it.']);
    expect(rows.C261124014.proof).toEqual([]);   // the wrong screenshot was removed
    expect(rows.C261124015.missing).toEqual(['UPI screenshot being read']);
    expect(r.json.reading).toBe(1);
    expect(r.json.roundOff).toEqual({ shortPaise: 0, overPaise: 400, count: 1, flag: false });
    expect(r.json.listener.state).toBe('not used');
  });

  it('a bill paid part UPI, part card needs both; one slip may cover several bills; an advance receipt takes the advance\'s proof', async () => {
    await upload({ ticks: ['b:b-C1'], ticked: 500, status: 'matched' });
    await upload({ ticks: ['b:b-C2', 'b:b-C3'], ticked: 1453, status: 'matched', mode: 'card' });
    const msg = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'receipt', '{}', 'stored', ${Date.now()})`;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day, advance_id)
      VALUES ('la', ${bid}, ${msg}, NULL, 'pay-adv', 'receipt', 'upi', 350000, 350000, ${at(14, 59)}, '2026-11-24', 'adv-1')`;
    await upload({ ticks: ['a:adv-1'], ticked: 3500, status: 'matched' });
    const r = await ask({ businessId: bid, shiftDay: '2026-11-24', bills: [
      bill('C1', 500, 'upi', at(12, 0), 'settled', [{ mode: 'card', rupees: 300 }]), bill('C2', 1000, 'card', at(12, 30)), bill('C3', 453, 'card', at(12, 31)),
      receipt('pay-adv', 3500, 'upi', at(14, 59)),
    ] });
    expect(r.json.rows.map((x: any) => [x.billNo ?? x.receiptNo, x.status, x.missing])).toEqual([
      ['C1', 'missing', ['No card slip']], ['C2', 'matched', []], ['C3', 'matched', []], ['RCPT/26-27/0108', 'matched', []]]);
  });

  it('a busy shift with 120 bills still answers (D1 takes at most 100 bound values)', async () => {
    const bills = Array.from({ length: 120 }, (_, i) => bill(`C${1000 + i}`, 100 + i, 'upi', at(12, 0) + i * 1000));
    for (const i of [0, 59, 119]) await upload({ ticks: [`b:b-C${1000 + i}`], ticked: 100 + i, status: 'matched' });
    const r = await ask({ businessId: bid, shiftDay: '2026-11-24', bills });
    expect(r.status).toBe(200);
    expect(r.json.rows.filter((x: any) => x.status === 'matched').map((x: any) => x.billNo)).toEqual(['C1000', 'C1059', 'C1119']);
  });

  it('a receipt sent with its settlement id as key matches by its payment ids, as the Staff app links it (2 Dec 2026)', async () => {
    await upload({ ticks: ['r:pay-r1'], ticked: 1900, status: 'matched' });
    const msg = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'receipt', '{}', 'stored', ${Date.now()})`;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day, advance_id)
      VALUES ('lb', ${bid}, ${msg}, NULL, 'pay-adv2', 'receipt', 'upi', 200000, 200000, ${at(15, 0)}, '2026-11-24', 'adv-2')`;
    await upload({ ticks: ['a:adv-2'], ticked: 2000, status: 'matched' });
    const rec = (key: string, paymentId: string, rupees: number, no: string) => ({ ...receipt(paymentId, rupees, 'upi', at(14, 8)), key, receiptNo: no });
    const r = await ask({ businessId: bid, shiftDay: '2026-11-24', bills: [rec('settle-1', 'pay-r1', 1900, 'RCPT/26-27/0107'), rec('settle-2', 'pay-r2', 1700, 'RCPT/26-27/0106'),
      rec('settle-3', 'pay-adv2', 2000, 'RCPT/26-27/0108')] });
    expect(r.json.rows.map((x: any) => [x.receiptNo, x.status])).toEqual([['RCPT/26-27/0107', 'matched'], ['RCPT/26-27/0106', 'missing'], ['RCPT/26-27/0108', 'matched']]);
  });

  it('refuses a wrong key, another business and bad bills', async () => {
    expect((await ask({ businessId: bid, shiftDay: '2026-11-24', bills: [] }, 'wrong')).status).toBe(401);
    expect((await ask({ businessId: crypto.randomUUID(), shiftDay: '2026-11-24', bills: [] })).status).toBe(401);
    expect((await ask({ businessId: bid, shiftDay: '24 Nov', bills: [] })).status).toBe(400);
    const bad = await ask({ businessId: bid, shiftDay: '2026-11-24', bills: [{ ...bill('C1', 1, 'cheque', at(9, 0)) }] });
    expect(bad).toMatchObject({ status: 400, json: { error: 'mode cheque is not known.' } });
  });

  it('another business\'s photos never count', async () => {
    const other = await businessWithAllRoles('Other');
    const id = crypto.randomUUID();
    await sql`INSERT INTO proof_uploads (id, business_id, staff_name, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, read_status, amount_paise, status, mode)
      VALUES (${id}, ${other.bid}, 'X', ${at(12, 5)}, 'camera', 'proof/x', 'image/jpeg', 4, '2026-11-24', 50000, 'read', 50000, 'matched', 'upi')`;
    await sql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (${id}, ${other.bid}, 'bill', 'b-C1', 50000, 'upi')`;
    const r = await ask({ businessId: bid, shiftDay: '2026-11-24', bills: [bill('C1', 500, 'upi', at(12, 0))] });
    expect(r.json.rows[0].status).toBe('missing');
  });
});

describe('the group switch still works for the WhatsApp screens', () => {
  it('posProof can be switched in the group settings', async () => {
    expect((await owner.call('PATCH', `/businesses/${bid}/wa/groups/${groupId}`, { posProof: false })).status).toBe(200);
    expect((await owner.get(`/businesses/${bid}/wa/groups`)).json.groups[0]).toMatchObject({ name: 'Guest payment', posProof: false });
    expect((await owner.call('PATCH', `/businesses/${bid}/wa/groups/${groupId}`, { posProof: 'yes' })).status).toBe(400);
  });
});

describe('GET /businesses/:id/pos/proof', () => {
  it('builds the list from the bills the POS sent Bookr', async () => {
    const msg = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${Date.now()})`;
    await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, printed_at, settled_at, shift_day, gross_paise, discount_paise,
        cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES ('pb1', ${bid}, ${msg}, 'C261124007', 'Exospark', 1, ${at(11, 50)}, ${at(12, 0)}, '2026-11-24', 249700, 0, 0, 0, 0, 249700)`;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
      VALUES ('l1', ${bid}, ${msg}, 'pb1', 'pay1', 'bill', 'upi', 249700, 249700, ${at(12, 0)}, '2026-11-24'),
             ('l2', ${bid}, ${msg}, NULL, 'pay2', 'receipt', 'cash', 100000, 100000, ${at(15, 0)}, '2026-11-24')`;
    await upload({ ticks: ['b:pb1'], ticked: 2497, status: 'matched' });
    const r = await viewer.get(`/businesses/${bid}/pos/proof?day=2026-11-24`);
    expect(r.status).toBe(200);
    expect(r.json.rows.map((x: any) => [x.billNo, x.kind, x.status])).toEqual([['C261124007', 'bill', 'matched'], [null, 'receipt', 'not_needed']]);   // cash needs no note (29 Nov 2026)
  });
});
