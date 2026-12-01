// WhatsApp payment checks (approved 29 Nov 2026): Bookr ticks matching proof and asks in the group about what does not,
// through the listener; staff replies are stored. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { istToMs } from '../src/time';
import { checkShift, readAnswer, runChecks, summaryText } from '../src/waChecks';
import { businessWithAllRoles, Client, env, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
const SECRET = 'test-wa-secret-0123456789';
afterAll(() => { delete env.WA_INGEST_SECRET; return sql.end(); });
const DAY = '2026-11-28';
const at = (h: number, m: number) => istToMs(2026, 11, 28, h, m);

let bid: string;
let owner: Client, accountant: Client, staff: Client;
let groupId: string;
let n = 0;

const add = async (o: { kind: 'upi' | 'bill' | 'card' | 'other'; amount?: number; sent: number; billNo?: string; caption?: string; utr?: string; read?: string;
  reading?: unknown; status?: string; replyTo?: string }) => {
  const id = crypto.randomUUID();
  n++;
  await sql`INSERT INTO wa_items (id, business_id, group_id, wa_message_id, sender_name, sent_at, media_type, file_key, content_sha256, size_bytes,
      caption, kind, read_status, amount_paise, bill_no, utr, extracted_json, status, reply_to_id, created_at)
    VALUES (${id}, ${bid}, ${groupId}, ${'m-' + id}, 'Ajay (test)', ${o.sent}, 'image/jpeg', ${'wa/' + id}, ${'s' + n + id}, 4,
      ${o.caption ?? null}, ${o.kind}, ${o.read ?? 'read'}, ${o.amount == null ? null : o.amount * 100}, ${o.billNo ?? null}, ${o.utr ?? null},
      ${o.reading ? JSON.stringify({ model: 'test', reading: o.reading }) : null}, ${o.status ?? 'pending'}, ${o.replyTo ?? null}, ${Date.now() + n})`;
  return { id, msg: 'm-' + id };
};
const settled = async (no: string, rupees: number, paidAt: number, tenders: [string, number][] = [['upi', rupees]]) => {
  const msg = crypto.randomUUID();
  const id = 'pb-' + no;
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${Date.now()})`;
  await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, printed_at, settled_at, shift_day, gross_paise, discount_paise,
      cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${id}, ${bid}, ${msg}, ${no}, 'Exospark', 1, 'T4', ${paidAt - 60_000}, ${paidAt}, ${DAY}, ${rupees * 100}, 0, 0, 0, 0, ${rupees * 100})`;
  let k = 0;
  for (const [mode, r] of tenders) {
    k++;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
      VALUES (${'l-' + id + k}, ${bid}, ${msg}, ${id}, ${'pay-' + id + k}, 'bill', ${mode}, ${r * 100}, ${r * 100}, ${paidAt}, ${DAY})`;
  }
};
const outbox = async () => sql`SELECT kind, text, quote_id, mention_id, react_to_id, status FROM wa_outbox ORDER BY created_at, kind`;
const checks = async () => sql`SELECT scenario, topic, bill_no, note, state, flag, answer_json FROM wa_checks ORDER BY created_at`;
const listener = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(`/api${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { 'Content-Type': 'application/json', 'X-Bookr-WA-Secret': SECRET } }, env);
  return { status: r.status, json: await r.json() as any };
};

beforeEach(async () => {
  await resetDb();
  env.WA_INGEST_SECRET = SECRET;
  const h = await businessWithAllRoles('XOXO');
  bid = h.bid;
  ({ owner, accountant } = h.clients);
  staff = h.clients.entry_staff;
  groupId = crypto.randomUUID();
  await sql`INSERT INTO wa_groups (id, business_id, wa_group_id, name, active, pos_proof, post_checks, created_at) VALUES (${groupId}, ${bid}, '120363000000000001@g.us', 'Guest payment', 1, 1, 1, ${Date.now()})`;
});

describe('what staff reply', () => {
  it('reads discount, cash, tip, another bill, mode and bill numbers', () => {
    expect(readAnswer(3, 'discount diya', 'less')).toEqual({ as: 'discount' });
    expect(readAnswer(3, '100 cash', 'less')).toEqual({ as: 'cash', paise: 10000 });
    expect(readAnswer(3, 'tip', 'less')).toEqual({ as: 'unclear' }); // a tip never makes the UPI less
    expect(readAnswer(3, 'tip', 'more')).toEqual({ as: 'tip' });
    expect(readAnswer(3, '2611279 ka bhi', 'more')).toEqual({ as: 'other_bill', billNos: ['2611279'] });
    expect(readAnswer(15, 'UPI')).toEqual({ as: 'mode', mode: 'upi' });
    expect(readAnswer(15, 'cash ya upi pata nahi')).toEqual({ as: 'unclear' });
    expect(readAnswer(24, '2611308 2611309')).toEqual({ as: 'bills', billNos: ['2611308', '2611309'] });
    expect(readAnswer(30, 'guest ne order cancel kiya')).toEqual({ as: 'reason', text: 'guest ne order cancel kiya' });
  });
  it('writes the 8 am summary only when something is open', () => {
    expect(summaryText(DAY, [], [])).toBeNull();
    expect(summaryText(DAY, [{ scenario: 4, billNo: 'C261128011', note: '', diffPaise: null }, { scenario: 3, billNo: 'C261128004', note: '', diffPaise: -9000 }],
      [{ billNo: 'C261128020', paise: 64000 }])).toBe('Shift 28 Nov, abhi bhi pending:\n· 1 bill bina proof: C261128011\n· 1 amount/mode difference: C261128004 (₹90 kam)\n· 1 bill close pe unpaid: C261128020 ₹640');
  });
});

describe('ticks and questions', () => {
  it('ticks matching proof, and a difference of up to ₹50, with no message', async () => {
    await settled('C261128001', 860, at(20, 40));
    const a = await add({ kind: 'upi', amount: 860, sent: at(20, 42), caption: 'C261128001' });
    await settled('C261128002', 1450, at(20, 50));
    const b = await add({ kind: 'upi', amount: 1420, sent: at(20, 55), caption: 'C261128002' });
    await checkShift(env.DB, bid, DAY, at(21, 0));
    const o = await outbox();
    expect(o.map((x) => [x.kind, x.react_to_id])).toEqual(expect.arrayContaining([['react', a.msg], ['react', b.msg]]));
    expect(o.filter((x) => x.kind === 'message')).toEqual([]);
    expect((await checks()).map((c) => [c.scenario, c.note, c.state])).toEqual([[2, 'UPI ₹30 short (round-off or tip)', 'closed']]);
    // Run again: nothing posted twice.
    await checkShift(env.DB, bid, DAY, at(21, 1));
    expect(await outbox()).toHaveLength(2);
  });

  it('asks about an amount beyond ₹50, quoting the screenshot and tagging the poster, and stores the reply', async () => {
    await settled('C261128004', 1450, at(21, 0));
    const s = await add({ kind: 'upi', amount: 1350, sent: at(21, 2), caption: 'C261128004' });
    await checkShift(env.DB, bid, DAY, at(21, 3));
    let msgs = (await outbox()).filter((x) => x.kind === 'message');
    expect(msgs).toEqual([{ kind: 'message', text: '{poster} Bill C261128004: bill ₹1,450, UPI ₹1,350 aaya (₹100 kam). Reply: discount, cash, ya doosra screenshot.',
      quote_id: s.msg, mention_id: s.msg, react_to_id: null, status: 'queued' }]);

    // The listener takes it, posts it, says so; a staff reply comes back.
    const send = await listener('GET', '/wa/outbox');
    expect(send.json.send).toEqual([expect.objectContaining({ kind: 'message', groupId: '120363000000000001@g.us', quote: s.msg, mention: s.msg })]);
    expect((await listener('POST', '/wa/outbox/ack', { id: send.json.send[0].id, ok: true, sentMessageId: 'bookr-q1' })).json).toEqual({ ok: true });
    expect((await listener('POST', '/wa/text', { messageId: 'staff-r1', groupId: '120363000000000001@g.us', senderName: 'Ajay (test)', sentAt: at(21, 5), text: '100 cash', replyTo: 'bookr-q1' })).status).toBe(201);
    await runChecks(env as any, at(21, 6));
    const c = (await checks()).find((x) => x.scenario === 3)!;
    expect([c.state, JSON.parse(c.answer_json)]).toEqual(['answered', { as: 'cash', paise: 10000 }]);
    msgs = (await outbox()).filter((x) => x.kind === 'react');
    expect(msgs.map((x) => x.react_to_id)).toEqual(['staff-r1']);

    // The accountant's list.
    const list = await accountant.get(`/businesses/${bid}/wa/checks?day=${DAY}`);
    expect(list.json.checks.map((x: any) => [x.scenario, x.note, x.answer])).toEqual([[3, 'UPI ₹1,350, settled ₹1,450 (₹100 less)', 'reply: ₹100 cash (Ajay (test))']]);
  });

  it('no screenshot: asks at 15 minutes, reminds once at 30, closes when it comes', async () => {
    await settled('C261128011', 1450, at(21, 0));
    const photo = await add({ kind: 'bill', amount: 1450, billNo: 'C261128011', caption: 'upi', sent: at(21, 1) });
    await checkShift(env.DB, bid, DAY, at(21, 10));
    expect(await outbox()).toEqual([]);
    await checkShift(env.DB, bid, DAY, at(21, 16));
    await checkShift(env.DB, bid, DAY, at(21, 25));
    await checkShift(env.DB, bid, DAY, at(21, 32));
    await checkShift(env.DB, bid, DAY, at(21, 50));
    expect((await outbox()).map((x) => [x.text, x.quote_id])).toEqual([
      ['{poster} Bill C261128011 · ₹1,450 UPI: abhi tak UPI screenshot nahi aaya. Isi bill pe reply karke bhejo.', photo.msg],
      ['{poster} Reminder: bill C261128011 · ₹1,450 UPI ka screenshot abhi bhi nahi aaya.', photo.msg]]);
    await add({ kind: 'upi', amount: 1450, sent: at(21, 55), replyTo: photo.msg });
    await checkShift(env.DB, bid, DAY, at(21, 56));
    expect((await checks()).map((c) => [c.scenario, c.state])).toEqual([[4, 'closed']]);
  });

  it('proof added in the Staff app counts: a card bill is not asked about, and an earlier ask closes (1 Dec 2026)', async () => {
    const inApp = async (billId: string, mode: string, t: number) => {
      const u = crypto.randomUUID();
      await sql`INSERT INTO proof_uploads (id, business_id, staff_name, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, mode, status)
        VALUES (${u}, ${bid}, 'Ravi (test)', ${t}, 'camera', ${'p/' + u}, 'image/jpeg', 4, ${DAY}, 100, ${mode}, 'reading')`;
      await sql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (${u}, ${bid}, 'bill', ${billId}, 100, ${mode})`;
    };
    await settled('C261128031', 900, at(21, 0), [['card', 900]]);
    await settled('C261128032', 700, at(21, 0), [['card', 700]]);
    await inApp('pb-C261128031', 'card', at(21, 5));
    await checkShift(env.DB, bid, DAY, at(21, 20));
    expect((await outbox()).map((x) => x.text)).toEqual(['Bill C261128032 · ₹700 card: abhi tak card slip nahi aayi. Isi bill pe reply karke bhejo.']);
    await inApp('pb-C261128032', 'card', at(21, 25));
    await checkShift(env.DB, bid, DAY, at(21, 26));
    expect((await checks()).map((c) => [c.scenario, c.bill_no, c.state])).toEqual([[19, 'C261128032', 'closed']]);
    // A UPI screenshot in the app does not cover the card part.
    await settled('C261128033', 500, at(21, 30), [['card', 500]]);
    await inApp('pb-C261128033', 'upi', at(21, 31));
    await checkShift(env.DB, bid, DAY, at(21, 50));
    expect((await checks()).filter((c) => c.bill_no === 'C261128033').map((c) => c.state)).toEqual(['open']);
  });

  it('a UPI bill with nothing posted: a message with no quote and no tag', async () => {
    await settled('C261128012', 1450, at(21, 20));
    await checkShift(env.DB, bid, DAY, at(21, 40));
    expect((await outbox()).map((x) => [x.text, x.quote_id, x.mention_id])).toEqual([
      ['Bill C261128012 · ₹1,450 UPI POS mein 9:20 pm pe settle hua, par yahan kuch post nahi hua. Bill and UPI screenshot post karo.', null, null]]);
  });

  it('asks which bill a UPI is for; one UPI for two bills with no caption is ticked when only one pair adds up', async () => {
    const lone = await add({ kind: 'upi', amount: 980, sent: at(21, 12) });
    await settled('C261128008', 1450, at(22, 30));
    await settled('C261128009', 900, at(22, 31));
    const both = await add({ kind: 'upi', amount: 2350, sent: at(22, 34) });
    await checkShift(env.DB, bid, DAY, at(22, 40));
    const o = await outbox();
    expect(o.filter((x) => x.kind === 'message').map((x) => [x.text, x.quote_id])).toEqual([['{poster} UPI ₹980, 9:12 pm: ye kis bill ka hai? Reply: bill number.', lone.msg]]);
    expect(o.filter((x) => x.kind === 'react').map((x) => x.react_to_id)).toEqual([both.msg]);
    expect((await checks()).map((c) => [c.scenario, c.note])).toEqual(expect.arrayContaining([[24, 'UPI ₹2,350 matched to 2 bills: C261128008 + C261128009']]));
  });

  it('proof with no POS bill (29 Nov 2026): asks about a card slip and a bill photo the POS lacks; a cash bill needs no note', async () => {
    await settled('C261128020', 469, at(13, 11), [['cash', 469]]);
    const card = await add({ kind: 'card', amount: 1975, sent: at(12, 54) });
    const photo = await add({ kind: 'bill', amount: 700, billNo: '26112532', sent: at(15, 45) });
    await checkShift(env.DB, bid, DAY, at(16, 10));
    expect((await outbox()).filter((x) => x.kind === 'message').map((x) => [x.text, x.quote_id])).toEqual([
      ['{poster} Card slip ₹1,975, 12:54 pm: ye kis bill ka hai? POS mein nahi mila. Reply: bill number.', card.msg],
      ['{poster} Bill 26112532 · ₹700: POS mein nahi mila. Reply: POS ka bill number.', photo.msg]]);
    expect((await checks()).some((c) => c.bill_no === 'C261128020')).toBe(false);
  });

  it('a receipt photo with the amount of a receipt of the hour that has no proof is listed to match, not asked', async () => {
    const msg = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'receipt', '{}', 'stored', ${Date.now()})`;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
      VALUES ('l-rc1', ${bid}, ${msg}, NULL, 'pay-rc1', 'receipt', 'cash', 960000, 960000, 'Room 204 (test)', ${at(13, 39)}, ${DAY})`;
    await add({ kind: 'bill', amount: 9600, billNo: '26112540', sent: at(13, 42) });
    await checkShift(env.DB, bid, DAY, at(14, 10));
    expect((await outbox()).filter((x) => x.kind === 'message')).toEqual([]);
    expect((await checks()).map((c) => [c.scenario, c.note, c.state])).toEqual([
      [11, 'Bill photo 26112540 ₹9,600 at 1:42 pm looks like the receipt at 1:39 pm', 'open']]);
  });

  it('proof with a POS receipt number is matched to the receipt (29 Nov 2026); cash is never asked about', async () => {
    const receipt = async (no: string | null, mode: string, rupees: number, paidAt: number, name: string) => {
      const msg = crypto.randomUUID();
      await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at)
        VALUES (${msg}, ${bid}, 'receipt', ${JSON.stringify(no ? { kind: 'advance', receiptNo: no } : { kind: 'receipt' })}, 'stored', ${Date.now()})`;
      await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
        VALUES (${'l-' + msg}, ${bid}, ${msg}, NULL, ${'pay-' + msg}, 'receipt', ${mode}, ${rupees * 100}, ${rupees * 100}, ${name}, ${paidAt}, ${DAY})`;
    };
    // Sent with its number: a UPI advance, its screenshot captioned with the number two and a half hours later (beyond matching by amount and time).
    await receipt('RCPT/26-27/0057', 'upi', 5000, at(14, 0), 'Advance · A. Guest (test)');
    const upi = await add({ kind: 'upi', amount: 5000, sent: at(16, 30), caption: 'RCPT/26-27/0057 advance' });
    // Sent before the POS sent numbers: a cash receipt for a room, its slip photographed with the number on it.
    await receipt(null, 'cash', 3000, at(15, 0), 'Room XXI (test)');
    await add({ kind: 'bill', amount: 3000, billNo: 'RCPT/26-27/0067', caption: 'cash room XXI', sent: at(15, 5) });
    // Not in the POS: a cash one is listed only; another is asked about as a receipt.
    await add({ kind: 'bill', amount: 1200, billNo: 'RCPT/26-27/0099', caption: 'cash', sent: at(15, 10) });
    const lost = await add({ kind: 'bill', amount: 800, billNo: 'RCPT/26-27/0100', sent: at(15, 12) });
    await checkShift(env.DB, bid, DAY, at(16, 50));
    const o = await outbox();
    expect(o.filter((x) => x.kind === 'message').map((x) => [x.text, x.quote_id])).toEqual([
      ['{poster} Receipt RCPT/26-27/0100 · ₹800: POS mein nahi mili. Reply: POS ka receipt number.', lost.msg]]);
    expect(o.filter((x) => x.kind === 'react').map((x) => x.react_to_id)).toContain(upi.msg);
    expect((await checks()).map((c) => [c.scenario, c.note])).toEqual(expect.arrayContaining([
      [11, 'Receipt photo RCPT/26-27/0099 ₹1,200 cash at 3:10 pm: not in the POS']]));
    expect((await checks()).filter((c) => /0057|0067/.test(c.note))).toEqual([]);
    expect(readAnswer(11, 'RCPT/26-27/0057 hai')).toEqual({ as: 'bills', billNos: ['RCPT/26-27/0057'] });
  });

  it('names a receipt by its number and who it is for, in the question and the 8 am summary (30 Nov 2026)', async () => {
    const receipt = async (no: string | null, rupees: number, paidAt: number, name: string) => {
      const msg = crypto.randomUUID();
      await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at)
        VALUES (${msg}, ${bid}, 'receipt', ${JSON.stringify(no ? { kind: 'receipt', receiptNo: no } : { kind: 'receipt' })}, 'stored', ${Date.now()})`;
      await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
        VALUES (${'l-' + msg}, ${bid}, ${msg}, NULL, ${'pay-' + msg}, 'receipt', 'upi', ${rupees * 100}, ${rupees * 100}, ${name}, ${paidAt}, ${DAY})`;
    };
    await receipt('RCPT/26-27/0060', 2800, at(13, 55), 'Mahak Jain (test)');
    await receipt(null, 44, at(14, 16), 'VIII B · S. Guest (test)');
    await settled('C261128049', 177, at(14, 20));
    await checkShift(env.DB, bid, DAY, at(14, 40));
    expect((await outbox()).map((x) => x.text)).toEqual([
      'Bill C261128049 · ₹177 UPI POS mein 2:20 pm pe settle hua, par yahan kuch post nahi hua. Bill and UPI screenshot post karo.',
      'Receipt RCPT/26-27/0060 (Mahak Jain (test)) · ₹2,800 UPI POS mein 1:55 pm pe settle hua, par yahan kuch post nahi hua. Bill and UPI screenshot post karo.',
      'Receipt VIII B · S. Guest (test) · ₹44 UPI POS mein 2:16 pm pe settle hua, par yahan kuch post nahi hua. Bill and UPI screenshot post karo.']);
    await runChecks(env as any, istToMs(2026, 11, 29, 8, 0));
    const summary = (await outbox()).map((x) => x.text).find((x) => x?.startsWith('Shift'));
    expect(summary).toBe('Shift 28 Nov, abhi bhi pending:\n· 3 bills bina proof: C261128049, RCPT/26-27/0060 (Mahak Jain (test)), receipt VIII B · S. Guest (test)');
  });

  it('around the 8 am shift change, two posts of the same amount for bills of two shifts stay apart (30 Nov 2026)', async () => {
    // As on 30 Nov: the last bill of one shift and an early bill of the next, each settled UPI ₹368, each with its own
    // UPI screenshot and a bill photo replying to it. Each shift's check used to add both screenshots up (₹736).
    const at29 = (h: number, m: number) => istToMs(2026, 11, 29, h, m);
    const bill = async (no: string, day: string, paidAt: number, place: string) => {
      const msg = crypto.randomUUID();
      await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${Date.now()})`;
      await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, printed_at, settled_at, shift_day, gross_paise, discount_paise,
          cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${'pb-' + no}, ${bid}, ${msg}, ${no}, 'Exospark', 1, ${place}, ${paidAt}, ${paidAt}, ${day}, 36800, 0, 0, 0, 0, 36800)`;
      await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
        VALUES (${'l-' + no}, ${bid}, ${msg}, ${'pb-' + no}, ${'pay-' + no}, 'bill', 'upi', 36800, 36800, ${paidAt}, ${day})`;
    };
    await bill('C261129018', '2026-11-28', at29(7, 29), 'OH 4');
    await bill('C261129035', '2026-11-29', at29(8, 16), 'OH 1');
    const upi1 = await add({ kind: 'upi', amount: 368, sent: at29(7, 28) });
    await add({ kind: 'bill', amount: 368, billNo: 'C261129018', caption: 'C261129018', sent: at29(7, 29), replyTo: upi1.msg });
    const upi2 = await add({ kind: 'upi', amount: 368, sent: at29(8, 10) });
    await add({ kind: 'bill', amount: 368, billNo: 'C261129035', caption: 'C261129035', sent: at29(8, 16), replyTo: upi2.msg });
    await checkShift(env.DB, bid, '2026-11-29', at29(8, 17));
    await checkShift(env.DB, bid, '2026-11-28', at29(8, 20));
    const o = await outbox();
    expect(o.filter((x) => x.kind === 'message').map((x) => x.text)).toEqual([]);
    expect(o.filter((x) => x.kind === 'react').map((x) => x.react_to_id)).toEqual(expect.arrayContaining([upi1.msg, upi2.msg]));
    expect((await checks()).filter((c) => c.scenario === 3)).toEqual([]);
  });

  it('one UPI for three bills, two of them on room folios (30 Nov 2026): ticked, one question, closed by the folio receipts', async () => {
    // As on 29 Nov: UPI ₹2,399 captioned with three bills. 080 (XXII ₹891) settled UPI; 035 (XXII ₹672, the shift
    // before) and 061 (XX ₹836) settled to the room folios. Bookr asked "₹1,508 zyada" and "room vs UPI" before.
    const bill = async (no: string, day: string, paidAt: number, place: string, rupees: number, mode: string, folio: string | null) => {
      const msg = crypto.randomUUID();
      await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', ${Date.now()})`;
      await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, place, printed_at, settled_at, shift_day, gross_paise, discount_paise,
          cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES (${'pb-' + no}, ${bid}, ${msg}, ${no}, 'Exospark', 1, ${place}, ${paidAt}, ${paidAt}, ${day}, ${rupees * 100}, 0, 0, 0, 0, ${rupees * 100})`;
      await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
        VALUES (${'l-' + no}, ${bid}, ${msg}, ${'pb-' + no}, ${'pay-' + no}, 'bill', ${mode}, ${rupees * 100}, ${rupees * 100}, ${folio}, ${paidAt}, ${day})`;
    };
    await bill('C261128035', '2026-11-27', at(7, 53), 'XXII', 672, 'room', 'XXII · A. Guest (test)');
    await bill('C261128061', DAY, at(16, 5), 'XX', 836, 'room', 'XX · B. Guest (test)');
    await bill('C261128080', DAY, at(21, 52), 'XXII', 891, 'upi', null);
    const upi = await add({ kind: 'upi', amount: 2399, sent: at(21, 59), caption: 'C261128080  C261128035 C261128061' });
    await add({ kind: 'bill', amount: 836, sent: at(22, 0), replyTo: upi.msg });
    await checkShift(env.DB, bid, DAY, at(22, 15));
    await checkShift(env.DB, bid, '2026-11-27', at(22, 15));
    const o = await outbox();
    expect(o.filter((x) => x.kind === 'message').map((x) => [x.text, x.quote_id])).toEqual([[
      '{poster} UPI ₹2,399 = bill 080 ₹891 + 035 ₹672 + 061 ₹836 ✓. 035 aur 061 POS mein room pe hai. Room XXII pe ₹672 aur room XX pe ₹836 ki UPI receipt banao.', upi.msg]]);
    expect(o.filter((x) => x.kind === 'react').map((x) => x.react_to_id)).toEqual([upi.msg]);
    expect((await checks()).filter((c) => c.state === 'open').map((c) => [c.scenario, c.bill_no, c.note])).toEqual([[32, 'C261128080 + C261128035 + C261128061',
      'UPI ₹2,399 paid together: ✓ ₹891 + ₹672 + ₹836 = ₹2,399 · ✗ XXII ₹672 on room folio, no receipt · ✗ XX ₹836 on room folio, no receipt']]);

    // No reminder; one folio receipt is not enough.
    const receipt = async (folio: string, rupees: number, paidAt: number) => {
      const msg = crypto.randomUUID();
      await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'receipt', '{}', 'stored', ${Date.now()})`;
      await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, debtor_name, paid_at, shift_day)
        VALUES (${'l-' + msg}, ${bid}, ${msg}, NULL, ${'pay-' + msg}, 'receipt', 'upi', ${rupees * 100}, ${rupees * 100}, ${folio}, ${paidAt}, ${'2026-11-29'})`;
    };
    await receipt('XX · B. Guest (test)', 836, istToMs(2026, 11, 29, 10, 0));
    await checkShift(env.DB, bid, DAY, istToMs(2026, 11, 29, 10, 5));
    expect((await outbox()).filter((x) => x.kind === 'message')).toHaveLength(1);
    expect((await checks()).find((c) => c.scenario === 32)!.state).toBe('open');
    // At check-out two days later: the shift is looked at again and the check closes.
    await receipt('XXII · A. Guest (test)', 672, istToMs(2026, 11, 30, 11, 0));
    await runChecks(env as any, istToMs(2026, 11, 30, 11, 5));
    expect((await checks()).find((c) => c.scenario === 32)).toMatchObject({ state: 'closed',
      note: 'UPI ₹2,399 paid together: ✓ ₹891 + ₹672 + ₹836 = ₹2,399 · ✓ XXII ₹672 folio receipt · ✓ XX ₹836 folio receipt' });
    expect((await outbox()).filter((x) => x.kind === 'message')).toHaveLength(1);
  });

  it('mode differs, failed payment, same UTR posted again, unreadable photo', async () => {
    await settled('C261128014', 860, at(22, 0), [['cash', 860]]);
    const upi = await add({ kind: 'upi', amount: 860, sent: at(22, 2), caption: 'C261128014', utr: '612345678212' });
    const again = await add({ kind: 'upi', amount: 860, sent: at(22, 20), utr: '612345678212' });
    const failed = await add({ kind: 'upi', amount: 500, sent: at(22, 5), status: 'rejected', reading: { kind: 'upi', legible: 'clear', upi: { status: 'failed' } } });
    const blur = await add({ kind: 'upi', sent: at(22, 6), read: 'failed' });
    await checkShift(env.DB, bid, DAY, at(22, 30));
    const texts = new Map((await outbox()).filter((x) => x.kind === 'message').map((x) => [x.quote_id, x.text]));
    expect(texts.get(upi.msg)).toBe('{poster} Bill C261128014: POS mein cash hai, par ye photo ₹860 ka UPI hai. Sahi kya hai? Reply: cash ya UPI.');
    expect(texts.get(again.msg)).toBe('{poster} Ye UPI (ref …8212, ₹860) pehle hi bill C261128014 ke liye post ho chuka hai. Is bill ka apna screenshot bhejo.');
    expect(texts.get(failed.msg)).toBe('{poster} is screenshot mein payment failed hai. Guest se check karo.');
    expect(texts.get(blur.msg)).toBe('{poster} Ye screenshot padha nahi ja raha. Saaf screenshot bhejo.');
  });

  it('cancelled and changed bills from the POS ask for the reason; a reprint is only listed', async () => {
    const key = (await owner.post(`/businesses/${bid}/pos/link`)).json.key;
    const pos = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });
    const r = await pos([
      { id: crypto.randomUUID(), kind: 'bill_void', body: { billNo: 'C261128012', totalPaise: 145000, reason: 'Guest left', voidedAt: at(22, 20) } },
      { id: crypto.randomUUID(), kind: 'bill_changed', body: { change: 'rebill', billId: 'b2', billNo: 'C261128015', beforeBillNo: 'C261128013', beforePaise: 145000, afterPaise: 125000,
        reason: 'Items returned', by: 'Ravi', at: at(22, 50), rebilledBy: 'Ravi', rebilledAt: at(22, 50), shiftDay: DAY } },
      { id: crypto.randomUUID(), kind: 'bill_changed', body: { change: 'reprint', billId: 'b3', billNo: 'C261128016', beforeBillNo: 'C261128016', beforePaise: 50000, afterPaise: 50000,
        by: 'Ravi', at: at(22, 55), reason: 'Copy', shiftDay: DAY } },
      { id: crypto.randomUUID(), kind: 'bill_open', body: { billId: 'b4', billNo: 'C261128020', printedAt: at(23, 0), totalPaise: 64000, billShiftDay: DAY, place: 'T2', guest: null,
        asOfShiftDay: DAY, asOf: istToMs(2026, 11, 29, 8, 0) } },
      { id: crypto.randomUUID(), kind: 'shift_closed', body: { shiftDay: DAY, closedAt: istToMs(2026, 11, 29, 8, 0), closedBy: 'Ravi', auto: true, drawerCounted: false,
        expectedCashPaise: 1200000, billsPrinted: 40, billsSettled: 38, settledBillNos: [], billsVoided: 1, voidedBillNos: ['C261128012'], modeTotalsPaise: { cash: 1200000 }, openBills: [] } },
    ]);
    expect(r.json.results.map((x: any) => x.result)).toEqual(['stored', 'stored', 'stored', 'stored', 'stored']);
    expect((await sql`SELECT counted_paise, drawer_counted, auto, json_extract(recon_json, '$.billsPrinted') AS printed FROM pos_shift_closes`)[0]).toEqual({ counted_paise: null, drawer_counted: 0, auto: 1, printed: 40 });

    await checkShift(env.DB, bid, DAY, at(23, 0));
    expect((await outbox()).map((x) => x.text)).toEqual([
      'Bill C261128012 · ₹1,450 10:20 pm pe cancel hua. Reply: reason.',
      'Bill C261128013 print ke baad badla gaya: ₹1,450 → ₹1,250. Reply: reason.']);
    expect((await checks()).map((c) => [c.scenario, c.note])).toEqual(expect.arrayContaining([[31, 'Printed again (Copy)']]));
  });
});

describe("Don't ask and Ignore (30 Nov 2026)", () => {
  const W = () => `/businesses/${bid}/wa`;
  const cardOf = async (id: string) => {
    const r = await accountant.get(`${W()}/inbox?tab=pending`);
    for (const sh of r.json.shifts) for (const c of sh.cards) for (const it of [c.upi, c.bill, c.other]) if (it?.id === id) return it;
    return null;
  };

  it("Don't ask: no question, the ✅ still goes, the check is listed; Ask again asks while the photo is recent", async () => {
    const lone = await add({ kind: 'upi', amount: 980, sent: at(21, 12) });
    await settled('C261128008', 1450, at(21, 30));
    const paid = await add({ kind: 'upi', amount: 1450, sent: at(21, 31), caption: 'C261128008' });
    expect((await staff.post(`${W()}/items/mark`, { itemIds: [lone.id], mark: 'no_ask' })).status).toBe(403);
    expect((await accountant.post(`${W()}/items/mark`, { itemIds: [lone.id, paid.id], mark: 'no_ask', reason: 'staff testing' })).json).toEqual({ marked: 2 });
    await checkShift(env.DB, bid, DAY, at(21, 40));
    const o = await outbox();
    expect(o.filter((x) => x.kind === 'message')).toEqual([]);
    expect(o.filter((x) => x.kind === 'react').map((x) => x.react_to_id)).toEqual([paid.msg]);
    const list = (await accountant.get(`${W()}/checks?day=${DAY}`)).json.checks;
    expect(list.map((c: any) => [c.scenario, c.state, c.askedAt, c.mark?.mark])).toEqual([[11, 'open', null, 'no_ask']]);
    const card = await cardOf(lone.id);
    expect(card.mark).toEqual(expect.objectContaining({ mark: 'no_ask', reason: 'staff testing' }));
    expect(card.bookr.unasked).toHaveLength(1);

    expect((await accountant.post(`${W()}/items/${lone.id}/unmark`)).status).toBe(200);
    await checkShift(env.DB, bid, DAY, at(21, 45));
    expect((await outbox()).filter((x) => x.kind === 'message').map((x) => x.quote_id)).toEqual([lone.msg]);
    const history = (await owner.get(`${W()}/pauses`)).json.history;
    expect(history.map((h: any) => [h.action, h.mark])).toEqual([['wa.ask_unmark', 'no_ask'], ['wa.ask_mark', 'no_ask'], ['wa.ask_mark', 'no_ask']]);
  });

  it("Don't ask on a question already asked closes it, with no reminder", async () => {
    await settled('C261128011', 1450, at(21, 0));
    const photo = await add({ kind: 'bill', amount: 1450, billNo: 'C261128011', caption: 'upi', sent: at(21, 1) });
    await checkShift(env.DB, bid, DAY, at(21, 16));
    expect((await outbox()).length).toBe(1);
    await owner.post(`${W()}/items/mark`, { itemIds: [photo.id], mark: 'no_ask' });
    await checkShift(env.DB, bid, DAY, at(21, 35));
    expect((await outbox()).length).toBe(1);
    expect((await checks()).map((c) => [c.scenario, c.state])).toEqual([[4, 'closed']]);
    const card = await cardOf(photo.id);
    expect(card.bookr.messages.map((m: any) => m.text)).toEqual(['Bill C261128011 · ₹1,450 UPI: abhi tak UPI screenshot nahi aaya. Isi bill pe reply karke bhejo.']);
  });

  it('Ignore: no ✅, not used to match, a queued ✅ is dropped, and it stays in the inbox marked', async () => {
    await settled('C261128012', 1450, at(21, 0));
    const shot = await add({ kind: 'upi', amount: 1450, sent: at(21, 2), caption: 'C261128012' });
    await checkShift(env.DB, bid, DAY, at(21, 3));
    expect((await outbox()).map((x) => [x.kind, x.status])).toEqual([['react', 'queued']]);
    await accountant.post(`${W()}/items/mark`, { itemIds: [shot.id], mark: 'ignore' });
    expect((await outbox()).map((x) => [x.kind, x.status])).toEqual([['react', 'dropped']]);
    await checkShift(env.DB, bid, DAY, at(21, 30));
    // The bill now has no proof: Bookr asks about the bill, never about the ignored photo.
    expect((await outbox()).filter((x) => x.kind === 'message').map((x) => [x.quote_id, x.text.startsWith('Bill C261128012')])).toEqual([[null, true]]);
    expect((await cardOf(shot.id)).mark.mark).toBe('ignore');
  });

  it('a paused window: photos in it are not asked about; removing it lets Bookr ask', async () => {
    const lone = await add({ kind: 'upi', amount: 980, sent: at(21, 12) });
    const late = await add({ kind: 'upi', amount: 640, sent: at(21, 20) });
    expect((await staff.post(`${W()}/pauses`, { from: '2026-11-28 21:00', to: '2026-11-28 21:30', mark: 'no_ask' })).status).toBe(403);
    expect((await accountant.post(`${W()}/pauses`, { from: '2026-11-28 21:00', to: '2026-11-30 21:30', mark: 'no_ask' })).status).toBe(400);
    vi.useFakeTimers({ now: at(21, 25), toFake: ['Date'] });
    const r = await accountant.post(`${W()}/pauses`, { from: '2026-11-28 21:00', to: '2026-11-28 21:30', mark: 'no_ask', reason: 'staff testing the group' });
    vi.useRealTimers();
    expect(r.status).toBe(201);
    await checkShift(env.DB, bid, DAY, at(21, 40));
    expect((await outbox()).filter((x) => x.kind === 'message')).toEqual([]);
    const v = (await owner.get(`${W()}/pauses`)).json;
    expect(v.pauses.map((p: any) => [p.mark, p.photos, p.reason])).toEqual([['no_ask', 2, 'staff testing the group']]);
    expect((await cardOf(late.id)).pause).toEqual(expect.objectContaining({ mark: 'no_ask', fromAt: at(21, 0), toAt: at(21, 30) }));
    const list = (await accountant.get(`${W()}/checks?day=${DAY}`)).json.checks;
    expect(list.map((c: any) => [c.mark?.mark, c.mark?.pausedFrom])).toEqual([['no_ask', at(21, 0)], ['no_ask', at(21, 0)]]);

    expect((await accountant.del(`${W()}/pauses/${r.json.id}`)).status).toBe(200);
    await checkShift(env.DB, bid, DAY, at(21, 45));
    expect((await outbox()).filter((x) => x.kind === 'message').map((x) => x.quote_id).sort()).toEqual([lone.msg, late.msg].sort());
  });
});

describe('the listener', () => {
  it('posts nowhere until the owner switches a group on, and the accountant cannot', async () => {
    await sql`UPDATE wa_groups SET post_checks = 0`;
    await settled('C261128012', 1450, at(21, 20));
    await runChecks(env as any, at(21, 40));
    expect(await outbox()).toEqual([]);
    expect((await listener('POST', '/wa/heartbeat', {})).json.postGroups).toEqual([]);
    expect((await accountant.post(`/businesses/${bid}/wa/groups/${groupId}/post-checks`, { on: true })).status).toBe(403);
    expect((await owner.post(`/businesses/${bid}/wa/groups/${groupId}/post-checks`, { on: true })).status).toBe(200);
    expect((await listener('POST', '/wa/heartbeat', {})).json.postGroups).toEqual(['120363000000000001@g.us']);
  });

  it('serves messages before ticks, at most 60 an hour a group', async () => {
    const t = Date.now();
    for (let k = 0; k < 58; k++) {
      await sql`INSERT INTO wa_outbox (id, business_id, group_id, kind, text, status, sent_at, created_at) VALUES (${crypto.randomUUID()}, ${bid}, ${groupId}, 'message', 'x', 'sent', ${t - 10 * 60_000}, ${t - 20 * 60_000})`;
    }
    await sql`INSERT INTO wa_outbox (id, business_id, group_id, kind, react_to_id, emoji, created_at) VALUES (${crypto.randomUUID()}, ${bid}, ${groupId}, 'react', 'm1', '✅', ${t - 5000})`;
    await sql`INSERT INTO wa_outbox (id, business_id, group_id, kind, react_to_id, emoji, created_at) VALUES (${crypto.randomUUID()}, ${bid}, ${groupId}, 'react', 'm2', '✅', ${t - 4000})`;
    await sql`INSERT INTO wa_outbox (id, business_id, group_id, kind, text, created_at) VALUES (${crypto.randomUUID()}, ${bid}, ${groupId}, 'message', 'question', ${t - 1000})`;
    const s = await listener('GET', '/wa/outbox');
    expect(s.json.send.map((x: any) => x.kind === 'message' ? x.text : x.react.messageId)).toEqual(['question', 'm1']);
    // Served and not acked: not served again straight away.
    expect((await listener('GET', '/wa/outbox')).json.send).toEqual([]);
  });

  it('refuses a wrong secret', async () => {
    const r = await app.request('/api/wa/outbox', { headers: { 'X-Bookr-WA-Secret': 'wrong-secret-0123456789' } }, env);
    expect(r.status).toBe(401);
  });
});
