// The bank syncs by itself at 9 am and 12 noon India time (owner, 2 Dec 2026). Google is not called: the sync is mocked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/routes/bank', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/routes/bank')>();
  return { ...real, syncBusiness: vi.fn(async () => ({ results: [{ accountId: 'a', name: 'Test Bank (test)', ok: true, added: 3 }], cards: null })) };
});

import { syncBusiness } from '../src/routes/bank';
import { dueSlot, runMorningSync } from '../src/bankMorning';
import { istToMs } from '../src/time';
import { businessWithAllRoles, env, resetDb, sql } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());
const mocked = vi.mocked(syncBusiness);
const at = (h: number, m = 0) => istToMs(2026, 12, 2, h, m);

let bid: string, other: string;
const bank = async (b: string, sheet: string | null, synced: number | null = null) => {
  const id = crypto.randomUUID();
  await sql`INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at) VALUES (${id}, ${b}, ${'Bank ' + id.slice(0, 4)}, 'bank', 0, '2026-04-01', 1)`;
  await sql`INSERT INTO bank_sources (id, business_id, account_id, sheet_id, last_synced_at, created_at) VALUES (${crypto.randomUUID()}, ${b}, ${id}, ${sheet}, ${synced}, 1)`;
};

beforeEach(async () => {
  await resetDb();
  mocked.mockClear();
  bid = (await businessWithAllRoles('Test Hostel')).bid;
  other = (await businessWithAllRoles('Pasted Only (test)')).bid;
});

describe('the morning bank sync', () => {
  it('is due from 9 am, and again from 12 noon, India time', () => {
    expect(dueSlot(at(8, 59))).toBeNull();
    expect(dueSlot(at(9, 0))).toBe(at(9));
    expect(dueSlot(at(11, 59))).toBe(at(9));
    expect(dueSlot(at(12, 30))).toBe(at(12));
    expect(dueSlot(at(23, 0))).toBe(at(12));
  });

  it('syncs each business with a statement sheet once per time; pasted-only businesses are left alone', async () => {
    await bank(bid, 'sheet-1');
    await bank(other, null);
    expect(await runMorningSync(env as any, at(8, 30))).toEqual([]);
    expect(await runMorningSync(env as any, at(9, 1))).toEqual([{ businessId: bid, ok: true }]);
    expect(mocked).toHaveBeenCalledTimes(1);
    // The next minutes: already done for 9 am.
    expect(await runMorningSync(env as any, at(9, 2))).toEqual([]);
    expect(await runMorningSync(env as any, at(12, 0))).toEqual([{ businessId: bid, ok: true }]);
    expect(mocked).toHaveBeenCalledTimes(2);
    const log = await sql`SELECT after FROM audit_log WHERE business_id = ${bid} AND action = 'bank.autosync' ORDER BY id`;
    expect(log).toHaveLength(2);
    expect(JSON.parse(log[0].after as string)).toMatchObject({ slot: at(9), results: [{ name: 'Test Bank (test)', ok: true, added: 3 }] });
  });

  it('is skipped when someone already pressed Sync after that time', async () => {
    await bank(bid, 'sheet-1', at(9, 5));
    expect(await runMorningSync(env as any, at(9, 10))).toEqual([]);
    expect(mocked).not.toHaveBeenCalled();
  });
});
