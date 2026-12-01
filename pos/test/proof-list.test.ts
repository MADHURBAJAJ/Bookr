// Payment proof list (24 Nov 2026): the POS sends its shift's bills to Bookr, which answers each with its proof. Since
// 1 Dec 2026 (owner) that is the Staff app's proof only; the Guest payment WhatsApp group is not matched. Both sides
// in-process, each with its own database. All data is invented.
import { afterAll, describe, expect, it } from 'vitest';
import { app as bookrApp } from '../../src/app';
import { env as bookrEnv, makeBusiness, makeUser, signIn, sql as bookrSql } from '../../test/helpers';
import { proofList } from '../src/routes/proof';
import { billed, dispose, env as posEnv, setupBusiness } from './helpers';

afterAll(async () => { await dispose(); await bookrSql.end(); });

const toBookr: typeof fetch = async (url, init) => bookrApp.request(new URL(String(url)).pathname, init as RequestInit, bookrEnv);

describe('the payment proof list', () => {
  it('matches from Staff app proof only (not WhatsApp); printed bills wait; without Bookr it lists the bills alone', async () => {
    const owner = await makeUser('owner');
    const bid = await makeBusiness(owner.id, 'Sample Hotel');
    const bookr = await signIn(owner.email);
    const key = (await bookr.post(`/businesses/${bid}/pos/link`)).json.key as string;
    const s = await setupBusiness({ businessId: bid });
    const env = { ...posEnv, BOOKR_URL: 'https://bookr.example.test', BOOKR_KEYS: JSON.stringify({ [bid]: key }) };

    const a = (await billed(s, [['Masala Dosa', 1]])).bill; // 189, paid by UPI
    const b = (await billed(s, [['Masala Chai', 2]])).bill; // 84, paid in cash
    const c = (await billed(s, [['Butter Naan', 1]])).bill; // printed, not paid
    await s.counter.post(`${s.B}/settlements`, { billIds: [a.id], payments: [{ mode: 'upi', amount: '189', payAccountId: s.upiCompany }] });
    await s.counter.post(`${s.B}/settlements`, { billIds: [b.id], payments: [{ mode: 'cash', amount: '84' }] });

    const alone = await proofList(posEnv as any, bid, a.shiftDay, 8);
    expect(alone).toMatchObject({ connected: false });
    expect(alone.bills.map((x) => [x.billNo, x.state])).toEqual([[a.billNo, 'settled'], [b.billNo, 'settled'], [c.billNo, 'printed']]);

    // A WhatsApp photo in the Guest payment group is no longer matched (1 Dec 2026)...
    const g = crypto.randomUUID();
    await bookrSql`INSERT INTO wa_groups (id, business_id, wa_group_id, name, active, pos_proof, created_at) VALUES (${g}, ${bid}, '120363000000000009@g.us', 'Guest payment', 1, 1, ${Date.now()})`;
    let k = 0;
    const post = async (amount: number, caption: string | null) => {
      const id = crypto.randomUUID();
      await bookrSql`INSERT INTO wa_items (id, business_id, group_id, wa_message_id, sent_at, media_type, file_key, content_sha256, size_bytes, caption, kind, read_status, amount_paise, created_at)
        VALUES (${id}, ${bid}, ${g}, ${'m-' + id}, ${Date.now() + ++k}, 'image/jpeg', ${'wa/' + id}, ${'sha' + id}, 4, ${caption}, 'upi', 'read', ${amount}, ${Date.now()})`;
    };
    await post(18900, a.billNo);
    await post(55500, null);
    const before = await proofList(env as any, bid, a.shiftDay, 8, toBookr) as any;
    expect(before.error).toBeUndefined();
    expect(before.source).toBe('app');
    expect(before.extras).toEqual([]);
    expect(before.rows.find((x: any) => x.billNo === a.billNo).status).toBe('missing');

    // ...the Staff app's screenshot for the bill is: matched, with who uploaded it and the upload to open.
    const up = crypto.randomUUID();
    await bookrSql`INSERT INTO proof_uploads (id, business_id, staff_name, staff_phone, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise,
        read_status, read_at, amount_paise, transfer, status, diff_paise, mode)
      VALUES (${up}, ${bid}, 'Sample Desk', '9800000001', ${Date.now()}, 'upload', ${'proof/' + up}, 'image/jpeg', 4, ${a.shiftDay}, 18900, 'read', ${Date.now()}, 18900, 'upi', 'matched', 0, 'upi')`;
    await bookrSql`INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise, mode) VALUES (${up}, ${bid}, 'bill', ${a.id}, 18900, 'upi')`;
    const r = await proofList(env as any, bid, a.shiftDay, 8, toBookr) as any;
    expect(r.rows.map((x: any) => [x.billNo, x.status, x.missing])).toEqual([
      [a.billNo, 'matched', []], [b.billNo, 'not_needed', []], [c.billNo, 'waiting', []]]);
    expect(r.rows[0].proof[0]).toMatchObject({ how: 'app', uploadId: up, by: 'Sample Desk' });
    expect(r.extras).toEqual([]);

    // Bookr down: the bills still show, with why.
    const down = await proofList(env as any, bid, a.shiftDay, 8, async () => { throw new Error('offline'); }) as any;
    expect(down).toMatchObject({ connected: true, error: 'offline' });
    expect(down.bills).toHaveLength(3);
  });
});

describe('a receipt in the payment proof list (29 Nov 2026)', () => {
  it('shows its number and the room and guest it went on, and links to that stay', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok } = s;
    await ok(owner.call('PUT', `${B}/tables`, { sections: [{ name: 'Deluxe', kind: 'rooms', tables: ['101'] }] }));
    const stay = (await ok(counter.post(`${B}/stays`, { room: '101', guestName: 'Sample Proof Guest' }))).id;
    const acc = (await ok(counter.get(`${B}/stays/${stay}/bill`))).stay.accountId;
    const r = await ok(counter.post(`${B}/debtors/${acc}/receipts`, { kind: 'advance', payments: [{ mode: 'cash', amount: '500' }] }));
    const list = await ok(owner.get(`${B}/proof`));
    const row = list.bills.find((b: any) => b.kind === 'receipt');
    expect(row).toMatchObject({ receiptNo: expect.stringMatching(/^RCPT\//), stayId: stay, label: '101 · Sample Proof Guest', totalPaise: 50_000 });
    expect(r).toBeTruthy();
  });
});
