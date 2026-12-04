// The old way is view only (owner approved 4 Dec 2026, no unlock): old days open and read; every write of the old shift
// engine, and linking a bank line or card payment to a sale, is refused; bank sync, bank booking, cards reports and the
// new books keep working. Invented data only.
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { isOldWrite } from '../src/oldLock';
import { env, resetDb, sql } from './helpers';
import { hotel } from './auditKit';

afterAll(() => sql.end());
beforeEach(resetDb);
afterEach(() => { env.OLD_ENGINE_OPEN = '1'; });
vi.setConfig({ testTimeout: 180_000 });

const lock = () => { delete env.OLD_ENGINE_OPEN; };

describe('Old screens are view only', () => {
  it('a saved old day still reads; Save, Reopen, Bring in, compare, match and card decisions are refused and change nothing', async () => {
    const h = await hotel();
    await h.account('HUF A', 'UPI XOXO');
    await h.software([['2610601', '31 14:00', 'UPI', '450'], ['2610602', '31 15:00', 'UPI', '300']]);
    await h.register([{ no: '2610601', amount: '450', pays: [['upi', '450']] }, { no: '2610602', amount: '300', pays: [['upi', '300']] }]);
    await h.decideRest('2026-10-31', () => 'use_register');
    await h.credits([['31 14:05', 450]]);
    const [late] = await h.credits([['1 11:00', 300]]);
    const site = (await h.lines([['31 16:00', 12500, 'CR', 'NEFT/N30512345/MAKEMYTRIP INDIA PVT LTD']])).ids[0];
    await h.confirm();
    const o = h.clients.owner;
    const B = `/businesses/${h.bid}`;
    const sale = (await sql`SELECT id FROM transactions WHERE bill_no = '2610602' AND type = 'income'`)[0].id;
    const cmp = (await sql`SELECT id FROM bill_comparisons WHERE business_id = ${h.bid} LIMIT 1`)[0]?.id ?? 'x';
    const before = async () => JSON.stringify(await sql`SELECT (SELECT status FROM shifts WHERE business_id = ${h.bid}) s,
      (SELECT count(*) FROM bank_matches) m, (SELECT count(*) FROM transactions) t, (SELECT count(*) FROM uploads) u`);
    const was = await before();
    lock();

    // Reading still works.
    for (const p of ['/shifts', '/shifts/2026-10-31', '/shifts/2026-10-31/reconcile', '/shifts/2026-10-31/statement', '/uploads', '/days', '/days/2026-10-31']) {
      const r = await o.get(B + p);
      expect(r.status, p).toBe(200);
    }

    // Every way of changing an old day is refused, with the reason.
    const tries: [string, string, unknown?][] = [
      ['POST', '/shifts/2026-10-31/reopen', { reason: 'try' }],
      ['POST', '/shifts/2026-10-31/confirm', {}],
      ['POST', `/bank-rows/${late}/match`, { transactionIds: [sale] }],
      ['DELETE', `/bank-rows/${late}/match`, {}],
      ['POST', '/bank-rows/match-many', {}],
      ['PUT', `/comparisons/${cmp}`, { decision: 'use_register' }],
      ['POST', `/comparisons/${cmp}/credit`, {}],
      ['POST', '/sales-reports', {}],
      ['PUT', '/register-rows/x', {}],
      ['POST', '/uploads/x/register-rows', {}],
      ['POST', '/cards/match', {}],
      ['POST', '/cards/x/tip', {}],
      ['POST', '/shifts/2026-10-31/choices', {}],
      ['POST', '/sales/repay', {}],
      ['PUT', '/bill-type-heads/fnb', { headId: h.fnb }],
    ];
    for (const [m, p, body] of tries) {
      const r = await o.call(m, B + p, body);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.json).toMatchObject({ code: 'old_view_only' });
    }
    const page = await h.clients.entry_staff.upload(`${B}/uploads?kind=bill_register&day=2026-10-31`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]), 'image/png');
    expect(page.status).toBe(403);
    expect(await before()).toBe(was);

    // Bank booking still works on an old line.
    const booked = await o.post(`${B}/bank-rows/${site}/book`, { headId: h.fnb });
    expect(booked.status, JSON.stringify(booked.json)).toBe(200);
    // The new books are not touched by the lock.
    expect((await o.get(`${B}/ledger/cash`)).status).toBe(200);
    expect((await o.get(`${B}/ledger/bank`)).status).toBe(200);
  });

  it('locks only old routes: no route of the new books, proof, POS, WhatsApp, schools, bank sync or cards reports', () => {
    const writes = app.routes.filter((r) => r.method !== 'GET' && r.method !== 'ALL' && r.path.startsWith('/api/businesses/:businessId/'))
      .map((r) => ({ m: r.method, p: r.path.slice('/api/businesses/:businessId'.length) }));
    const locked = writes.filter((w) => isOldWrite(w.m, w.p.replace(/:[A-Za-z]+(\{[^}]*\})?/g, 'X')));
    expect(locked.length).toBeGreaterThan(90);
    const keep = /^\/(ledger|proof|pos|wa|cashbooks?|fees|schools|directors|loans|loan-entries|parties|heads|accounts|members|invites|bank\/|bank-repeats|rules|days|whatsapp)/;
    expect(locked.filter((w) => keep.test(w.p))).toEqual([]);
    for (const p of ['/bank/X/sync', '/bank/X/paste', '/bank/sync-all', '/cards/file', '/cards/sync', '/cards/settle', '/bank-rows/X/book', '/bank-rows/book-many', '/bank-rows/X/reopen', '/uploads/X/sort'])
      expect(isOldWrite('POST', p), p).toBe(false);
  });

  it('the Worker never turns the lock off', () => {
    expect(readFileSync('wrangler.jsonc', 'utf8')).not.toContain('OLD_ENGINE_OPEN');
  });
});
