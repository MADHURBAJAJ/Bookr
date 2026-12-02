// A corrected Day close (owner, 2 Dec 2026): a POS bug marked days as counted; the POS sends shift_closed with
// correction: true and it replaces Bookr's close for that day, with before and after in the audit log. Invented data.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { businessWithAllRoles, Client, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());

let bid: string, key: string;
const send = (messages: unknown[]) => new Client().call('POST', '/pos/messages', { businessId: bid, messages }, { Authorization: `Bearer ${key}` });
const close = (o: Record<string, unknown>) => ({ id: crypto.randomUUID(), kind: 'shift_closed',
  body: { shiftDay: '2026-11-24', countedPaise: 870400, expectedPaise: 13174300, differencePaise: -12303900, differenceReason: 'To Reconcile (1st Day)', closedAt: 1, closedBy: 'Test Manager', ...o } });
const row = async () => (await sql`SELECT message_id, counted_paise, expected_paise, difference_paise, difference_reason, drawer_counted FROM pos_shift_closes WHERE business_id = ${bid}`)[0];

beforeEach(async () => {
  await resetDb();
  const h = await businessWithAllRoles('Test Hostel');
  bid = h.bid;
  key = (await h.clients.owner.post(`/businesses/${bid}/pos/link`)).json.key;
});

describe('a corrected Day close', () => {
  it('replaces the close for that day; a second plain close is still refused', async () => {
    const wrong = close({});
    expect((await send([wrong])).json.results[0].result).toBe('stored');
    expect((await send([close({ countedPaise: 1 })])).json.results[0].result).toBe('rejected');

    const fix = close({ drawerCounted: false, countedPaise: undefined, expectedPaise: undefined, differencePaise: undefined, differenceReason: undefined,
      correction: true, correctionReason: 'POS bug: this day was not counted' });
    expect((await send([fix])).json.results).toEqual([{ id: fix.id, result: 'stored' }]);
    expect(await row()).toEqual({ message_id: fix.id, counted_paise: null, expected_paise: null, difference_paise: null, difference_reason: null, drawer_counted: 0 });
    const log = await sql`SELECT row_id, before, after FROM audit_log WHERE business_id = ${bid} AND action = 'pos.close_corrected'`;
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0].before as string)).toMatchObject({ message_id: wrong.id, counted_paise: 870400, drawer_counted: 1 });
    expect(JSON.parse(log[0].after as string)).toMatchObject({ counted_paise: null, drawer_counted: 0, why: 'POS bug: this day was not counted' });
    expect((await sql`SELECT note FROM pos_messages WHERE id = ${wrong.id}`)[0].note).toMatch(/Replaced by a corrected Day close/);
  });

  it('sets a count on a day closed without one, and needs a reason', async () => {
    await send([close({ shiftDay: '2026-12-01', drawerCounted: false, countedPaise: undefined, expectedPaise: undefined, differencePaise: undefined, expectedCashPaise: 435800 })]);
    expect((await send([close({ shiftDay: '2026-12-01', correction: true })])).json.results[0]).toMatchObject({ result: 'rejected', error: expect.stringMatching(/correctionReason/) });
    const fix = close({ shiftDay: '2026-12-01', countedPaise: 870400, expectedPaise: 435800, differencePaise: 434600, correction: true, correctionReason: 'Counted at its close' });
    expect((await send([fix])).json.results[0].result).toBe('stored');
    expect(await row()).toMatchObject({ counted_paise: 870400, expected_paise: 435800, difference_paise: 434600, difference_reason: 'To Reconcile (1st Day)', drawer_counted: 1 });
  });
});
