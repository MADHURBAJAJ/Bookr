// Proof to book (4 Dec 2026): where a payment screenshot and what staff ticked differ, a person books the difference
// against UPI to clear (Card to clear for a slip). Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, owner: Client, staff: Client, msg: string;
let n = 0;
const P = () => `/businesses/${bid}/ledger`;

async function bill(no: string, day: string, rupees: number) {
  await sql`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, printed_at, settled_at, shift_day, gross_paise, discount_paise,
    cgst_paise, sgst_paise, round_off_paise, total_paise, place, guest_name) VALUES (${'bill-' + no}, ${bid}, ${msg}, ${no}, 'Test Hostel', 0, 1, 1, ${day}, ${rupees * 100}, 0, 0, 0, 0, ${rupees * 100}, 'T 1', 'Asha')`;
  return 'bill-' + no;
}
async function receipt(no: string, day: string, rupees: number, name: string) {
  n++;
  const m = crypto.randomUUID(), pay = `pay-${n}`;
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${m}, ${bid}, 'receipt', ${JSON.stringify({ receiptNo: no })}, 'stored', 1)`;
  await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day, debtor_name)
    VALUES (${'pl-' + n}, ${bid}, ${m}, NULL, ${pay}, 'receipt', 'upi', ${rupees * 100}, ${rupees * 100}, 1, ${day}, ${name})`;
  return pay;
}
async function shot(o: { day: string; ticked: number; came: number | null; status: string; reason?: string | null; targets: [string, string, number][]; mode?: string; by?: string }) {
  const id = crypto.randomUUID();
  n++;
  await sql`INSERT INTO proof_uploads (id, business_id, staff_name, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise, read_status, amount_paise,
      status, diff_paise, reason, mode) VALUES (${id}, ${bid}, ${o.by ?? 'Ravi'}, ${n}, 'camera', ${'proof/' + id}, 'image/jpeg', 4, ${o.day}, ${o.ticked * 100}, 'read',
      ${o.came == null ? null : o.came * 100}, ${o.status}, ${o.came == null ? null : (o.came - o.ticked) * 100}, ${o.reason ?? null}, ${o.mode ?? 'upi'})`;
  for (const [kind, key, rupees] of o.targets)
    await sql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (${id}, ${bid}, ${kind}, ${key}, ${rupees * 100}, ${o.mode ?? 'upi'})`;
  return id;
}
const ledgers = async () => (await owner.get(`${P()}/ledgers`)).json.ledgers as { id: string; name: string; balancePaise?: number }[];
const led = async (re: RegExp) => (await ledgers()).find((l) => re.test(l.name))!.id;
const lines = (voucherId: string) => sql`SELECT g.name, l.dr_paise AS dr, l.cr_paise AS cr FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
  WHERE l.voucher_id = ${voucherId} ORDER BY l.dr_paise DESC`;

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  ({ owner, entry_staff: staff } = h.clients);
  msg = crypto.randomUUID();
  await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', 1)`;
  await owner.get(`${P()}/ledgers`); // makes the books' own ledgers
});

describe('proof to book', () => {
  it('lists differences with suggestions, books journals against UPI to clear, skips and undoes', async () => {
    const b1 = await bill('T0001', '2026-12-02', 368);
    const disc = await shot({ day: '2026-12-02', ticked: 368, came: 300, status: 'explained', reason: 'discount', targets: [['bill', b1, 368]] });
    const r1 = await receipt('RCPT/T/0001', '2026-12-02', 500, 'Meera');
    const more = await shot({ day: '2026-12-02', ticked: 500, came: 1200, status: 'needs', targets: [['receipt', r1, 500]] });
    const round = await shot({ day: '2026-12-02', ticked: 500, came: 1000, status: 'needs', targets: [['receipt', await receipt('RCPT/T/0002', '2026-12-02', 500, 'Kabir'), 500]] });
    const r3 = await receipt('RCPT/T/0003', '2026-12-02', 1871, 'Nina');
    const other = await shot({ day: '2026-12-02', ticked: 1871, came: 7758, status: 'explained', reason: 'other_receipt', targets: [['receipt', r3, 1871]] });
    await sql`INSERT INTO proof_messages (id, business_id, target_kind, target_id, from_side, by_name, at, text) VALUES ('m1', ${bid}, 'upload', ${other}, 'staff', 'Ravi', 1, 'Old bills')`;
    await sql`INSERT INTO proof_messages (id, business_id, target_kind, target_id, from_side, by_name, at, text) VALUES ('m2', ${bid}, 'upload', ${other}, 'bookr', 'Owner', 2, 'Which bills?')`;
    const ro1 = await shot({ day: '2026-12-02', ticked: 209, came: 210, status: 'roundoff', targets: [['bill', await bill('T0002', '2026-12-02', 209), 209]] });
    const ro2 = await shot({ day: '2026-12-02', ticked: 164, came: 152, status: 'roundoff', targets: [['bill', await bill('T0003', '2026-12-02', 164), 164]] });
    await shot({ day: '2026-12-02', ticked: 300, came: 300, status: 'matched', targets: [['bill', await bill('T0004', '2026-12-02', 300), 300]] });
    await shot({ day: '2026-12-02', ticked: 300, came: 200, status: 'removed', reason: 'wrong', targets: [['bill', await bill('T0005', '2026-12-02', 300), 300]] });
    await shot({ day: '2026-11-30', ticked: 300, came: 200, status: 'explained', reason: 'discount', targets: [['bill', await bill('T0006', '2026-11-30', 300), 300]] });
    await shot({ day: '2026-12-02', ticked: 3000, came: null, status: 'needs', targets: [['receipt', await receipt('RCPT/T/0004', '2026-12-02', 3000, 'Dev'), 3000]] });
    await shot({ day: '2026-12-02', ticked: 5000, came: 4000, status: 'pending', targets: [['advance', 'adv-1', 5000]] });

    expect((await staff.get(`${P()}/proof`)).status).toBe(403);
    const r = (await owner.get(`${P()}/proof`)).json;
    const by = (id: string) => r.items.find((i: { rowIds: string[] }) => i.rowIds.includes(id));
    // Matched, removed, before the books start, not read and advances are not here; round-offs are one line.
    expect(r.items.length).toBe(5);
    expect(r.notRead.length).toBe(1);
    expect(by(disc)).toMatchObject({ paidTo: 'T0001', who: 'T 1 · Asha', diff: -6800, paise: 6800, tickedPaise: 36800, camePaise: 30000, reason: 'Discount',
      s: { state: 'sure', ledgerId: await led(/^discount allowed$/i), why: 'less came · staff: Discount · your 3 Dec rule' } });
    expect(by(more)).toMatchObject({ paidTo: 'RCPT/T/0001', who: 'Meera', diff: 70000, s: { state: 'ask', ledgerId: await led(/^suspense$/i), why: 'more came · paid more, staff gave no reason · Suspense for 7 days' } });
    expect(by(round).s.why).toBe('more came · ₹500 more, a round sum: an advance? · Suspense for now');
    expect(by(other).s).toEqual({ state: 'check', ledgerId: await led(/^suspense$/i), why: 'more came · staff say a POS receipt will take it · none in the POS yet' });
    expect(by(other)).toMatchObject({ reason: 'Also pays something else', key: 'other_receipt', msg: 'Old bills', msgs: 2 });
    expect(by(ro1)).toMatchObject({ rowIds: [ro1, ro2], diff: -1100, paise: 1100, roundOff: true, s: { state: 'sure', ledgerId: await led(/^round off$/i), why: 'less came, net · ₹1 more, ₹12 less' } });

    // A POS receipt of the extra money turns "also pays something else" into a skip.
    await receipt('RCPT/T/0005', '2026-12-03', 5887, 'Nina');
    const r2 = (await owner.get(`${P()}/proof`)).json;
    expect(r2.items.find((i: { rowIds: string[] }) => i.rowIds[0] === other).s).toEqual({ state: 'check', ledgerId: null, why: 'more came · POS receipt of ₹5,887 on 3 Dec (Nina) · skip this' });

    // Book: less came → Dr Discount allowed, Cr UPI to clear; more came → Dr UPI to clear, Cr Suspense; round-offs as one journal.
    expect((await staff.post(`${P()}/proof/book`, { items: [] })).status).toBe(403);
    const upi = await led(/^upi to clear$/i);
    const b = await owner.post(`${P()}/proof/book`, { items: [
      { rowIds: [disc], lines: [{ ledgerId: await led(/^discount allowed$/i), paise: 6800 }] },
      { rowIds: [more], lines: [{ ledgerId: await led(/^suspense$/i), paise: 70000 }] },
      { rowIds: [ro1, ro2], lines: [{ ledgerId: await led(/^round off$/i), paise: 1100 }] },
      { rowIds: [round], lines: [{ ledgerId: upi, paise: 50000 }] },
      { rowIds: [round], lines: [{ ledgerId: await led(/^suspense$/i), paise: 49900 }] },
      { rowIds: [disc, more], lines: [{ ledgerId: await led(/^suspense$/i), paise: 63200 }] },
      { rowIds: [disc], lines: [{ ledgerId: await led(/^discount allowed$/i), paise: 6800 }] }] });
    expect(b.json.results.map((x: { error?: string }) => x.error ?? 'ok')).toEqual(['ok', 'ok', 'ok', 'Choose a ledger other than UPI to clear.',
      'The amount is not the difference. Refresh.', 'This difference is already booked or has changed. Refresh.', 'This difference is already booked or has changed. Refresh.']);
    const [vDisc, vMore, vRo] = b.json.results.map((x: { voucherId?: string }) => x.voucherId);
    expect((await lines(vDisc)).map((l) => [l.name, l.dr, l.cr])).toEqual([[expect.stringMatching(/discount allowed/i), 6800, 0], [expect.stringMatching(/upi to clear/i), 0, 6800]]);
    expect((await lines(vMore)).map((l) => [l.name, l.dr, l.cr])).toEqual([[expect.stringMatching(/upi to clear/i), 70000, 0], [expect.stringMatching(/suspense/i), 0, 70000]]);
    expect((await lines(vRo)).map((l) => [l.name, l.dr, l.cr])).toEqual([[expect.stringMatching(/round off/i), 1100, 0], [expect.stringMatching(/upi to clear/i), 0, 1100]]);
    const v = (await sql`SELECT day, type, source_kind, narration FROM vouchers WHERE id = ${vDisc}`)[0];
    expect(v).toMatchObject({ day: '2026-12-02', type: 'journal', source_kind: 'day_check' });
    expect(v.narration).toBe('Screenshot less than ticked · T0001 · staff: Discount · by Ravi');

    // Skip needs a reason; Undo puts the line back (the round-off journal goes as one).
    expect((await owner.post(`${P()}/proof/skip`, { rowId: other, note: ' ' })).status).toBe(400);
    expect((await owner.post(`${P()}/proof/skip`, { rowId: other, note: 'POS receipt RCPT/T/0005 took it' })).status).toBe(200);
    expect((await owner.post(`${P()}/proof/skip`, { rowId: other, note: 'again' })).status).toBe(400);
    let after = (await owner.get(`${P()}/proof`)).json;
    expect(after.items.map((i: { rowIds: string[] }) => i.rowIds[0])).toEqual([round]);
    expect(after.done.length).toBe(4);
    expect(after.done.find((d: { voucherId: string }) => d.voucherId === vRo)).toMatchObject({ paise: 1100, ledgers: expect.stringMatching(/round off/i) });
    expect(after.done.find((d: { voucherId: string | null }) => !d.voucherId)).toMatchObject({ rowId: other, note: 'POS receipt RCPT/T/0005 took it' });
    expect((await owner.post(`${P()}/proof/undo`, { rowId: ro2 })).status).toBe(200);
    expect((await owner.post(`${P()}/proof/undo`, { rowId: other })).status).toBe(200);
    expect((await sql`SELECT count(*) AS n FROM vouchers WHERE id = ${vRo}`)[0].n).toBe(0);
    after = (await owner.get(`${P()}/proof`)).json;
    expect(after.items.length).toBe(3);
    expect(after.done.length).toBe(2);
    expect((await owner.post(`${P()}/proof/undo`, { rowId: ro1 })).status).toBe(400);
  });

  it('a card slip books against Card to clear; staff reasons part cash and tip', async () => {
    const card = await shot({ day: '2026-12-03', ticked: 1000, came: 900, status: 'explained', reason: 'part_cash', mode: 'card', targets: [['bill', await bill('T0010', '2026-12-03', 1000), 1000]] });
    const tip = await shot({ day: '2026-12-03', ticked: 1000, came: 1100, status: 'explained', reason: 'tip', targets: [['bill', await bill('T0011', '2026-12-03', 1000), 1000]] });
    let r = (await owner.get(`${P()}/proof`)).json;
    const by = (id: string) => r.items.find((i: { rowIds: string[] }) => i.rowIds[0] === id);
    expect(by(card).s).toEqual({ state: 'check', ledgerId: await led(/^cash \(counter\)$/i), why: 'less came · staff: part paid in cash' });
    expect(by(card).clearLedgerId).toBe(await led(/^card to clear$/i));
    expect(by(tip).s).toEqual({ state: 'check', ledgerId: null, why: 'more came · staff: Tip · no Tips ledger yet' });
    await owner.post(`${P()}/ledgers`, { name: 'Tips', group: 'indirect_income' });
    r = (await owner.get(`${P()}/proof`)).json;
    expect(by(tip).s).toMatchObject({ state: 'sure', why: 'more came · staff: Tip · your 3 Dec rule' });
    const b = await owner.post(`${P()}/proof/book`, { items: [{ rowIds: [card], lines: [{ ledgerId: await led(/^cash \(counter\)$/i), paise: 10000 }] }] });
    expect((await lines(b.json.results[0].voucherId)).map((l) => [l.name, l.dr, l.cr])).toEqual([[expect.stringMatching(/cash \(counter\)/i), 10000, 0], [expect.stringMatching(/card to clear/i), 0, 10000]]);
  });

  it('Next time saves a rule by staff reason and way; a split books several ledgers', async () => {
    await owner.post(`${P()}/ledgers`, { name: 'Tips', group: 'indirect_income' });
    const tips = await led(/^tips$/i), adv = await led(/^advances from guests$/i), susp = await led(/^suspense$/i);
    const a = await shot({ day: '2026-12-03', ticked: 1000, came: 1200, status: 'explained', reason: 'other_slip', targets: [['bill', await bill('T0020', '2026-12-03', 1000), 1000]] });
    const b = await shot({ day: '2026-12-03', ticked: 500, came: 800, status: 'explained', reason: 'other_slip', targets: [['bill', await bill('T0021', '2026-12-03', 500), 500]] });
    const c = await shot({ day: '2026-12-03', ticked: 500, came: 400, status: 'explained', reason: 'other_slip', targets: [['bill', await bill('T0022', '2026-12-03', 500), 500]] });
    const d = await shot({ day: '2026-12-03', ticked: 1663, came: 3163, status: 'needs', targets: [['bill', await bill('T0023', '2026-12-03', 1663), 1663]] });
    let r = (await owner.get(`${P()}/proof`)).json;
    const by = (id: string) => r.items.find((i: { rowIds: string[] }) => i.rowIds[0] === id);
    expect(by(b).s).toEqual({ state: 'check', ledgerId: null, why: 'more came · staff: rest on another screenshot · usually skip' });
    expect(by(d).key).toBeNull();
    const x = await owner.post(`${P()}/proof/book`, { items: [
      { rowIds: [a], lines: [{ ledgerId: tips, paise: 20000 }], remember: true },
      { rowIds: [d], lines: [{ ledgerId: adv, paise: 100000 }, { ledgerId: tips, paise: 40000 }] },
      { rowIds: [d], lines: [{ ledgerId: adv, paise: 100000 }, { ledgerId: tips, paise: 50000 }], remember: true }] });
    expect(x.json.results.map((y: { error?: string }) => y.error ?? 'ok')).toEqual(['ok', 'The parts do not add up to the difference.', 'ok']);
    expect((await lines(x.json.results[2].voucherId)).map((l) => [l.name, l.dr, l.cr])).toEqual([[expect.stringMatching(/upi to clear/i), 150000, 0],
      [expect.stringMatching(/advances from guests/i), 0, 100000], [expect.stringMatching(/tips/i), 0, 50000]]);
    // The rule is by reason and way: more coming is Tips; less coming is not covered. No rule from a line without a reason.
    expect(await sql`SELECT reason, direction FROM proof_rules WHERE business_id = ${bid}`).toEqual([{ reason: 'other_slip', direction: 'more' }]);
    r = (await owner.get(`${P()}/proof`)).json;
    expect(by(b).s).toEqual({ state: 'sure', ledgerId: tips, why: 'more came · your rule' });
    expect(by(c).s.state).toBe('check');
    expect(susp).toBeTruthy();
  });
});
