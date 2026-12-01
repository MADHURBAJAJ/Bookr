import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../auth';
import { one } from '../db';
import { sha256 } from '../crypto';
import { body, fail, isUuid, text } from '../http';
import { MAX_UPLOAD_BYTES, serveStored, sniffImage } from '../files';
import { now, stmt } from '../db';
import { shiftDayOf } from '../time';
import { addUpload, advancesView, confirmedAdvances, deskView, giveReason, parseItems, ProofError, runProofQueue, search, type Adder } from '../proof';

/**
 * Payment proof (30 Nov 2026; see src/proof.ts). The screens are in the XOXO Staff app; the POS server calls the
 * /pos/staff-proof routes with its key and says who is using it (staff = POS user name, staffPhone = their mobile), as
 * query values. The Owner and Accountant (proof.review) see the same in Bookr and close what staff explained.
 *
 * Staff app (Authorization: Bearer <POS key>; ?businessId=&staff=&staffPhone= on every call):
 * - GET  /pos/staff-proof                     { shiftDay, waiting, reading, needs, done, advances }
 * - GET  /pos/staff-proof/search?q=           { groups: [{ name, phone, items, owe }] }
 *   Items carry place (table or room) and guest besides label (1 Dec 2026); q may also be an amount in rupees ("1,020", "₹1020").
 * - POST /pos/staff-proof/uploads?items=b:<billId>,r:<paymentId>,a:<advanceId>&how=camera|upload   raw JPEG/PNG/PDF body
 *   Card (1 Dec 2026): items carry mode (upi|card) and key; card parts tick as cb:<billId> / cr:<paymentId>. One photo is all UPI or all card.
 * - GET  /pos/staff-proof/uploads/:uploadId/file
 * - POST /pos/staff-proof/uploads/:uploadId/reason  { reason: tip|other_receipt|discount|part_cash|wrong }
 * - GET  /pos/advances/confirmed              { confirmed: [{ advanceId, amountPaise, mode, payee, utr, confirmedAt }] }
 * Bookr (signed in, proof.review):
 * - GET  /businesses/:id/proof, /proof/search?q=, POST /proof/uploads?items=…, GET /proof/uploads/:uploadId/file,
 *   POST /proof/uploads/:uploadId/reason, POST /proof/uploads/:uploadId/close { note? }
 */
export const proofRoutes = new Hono<AppEnv>();

const act = async <T>(fn: () => Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) { if (e instanceof ProofError) fail(e.status, e.message); throw e; }
};
const nudge = (c: Context<AppEnv>) => {
  try { c.executionCtx.waitUntil(runProofQueue(c.env).catch((e) => console.error('proof queue', e))); } catch { /* tests: no execution context */ }
};
async function fileBody(c: Context<AppEnv>) {
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'Take a photo or choose a screenshot.');
  if (bytes.length > MAX_UPLOAD_BYTES) fail(400, 'The file is larger than 10 MB.');
  const type = sniffImage(bytes);
  if (!type) fail(400, 'Only a photo or screenshot (JPG or PNG) or a PDF can be added.');
  return { bytes, type };
}
async function fileOf(c: Context<AppEnv>, bid: string) {
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const u = await one<{ file_key: string }>(c.env.DB, 'SELECT file_key FROM proof_uploads WHERE id = ? AND business_id = ?', id, bid);
  if (!u) fail(404, 'Screenshot not found.');
  return serveStored(c, u.file_key);
}

// ---------- the Staff app, through the POS server

/** The business the POS key proves, and the Staff app user. */
async function posStaff(c: Context<AppEnv>) {
  const auth = c.req.header('Authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const bid = c.req.query('businessId') ?? '';
  if (!key || !isUuid(bid) || !(await one(c.env.DB, 'SELECT 1 AS ok FROM pos_links WHERE business_id = ? AND key_hash = ?', bid, await sha256(key)))) {
    fail(401, 'This POS is not connected to that business.');
  }
  const staff = (c.req.query('staff') ?? '').trim().slice(0, 60);
  const digits = (c.req.query('staffPhone') ?? '').replace(/\D/g, '');
  return { bid, staff, staffPhone: digits.length >= 10 ? digits.slice(-10) : digits || null };
}
const needStaff = (s: { staff: string }) => { if (!s.staff) fail(400, 'staff is missing.'); };

proofRoutes.get('/pos/staff-proof', async (c) => {
  const { bid } = await posStaff(c);
  const db = c.env.DB;
  return c.json({ ...(await deskView(db, bid, shiftDayOf(now()), false)), advances: await advancesView(db, bid) });
});

proofRoutes.get('/pos/staff-proof/search', async (c) => {
  const { bid } = await posStaff(c);
  return c.json(await search(c.env.DB, bid, (c.req.query('q') ?? '').slice(0, 60), shiftDayOf(now())));
});

proofRoutes.post('/pos/staff-proof/uploads', async (c) => {
  const s = await posStaff(c);
  needStaff(s);
  const wanted = await act(async () => parseItems(c.req.query('items') ?? ''));
  const { bytes, type } = await fileBody(c);
  const by: Adder = { staff: s.staff, staffPhone: s.staffPhone };
  const r = await act(() => addUpload(c.env, s.bid, by, wanted, c.req.query('how') === 'camera' ? 'camera' : 'upload', bytes, type));
  nudge(c);
  return c.json(r, 201);
});

proofRoutes.get('/pos/staff-proof/uploads/:uploadId/file', async (c) => {
  const { bid } = await posStaff(c);
  return fileOf(c, bid);
});

proofRoutes.post('/pos/staff-proof/uploads/:uploadId/reason', async (c) => {
  const s = await posStaff(c);
  needStaff(s);
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const data = await body(c);
  const r = await act(() => giveReason(c.env.DB, s.bid, id, String(data.reason ?? ''), { userId: null, name: `Staff app · ${s.staff}` },
    text(data, 'note', 'Note', { optional: true, max: 300 })));
  return c.json({ ok: true, ...r });
});

proofRoutes.get('/pos/advances/confirmed', async (c) => {
  const { bid } = await posStaff(c);
  return c.json({ confirmed: await confirmedAdvances(c.env.DB, bid) });
});

// ---------- Bookr: the Owner and Accountant

proofRoutes.get('/businesses/:businessId/proof', requireRole('proof.review'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  return c.json({ ...(await deskView(db, bid, shiftDayOf(now()), true)), advances: await advancesView(db, bid) });
});

proofRoutes.get('/businesses/:businessId/proof/search', requireRole('proof.review'), async (c) => {
  return c.json(await search(c.env.DB, c.get('businessId'), (c.req.query('q') ?? '').slice(0, 60), shiftDayOf(now())));
});

proofRoutes.post('/businesses/:businessId/proof/uploads', requireRole('proof.review'), async (c) => {
  const wanted = await act(async () => parseItems(c.req.query('items') ?? ''));
  const { bytes, type } = await fileBody(c);
  const r = await act(() => addUpload(c.env, c.get('businessId'), { userId: c.get('user').id }, wanted, c.req.query('how') === 'camera' ? 'camera' : 'upload', bytes, type));
  nudge(c);
  return c.json(r, 201);
});

proofRoutes.get('/businesses/:businessId/proof/uploads/:uploadId/file', requireRole('proof.review'), async (c) => fileOf(c, c.get('businessId')));

proofRoutes.post('/businesses/:businessId/proof/uploads/:uploadId/reason', requireRole('proof.review'), async (c) => {
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const data = await body(c);
  const r = await act(() => giveReason(c.env.DB, c.get('businessId'), id, String(data.reason ?? ''), { userId: c.get('user').id, name: c.get('user').name },
    text(data, 'note', 'Note', { optional: true, max: 300 })));
  return c.json({ ok: true, ...r });
});

proofRoutes.post('/businesses/:businessId/proof/uploads/:uploadId/close', requireRole('proof.review'), async (c) => {
  const db = c.env.DB;
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const u = await one<{ status: string }>(db, 'SELECT status FROM proof_uploads WHERE id = ? AND business_id = ?', id, c.get('businessId'));
  if (!u) fail(404, 'Screenshot not found.');
  const data = await body(c);
  const note = text(data, 'note', 'Note', { optional: true, max: 300 });
  if (!['needs', 'explained'].includes(u.status)) fail(409, 'Only a screenshot that needs a look can be closed. Refresh.');
  const t = now();
  await db.batch([
    stmt(db, `UPDATE proof_uploads SET status = 'closed', closed_by = ?, closed_at = ?, close_note = coalesce(?, close_note) WHERE id = ? AND status IN ('needs', 'explained')`,
      c.get('user').id, t, note, id),
    stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.close', 'proof_uploads', ?, ?, ?, ?)`,
      c.get('businessId'), c.get('user').id, id, JSON.stringify({ status: u.status }), JSON.stringify({ status: 'closed', note }), t),
  ]);
  return c.json({ ok: true });
});
