// Admin in the Staff app (1 Dec 2026): one tick gives every job, a 7-day sign-in that closing the day does not end, and is
// checked on every request; taking the tick away signs the phone out at once. Names and numbers are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { Client, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

async function phone(businessId: string, mobile: string, pin: string) {
  const p = new Client();
  const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': '203.0.113.31' });
  if (r.status !== 200) throw new Error(JSON.stringify(r.json));
  return p;
}

describe('Admin in the Staff app', () => {
  it('gives every job; every sign-in lasts 30 days and past day close (2 Dec 2026)', async () => {
    const { B, owner, ok, businessId } = await setupBusiness();
    const adminId = (await ok(owner.post(`${B}/servers`, { name: 'Sample Admin', phone: '9800044401', pin: '582913', access: ['admin'] }))).id;
    await ok(owner.post(`${B}/servers`, { name: 'Sample Waiter', phone: '9800044402', pin: '693024', access: ['serve'] }));
    const a = await phone(businessId, '9800044401', '582913');
    const w = await phone(businessId, '9800044402', '693024');

    const me = await ok(a.get('/serve/me'));
    expect(me.admin).toBe(true);
    expect(me.access).toEqual(expect.arrayContaining(['serve', 'bar_count', 'approve_counts', 'payment_proof', 'booking_advances', 'reports', 'admin']));
    expect((await ok(w.get('/serve/me'))).admin).toBe(false);
    expect((await a.get('/serve/reports/rooms')).status).toBe(200);
    expect((await a.get('/serve/kots')).status).toBe(200);
    expect((await w.get('/serve/reports/rooms')).status).toBe(403);

    const [s] = await q('SELECT expires_at - created_at AS life FROM serve_sessions WHERE server_id = ?', adminId);
    expect(s.life).toBe(30 * 24 * 3600_000);

    // Close today: nobody is signed out (owner, 2 Dec 2026: staff are not asked for their PIN every day).
    const day = (await ok(a.get('/serve/reports/rooms'))).today;
    await q(`INSERT INTO shift_closes (id, business_id, shift_day, opening_float_paise, counted, counted_paise, expected_paise, difference_paise, totals, closed_at)
      VALUES (?, ?, ?, 0, '{}', 0, 0, 0, '{}', ?)`, crypto.randomUUID(), businessId, day, Date.now());
    expect((await w.get('/serve/me')).status).toBe(200);
    expect((await a.get('/serve/me')).status).toBe(200);

    // Admin taken away: the phone is signed out at once.
    await ok(owner.put(`${B}/servers/${adminId}`, { access: ['reports'] }));
    expect((await a.get('/serve/me')).status).toBe(401);
  });

  it('only the owner gives the Admin tick', async () => {
    const { B, counter } = await setupBusiness();
    expect((await counter.post(`${B}/servers`, { name: 'Sample Try', phone: '9800044403', pin: '704135', access: ['admin'] })).status).toBe(403);
  });
});
