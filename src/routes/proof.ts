import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../auth';
import { newId, now, one, stmt, type DB } from '../db';
import { body, fail, isUuid, text } from '../http';
import { can } from '../permissions';
import { MAX_UPLOAD_BYTES, serveStored, sniffImage, storageKey } from '../files';
import { addDays, shiftDayOf } from '../time';
import { forViewer, openItems, posNames, REASONS, runProofQueue, search, SEARCH_DAYS, uploadsOf, type Reason } from '../proof';

/**
 * The payment proof app (30 Nov 2026; see src/proof.ts). Staff (proof.add) see this shift's UPI bills and receipts
 * still without proof, tick what one payment covers and add its screenshot; the Owner and Accountant (proof.review)
 * also close what staff explained.
 * - GET  /businesses/:id/proof                         { shiftDay, waiting, reading, needs, done, me }
 * - GET  /businesses/:id/proof/search?q=               { groups: [{ name, phone, items, owe }] }
 * - POST /businesses/:id/proof/uploads?items=b:<billId>,r:<paymentId>&how=camera|upload   raw JPEG/PNG/PDF body
 * - GET  /businesses/:id/proof/uploads/:uploadId/file
 * - POST /businesses/:id/proof/uploads/:uploadId/reason { reason: tip|other_receipt|discount|part_cash|wrong, note? }
 * - POST /businesses/:id/proof/uploads/:uploadId/close  { note? }   proof.review
 */
export const proofRoutes = new Hono<AppEnv>();

const MAX_ITEMS = 20;

async function viewer(c: Context<AppEnv>) {
  const row = await one<{ pos_name: string | null }>(c.env.DB, 'SELECT pos_name FROM memberships WHERE business_id = ? AND user_id = ?',
    c.get('businessId'), c.get('user').id);
  return { posName: row?.pos_name?.trim() || null, reviewer: can(c.get('role'), 'proof.review') };
}

proofRoutes.get('/businesses/:businessId/proof', requireRole('proof.add'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const me = await viewer(c);
  const shiftDay = shiftDayOf(now());
  const waiting = forViewer(await openItems(db, bid, [shiftDay]), me.posName, await posNames(db, bid));
  // A booking person sees only their own screenshots; staff see the shift's; the Owner and Accountant also see what is
  // still open from the last week.
  const from = addDays(shiftDay, -(SEARCH_DAYS - 1));
  const uploads = await uploadsOf(db, bid, `(u.shift_day = ? OR (? AND u.shift_day >= ? AND u.status IN ('needs', 'explained'))) AND (? IS NULL OR u.created_by = ?)`,
    shiftDay, me.reviewer ? 1 : 0, from, me.posName ? c.get('user').id : null, c.get('user').id);
  return c.json({
    shiftDay,
    me: { posName: me.posName, reviewer: me.reviewer },
    waiting,
    reading: uploads.filter((u) => u.status === 'reading'),
    needs: uploads.filter((u) => u.status === 'needs' || (me.reviewer && u.status === 'explained')),
    done: uploads.filter((u) => ['matched', 'roundoff', 'closed'].includes(u.status) || (!me.reviewer && u.status === 'explained')),
  });
});

proofRoutes.get('/businesses/:businessId/proof/search', requireRole('proof.add'), async (c) => {
  const me = await viewer(c);
  const q = (c.req.query('q') ?? '').slice(0, 60);
  return c.json(await search(c.env.DB, c.get('businessId'), q, shiftDayOf(now()), me.posName));
});

proofRoutes.post('/businesses/:businessId/proof/uploads', requireRole('proof.add'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const userId = c.get('user').id;
  const how = c.req.query('how') === 'camera' ? 'camera' : 'upload';
  const wanted = [...new Set((c.req.query('items') ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
  if (!wanted.length) fail(400, 'Tick what this payment is for.');
  if (wanted.length > MAX_ITEMS) fail(400, `Up to ${MAX_ITEMS} can be ticked for one screenshot.`);
  // Only what is in the list can be ticked: a UPI bill or receipt of the last week, without proof, that this login sees.
  const me = await viewer(c);
  const today = shiftDayOf(now());
  const open = forViewer(await openItems(db, bid, Array.from({ length: SEARCH_DAYS }, (_, k) => addDays(today, -k))), me.posName, await posNames(db, bid));
  const byKey = new Map(open.map((i) => [`${i.kind === 'bill' ? 'b' : 'r'}:${i.key}`, i]));
  const items = wanted.map((w) => byKey.get(w));
  if (items.some((i) => !i)) fail(409, 'Something ticked already has proof or is not in the list any more. Refresh and tick again.');
  const ticked = items.reduce((s, i) => s + i!.amountPaise, 0);

  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'Take a photo or choose a screenshot.');
  if (bytes.length > MAX_UPLOAD_BYTES) fail(400, 'The file is larger than 10 MB.');
  const type = sniffImage(bytes);
  if (!type) fail(400, 'Only a photo or screenshot (JPG or PNG) or a PDF can be added.');

  const id = newId();
  const key = storageKey(bid, `proof-${id}`);
  await c.env.UPLOADS.put(key, bytes, { httpMetadata: { contentType: type } });
  const t = now();
  try {
    await db.batch([
      stmt(db, `INSERT INTO proof_uploads (id, business_id, created_by, created_at, how, file_key, media_type, size_bytes, shift_day, ticked_paise)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, bid, userId, t, how, key, type, bytes.length, today, ticked),
      ...items.map((i) => stmt(db, `INSERT INTO proof_links (upload_id, business_id, target_kind, target_key, amount_paise) VALUES (?, ?, ?, ?, ?)`,
        id, bid, i!.kind, i!.key, i!.amountPaise)),
      stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.add', 'proof_uploads', ?, NULL, ?, ?)`,
        bid, userId, id, JSON.stringify({ how, tickedPaise: ticked, items: wanted }), t),
    ]);
  } catch (err) {
    await c.env.UPLOADS.delete(key);
    throw err;
  }
  // Two people ticking the same bill at the same moment: the later one gives way.
  const clash = await one<{ x: number }>(db, `SELECT 1 AS x FROM proof_links k JOIN proof_links o ON o.business_id = k.business_id AND o.target_kind = k.target_kind
      AND o.target_key = k.target_key AND o.upload_id != k.upload_id
    JOIN proof_uploads ou ON ou.id = o.upload_id AND ou.status != 'removed' AND ou.created_at <= ?
    WHERE k.upload_id = ? LIMIT 1`, t, id);
  if (clash) {
    await stmt(db, 'DELETE FROM proof_uploads WHERE id = ?', id).run();
    await c.env.UPLOADS.delete(key);
    fail(409, 'Someone else just added proof for one of these. Refresh and tick again.');
  }
  // Read it now, after answering, rather than waiting up to a minute for the minute job.
  try { c.executionCtx.waitUntil(runProofQueue(c.env).catch((e) => console.error('proof queue', e))); } catch { /* tests: no execution context */ }
  return c.json({ id, tickedPaise: ticked }, 201);
});

async function uploadFor(c: Context<AppEnv>, db: DB) {
  const id = c.req.param('uploadId');
  if (!isUuid(id)) fail(404, 'Screenshot not found.');
  const u = await one<{ id: string; created_by: string; file_key: string; status: string; diff_paise: number | null }>(db,
    'SELECT id, created_by, file_key, status, diff_paise FROM proof_uploads WHERE id = ? AND business_id = ?', id, c.get('businessId'));
  if (!u) fail(404, 'Screenshot not found.');
  // A booking person sees only their own; everyone else with proof.add sees all of the business's.
  const me = await viewer(c);
  if (me.posName && u.created_by !== c.get('user').id) fail(404, 'Screenshot not found.');
  return u;
}

proofRoutes.get('/businesses/:businessId/proof/uploads/:uploadId/file', requireRole('proof.add'), async (c) => {
  const u = await uploadFor(c, c.env.DB);
  return serveStored(c, u.file_key);
});

proofRoutes.post('/businesses/:businessId/proof/uploads/:uploadId/reason', requireRole('proof.add'), async (c) => {
  const db = c.env.DB;
  const u = await uploadFor(c, db);
  const data = await body(c);
  const reason = data.reason as Reason;
  if (typeof reason !== 'string' || !(reason in REASONS)) fail(400, 'Choose why.');
  const note = text(data, 'note', 'Note', { optional: true, max: 300 });
  if (u.status !== 'needs') fail(409, 'This screenshot does not need a reason now. Refresh.');
  const status = reason === 'wrong' ? 'removed' : 'explained';
  const t = now();
  await db.batch([
    stmt(db, `UPDATE proof_uploads SET status = ?, reason = ?, reason_by = ?, reason_at = ?, close_note = coalesce(?, close_note) WHERE id = ? AND status = 'needs'`,
      status, reason, c.get('user').id, t, note, u.id),
    stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.reason', 'proof_uploads', ?, ?, ?, ?)`,
      c.get('businessId'), c.get('user').id, u.id, JSON.stringify({ status: u.status }), JSON.stringify({ status, reason, note }), t),
  ]);
  return c.json({ ok: true, status });
});

proofRoutes.post('/businesses/:businessId/proof/uploads/:uploadId/close', requireRole('proof.review'), async (c) => {
  const db = c.env.DB;
  const u = await uploadFor(c, db);
  const data = await body(c);
  const note = text(data, 'note', 'Note', { optional: true, max: 300 });
  if (!['needs', 'explained'].includes(u.status)) fail(409, 'Only a screenshot that needs a look can be closed. Refresh.');
  const t = now();
  await db.batch([
    stmt(db, `UPDATE proof_uploads SET status = 'closed', closed_by = ?, closed_at = ?, close_note = coalesce(?, close_note) WHERE id = ? AND status IN ('needs', 'explained')`,
      c.get('user').id, t, note, u.id),
    stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'proof.close', 'proof_uploads', ?, ?, ?, ?)`,
      c.get('businessId'), c.get('user').id, u.id, JSON.stringify({ status: u.status }), JSON.stringify({ status: 'closed', note }), t),
  ]);
  return c.json({ ok: true });
});
