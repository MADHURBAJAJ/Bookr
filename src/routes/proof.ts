import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../auth';
import { one } from '../db';
import { sha256 } from '../crypto';
import { body, fail, isUuid, text } from '../http';
import { MAX_UPLOAD_BYTES, serveStored, sniffImage } from '../files';
import { now, stmt } from '../db';
import { shiftDayOf } from '../time';
import { addShot, addUpload, advancesView, shotFile, confirmedAdvances, deskView, giveReason, parseItems, ProofError, runProofQueue, search, type Adder } from '../proof';
import { addMessage, messagePhoto, NOTE_MAX, readThread, setStaffNote, staffReader, userReader, type Reader, type ThreadKind } from '../proofThreads';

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
 * - GET  /pos/staff-proof/uploads/:uploadId/file?n=   (n=2.. for a payment proved by several screenshots; the first without n)
 * - POST /pos/staff-proof/uploads/:uploadId/shots?how=   raw JPEG/PNG/PDF body (2 Dec 2026): one more screenshot for the same payment,
 *   while it is reading or needs staff; 409 once settled or at 6. Answers the upload. Every upload carries
 *   shots: [{ amountPaise, at, status: reading|read|unreadable, note }] in the order sent; amountPaise is their sum and
 *   diffPaise that sum minus what was ticked.
 * - POST /pos/staff-proof/uploads/:uploadId/reason  { reason: tip|other_receipt|discount|part_cash|other_slip|wrong, remark? (≤200) }
 * Notes and threads (1 Dec 2026, POS side fc8084e). The list has threads: true; each upload carries staffNote, remark,
 * threadCount and unread (messages from Bookr this staffPhone has not seen); each advance staffNote, threadCount, unread.
 * - POST /pos/staff-proof/uploads/:uploadId/note    { note } (≤200; replaces it, empty clears)
 * - GET  /pos/staff-proof/(uploads/:uploadId|advances/:advanceId)/thread   { messages: [{ id, from: staff|bookr, by, at, text?, photo }] }
 *   (reading marks it read for this staffPhone)
 * - POST the same …/thread   JSON { text }, or a raw JPEG/PNG body (≤10 MB) with ?text=
 * - GET  …/thread/:messageId/photo
 * - GET  /pos/advances/confirmed              { confirmed: [{ advanceId, amountPaise, mode, payee, utr, confirmedAt }] }
 * Bookr (signed in, proof.review):
 * - GET  /businesses/:id/proof, /proof/search?q=, POST /proof/uploads?items=…, GET /proof/uploads/:uploadId/file,
 *   POST /proof/uploads/:uploadId/reason, POST /proof/uploads/:uploadId/close { note? },
 *   and the same threads under /businesses/:id/proof/(uploads/:uploadId|advances/:advanceId)/thread (unread: staff replies).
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
/** A screenshot's file: ?n=2 for the second of a payment proved by several (2 Dec 2026); the first without n. */
async function fileOf(c: Context<AppEnv>, bid: string) {
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const n = Number(c.req.query('n') ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 6) fail(404, 'Screenshot not found.');
  const key = await shotFile(c.env.DB, bid, id, n);
  if (!key) fail(404, 'Screenshot not found.');
  return serveStored(c, key);
}
const shotRoute = async (c: Context<AppEnv>, bid: string, by: Adder) => {
  const id = c.req.param('uploadId') ?? '';
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const { bytes, type } = await fileBody(c);
  const r = await act(() => addShot(c.env, bid, id, by, c.req.query('how') === 'camera' ? 'camera' : 'upload', bytes, type));
  nudge(c);
  return c.json(r, 201);
};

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
  const s = await posStaff(c);
  const db = c.env.DB;
  const reader = staffReader(s.staff, s.staffPhone);
  return c.json({ threads: true, ...(await deskView(db, s.bid, shiftDayOf(now()), false, reader)), advances: await advancesView(db, s.bid, reader) });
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

proofRoutes.post('/pos/staff-proof/uploads/:uploadId/shots', async (c) => {
  const s = await posStaff(c);
  needStaff(s);
  return shotRoute(c, s.bid, { staff: s.staff, staffPhone: s.staffPhone });
});

proofRoutes.post('/pos/staff-proof/uploads/:uploadId/reason', async (c) => {
  const s = await posStaff(c);
  needStaff(s);
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const data = await body(c);
  const r = await act(() => giveReason(c.env.DB, s.bid, id, String(data.reason ?? ''), { userId: null, name: `Staff app · ${s.staff}` },
    text(data, 'note', 'Note', { optional: true, max: 300 }), text(data, 'remark', 'Remark', { optional: true, max: NOTE_MAX })));
  return c.json({ ok: true, ...r });
});

proofRoutes.post('/pos/staff-proof/uploads/:uploadId/note', async (c) => {
  const s = await posStaff(c);
  needStaff(s);
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const data = await body(c);
  if (typeof data.note !== 'string') fail(400, 'note is missing.');
  return c.json({ ok: true, ...(await act(() => setStaffNote(c.env.DB, s.bid, id, data.note as string, s.staff))) });
});

// ---------- threads: one screenshot (uploads/:id) or one booking advance (advances/:id)

const THREADS: [string, ThreadKind, string][] = [['uploads', 'upload', 'uploadId'], ['advances', 'advance', 'advanceId']];
/** The thread's target from the path; an advance id is the POS's own, so only its length is checked. */
function target(c: Context<AppEnv>, param: string, kind: ThreadKind) {
  const id = c.req.param(param) ?? '';
  if (kind === 'upload' ? !isUuid(id) : !id || id.length > 100) fail(404, kind === 'upload' ? 'Screenshot not found.' : 'Booking advance not found.');
  return id;
}
/** A message: JSON { text }, or a raw JPEG/PNG body with ?text=. */
async function messageBody(c: Context<AppEnv>) {
  if ((c.req.header('Content-Type') ?? '').includes('application/json')) {
    const data = await body(c);
    return { words: typeof data.text === 'string' ? data.text : null, photo: null };
  }
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) return { words: c.req.query('text') ?? null, photo: null };
  if (bytes.length > MAX_UPLOAD_BYTES) fail(400, 'The photo is larger than 10 MB.');
  const type = sniffImage(bytes);
  if (type !== 'image/jpeg' && type !== 'image/png') fail(400, 'Only a photo (JPG or PNG) can be added.');
  return { words: c.req.query('text') ?? null, photo: { bytes, type } };
}
async function postMessage(c: Context<AppEnv>, bid: string, kind: ThreadKind, id: string, by: Parameters<typeof addMessage>[4]) {
  const { words, photo } = await messageBody(c);
  return c.json(await act(() => addMessage(c.env, bid, kind, id, by, words, photo)), 201);
}

for (const [path, kind, param] of THREADS) {
  proofRoutes.get(`/pos/staff-proof/${path}/:${param}/thread`, async (c) => {
    const s = await posStaff(c);
    needStaff(s);
    return c.json(await act(() => readThread(c.env.DB, s.bid, kind, target(c, param, kind), staffReader(s.staff, s.staffPhone))));
  });
  proofRoutes.post(`/pos/staff-proof/${path}/:${param}/thread`, async (c) => {
    const s = await posStaff(c);
    needStaff(s);
    return postMessage(c, s.bid, kind, target(c, param, kind),
      { side: 'staff', name: s.staff, phone: s.staffPhone, userId: null, reader: staffReader(s.staff, s.staffPhone) });
  });
  proofRoutes.get(`/pos/staff-proof/${path}/:${param}/thread/:messageId/photo`, async (c) => {
    const { bid } = await posStaff(c);
    return serveStored(c, await act(() => messagePhoto(c.env.DB, bid, kind, target(c, param, kind), c.req.param('messageId') ?? '')));
  });
  proofRoutes.get(`/businesses/:businessId/proof/${path}/:${param}/thread`, requireRole('proof.review'), async (c) =>
    c.json(await act(() => readThread(c.env.DB, c.get('businessId'), kind, target(c, param, kind), userReader(c.get('user').id)))));
  proofRoutes.post(`/businesses/:businessId/proof/${path}/:${param}/thread`, requireRole('proof.review'), async (c) => {
    const u = c.get('user');
    return postMessage(c, c.get('businessId'), kind, target(c, param, kind), { side: 'bookr', name: u.name, phone: null, userId: u.id, reader: userReader(u.id) as Reader });
  });
  proofRoutes.get(`/businesses/:businessId/proof/${path}/:${param}/thread/:messageId/photo`, requireRole('proof.review'), async (c) =>
    serveStored(c, await act(() => messagePhoto(c.env.DB, c.get('businessId'), kind, target(c, param, kind), c.req.param('messageId') ?? ''))));
}

proofRoutes.get('/pos/advances/confirmed', async (c) => {
  const { bid } = await posStaff(c);
  return c.json({ confirmed: await confirmedAdvances(c.env.DB, bid) });
});

// ---------- Bookr: the Owner and Accountant

proofRoutes.get('/businesses/:businessId/proof', requireRole('proof.review'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const reader = userReader(c.get('user').id);
  return c.json({ threads: true, ...(await deskView(db, bid, shiftDayOf(now()), true, reader)), advances: await advancesView(db, bid, reader) });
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
proofRoutes.post('/businesses/:businessId/proof/uploads/:uploadId/shots', requireRole('proof.review'), async (c) =>
  shotRoute(c, c.get('businessId'), { userId: c.get('user').id }));

proofRoutes.post('/businesses/:businessId/proof/uploads/:uploadId/reason', requireRole('proof.review'), async (c) => {
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const data = await body(c);
  const r = await act(() => giveReason(c.env.DB, c.get('businessId'), id, String(data.reason ?? ''), { userId: c.get('user').id, name: c.get('user').name },
    text(data, 'note', 'Note', { optional: true, max: 300 }), text(data, 'remark', 'Remark', { optional: true, max: NOTE_MAX })));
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
