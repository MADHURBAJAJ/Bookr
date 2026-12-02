// POS Cash book (owner, 2 Dec 2026; POS e08b170): each cash entry comes as outbox kind cash_entry and is stored as sent.
// The Days cash tile shows them beside the Day close count. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dayCheck } from '../src/dayCheck';
import { istToMs } from '../src/time';
import { businessWithAllRoles, Client, env, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());
const DAY = '2026-11-24';
const at = (h: number, m = 0) => istToMs(2026, 11, 24, h, m);

let bid: string, key: string;
const send = (messages: unknown[], k = key) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${k}` });
const entry = (o: Record<string, unknown>) => ({ id: crypto.randomUUID(), kind: 'cash_entry',
  body: { entryId: 'e1', shiftDay: DAY, at: at(10), dir: 'out', kind: 'expense', head: 'Groceries', person: 'Test Shop', amountPaise: 45000, note: 'milk', by: 'Reception', approvedBy: 'Manager', ...o } });

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  key = (await h.clients.owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

describe('POS cash book entries', () => {
  it('stores each entry; the same message twice is a duplicate; a resend of the entry replaces it', async () => {
    const m = entry({});
    expect((await send([m])).json.results).toEqual([{ id: m.id, result: 'stored' }]);
    expect((await send([m])).json.results).toEqual([{ id: m.id, result: 'duplicate' }]);
    const again = entry({ amountPaise: 47000, note: 'milk and bread' });
    expect((await send([again])).json.results[0].result).toBe('stored');
    const rows = await sql`SELECT entry_id, dir, kind, head, person, amount_paise, note, by_name, approved_by, message_id FROM pos_cash_entries WHERE business_id = ${bid}`;
    expect(rows).toEqual([{ entry_id: 'e1', dir: 'out', kind: 'expense', head: 'Groceries', person: 'Test Shop', amount_paise: 47000, note: 'milk and bread',
      by_name: 'Reception', approved_by: 'Manager', message_id: again.id }]);
  });

  it('rejects a wrong kind, direction or amount, and keeps the message with the reason', async () => {
    const bad = [entry({ entryId: 'e2', kind: 'tip' }), entry({ entryId: 'e3', dir: 'up' }), entry({ entryId: 'e4', amountPaise: 0 }), entry({ entryId: 'e5', shiftDay: '24 Nov' })];
    const r = await send(bad);
    expect(r.json.results.map((x: any) => x.result)).toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
    expect(r.json.results[0].error).toMatch(/kind must be one of/);
    expect(await sql`SELECT count(*) AS n FROM pos_cash_entries`).toEqual([{ n: 0 }]);
    expect((await sql`SELECT outcome FROM pos_cash_messages WHERE business_id = ${bid}`).map((x) => x.outcome)).toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
    // A wrong key stores nothing.
    expect((await send([entry({ entryId: 'e6' })], 'not-the-key')).status).toBe(401);
  });

  it('shows in the day check: sales + book in − out = what the drawer should hold', async () => {
    const msg = crypto.randomUUID();
    await sql`INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (${msg}, ${bid}, 'bill_settled', '{}', 'stored', 1)`;
    await sql`INSERT INTO pos_payment_lines (id, business_id, message_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
      VALUES ('pl-1', ${bid}, ${msg}, 'p1', 'bill', 'cash', 200000, 200000, ${at(12)}, ${DAY})`;
    await send([entry({ entryId: 'a', dir: 'in', kind: 'money_added', head: null, amountPaise: 100000, at: at(8, 30) }),
      entry({ entryId: 'b', dir: 'in', kind: 'other_income', head: null, person: null, note: 'locker', amountPaise: 5000, at: at(9) }),
      entry({ entryId: 'c', dir: 'out', kind: 'expense', amountPaise: 45000, at: at(10) }),
      entry({ entryId: 'd', dir: 'none', kind: 'deposit_used', head: null, refId: 'x', amountPaise: 30000, at: at(11) }),
      entry({ entryId: 'e', dir: 'out', kind: 'taken_out', head: null, person: 'Owner', note: 'safe', amountPaise: 20000, at: at(22) })]);
    const k = (await dayCheck(env.DB, bid, DAY))!;
    // Cash handed over leaves the drawer but is not an expense.
    expect(k.cash).toMatchObject({ paise: 200000, shouldHoldPaise: 240000, state: 'notClosed',
      book: { n: 5, inPaise: 105000, outPaise: 65000, byKind: { money_added: 100000, other_income: 5000, expense: 45000, deposit_used: 30000, taken_out: 20000 } } });
    expect(k.cash.book.entries[4]).toMatchObject({ kind: 'taken_out', dir: 'out', what: 'Owner · safe' });
    expect(k.cash.book.entries[1]).toMatchObject({ kind: 'other_income', what: 'locker' });
  });
});
