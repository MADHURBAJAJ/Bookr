// Day check (owner, 2 Dec 2026): a POS day done the new way, inside Days. UPI screenshots are found in the bank by UTR,
// else by amount and time; card payments in the card report; cash in the POS Day close. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dayCheck } from '../src/dayCheck';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, env, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());
const DAY = '2026-11-24';
const at = (h: number, m = 0, s = 0) => istToMs(2026, 11, 24, h, m, s);

let bid: string, acct: string, msg: string, owner: Client;
let n = 0;

const line = async (o: { no?: string; kind?: 'bill' | 'receipt'; mode: string; rupees: number; paidAt: number; approval?: string; last4?: string; pay?: string }) => {
  n++;
  const billId = o.no ? `bill-${o.no}` : null;
  if (o.no) await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, printed_at, settled_at, shift_day, gross_paise, discount_paise,
      cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${billId}, ${bid}, ${msg}, ${o.no}, 'Test Hostel', 0, ${o.paidAt}, ${o.paidAt}, ${DAY}, ${o.rupees * 100}, 0, 0, 0, 0, ${o.rupees * 100})`;
  const pay = o.pay ?? `pay-${n}`;
  await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, card_approval, card_last4, paid_at, shift_day)
    VALUES (${'pl-' + n}, ${bid}, ${msg}, ${billId}, ${pay}, ${o.kind ?? 'bill'}, ${o.mode}, ${o.rupees * 100}, ${o.rupees * 100}, ${o.approval ?? null}, ${o.last4 ?? null}, ${o.paidAt}, ${DAY})`;
  return { billId, pay };
};
const shot = async (o: { target: string; kind?: string; rupees: number | null; utr?: string; docAt?: number; addedAt: number; mode?: string; readStatus?: string }) => {
  const id = crypto.randomUUID();
  await sql`INSERT INTO proof_uploads (id, business_id, staff_name, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, read_status, amount_paise,
      utr, doc_at, status, mode) VALUES (${id}, ${bid}, 'Reception', ${o.addedAt}, 'camera', ${'proof/' + id}, 'image/jpeg', 4, ${DAY}, ${(o.rupees ?? 0) * 100},
      ${o.readStatus ?? 'read'}, ${o.rupees == null ? null : o.rupees * 100}, ${o.utr ?? null}, ${o.docAt ?? null}, 'matched', ${o.mode ?? 'upi'})`;
  await sql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (${id}, ${bid}, ${o.kind ?? 'bill'}, ${o.target}, ${(o.rupees ?? 0) * 100}, ${o.mode ?? 'upi'})`;
  return id;
};
const credit = async (o: { rupees: number; at: number; desc: string; utr?: string; kind?: string }) => {
  n++;
  await sql`INSERT INTO bank_rows (id, business_id, account_id, tran_id, value_date, posted_at, day, description, direction, amount_paise, kind, upi_ref, created_at)
    VALUES (${'br-' + n}, ${bid}, ${acct}, ${'t-' + n}, ${DAY}, ${o.at}, ${DAY}, ${o.desc}, 'CR', ${o.rupees * 100}, ${o.kind ?? 'upi_in'}, ${o.utr ?? null}, 1)`;
};
const settlement = async (o: { rupees: number; at: number; auth: string; last4: string }) => {
  n++;
  await sql`INSERT INTO card_settlements (id, business_id, file_name, settled_on, merchant_id, terminal_id, txn_id, paid_at, txn_type, amount_paise, fee_paise, gst_paise,
      net_paise, card_last4, auth_code, created_at) VALUES (${'cs-' + n}, ${bid}, 'report.csv', '2026-11-25', 'M1', 'T1', ${'tx-' + n}, ${o.at}, 'PURCHASE',
      ${o.rupees * 100}, 0, 0, ${o.rupees * 100}, ${o.last4}, ${o.auth}, 1)`;
};
const close = (counted: number | null, expected: number) => sql`INSERT INTO pos_shift_closes (business_id, shift_day, message_id, counted_paise, expected_paise, difference_paise,
    closed_at, drawer_counted, auto) VALUES (${bid}, ${DAY}, ${msg}, ${counted == null ? null : counted * 100}, ${expected * 100},
    ${counted == null ? null : (counted - expected) * 100}, ${at(23)}, ${counted == null ? 0 : 1}, ${counted == null ? 1 : 0})`;

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  owner = h.clients.owner;
  acct = crypto.randomUUID();
  msg = crypto.randomUUID();
  await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${acct}, ${bid}, 'Test Bank (test)', 'bank', 0, '2026-04-01', 1)`;
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', 1)`;
});

describe('the day check', () => {
  it('finds UPI by UTR or by amount and time, and lists what does not agree', async () => {
    const b1 = await line({ no: 'C1', mode: 'upi', rupees: 1450, paidAt: at(14, 10) });
    await shot({ target: b1.billId!, rupees: 1450, utr: '433812907165', docAt: at(14, 14), addedAt: at(14, 15) });
    await credit({ rupees: 1450, at: at(14, 14, 40), desc: 'UPI/433812907165/Payment from Ph/XX7996@axl', utr: '433812907165' });
    // No UTR on the screenshot: the same amount at the same time.
    const b2 = await line({ no: 'C2', mode: 'upi', rupees: 3595, paidAt: at(11, 8) });
    await shot({ target: b2.billId!, rupees: 3595, docAt: at(11, 10), addedAt: at(11, 12) });
    await credit({ rupees: 3595, at: at(11, 10, 8), desc: 'UPI/393607116390/Payment from Ph/XX7996@axl' });
    // The UTR is in the bank with another amount.
    const b3 = await line({ no: 'C3', mode: 'upi', rupees: 2000, paidAt: at(15) });
    await shot({ target: b3.billId!, rupees: 2000, utr: '433815220984', docAt: at(15, 2), addedAt: at(15, 3) });
    await credit({ rupees: 1200, at: at(15, 2), desc: 'UPI/433815220984/UPI/XX1495@okaxis', utr: '433815220984' });
    // Not in the bank, though the statement goes past it.
    const b4 = await line({ no: 'C4', mode: 'upi', rupees: 700, paidAt: at(13) });
    await shot({ target: b4.billId!, rupees: 700, docAt: at(13, 1), addedAt: at(13, 2) });
    // No screenshot at all; a bank credit no screenshot claims; money between own accounts is not a "no bill".
    await line({ no: 'C5', mode: 'upi', rupees: 500, paidAt: at(16) });
    await credit({ rupees: 600, at: at(18, 42), desc: 'UPI/433820017734/RAHUL S' });
    await credit({ rupees: 50000, at: at(19), desc: 'UPI/433820019999/EXOSPARK GOA INN' });
    await credit({ rupees: 1, at: at(20), desc: 'UPI/433820020000/LAST LINE', kind: 'other' });
    // Card: one in the report, one not.
    await line({ no: 'C6', mode: 'card', rupees: 1000, paidAt: at(12), approval: '012345', last4: '4242' });
    await line({ no: 'C7', mode: 'card', rupees: 800, paidAt: at(17), approval: '777777', last4: '1111' });
    await settlement({ rupees: 1000, at: at(12, 1), auth: '12345', last4: '4242' });
    await credit({ rupees: 1764, at: at(8, 10) + 86_400_000, desc: 'EZY/ICICIPOS_SET_10XX471727_251126', kind: 'card_settlement' });
    // Cash: counted ₹100 short.
    await line({ no: 'C8', mode: 'cash', rupees: 1200, paidAt: at(18) });
    await close(1100, 1200);

    const k = (await dayCheck(env.DB, bid, DAY))!;
    expect(k.sales).toMatchObject({ bills: 8, billsPaise: 1124500, byMode: { upi: 824500, card: 180000, cash: 120000 } });
    expect(k.upi).toMatchObject({ n: 4, found: 2, foundPaise: 504500, waiting: 0 });
    expect(k.upi.items.map((i) => [i.what.join(), i.state, i.shotPaise, i.bankPaise])).toEqual([
      ['C4', 'notInBank', 70000, null], ['C3', 'differs', 200000, 120000], ['C5', 'noShot', null, 50000]]);
    expect(k.bankNoBill.map((b) => b.amountPaise)).toEqual([60000]);
    expect(k.card).toMatchObject({ n: 2, found: 1, state: 'sort', missing: [{ what: 'C7', amountPaise: 80000, approval: '777777', last4: '1111' }] });
    expect(k.card.payouts.map((p) => p.amountPaise)).toEqual([176400]);
    expect(k.cash).toMatchObject({ state: 'short', countedPaise: 110000, expectedPaise: 120000, diffPaise: -10000 });
    expect(k).toMatchObject({ left: 6, waiting: 0, status: 'sort' });
  });

  it('waits for the bank and the card report; a Day close with no count is "Not counted"', async () => {
    const b1 = await line({ no: 'C1', mode: 'upi', rupees: 300, paidAt: at(9) });
    await shot({ target: b1.billId!, rupees: 300, docAt: at(9, 1), addedAt: at(9, 2) });
    await credit({ rupees: 300, at: at(9, 1, 30), desc: 'UPI/111111111111/A' });
    // After the last statement line: waiting, not missing. One still being read: waiting too.
    const b2 = await line({ no: 'C2', mode: 'upi', rupees: 450, paidAt: at(21) });
    await shot({ target: b2.billId!, rupees: 450, docAt: at(21, 1), addedAt: at(21, 2) });
    const r = await line({ kind: 'receipt', mode: 'upi', rupees: 900, paidAt: at(21, 30), pay: 'rcpt-1' });
    await shot({ target: r.pay, kind: 'receipt', rupees: null, addedAt: at(21, 31), readStatus: 'reading' });
    await line({ no: 'C3', mode: 'card', rupees: 640, paidAt: at(12), approval: '555555' });
    await line({ no: 'C4', mode: 'cash', rupees: 200, paidAt: at(13) });
    await close(null, 200);

    const k = (await dayCheck(env.DB, bid, DAY))!;
    expect(k.upi).toMatchObject({ n: 3, found: 1, waiting: 2 });
    expect(k.upi.items.map((i) => [i.what.join(), i.state])).toEqual([['receipt', 'reading'], ['C2', 'waiting']]);
    expect(k.card).toMatchObject({ state: 'noReport', missing: [] });
    expect(k.cash.state).toBe('notCounted');
    expect(k).toMatchObject({ left: 1, waiting: 3, status: 'sort' });
  });

  it('is all agreed when every payment is found, the card report has every swipe and the cash was counted right', async () => {
    const b1 = await line({ no: 'C1', mode: 'upi', rupees: 300, paidAt: at(9) });
    await shot({ target: b1.billId!, rupees: 300, utr: '222222222222', docAt: at(9, 1), addedAt: at(9, 2) });
    await credit({ rupees: 300, at: at(9, 1, 30), desc: 'UPI/222222222222/A', utr: '222222222222' });
    await credit({ rupees: 5, at: at(23), desc: 'INT CREDIT', kind: 'other' });
    // Two bills paid together on one swipe.
    await line({ no: 'C2', mode: 'card', rupees: 400, paidAt: at(12), pay: 'sw-1', last4: '4242' });
    await line({ no: 'C3', mode: 'card', rupees: 240, paidAt: at(12), pay: 'sw-1', last4: '4242' });
    await settlement({ rupees: 640, at: at(12, 1), auth: '999999', last4: '4242' });
    await line({ no: 'C4', mode: 'cash', rupees: 200, paidAt: at(13) });
    await close(200, 200);

    const k = (await dayCheck(env.DB, bid, DAY))!;
    expect(k.card).toMatchObject({ n: 1, found: 1, state: 'done' });
    expect(k).toMatchObject({ left: 0, waiting: 0, status: 'done' });
  });

  it('comes with the day in Days, for POS days only', async () => {
    await line({ no: 'C1', mode: 'cash', rupees: 200, paidAt: at(13) });
    const r = await owner.get(`/businesses/${bid}/days/${DAY}`);
    expect(r.status).toBe(200);
    expect(r.json.check).toMatchObject({ day: DAY, cash: { state: 'notClosed' }, status: 'sort' });
    expect((await owner.get(`/businesses/${bid}/days/2026-11-23`)).json.check).toBeNull();
  });

  it('a busy day with more screenshots than D1 takes bound values still checks', async () => {
    for (let k = 0; k < 110; k++) {
      const { billId } = await line({ no: `B${k}`, mode: 'upi', rupees: 100 + k, paidAt: at(10, 0, k) });
      await shot({ target: billId!, rupees: 100 + k, docAt: at(10, 0, k), addedAt: at(10, 1, k) });
    }
    const r = await dayCheck(env.DB, bid, DAY);
    expect(r!.upi.n).toBe(110);
  });

  it('a screenshot time read with the wrong year is ignored; it is matched by when it was added', async () => {
    const { billId } = await line({ no: 'Y1', mode: 'upi', rupees: 110, paidAt: at(18, 35) });
    await shot({ target: billId!, rupees: 110, docAt: at(18, 35) - 730 * 86_400_000, addedAt: at(18, 35, 54) });
    await credit({ rupees: 110, at: at(18, 35, 13), desc: 'UPI/633500000001/test' });
    const r = await dayCheck(env.DB, bid, DAY);
    expect(r!.upi.found).toBe(1);
    expect(r!.bankNoBill).toEqual([]);
  });

  it('names each item; a misread time is paired as one; Needs you has the reason and the messages', async () => {
    const b1 = await line({ no: 'N1', mode: 'upi', rupees: 284, paidAt: at(23, 29) });
    await sql`UPDATE pos_bills SET place = 'OH 10' WHERE id = ${b1.billId}`;
    await shot({ target: b1.billId!, rupees: 284, docAt: at(23, 29), addedAt: at(23, 33) });
    // A receipt: ticked ₹1,871, the screenshot is ₹7,758 read at 21:07; the bank has ₹7,758 at 18:07 and nothing else of that amount.
    const r = await line({ kind: 'receipt', mode: 'upi', rupees: 1871, paidAt: at(22, 30), pay: 'pay-rcpt' });
    await sql`UPDATE pos_payment_lines SET debtor_name = 'Test Guest (test)' WHERE payment_id = 'pay-rcpt'`;
    await sql`UPDATE pos_messages SET body = ${JSON.stringify({ receiptNo: 'RCPT/26-27/0901' })} WHERE id = ${msg}`;
    const u = await shot({ target: r.pay, kind: 'receipt', rupees: 7758, docAt: at(21, 7), addedAt: at(22, 30) });
    await sql`UPDATE proof_uploads SET status = 'explained', reason = 'other_receipt', staff_name = 'Test Staff', ticked_paise = 187100, diff_paise = 588700 WHERE id = ${u}`;
    await sql`INSERT INTO proof_messages (id, business_id, target_kind, target_id, from_side, by_name, at, text) VALUES ('pm-1', ${bid}, 'upload', ${u}, 'bookr', 'Test Owner', ${at(23, 18)}, 'Old pos bills')`;
    await credit({ rupees: 7758, at: at(18, 7), desc: 'UPI/320400000001/test' });
    await credit({ rupees: 999, at: at(23, 59), desc: 'UPI/320400000002/test' });

    const k = (await dayCheck(env.DB, bid, DAY))!;
    expect(k.upi.items.map((i) => [i.refs[0].no, i.refs[0].who, i.state])).toEqual([['N1', 'OH 10', 'notInBank']]);
    expect(k.needs).toEqual([expect.objectContaining({ uploadId: u, refs: [{ no: 'RCPT/26-27/0901', who: 'Test Guest (test)' }], by: 'Test Staff', tickedPaise: 187100,
      shotPaise: 775800, diffPaise: 588700, status: 'explained', reason: 'other_receipt', bank: 'timeDiffers', bankPaise: 775800, bankAt: at(18, 7), shotAt: at(21, 7),
      messages: [{ from: 'bookr', by: 'Test Owner', at: at(23, 18), text: 'Old pos bills', photo: false }] })]);
    expect(k.needs[0].reasonLabel).toMatch(/receipt/);
    expect(k.bankNoBill.map((b) => b.amountPaise)).toEqual([99900]);
    expect(k.left).toBe(3);

    // In Days, what staff wrote and this login has not read shows as unread on the row.
    await sql`INSERT INTO proof_messages (id, business_id, target_kind, target_id, from_side, by_name, at, text) VALUES ('pm-2', ${bid}, 'upload', ${u}, 'staff', 'Test Staff', ${at(23, 40)}, 'Will take the receipt')`;
    const days = (await owner.get(`/businesses/${bid}/days/${DAY}`)).json.check;
    expect(days.needs[0]).toMatchObject({ unread: 1, messages: [expect.objectContaining({ text: 'Old pos bills' }), expect.objectContaining({ from: 'staff', text: 'Will take the receipt' })] });
    expect(days.upi.items[0]).toMatchObject({ unread: 0, messages: [] });
  });
});
