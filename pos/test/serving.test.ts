// Serving time (28 Nov 2026): serve times per category and item, the KOT keeping them, servers on their own phones marking
// items served with a photo, undo (2 minutes for the server, then a manager with a reason), the manager's marks, the
// Daily check and the report, and the server sign-in guards. Invented data only.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app, staffIcon, staffLabel } from '../src/app';
import { Client, dispose, env, q, setupBusiness } from './helpers';
import { WRONG_LIMIT } from '../src/routes/serve';

afterAll(dispose);
const MIN = 60_000;
let clockAt = Date.UTC(2026, 10, 27, 14, 0); // 7:30 pm in India
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clockAt); });
afterEach(() => { clockAt = Date.now(); vi.useRealTimers(); });
const later = (mins: number) => vi.setSystemTime(Date.now() + mins * MIN);

/** A phone (no counter device): a server signs in on the Serve page. */
// Each test server's mobile, by PIN (servers sign in with mobile number and PIN since 28 Nov 2026).
const MOBILE: Record<string, string> = { '482915': '9800011101', '551177': '9800011102' };
async function phone(businessId: string, pin: string, ip = '203.0.113.7', mobile = MOBILE[pin] ?? '9800011101') {
  const p = new Client();
  const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': ip });
  return { p, r };
}
async function photo(p: Client, batch: string) {
  const cookie = [...p.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await app.request(`/api/serve/photo/${batch}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg', Cookie: cookie }, body: new Uint8Array([255, 216, 255, 224, 1, 2, 3]) }, env);
  return res.status;
}

async function business() {
  const s = await setupBusiness();
  const { B, owner, ok } = s;
  const menu = await ok(owner.get(`${B}/menu`));
  const food = menu.categories.find((c: any) => c.name === 'Food');
  // Food: 20 minutes for its items; Butter Naan its own 10; Masala Chai not timed (0).
  await ok(owner.put(`${B}/menu-categories/${food.id}`, { serveMins: 20 }));
  const item = (n: string) => menu.items.find((i: any) => i.name === n);
  for (const [n, m] of [['Butter Naan', 10], ['Masala Chai', 0]] as const) {
    const i = item(n);
    await ok(owner.put(`${B}/menu/${i.id}`, { name: i.name, price: String(i.pricePaise / 100), category: i.category, station: i.station, serveMins: m }));
  }
  const server = (await ok(owner.post(`${B}/servers`, { name: 'Anil', phone: '98000 11101', pin: '482915' }))).id;
  return { ...s, server };
}

describe('serving time', () => {
  it('keeps the serve time on the KOT, and lets a server mark part and then the rest served with a photo', async () => {
    const s = await business();
    const { B, counter, ok, businessId } = s;
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T3' }))).id;
    for (const [n, qty] of [['Masala Dosa', 2], ['Butter Naan', 3], ['Masala Chai', 2]] as const) await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items[n], delta: qty }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const kot = (await q('SELECT id, lines FROM kots WHERE order_id = ?', o))[0];
    const lines = JSON.parse(kot.lines);
    expect(lines.map((l: any) => [l.name, l.mins ?? null])).toEqual([['Masala Dosa', 20], ['Butter Naan', 10], ['Masala Chai', null]]);
    expect(lines.every((l: any) => typeof l.lineId === 'string')).toBe(true);
    // A later menu change does not change the KOT.
    const food = (await ok(s.owner.get(`${B}/menu`))).categories.find((c: any) => c.name === 'Food');
    await ok(s.owner.put(`${B}/menu-categories/${food.id}`, { serveMins: 25 }));

    // The server's phone: no device, a 6-digit PIN.
    const { p, r } = await phone(businessId, '482915');
    expect(r.status).toBe(200);
    let list = (await p.get('/serve/kots')).json;
    expect(list.server.name).toBe('Anil');
    expect(list.kots).toHaveLength(1);
    expect(list.kots[0].items.map((i: any) => [i.name, i.mins, i.state])).toEqual([['Masala Dosa', 20, 'ok'], ['Butter Naan', 10, 'ok']]);
    // 9 minutes on: the naan is due in a minute (amber); 11: late.
    later(9);
    expect((await p.get('/serve/kots')).json.kots[0].state).toBe('soon');
    later(2);
    expect((await p.get('/serve/kots')).json.kots[0]).toMatchObject({ state: 'late', leftMins: -1 });

    // Part: only the naan goes out now, with its photo.
    const naan = list.kots[0].items.find((i: any) => i.name === 'Butter Naan').lineNo;
    const part = await p.post(`/serve/kots/${kot.id}/served`, { lines: [naan] });
    expect(part.status).toBe(201);
    expect(await photo(p, part.json.batch)).toBe(200);
    list = (await p.get('/serve/kots')).json;
    expect(list.kots[0].items.map((i: any) => [i.name, i.servedAt !== null, i.photo])).toEqual([['Masala Dosa', false, false], ['Butter Naan', true, true]]);
    expect(list.recent).toEqual([expect.objectContaining({ place: 'T3', items: 1, photo: true })]);
    // Served twice: refused.
    expect((await p.post(`/serve/kots/${kot.id}/served`, { lines: [naan] })).status).toBe(409);
    // The rest: the KOT leaves the list.
    later(5);
    await ok(p.post(`/serve/kots/${kot.id}/served`, { lines: [0] }));
    expect((await p.get('/serve/kots')).json.kots).toEqual([]);

    // The tables screen sees each item's state.
    const live = await ok(counter.get(`${B}/serving/live`));
    expect(live.lines.map((l: any) => [l.name, l.state, l.lateMins, l.by])).toEqual([['Masala Dosa', 'served', 0, 'Anil'], ['Butter Naan', 'served_late', 1, 'Anil']]);
    // Only the Owner and managers see the photo.
    expect((await counter.get(`${B}/serving/photo/${part.json.batch}`)).status).toBe(403);
    const pic = await app.request(`/api${B}/serving/photo/${part.json.batch}`, { headers: { Cookie: [...s.owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } }, env);
    expect(pic.status).toBe(200);
    expect(pic.headers.get('Content-Type')).toBe('image/jpeg');
  });

  it("lets a server undo for 2 minutes; then only a manager, with a reason, and late stays late", async () => {
    const s = await business();
    const { B, counter, owner, ok, businessId } = s;
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T5' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Masala Dosa'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const kotId = (await q('SELECT id FROM kots WHERE order_id = ?', o))[0].id;
    const { p } = await phone(businessId, '482915');

    // Tapped early by mistake, undone within 2 minutes: as if never tapped, and logged.
    const a = await ok(p.post(`/serve/kots/${kotId}/served`, { lines: [0] }));
    later(1);
    await ok(p.post(`/serve/undo/${a.batch}`));
    expect(await q('SELECT * FROM kot_served WHERE kot_id = ?', kotId)).toEqual([]);
    // Served 30 minutes after the KOT: 10 minutes late. Too late for the server to undo.
    later(29);
    const b = await ok(p.post(`/serve/kots/${kotId}/served`, { lines: [0] }));
    later(3);
    expect((await p.post(`/serve/undo/${b.batch}`)).status).toBe(409);

    // A cashier cannot undo; a manager can, with a reason. The first served time stays: still 10 minutes late.
    expect((await counter.post(`${B}/serving/undo`, { kotId, lineNo: 0, reason: 'Wrong table' })).status).toBe(403);
    expect((await owner.post(`${B}/serving/undo`, { kotId, lineNo: 0 })).status).toBe(400);
    await ok(owner.post(`${B}/serving/undo`, { kotId, lineNo: 0, reason: 'Wrong table' }));
    expect((await p.get('/serve/kots')).json.kots).toHaveLength(1);
    let mg = await ok(owner.get(`${B}/serving`));
    expect(mg.waiting.map((w: any) => w.name)).toEqual(['Masala Dosa']);
    // Nobody serves it again: the manager marks it (no photo).
    later(5);
    await ok(owner.post(`${B}/serving/mark`, { kotId, lineNo: 0 }));
    mg = await ok(owner.get(`${B}/serving`));
    expect(mg.waiting).toEqual([]);
    expect(mg.served[0]).toMatchObject({ name: 'Masala Dosa', byManager: true, photo: false, lateMins: 10 });
    expect(mg.log.map((e: any) => e.kind)).toEqual(['serve_manager', 'serve_undo', 'serve_undo']);

    const day = mg.shiftDay;
    const dc = await ok(owner.get(`${B}/reports/daily-check?day=${day}`));
    expect(dc.serving).toMatchObject({ timed: 1, late: 1, onTime: 0, notMarked: 0, undoneByManager: 1, undoneByServer: 1, serverUndos: [{ name: 'Anil', n: 1 }],
      managerMarks: 1, undoneNotServed: [] });
    expect(dc.serving.worst[0]).toMatchObject({ place: 'T5', name: 'Masala Dosa', lateMins: 10 });
    const rep = await ok(owner.get(`${B}/reports/serving?from=${day}&to=${day}`));
    expect(rep.byItem[0]).toMatchObject({ key: 'Masala Dosa', timed: 1, late: 1, setMins: 20 });
  });

  it('does not time a dish taken off the order, and counts what was never marked apart', async () => {
    const s = await business();
    const { B, counter, owner, ok, businessId, reasons, mgr } = s;
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T8' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Masala Dosa'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Butter Naan'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const naanLine = (await ok(counter.get(`${B}/orders/${o}`))).order.lines.find((l: any) => l.name === 'Butter Naan').id;
    await ok(counter.post(`${B}/orders/${o}/items`, { lineId: naanLine, delta: -2, reasonId: reasons.kot_cancel, ...mgr }));
    const { p } = await phone(businessId, '482915');
    const tiles = (await p.get('/serve/kots')).json.kots;
    expect(tiles).toHaveLength(1);
    expect(tiles[0].items.map((i: any) => i.name)).toEqual(['Masala Dosa']);
    const day = (await ok(owner.get(`${B}/serving`))).shiftDay;
    // While the order runs, the dosa is still waiting.
    expect((await ok(owner.get(`${B}/reports/daily-check?day=${day}`))).serving).toMatchObject({ timed: 1, waiting: 1, notMarked: 0, late: 0 });
    // Paid before the food went out (28 Nov 2026): still on the Serve list, still waiting, and it can be marked served.
    await q("UPDATE orders SET status = 'closed' WHERE id = ?", o);
    expect((await p.get('/serve/kots')).json.kots.map((k: any) => k.place)).toEqual(['T8']);
    expect((await ok(owner.get(`${B}/reports/daily-check?day=${day}`))).serving).toMatchObject({ timed: 1, waiting: 1, notMarked: 0 });
    // Once the day is closed and it was never marked: off the list (for the manager), counted as "not marked".
    await q(`INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise, totals, closed_at)
      VALUES (?, ?, ?, 0, '{}', 0, 0, 0, '{}', ?)`, crypto.randomUUID(), businessId, day, Date.now());
    expect((await ok(owner.get(`${B}/serving`))).waiting).toEqual([]);
    expect((await ok(owner.get(`${B}/reports/daily-check?day=${day}`))).serving).toMatchObject({ timed: 1, waiting: 0, notMarked: 1, late: 0 });
  });

  it('keeps a paid KOT on the Serve list until it is marked served', async () => {
    const s = await business();
    const { B, counter, ok, businessId } = s;
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'OH1' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Masala Dosa'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const kotId = (await q('SELECT id FROM kots WHERE order_id = ?', o))[0].id;
    await q("UPDATE orders SET status = 'closed' WHERE id = ?", o);
    const { p } = await phone(businessId, '482915');
    expect((await p.get('/serve/kots')).json.kots.map((k: any) => k.place)).toEqual(['OH1']);
    await ok(p.post(`/serve/kots/${kotId}/served`, { lines: [0] }));
    expect((await p.get('/serve/kots')).json.kots).toEqual([]);
  });

  it('lets anyone at the counter mark a KOT served once it has waited 30 minutes, with a 2-minute undo', async () => {
    const s = await business();
    const { B, counter, owner, ok } = s;
    const o = (await ok(counter.post(`${B}/orders`, { kind: 'table', place: 'T12' }))).id;
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Masala Dosa'], delta: 1 }));
    await ok(counter.post(`${B}/orders/${o}/items`, { itemId: s.items['Butter Naan'], delta: 2 }));
    await ok(counter.post(`${B}/orders/${o}/kot`));
    const kotId = (await q('SELECT id FROM kots WHERE order_id = ?', o))[0].id;
    // 20 minutes: late, but not yet a Late KOT; the counter cannot mark it.
    later(20);
    expect((await counter.post(`${B}/serving/counter`, { kotId, lines: [0, 1] })).status).toBe(409);
    // 31 minutes: the cashier marks the naan only; undoes it within 2 minutes; marks both.
    later(11);
    const a = await ok(counter.post(`${B}/serving/counter`, { kotId, lines: [1] }));
    expect(a.items).toBe(1);
    later(1);
    await ok(counter.post(`${B}/serving/counter/undo/${a.batch}`));
    expect((await ok(counter.get(`${B}/serving/live`))).lines.every((l: any) => l.servedAt === null)).toBe(true);
    const b = await ok(counter.post(`${B}/serving/counter`, { kotId, lines: [0, 1] }));
    const live = (await ok(counter.get(`${B}/serving/live`))).lines;
    expect(live.map((l: any) => [l.name, l.by, l.byManager, l.photo])).toEqual([['Masala Dosa', 'Ravi', true, false], ['Butter Naan', 'Ravi', true, false]]);
    // Someone else cannot undo it; after 2 minutes the cashier cannot either.
    expect((await owner.post(`${B}/serving/counter/undo/${b.batch}`)).status).toBe(404);
    later(3);
    expect((await counter.post(`${B}/serving/counter/undo/${b.batch}`)).status).toBe(409);
    const day = (await ok(owner.get(`${B}/serving`))).shiftDay;
    expect((await ok(owner.get(`${B}/reports/daily-check?day=${day}`))).serving).toMatchObject({ managerMarks: 2, undoneByServer: 1, serverUndos: [{ name: 'Ravi (counter)', n: 1 }] });
  });

  it('keeps servers to the Serve page: PIN rules, wrong-PIN blocks per connection, removal; day close keeps them signed in', async () => {
    const s = await business();
    const { B, owner, counter, ok, businessId } = s;
    // A mobile number (one per active server) and 6 digits, not too easy. Only the Owner adds servers.
    expect((await owner.post(`${B}/servers`, { name: 'Short', phone: '9800011199', pin: '1234' })).status).toBe(400);
    expect((await owner.post(`${B}/servers`, { name: 'No mobile', pin: '482916' })).status).toBe(400);
    // Simple PINs are allowed (owner's choice, 28 Nov 2026).
    expect((await owner.post(`${B}/servers`, { name: 'Easy', phone: '9800011198', pin: '999999' })).status).toBe(201);
    expect((await owner.post(`${B}/servers`, { name: 'Twin', phone: '+91 98000-11101', pin: '482917' })).status).toBe(409);
    expect((await counter.post(`${B}/servers`, { name: 'X', phone: '9800011197', pin: '111222' })).status).toBe(403);
    // The same PIN on another mobile is fine; the mobile says who it is.
    const same = (await ok(owner.post(`${B}/servers`, { name: 'Same PIN', phone: '9800011196', pin: '482915' }))).id;
    expect((await phone(businessId, '482915', '198.51.100.9', '9800011196')).r.status).toBe(200);
    expect((await phone(businessId, '482915', '198.51.100.9', '9800011195')).r.status).toBe(401);   // no such mobile
    await ok(owner.put(`${B}/servers/${same}`, { active: false }));
    // A server's sign-in opens nothing else: no staff route, no other business.
    const { p } = await phone(businessId, '482915');
    expect((await p.get(`${B}/orders`)).status).toBe(401);
    expect((await p.get('/me')).status).toBe(401);
    expect((await p.get(`${B}/serving`)).status).toBe(401);
    // A staff PIN does not work on the Serve page.
    expect((await phone(businessId, '002468')).r.status).toBe(401);

    // Wrong tries block only that mobile number (28 Nov 2026), on any connection; others on the same Wi-Fi sign in; a manager unlocks it.
    const wifi = '203.0.113.99';
    // (The staff PIN tried just above was already one wrong try on Anil's mobile.)
    for (let i = 0; i < WRONG_LIMIT - 1; i++) expect((await phone(businessId, '000000', wifi)).r.status).toBe(401);
    const blocked = await phone(businessId, '482915', '198.51.100.4');
    expect(blocked.r.status).toBe(429);
    expect(blocked.r.json.error).toMatch(/Wait 5 minutes/);
    await ok(owner.post(`${B}/servers`, { name: 'Same Wifi', phone: '9800011103', pin: '777777' }));
    expect((await phone(businessId, '777777', wifi, '9800011103')).r.status).toBe(200);
    const blocks = (await ok(owner.get(`${B}/serving/blocks`))).blocks;
    expect(blocks.map((x: any) => [x.name, x.mobile])).toEqual([['Anil', '98000 11101']]);
    expect(JSON.stringify(blocks)).not.toContain(wifi);
    await ok(owner.post(`${B}/serving/unblock`, { conn: blocks[0].conn }));
    expect((await phone(businessId, '482915', wifi)).r.status).toBe(200);
    // The block ends by itself after 5 minutes.
    for (let i = 0; i < WRONG_LIMIT; i++) await phone(businessId, '000000', wifi);
    expect((await phone(businessId, '482915', wifi)).r.status).toBe(429);
    later(6);
    expect((await phone(businessId, '482915', wifi)).r.status).toBe(200);
    const day = (await ok(owner.get(`${B}/serving`))).shiftDay;
    expect((await ok(owner.get(`${B}/reports/daily-check?day=${day}`))).serving.wrongPins).toBeGreaterThanOrEqual(WRONG_LIMIT * 2);

    // Removed: the open phone stops at its next tap, and the PIN no longer works.
    await ok(owner.put(`${B}/servers/${s.server}`, { active: false }));
    expect((await p.get('/serve/kots')).status).toBe(401);
    expect((await phone(businessId, '482915', '198.51.100.4')).r.status).toBe(401);
    const list = (await ok(owner.get(`${B}/servers`))).servers;
    expect(list.find((x: any) => x.name === 'Anil')).toMatchObject({ active: false, phone: '9800011101' });

    // Day close no longer ends a sign-in (owner, 2 Dec 2026): it lasts 30 days on the phone.
    await ok(owner.post(`${B}/servers`, { name: 'Sunita', phone: '9800011102', pin: '551177' }));
    const sun = (await phone(businessId, '551177')).p;
    expect((await sun.get('/serve/kots')).status).toBe(200);
    await q(`INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise, totals, closed_at)
      VALUES (?, ?, ?, 0, '{}', 0, 0, 0, '{}', ?)`, crypto.randomUUID(), businessId, day, Date.now());
    expect((await sun.get('/serve/kots')).status).toBe(200);
  });

  it('reads and writes the serve time in the menu sheet', async () => {
    const s = await business();
    const { B, owner, ok } = s;
    const res = await app.request(`/api${B}/menu/sheet`, { headers: { Cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } }, env);
    const csv = (await res.text()).replace(/^﻿/, '');
    expect(csv).toContain('Butter Naan,Food,60,,,Billing name,Kitchen,996332,10\r\n');
    expect(csv).toContain('Masala Chai,Food,40,,,Billing name,Kitchen,996332,0\r\n');
    const changed = csv.replace('Masala Dosa,Food,180,,,Billing name,Kitchen,996332,', 'Masala Dosa,Food,180,,,Billing name,Kitchen,996332,30 min');
    const check = await ok(owner.post(`${B}/menu/upload/check`, { csv: changed }));
    expect(check.otherChanges).toEqual([{ name: 'Masala Dosa', what: ['serve time as its category → 30 min'] }]);
    await ok(owner.post(`${B}/menu/upload/apply`, { csv: changed, planHash: check.planHash }));
    const items = (await ok(owner.get(`${B}/menu`))).items;
    expect(Object.fromEntries(items.map((i: any) => [i.name, i.serveMins]))).toMatchObject({ 'Masala Dosa': 30, 'Butter Naan': 10, 'Masala Chai': 0 });
    expect((await owner.post(`${B}/menu/upload/check`, { csv: changed.replace('30 min', 'soon') })).json.errors[0]).toContain('serve time "soon"');
  });
});

describe('the Staff app on the home screen', () => {
  it('names the app after the business, with the same name and icon on the old Serve and Bar Count addresses', async () => {
    const s = await setupBusiness();
    for (const kind of ['staff', 'serve', 'count']) {
      const r = await s.owner.get(`/${kind}-manifest/${s.businessId}`);
      expect(r.status).toBe(200);
      // Each keeps its own id, so a phone that added /serve/ or /count/ updates its icon in place.
      expect(r.json).toMatchObject({ name: 'SAMPLE Staff', short_name: 'SAMPLE Staff', id: `/${kind}/${s.businessId}`, start_url: `/${kind}/${s.businessId}`, scope: `/${kind}/${s.businessId}` });
      expect(r.json.icons[0].src).toBe('/icon-192.png');
    }
    expect((await s.owner.get('/staff-manifest/not-a-business')).status).toBe(404);
    expect((await s.owner.get('/staff-manifest/00000000-0000-4000-8000-00000000abcd')).status).toBe(404);
  });
  it('tells the phone who is signed in and their ticks, so it opens the right job', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    await ok(owner.post(`${B}/servers`, { name: 'Ravi', phone: '9800011150', pin: '482915', access: ['serve', 'bar_count'] }));
    expect((await new Client().get('/serve/me')).status).toBe(401);
    const { p, r } = await phone(businessId, '482915', '203.0.113.50', '9800011150');
    expect(r.status).toBe(200);
    expect((await p.get('/serve/me')).json).toEqual({ name: 'Ravi', business: 'Sample Hotel', access: ['serve', 'bar_count'], admin: false });
  });
  it('draws B over the short name: XOXO Hostel gets its own icon', () => {
    expect(staffLabel('XOXO Hostel')).toBe('XOXO');
    expect(staffIcon('XOXO')).toBe('/staff-xoxo');
    expect(staffLabel("St. Mary's")).toBe('ST');
    expect(staffIcon(staffLabel('Sample Hotel'))).toBe('/icon');
  });
});

describe('the Staff app at its own address', () => {
  it('serves the POS page with the app details from the start, at /staff/ and the old /serve/ and /count/; nothing else', async () => {
    const s = await setupBusiness();
    const worker = (await import('../src/index')).default;
    const page = '<html><head><title>Bookr POS</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon-192.png"><link rel="apple-touch-icon" href="/icon-192.png"></head><body></body></html>';
    const assets = { fetch: async () => new Response(page, { headers: { 'Content-Type': 'text/html' } }) };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    for (const kind of ['staff', 'serve', 'count']) {
      const r = await worker.fetch(new Request(`https://pos.example.test/${kind}/${s.businessId}`), { ...env, ASSETS: assets } as never, ctx);
      expect(r.status).toBe(200);
      const html = await r.text();
      expect(html).toContain(`<link rel="manifest" href="/api/${kind}-manifest/${s.businessId}">`);
      expect(html).toContain('<title>SAMPLE Staff</title>');
      expect(html).toContain('<meta name="apple-mobile-web-app-title" content="SAMPLE Staff">');
      expect(html).not.toContain('/manifest.webmanifest');
    }
    expect((await worker.fetch(new Request('https://pos.example.test/staff/other'), { ...env, ASSETS: assets } as never, ctx)).status).toBe(404);
    expect((await worker.fetch(new Request('https://pos.example.test/staff/00000000-0000-4000-8000-00000000abcd'), { ...env, ASSETS: assets } as never, ctx)).status).toBe(404);
  });
});
