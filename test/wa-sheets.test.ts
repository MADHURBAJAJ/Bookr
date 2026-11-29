// Cash sheets from WhatsApp (approved 29 Nov 2026): the reader sorts a photo as a register page, expense list or cash
// summary, works out its day, and files it as a page on Review to be read in full. Claude is mocked; invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/claude', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/claude')>();
  return { ...real, readWithClaude: vi.fn() };
});

import { readWithClaude } from '../src/claude';
import { runWaQueue, settle, type WaReading } from '../src/waRead';
import { sheetDay } from '../src/waSheets';
import { istToMs } from '../src/time';
import { businessWithAllRoles, env, resetDb, sql, uploads } from './helpers';

const mocked = vi.mocked(readWithClaude);
afterAll(() => sql.end());
vi.setConfig({ testTimeout: 60_000 });

const sheet = (kind: 'bill_register' | 'expense_list' | 'cash_summary', date: string | null, sure = true): WaReading =>
  ({ kind, legible: 'clear', upi: null, bill: null, card: null, sheet: { date, sure }, unclear: [] });

describe('sorting and dating a sheet', () => {
  const at = istToMs(2026, 11, 28, 9, 30);
  it('uses the date written on it when it makes sense, else the shift it was sent in', () => {
    expect(sheetDay(at, '2026-11-27')).toBe('2026-11-27');
    expect(sheetDay(at, null)).toBe('2026-11-28');
    expect(sheetDay(istToMs(2026, 11, 28, 7, 30), null)).toBe('2026-11-27'); // before 8 am: the night shift
    expect(sheetDay(at, '2026-11-29')).toBe('2026-11-28'); // after the day it was sent: misread
    expect(sheetDay(at, '2026-11-10')).toBe('2026-11-28'); // weeks before: misread
  });
  it('keeps only the kind and date of a sheet, with no amount note', () => {
    const s = settle(sheet('expense_list', '27/11/26'), at);
    expect(s).toMatchObject({ kind: 'expense_list', sheetDate: '2026-11-27', sheetSure: true, amountPaise: null, notes: [] });
    expect(settle(sheet('cash_summary', 'Thursday'), at).notes[0]).toMatch(/could not be understood/);
  });
});

describe('a sheet photo from WhatsApp', () => {
  let h: Awaited<ReturnType<typeof businessWithAllRoles>>;
  let groupId: string;
  let n = 0;
  const add = async (sentAt: number, bytes?: Uint8Array<ArrayBuffer>) => {
    const id = crypto.randomUUID();
    const key = `wa/${h.bid}/${id}`;
    const b = bytes ?? new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ++n, 7]);
    await uploads.put(key, b, { httpMetadata: { contentType: 'image/jpeg' } });
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
    await sql`INSERT INTO wa_items (id, business_id, group_id, wa_message_id, sender_name, sent_at, media_type, file_key, content_sha256, size_bytes, caption, created_at)
      VALUES (${id}, ${h.bid}, ${groupId}, ${'M' + n + id}, 'Ravi (test)', ${sentAt}, 'image/jpeg', ${key}, ${sha}, ${b.length}, 'expenses', ${Date.now()})`;
    return id;
  };
  const item = async (id: string) => (await sql`SELECT * FROM wa_items WHERE id = ${id}`)[0];
  const list = async () => (await h.clients.accountant.get(`/businesses/${h.bid}/uploads`)).json.uploads as Record<string, unknown>[];

  beforeEach(async () => {
    await resetDb();
    mocked.mockReset();
    Object.assign(env, { ANTHROPIC_API_KEY: 'test-key', CLAUDE_OCR_MODEL: 'claude-opus-5-5', OCR_MAX_PARALLEL: '3' });
    delete env.WA_DAILY_READ_LIMIT;
    h = await businessWithAllRoles('Test Hostel');
    groupId = crypto.randomUUID();
    await sql`INSERT INTO wa_groups (id, business_id, wa_group_id, name, active, created_at) VALUES (${groupId}, ${h.bid}, '120363000000000009@g.us', 'Cash sheets', 1, ${Date.now()})`;
  });

  it('is filed as a page on Review for the date written on it, queued to be read, and kept off the payment inbox', async () => {
    const id = await add(istToMs(2026, 11, 28, 9, 30));
    mocked.mockResolvedValueOnce({ data: sheet('expense_list', '27/11'), model: 'm' });
    await runWaQueue(env as never);
    const w = await item(id);
    expect(w).toMatchObject({ kind: 'expense_list', shift_day: '2026-11-28', sheet_date: '2026-11-27', sheet_sure: 1, status: 'confirmed' });
    const [u] = await sql`SELECT * FROM uploads WHERE id = ${w.upload_id}`;
    expect(u).toMatchObject({ kind: 'expense_list', business_day: '2026-11-27', wa_item_id: id, uploaded_by: null, status: 'ready' });
    expect(await uploads.get(u.storage_key)).not.toBeNull();
    const [q] = await sql`SELECT * FROM audit_log WHERE action = 'ocr.queue' AND row_id = ${u.id}`;
    expect(q).toMatchObject({ user_id: null, after: null });
    // On Review, with who sent it.
    expect((await list())[0]).toMatchObject({ id: u.id, kind: 'expense_list', day: '2026-11-27', waSender: 'Ravi (test)', waSheetDate: '2026-11-27', waShiftDay: '2026-11-28', waSure: 1 });
    expect((await h.clients.accountant.get(`/businesses/${h.bid}/uploads/${u.id}`)).json.whatsapp).toMatchObject({ sender: 'Ravi (test)', sheetDate: '2026-11-27' });
    // Not a payment: the inbox does not list or count it.
    const inbox = (await h.clients.owner.get(`/businesses/${h.bid}/wa/inbox?tab=confirmed`)).json;
    expect(JSON.stringify(inbox)).not.toContain(id);
  });

  it('a cash summary with no date goes to the shift it was sent in, with its draft; the same photo uploaded by hand is linked, not filed twice', async () => {
    const id = await add(istToMs(2026, 11, 28, 7, 30));
    mocked.mockResolvedValueOnce({ data: sheet('cash_summary', null, false), model: 'm' });
    await runWaQueue(env as never);
    const w = await item(id);
    const [u] = await sql`SELECT * FROM uploads WHERE id = ${w.upload_id}`;
    expect(u).toMatchObject({ kind: 'cash_summary', business_day: '2026-11-27' });
    expect(await sql`SELECT * FROM cash_summaries WHERE upload_id = ${u.id}`).toHaveLength(1);
    expect((await list())[0]).toMatchObject({ waSure: 0 });

    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 99, 1]);
    const byHand = (await h.clients.entry_staff.upload(`/businesses/${h.bid}/uploads?kind=bill_register&day=2026-11-27`, bytes, 'image/jpeg')).json.id;
    const again = await add(istToMs(2026, 11, 28, 10, 0), bytes);
    mocked.mockResolvedValueOnce({ data: sheet('bill_register', null), model: 'm' });
    await runWaQueue(env as never);
    expect(await item(again)).toMatchObject({ upload_id: byHand, status: 'confirmed' });
    expect(await sql`SELECT * FROM uploads WHERE kind = 'bill_register'`).toHaveLength(1);
  });

  it('the accountant sorts it again (kind or day) or says it is not a sheet; a deleted page does not come back', async () => {
    const id = await add(istToMs(2026, 11, 28, 9, 30));
    mocked.mockResolvedValueOnce({ data: sheet('expense_list', null, false), model: 'm' });
    await runWaQueue(env as never);
    const first = (await item(id)).upload_id as string;
    const sort = (who: typeof h.clients.owner, upId: string, b: unknown) => who.post(`/businesses/${h.bid}/uploads/${upId}/sort`, b);
    expect((await sort(h.clients.viewer, first, { kind: 'bill_register', day: '2026-11-26' })).status).toBe(403);
    expect((await sort(h.clients.accountant, first, { kind: 'menu', day: '2026-11-26' })).status).toBe(400);
    const r = await sort(h.clients.accountant, first, { kind: 'bill_register', day: '2026-11-26' });
    expect(r.status).toBe(200);
    expect(await sql`SELECT * FROM uploads WHERE id = ${first}`).toHaveLength(0);
    const [u2] = await sql`SELECT * FROM uploads WHERE id = ${r.json.id}`;
    expect(u2).toMatchObject({ kind: 'bill_register', business_day: '2026-11-26', wa_item_id: id });
    expect(await item(id)).toMatchObject({ kind: 'bill_register', upload_id: r.json.id, status: 'confirmed' });
    expect((await sql`SELECT * FROM audit_log WHERE action = 'wa.sheet.sort'`)[0]).toMatchObject({ user_id: h.users.accountant.id });

    // Not a sheet: off Review, back to the inbox as "other".
    expect((await sort(h.clients.accountant, r.json.id, { kind: 'not_sheet' })).json.id).toBeNull();
    expect(await sql`SELECT * FROM uploads`).toHaveLength(0);
    expect(await item(id)).toMatchObject({ kind: 'other', upload_id: null, status: 'pending' });

    // A page uploaded by hand cannot be "sorted"; a WhatsApp page deleted on Review is not filed again.
    const byHand = (await h.clients.entry_staff.upload(`/businesses/${h.bid}/uploads?kind=expense_list&day=2026-11-27`, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 50]), 'image/jpeg')).json.id;
    expect((await sort(h.clients.accountant, byHand, { kind: 'cash_summary', day: '2026-11-27' })).status).toBe(400);
    const id2 = await add(istToMs(2026, 11, 28, 11, 0));
    mocked.mockResolvedValueOnce({ data: sheet('expense_list', null), model: 'm' });
    await runWaQueue(env as never);
    const up = (await item(id2)).upload_id as string;
    expect((await h.clients.accountant.del(`/businesses/${h.bid}/uploads/${up}`)).status).toBe(200);
    await runWaQueue(env as never);
    expect(await item(id2)).toMatchObject({ upload_id: null, status: 'confirmed' });
    expect(await sql`SELECT * FROM uploads WHERE wa_item_id = ${id2}`).toHaveLength(0);
  });
});
