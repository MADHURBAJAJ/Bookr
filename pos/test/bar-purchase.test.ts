// Bar purchase on the phone (owner, 3 Dec 2026): someone ticked for Bar count receives a supplier bill straight into the
// Bar store from the Staff app; others are refused; the PC's purchase list names them. Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { Client, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

async function phone(businessId: string, mobile: string, pin: string) {
  const p = new Client();
  const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': '203.0.113.51' });
  if (r.status !== 200) throw new Error(JSON.stringify(r.json));
  return p;
}

describe('bar purchase on the phone', () => {
  it('receives into the Bar store for Bar count staff only, and shows who on the PC', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    await ok(owner.post(`${B}/stock/stores`, { name: 'Kitchen', kind: 'kitchen' }));
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'box', packSize: 24 }))).id;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Barman', phone: '9800055501', pin: '582941', access: ['bar_count'] }));
    await ok(owner.post(`${B}/servers`, { name: 'Sample Waiter', phone: '9800055502', pin: '582942', access: ['serve'] }));
    const barman = await phone(businessId, '9800055501', '582941');
    const waiter = await phone(businessId, '9800055502', '582942');
    expect((await waiter.get('/serve/purchase')).status).toBe(403);
    const v = await ok(barman.get('/serve/purchase'));
    expect(v.items.map((i: any) => i.name)).toContain('Sample Lager');
    const lines = [{ itemId: beer, packs: 2, costPerPack: '1680' }];
    expect((await waiter.post('/serve/purchase/receive', { vendor: 'Sample Wines', invoiceNo: 'S-1', lines })).status).toBe(403);
    await ok(barman.post('/serve/purchase/receive', { vendor: 'Sample Wines', invoiceNo: 'S-1', lines }));
    expect((await q("SELECT store_id, qty, by_staff, by_server IS NOT NULL AS phone FROM stock_moves WHERE business_id = ? AND kind = 'purchase'", businessId)))
      .toEqual([{ store_id: bar, qty: 48, by_staff: null, phone: 1 }]);
    expect((await ok(barman.get('/serve/purchase'))).received).toEqual([expect.objectContaining({ vendor: 'Sample Wines', lines: 1, amountPaise: 336000, by: 'Sample Barman' })]);
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    const pc = await ok(owner.get(`${B}/stock/purchases?from=${day}&to=${day}`));
    expect(pc.receipts[0]).toMatchObject({ vendor: 'Sample Wines', by: 'Sample Barman (phone)', amountPaise: 336000 });
    // Opening stock stays on the PC.
    expect((await barman.post('/serve/purchase/receive', { opening: true, lines })).status).toBe(400);
  });

  it('places a bill entered late when the goods came; a count after that already took them in, so it is not counted twice', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'box', packSize: 24 }))).id;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Barman', phone: '9800055503', pin: '582943', access: ['bar_count'] }));
    const barman = await phone(businessId, '9800055503', '582943');
    const t = Date.now();
    const came = t - 5 * 3_600_000; const countAt = t - 2 * 3_600_000;
    // Last night's count found the 48 on the shelf before the bill was entered: 48 over.
    await q("INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, counted_qty, shift_day, at) VALUES (?, ?, ?, ?, 'count', 48, 48, '2026-12-02', ?)", crypto.randomUUID(), businessId, beer, bar, countAt);
    const lines = [{ itemId: beer, packs: 2, costPerPack: '1680' }];
    expect((await barman.post('/serve/purchase/receive', { vendor: 'Sample Wines', lines, cameAt: t + 3_600_000 })).status).toBe(400);
    expect((await barman.post('/serve/purchase/receive', { vendor: 'Sample Wines', lines, cameAt: t - 8 * 86_400_000 })).status).toBe(400);
    // Asked first (3 Dec 2026): the bar was counted after the goods came.
    const ask = await barman.post('/serve/purchase/receive', { vendor: 'Sample Wines', invoiceNo: 'S-2', lines, cameAt: came });
    expect(ask.status).toBe(409);
    expect(ask.json).toMatchObject({ code: 'counted_since', countAt: String(countAt) });
    await ok(barman.post('/serve/purchase/receive', { vendor: 'Sample Wines', invoiceNo: 'S-2', lines, cameAt: came, counted: 'yes' }));
    const moves = await q('SELECT kind, qty, at FROM stock_moves WHERE business_id = ? AND item_id = ? ORDER BY at, kind DESC', businessId, beer);
    expect(moves).toEqual([{ kind: 'purchase', qty: 48, at: came }, { kind: 'count', qty: 48, at: countAt }, { kind: 'count', qty: -48, at: countAt }]);
    expect((await q('SELECT sum(qty) AS n FROM stock_moves WHERE business_id = ? AND item_id = ?', businessId, beer))[0].n).toBe(48);
  });

  it('asks from the bill date; "No, they were not counted" puts them after the count, with no correction', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'box', packSize: 24 }))).id;
    const other = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Stout', unit: 'pcs', packName: 'box', packSize: 24 }))).id;
    const srv = (await ok(owner.post(`${B}/servers`, { name: 'Sample Barman', phone: '9800055504', pin: '582944', access: ['bar_count'] }))).id;
    const barman = await phone(businessId, '9800055504', '582944');
    const t = Date.now(); const countAt = t - 2 * 3_600_000;
    const ist = new Date(countAt + 19_800_000).toISOString().slice(0, 10);
    await q("INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, counted_qty, shift_day, at) VALUES (?, ?, ?, ?, 'count', 48, 48, ?, ?)", crypto.randomUUID(), businessId, beer, bar, ist, countAt);
    const bill = crypto.randomUUID();
    await q("INSERT INTO purchase_bills (id, business_id, read_json, vendor, by_server, created_at) VALUES (?, ?, ?, 'Sample Wines', ?, ?)", bill, businessId,
      JSON.stringify({ vendor: 'Sample Wines', invoiceNo: 'S-3', billDate: ist, totalRupees: 3360, lines: [] }), srv, t);
    // An item that was not counted since the bill date: no question.
    await ok(barman.post('/serve/purchase/receive', { vendor: 'Sample Wines', lines: [{ itemId: other, packs: 1 }] }));
    // The counted item: asked, from the bill date, with "Goods came on" left as now.
    const lines = [{ itemId: beer, packs: 2, costPerPack: '1680' }];
    expect((await barman.post('/serve/purchase/receive', { billId: bill, vendor: 'Sample Wines', lines })).json).toMatchObject({ code: 'counted_since', billDate: ist });
    await ok(barman.post('/serve/purchase/receive', { billId: bill, vendor: 'Sample Wines', lines, counted: 'no' }));
    const moves = await q("SELECT kind, qty FROM stock_moves WHERE business_id = ? AND item_id = ? ORDER BY at", businessId, beer);
    expect(moves).toEqual([{ kind: 'count', qty: 48 }, { kind: 'purchase', qty: 48 }]);
  });
});

describe('a bill date typed by hand', () => {
  it('asks the same question when the date could not be read but was typed, and refuses a future date', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'box', packSize: 24 }))).id;
    const t = Date.now(); const countAt = t - 11 * 3_600_000;
    const yday = new Date(t - 24 * 3_600_000 + 19_800_000).toISOString().slice(0, 10);
    const tomorrow = new Date(t + 48 * 3_600_000 + 19_800_000).toISOString().slice(0, 10);
    await q("INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, counted_qty, shift_day, at) VALUES (?, ?, ?, ?, 'count', 48, 48, ?, ?)", crypto.randomUUID(), businessId, beer, bar, yday, countAt);
    const body = { storeId: bar, vendor: 'Sample Wines', lines: [{ itemId: beer, packs: 2 }] };
    expect((await owner.post(`${B}/stock/purchases`, { ...body, billDate: tomorrow })).status).toBe(400);
    expect((await owner.post(`${B}/stock/purchases`, { ...body, billDate: yday })).json).toMatchObject({ code: 'counted_since', billDate: yday });
    await ok(owner.post(`${B}/stock/purchases`, { ...body, billDate: yday, counted: 'yes' }));
    expect((await q('SELECT sum(qty) AS n FROM stock_moves WHERE business_id = ? AND item_id = ?', businessId, beer))[0].n).toBe(48);
  });
});

describe('counts approved oldest first, and the earlier count shown', () => {
  it('refuses a newer count while an older one waits, and tells each item what the older count found', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const beer = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'box', packSize: 24 }))).id;
    const t = Date.now();
    await q("INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, vendor, shift_day, at) VALUES (?, ?, ?, ?, 'purchase', 100, 'Opening stock', '2026-12-01', ?)", crypto.randomUUID(), businessId, beer, bar, t - 30 * 3_600_000);
    const mk = async (at: number, counted: number) => { const id = crypto.randomUUID();
      await q("INSERT INTO stock_counts (id, business_id, store_id, mode, counted_at, status, sent_at, created_at) VALUES (?, ?, ?, 'after_shift', ?, 'waiting', ?, ?)", id, businessId, bar, at, at, at);
      await q('INSERT INTO stock_count_lines (count_id, item_id, business_id, place1, place2, at) VALUES (?, ?, ?, ?, 0, ?)', id, beer, businessId, counted, at);
      return id; };
    const tue = await mk(t - 20 * 3_600_000, 98);
    const wed = await mk(t - 1000, 98);
    // Wednesday's sheet shows Tuesday's count of the item, still waiting.
    const sheet = await ok(owner.get(`${B}/stock/count-sessions/${wed}`));
    const row = sheet.groups.flatMap((g: any) => g.items).find((r: any) => r.id === beer);
    expect(row.waiting, JSON.stringify(row.waiting)).toMatchObject({ counted: 98, diff: -2 });
    expect((await owner.post(`${B}/stock/count-sessions/${wed}/approve`, {})).json.error).toMatch(/earlier count.*still waiting/);
    await ok(owner.post(`${B}/stock/count-sessions/${tue}/approve`, {}));
    await ok(owner.post(`${B}/stock/count-sessions/${wed}/approve`, {}));
    // The 2 short is taken once.
    expect((await q('SELECT sum(qty) AS n FROM stock_moves WHERE business_id = ? AND item_id = ?', businessId, beer))[0].n).toBe(98);
  });
});
