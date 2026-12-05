// Booking team advances (30 Nov 2026): an advance the booking team enters in Djubo from 1 Dec goes to Bookr as
// booking_advance (resent with the same id when it changes); the room bill shows it as pending; once Bookr confirms the
// exact amount the POS issues a receipt (RCPT, not printed) that is kept out of the counter's totals. And the Staff app's
// Payment proof says it is not ready while Bookr is not. Names, bookings and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { Client, db, dispose, q, setupBusiness } from './helpers';
import { ADVANCES_FROM, issueAdvanceReceipt, pullConfirmed, syncAdvances } from '../src/booking-advances';
import { stayMoney } from '../src/routes/frontdesk';

afterAll(dispose);
const msgs = async (bid: string, kind: string) => (await q('SELECT body FROM outbox WHERE business_id = ? AND kind = ? ORDER BY created_at, rowid', bid, kind)).map((r: any) => JSON.parse(r.body));

async function djubo(bid: string, ref: string, guest: string, paid: number, by: string, at: number, bookingId?: string) {
  const id = bookingId ?? crypto.randomUUID();
  const t = Date.now();
  if (!bookingId) {
    await q(`INSERT INTO bookings (id, business_id, source, ext_ref, guest_name, phone, room_type, check_in, check_out, status, amount_paise, paid_paise, created_at, updated_at)
      VALUES (?, ?, 'djubo', ?, ?, '9876500010', 'Deluxe', '2026-12-05', '2026-12-07', 'approved', 600000, ?, ?, ?)`, id, bid, ref, guest, paid, t, t);
  } else await q('UPDATE bookings SET paid_paise = ? WHERE id = ?', paid, id);
  const mail = crypto.randomUUID();
  await q(`INSERT INTO inbound_mails (id, business_id, message_id, from_addr, source, received_at, r2_key, status, created_at) VALUES (?, ?, ?, 'djubo@example.com', 'djubo', ?, 'x', 'read', ?)`,
    mail, bid, `<${mail}@example>`, at, t);
  await q('INSERT INTO booking_paid_log (booking_id, mail_id, business_id, paid_paise, entered_by, received_at) VALUES (?, ?, ?, ?, ?, ?)', id, mail, bid, paid, by, at);
  return id;
}

describe('booking team advances', () => {
  it('sends new and changed advances, shows them pending on the room bill, and issues a receipt kept out of the counter once Bookr confirms', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    await q("UPDATE businesses SET no_receipt_users = '[\"Sample Booker\"]' WHERE id = ?", businessId);
    await ok(owner.post(`${B}/servers`, { name: 'Sample Booker', phone: '9800022299', pin: '482916', access: ['booking_advances'] }));
    // Before 1 Dec: left alone. From 1 Dec: ₹3,000, then raised to ₹4,000 in Djubo. A desk person's entry is not the team's.
    await djubo(businessId, 'DJ-OLD', 'Sample Old Guest', 200000, 'Sample Booker', ADVANCES_FROM - 3_600_000);
    const bk = await djubo(businessId, 'DJ-NEW', 'Sample Team Guest', 300000, 'Sample Booker', ADVANCES_FROM + 3_600_000);
    await djubo(businessId, 'DJ-DESK', 'Sample Desk Guest', 100000, 'Sample Desk Person', ADVANCES_FROM + 3_600_000);
    expect(await syncAdvances(db, businessId)).toBe(1);
    let sent = await msgs(businessId, 'booking_advance');
    expect(sent).toEqual([expect.objectContaining({ bookingNo: 'DJ-NEW', guestName: 'Sample Team Guest', amountPaise: 300000, takenBy: 'Sample Booker',
      takenByPhone: '9800022299', stayFrom: '2026-12-05', stayTo: '2026-12-07' })]);
    const advanceId = sent[0].advanceId;
    expect(await syncAdvances(db, businessId)).toBe(0);   // nothing changed, nothing sent
    await djubo(businessId, 'DJ-NEW', 'Sample Team Guest', 400000, 'Sample Booker', ADVANCES_FROM + 7_200_000, bk);
    await syncAdvances(db, businessId);
    sent = await msgs(businessId, 'booking_advance');
    expect(sent.at(-1)).toMatchObject({ advanceId, amountPaise: 400000 });

    // The guest checks in before Bookr confirms: "pending confirmation" on the room bill, not "paid before arrival".
    const stay = (await ok(counter.post(`${B}/stays`, { room: '204', guestName: 'Sample Team Guest', bookingId: bk }))).id;
    let bill = await ok(counter.get(`${B}/stays/${stay}/bill`));
    const pend = bill.lines.filter((l: any) => l.note === 'Advance (booking team), pending confirmation').reduce((t: number, l: any) => t + l.amountPaise, 0);
    expect(pend).toBe(-400000);
    expect(bill.lines.filter((l: any) => l.kind === 'prepaid' && l.note !== 'Advance (booking team), pending confirmation').reduce((t: number, l: any) => t + l.amountPaise, 0)).toBe(0);
    const before = bill.balancePaise;
    // The night panel (1 Dec 2026): the booking team's money on its own line, dated by its Djubo entry while pending.
    const acc = bill.stay.accountId;
    let money = await stayMoney(db, acc);
    expect(money.filter((m) => m.kind === 'desk')).toEqual([]);
    expect(money.filter((m) => m.kind === 'adv')).toEqual([expect.objectContaining({ paise: 400000, label: 'Booking team · pending confirmation', at: ADVANCES_FROM + 3_600_000 })]);

    // Bookr confirms a different amount: nothing. The exact amount: a receipt on the room bill, sent to Bookr.
    expect(await issueAdvanceReceipt(db, businessId, { advanceId, amountPaise: 300000, mode: 'bank' })).toBeNull();
    const fake = (async () => new Response(JSON.stringify({ confirmed: [{ advanceId, amountPaise: 400000, mode: 'bank', payee: 'Company QR', utr: '433812345678' }] }))) as unknown as typeof fetch;
    const env = { DB: db, BOOKR_URL: 'https://bookr.example', BOOKR_KEYS: JSON.stringify({ [businessId]: 'k' }), BOOKR_PROOF: '1' } as any;
    expect(await pullConfirmed(env, businessId, fake)).toBe(1);
    expect(await pullConfirmed(env, businessId, fake)).toBe(0);   // once only
    const r = (await q("SELECT receipt_no, source, taken_by, advance_id FROM settlements WHERE business_id = ? AND source = 'djubo'", businessId))[0];
    expect(r).toMatchObject({ source: 'djubo', taken_by: 'Sample Booker', advance_id: advanceId });
    expect(r.receipt_no).toMatch(/^RCPT\//);
    expect((await q('SELECT mode, via FROM payments WHERE settlement_id = (SELECT id FROM settlements WHERE advance_id = ?)', advanceId))[0]).toMatchObject({ mode: 'upi', via: 'bank' });
    const rc = (await msgs(businessId, 'receipt')).at(-1);
    expect(rc).toMatchObject({ kind: 'advance', advanceId, source: 'djubo', takenBy: 'Sample Booker', takenByPhone: '9800022299', receiptNo: r.receipt_no });
    expect(rc.payments[0]).toMatchObject({ mode: 'bank', amountPaise: 400000, payAccountName: 'Company QR' });
    bill = await ok(counter.get(`${B}/stays/${stay}/bill`));
    expect(bill.lines.filter((l: any) => l.note === 'Advance (booking team), pending confirmation').reduce((t: number, l: any) => t + l.amountPaise, 0)).toBe(0);
    expect(bill.balancePaise).toBe(before);   // the same money, now as its receipt: never counted twice
    // Confirmed: the booking team's money, dated by its receipt, never "Paid at desk".
    money = await stayMoney(db, acc);
    expect(money.filter((m) => m.kind === 'desk')).toEqual([]);
    expect(money.filter((m) => m.kind === 'adv')).toEqual([expect.objectContaining({ paise: 400000, label: `Booking team · bank transfer · ${r.receipt_no}` })]);

    // The room bill shows one line for it: the pending line and its reversal are gone, the receipt is named as the team's.
    const lines = bill.lines.filter((l: any) => l.kind !== 'room_rent');
    expect(lines.filter((l: any) => l.note === 'Advance (booking team), pending confirmation')).toEqual([]);
    expect(lines.find((l: any) => l.kind === 'advance')).toMatchObject({ source: 'djubo', via: 'bank', amountPaise: -400000 });
    expect(bill.teamPendingPaise).toBe(0);
    // Out of the counter's totals: no receipt money in the shift for it.
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const sum = (await ok(owner.get(`${B}/shifts/${day}`))).summary;
    expect(JSON.stringify(sum.receipts ?? [])).not.toContain('400000');
  });

  it('a cancelled advance receipt puts the advance back to waiting; a new receipt only when Bookr confirms it again', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    await q("UPDATE businesses SET no_receipt_users = '[\"Sample Booker\"]' WHERE id = ?", businessId);
    await djubo(businessId, 'DJ-CAN', 'Sample Cancel Guest', 250000, 'Sample Booker', ADVANCES_FROM + 3_600_000);
    await syncAdvances(db, businessId);
    const advanceId = (await msgs(businessId, 'booking_advance'))[0].advanceId;
    const env = { DB: db, BOOKR_URL: 'https://bookr.example', BOOKR_KEYS: JSON.stringify({ [businessId]: 'k' }), BOOKR_PROOF: '1' } as any;
    const confirmed = (async () => new Response(JSON.stringify({ confirmed: [{ advanceId, amountPaise: 250000, mode: 'upi', payee: 'Company QR' }] }))) as unknown as typeof fetch;
    expect(await pullConfirmed(env, businessId, confirmed)).toBe(1);
    const first = (await q('SELECT id, receipt_no FROM settlements WHERE advance_id = ?', advanceId))[0];

    // The cancel form says what happens; cancelling frees the advance and tells Bookr which advance it was.
    const ck = await ok(owner.get(`${B}/receipts/${first.id}/cancel`));
    expect(ck.receipt).toMatchObject({ teamAdvance: true, proof: true });
    expect(ck.blockers).toEqual([]);
    await ok(owner.post(`${B}/receipts/${first.id}/cancel`, { reason: 'Wrong guest or room' }));
    expect((await q('SELECT settlement_id, confirmed_at FROM booking_advances WHERE id = ?', advanceId))[0]).toEqual({ settlement_id: null, confirmed_at: null });
    const cancel = (await msgs(businessId, 'receipt')).at(-1);
    expect(cancel).toMatchObject({ kind: 'cancel', settlementId: first.id, receiptNo: first.receipt_no, advanceId, reason: 'Wrong guest or room' });

    // Bookr no longer lists it: nothing. Bookr confirms it again: a new receipt with a new number.
    const none = (async () => new Response(JSON.stringify({ confirmed: [] }))) as unknown as typeof fetch;
    expect(await pullConfirmed(env, businessId, none)).toBe(0);
    expect(await pullConfirmed(env, businessId, confirmed)).toBe(1);
    const all = await q('SELECT receipt_no FROM settlements WHERE advance_id = ? ORDER BY at, rowid', advanceId);
    expect(all.length).toBe(2);
    expect(all[1].receipt_no).not.toBe(first.receipt_no);
    expect(await pullConfirmed(env, businessId, confirmed)).toBe(0);   // once only, again
  });

  it('after check-out: a late confirmation is linked to the closed stay; one never received goes on Daily check', async () => {
    const s = await setupBusiness();
    const { B, counter, owner, ok, businessId } = s;
    await q("UPDATE businesses SET no_receipt_users = '[\"Sample Booker\"]' WHERE id = ?", businessId);
    const at = ADVANCES_FROM + 3_600_000;
    const stayWith = async (ref: string, room: string, guest: string) => {
      const bk = await djubo(businessId, ref, guest, 300000, 'Sample Booker', at);
      await syncAdvances(db, businessId);
      const stay = (await ok(counter.post(`${B}/stays`, { room, guestName: guest, bookingId: bk }))).id;
      const bill = await ok(counter.get(`${B}/stays/${stay}/bill`));
      expect(bill.teamPendingPaise).toBe(300000);
      // The rest paid at the desk; checked out with the advance still pending (a warning, not a block).
      await ok(counter.post(`${B}/debtors/${bill.stay.accountId}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: String(bill.balancePaise / 100) }] }));
      await ok(counter.post(`${B}/stays/${stay}/check-out`, { ...s.mgr }));
      const adv = (await q('SELECT id FROM booking_advances WHERE booking_id = ?', bk))[0].id;
      return { bk, stay, adv };
    };
    // Confirmed after check-out: a receipt, no held advance, nothing new on the closed bill; in the stay's history.
    const a = await stayWith('DJ-LATE', '301', 'Sample Late Guest');
    const entries = (await q("SELECT count(*) AS n FROM debtor_entries WHERE account_id = (SELECT id FROM debtor_accounts WHERE stay_id = ?)", a.stay))[0].n;
    expect(await issueAdvanceReceipt(db, businessId, { advanceId: a.adv, amountPaise: 300000, mode: 'upi' })).toBeTruthy();
    expect((await q("SELECT count(*) AS n FROM desk_advances WHERE booking_id = ?", a.bk))[0].n).toBe(0);
    expect((await q("SELECT count(*) AS n FROM debtor_entries WHERE account_id = (SELECT id FROM debtor_accounts WHERE stay_id = ?)", a.stay))[0].n).toBe(entries);
    const inv = (await q('SELECT id FROM room_invoices WHERE stay_id = ?', a.stay))[0].id;
    const h = await ok(owner.get(`${B}/history/invoice/${inv}`));
    expect(h.steps.map((x: any) => x.what)).toContain('Booking team advance confirmed · ₹3,000');
    // Never received: Djubo brought to 0 after check-out; Daily check lists it.
    const b2 = await stayWith('DJ-NONE', '302', 'Sample Unpaid Guest');
    await djubo(businessId, 'DJ-NONE', 'Sample Unpaid Guest', 0, 'Sample Booker', at + 3_600_000, b2.bk);
    await syncAdvances(db, businessId);
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const dc = await ok(owner.get(`${B}/reports/daily-check?day=${day}`));
    expect(dc.teamNotReceived).toEqual([expect.objectContaining({ room: '302', guest: 'Sample Unpaid Guest', amountPaise: 300000 })]);
  });

  it('dates the booking team\'s money from before 1 Dec by its Djubo mails, on its own line', async () => {
    const s = await setupBusiness();
    const { B, counter, ok, businessId } = s;
    await q("UPDATE businesses SET no_receipt_users = '[\"Sample Booker\"]' WHERE id = ?", businessId);
    const t1 = ADVANCES_FROM - 2 * 86_400_000; const t2 = ADVANCES_FROM - 86_400_000;
    const bk = await djubo(businessId, 'DJ-PRE', 'Sample Early Guest', 100000, 'Sample Booker', t1);
    await djubo(businessId, 'DJ-PRE', 'Sample Early Guest', 250000, 'Sample Booker', t2, bk);
    await q("UPDATE bookings SET check_in = ?, check_out = ? WHERE id = ?", '2026-11-29', '2026-12-02', bk);
    // Checked in late (the dates are fixed and now in the past): a manager approves, as reception would.
    const stay = (await ok(counter.post(`${B}/stays`, { room: '205', guestName: 'Sample Early Guest', bookingId: bk, ...s.mgr }))).id;
    const acc = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId;
    const money = (await stayMoney(db, acc)).filter((m) => m.kind === 'adv');
    expect(money).toEqual([expect.objectContaining({ paise: 100000, label: 'Booking team · in Djubo', at: t1 }), expect.objectContaining({ paise: 150000, label: 'Booking team · in Djubo', at: t2 })]);
  });

  it('Payment proof on the phone: only for people ticked for it, and says it is not ready until Bookr is', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Desk', phone: '9800022288', pin: '482917', access: ['payment_proof'] }));
    await ok(owner.post(`${B}/servers`, { name: 'Sample Waiter', phone: '9800022277', pin: '482918', access: ['serve'] }));
    const phone = async (mobile: string, pin: string) => { const p = new Client(); const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': '203.0.113.7' }); expect(r.status).toBe(200); return p; };
    const desk = await phone('9800022288', '482917');
    expect((await desk.get('/serve/proof')).json).toMatchObject({ ready: false, job: 'desk', name: 'Sample Desk' });
    expect([400, 415]).toContain((await desk.call('POST', '/serve/proof/uploads?items=a:12345678-aaaa&how=upload', undefined)).status);
    const waiter = await phone('9800022277', '482918');
    expect((await waiter.get('/serve/proof')).status).toBe(403);
    // One person with both jobs (owner, 30 Nov 2026): each job asked for by name, each with its own lists.
    await ok(owner.post(`${B}/servers`, { name: 'Sample Both', phone: '9800022266', pin: '482919', access: ['payment_proof', 'booking_advances'] }));
    const both = await phone('9800022266', '482919');
    expect((await both.get('/serve/proof?job=desk')).json).toMatchObject({ job: 'desk' });
    expect((await both.get('/serve/proof?job=booking')).json).toMatchObject({ job: 'booking' });
    expect((await desk.get('/serve/proof?job=booking')).status).toBe(403);
    // Card slips (1 Dec 2026): cb:/cr: keys are accepted, but never with UPI items on one photo.
    const jpg = { 'Content-Type': 'image/jpeg' };
    const mixed = await desk.call('POST', '/serve/proof/uploads?items=b:12345678-aaaa,cb:12345678-bbbb&how=upload', 'x', jpg);
    expect(mixed.status).toBe(400); expect(mixed.json.error).toBe('Tick UPI and card apart.');
    expect((await desk.call('POST', '/serve/proof/uploads?items=cb:12345678-aaaa,cr:12345678-bbbb&how=upload', 'x', jpg)).status).toBe(409);   // Bookr not ready
    expect((await desk.call('POST', '/serve/proof/uploads?items=xb:12345678-aaaa&how=upload', 'x', jpg)).status).toBe(400);
    // Notes and threads (1 Dec 2026): passed to Bookr; until Bookr is linked they say it is not ready, and bad input stops here.
    expect((await desk.get('/serve/proof')).json.threads).toBeFalsy();
    expect((await desk.post('/serve/proof/uploads/12345678-aaaa/note', { note: 'Sample note' })).status).toBe(409);
    expect((await desk.post('/serve/proof/uploads/12345678-aaaa/thread', { text: '   ' })).status).toBe(400);
    expect((await desk.post('/serve/proof/uploads/12345678-aaaa/thread', { text: 'Sample reply' })).status).toBe(409);
    expect([400, 415]).toContain((await desk.call('POST', '/serve/proof/uploads/12345678-aaaa/thread', 'x', { 'Content-Type': 'application/pdf' })).status);
    expect((await desk.call('POST', '/serve/proof/uploads/12345678-aaaa/thread?text=Sample', 'x', jpg)).status).toBe(409);   // a photo gets through to the route
    expect((await desk.get('/serve/proof/advances/12345678-aaaa/thread')).status).toBe(403);   // an advance's thread: the booking team's
    expect((await waiter.get('/serve/proof/uploads/12345678-aaaa/thread')).status).toBe(403);
    // Another screenshot for the same payment (1 Dec 2026): a photo or PDF gets through to the route; Bookr not ready says so.
    expect((await desk.call('POST', '/serve/proof/uploads/12345678-aaaa/shots?how=upload', 'x', jpg)).status).toBe(409);
    expect((await desk.call('POST', '/serve/proof/uploads/12345678-aaaa/shots?how=upload', 'x', { 'Content-Type': 'application/pdf' })).status).toBe(409);
    expect([400, 415]).toContain((await desk.call('POST', '/serve/proof/uploads/12345678-aaaa/shots', 'x', { 'Content-Type': 'text/plain' })).status);
    expect((await desk.call('POST', '/serve/proof/uploads/bad!/shots', 'x', jpg)).status).toBe(404);
    expect((await waiter.call('POST', '/serve/proof/uploads/12345678-aaaa/shots', 'x', jpg)).status).toBe(403);
  });
});
