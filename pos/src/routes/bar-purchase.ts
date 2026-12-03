// Bar purchase on the phone (owner, 3 Dec 2026): someone ticked for Bar count photographs a supplier's bill in the
// Staff app, the POS reads it (as the PC's Stock › Receive does), they check the lines and receive it straight into the
// Bar store. Payment is kept separate. The PC keeps receiving too. Every request checks, on the server, that the person
// on the phone is active and ticked for Bar count; they reach only the Bar store, its bills and the stock item list.
import { Hono } from 'hono';
import { all, now, one } from '../../../src/db';
import { body, fail } from '../../../src/http';
import { clock, loadBusiness } from '../util';
import type { AppEnv } from '../types';
import { approvalLists, approveBill, billDetail } from '../purchase-approval';
import { sendSoon } from '../sync';
import { currentServer } from './serve';
import { readBillPhoto, receivePurchase } from './stock';

export const barPurchaseRoutes = new Hono<AppEnv>();
const DAY = 86_400_000;

async function barStore(db: D1Database, bid: string) {
  const s = await one<{ id: string; name: string }>(db, "SELECT id, name FROM stock_stores WHERE business_id = ? AND (kind = 'bar' OR lower(name) = 'bar') ORDER BY kind = 'bar' DESC, created_at LIMIT 1", bid);
  if (!s) fail(409, 'There is no Bar store yet. The owner adds it in Stock.');
  return s!;
}

// The Purchase tab: the stock items (to match lines), and this week's bar bills: read but not received, and received.
barPurchaseRoutes.get('/serve/purchase', async (c) => {
  const sv = await currentServer(c, 'bar_count');
  const db = c.env.DB;
  const s = await barStore(db, sv.businessId);
  const t = Date.now();
  const [items, drafts, received] = await Promise.all([
    all<{ id: string; name: string; unit: string; packName: string; packSize: number; costPerPackPaise: number | null }>(db,
      `SELECT id, name, coalesce(unit_name, unit) AS unit, pack_name AS packName, pack_size AS packSize, cost_per_pack_paise AS costPerPackPaise FROM stock_items
       WHERE business_id = ? AND active = 1 ORDER BY name`, sv.businessId),
    all<{ id: string; at: number; vendor: string | null; invoiceNo: string | null; read: string | null; error: string | null; by: string | null }>(db,
      `SELECT pb.id, pb.created_at AS at, pb.vendor, pb.invoice_no AS invoiceNo, pb.read_json AS read, pb.read_error AS error, coalesce(sv.name, st.name) AS by
       FROM purchase_bills pb LEFT JOIN servers sv ON sv.id = pb.by_server LEFT JOIN staff st ON st.id = pb.by_staff
       WHERE pb.business_id = ? AND pb.status = 'draft' AND pb.by_server = ? AND pb.created_at > ? ORDER BY pb.created_at DESC LIMIT 20`, sv.businessId, sv.id, t - 7 * DAY),
    all<{ billId: string | null; at: number; vendor: string | null; invoiceNo: string | null; lines: number; amountPaise: number; by: string | null }>(db,
      `SELECT m.bill_id AS billId, max(m.at) AS at, m.vendor, m.ref AS invoiceNo, count(*) AS lines,
         sum(CASE WHEN m.cost_per_pack_paise IS NULL THEN 0 ELSE round(m.qty * 1.0 / i.pack_size * m.cost_per_pack_paise) END) AS amountPaise, coalesce(sv.name, st.name) AS by
       FROM stock_moves m JOIN stock_items i ON i.id = m.item_id LEFT JOIN servers sv ON sv.id = m.by_server LEFT JOIN staff st ON st.id = m.by_staff
       WHERE m.business_id = ? AND m.store_id = ? AND m.kind = 'purchase' AND m.at > ? AND coalesce(m.vendor, '') <> 'Opening stock'
       GROUP BY coalesce(m.bill_id, m.vendor || '|' || coalesce(m.ref, '') || '|' || m.at) ORDER BY max(m.at) DESC LIMIT 20`, sv.businessId, s.id, t - 7 * DAY),
  ]);
  return c.json({ store: s.name, items, drafts: drafts.map((d) => ({ ...d, read: d.read ? JSON.parse(d.read) : null })), received });
});

// A photo of the bill (JPEG or PNG as the body): kept and read into a draft, the same as on the PC.
barPurchaseRoutes.post('/serve/purchase/bills', async (c) => {
  const sv = await currentServer(c, 'bar_count');
  await barStore(c.env.DB, sv.businessId);
  const type = (c.req.header('Content-Type') ?? '').split(';')[0].trim();
  return c.json(await readBillPhoto(c.env, sv.businessId, type, new Uint8Array(await c.req.arrayBuffer()), { staffId: null, serverId: sv.id }), 201);
});

// The photo, to check against what was read: only a bill this person sent, or one received into the Bar store.
barPurchaseRoutes.get('/serve/purchase/bills/:id/photo', async (c) => {
  const sv = await currentServer(c, 'bar_count');
  const pb = await one<{ photo_key: string | null }>(c.env.DB, `SELECT photo_key FROM purchase_bills pb WHERE pb.id = ? AND pb.business_id = ? AND (pb.by_server = ?
    OR EXISTS (SELECT 1 FROM stock_moves m JOIN stock_stores s ON s.id = m.store_id WHERE m.bill_id = pb.id AND (s.kind = 'bar' OR lower(s.name) = 'bar')))`, c.req.param('id'), sv.businessId, sv.id);
  if (!pb?.photo_key || !c.env.BILLS) fail(404, 'Photo not found.');
  const obj = await c.env.BILLS!.get(pb!.photo_key!);
  if (!obj) fail(404, 'Photo not found.');
  return new Response(obj!.body, { headers: { 'Content-Type': obj!.httpMetadata?.contentType ?? 'image/jpeg', 'Cache-Control': 'private, max-age=3600' } });
});

// Receive the checked lines straight into the Bar store (owner: straight in, payment separate).
barPurchaseRoutes.post('/serve/purchase/receive', async (c) => {
  const sv = await currentServer(c, 'bar_count');
  const db = c.env.DB;
  const s = await barStore(db, sv.businessId);
  const data = await body(c);
  if (data.opening === true) fail(400, 'Opening stock is set on the PC.');
  if (data.billId) {
    const mine = await one(db, 'SELECT 1 FROM purchase_bills WHERE id = ? AND business_id = ? AND by_server = ?', data.billId, sv.businessId, sv.id);
    if (!mine) fail(404, 'That bill was not found.');
  }
  const b = await loadBusiness(db, sv.businessId);
  const r = await receivePurchase(db, sv.businessId, s.id, data, { ...clock(b), hour: b.shift_start_hour }, { staffId: null, serverId: sv.id });
  return c.json({ ok: true, ...r }, 201);
});

// Approve purchases on the phone (owner, 3 Dec 2026): the Staff app's Admin mode. Only people ticked Admin; the server
// checks it on every request. Approving sends the bill to Bookr. Un-approving is on the PC.
barPurchaseRoutes.get('/serve/approve-purchases', async (c) => {
  const sv = await currentServer(c, 'admin');
  return c.json(await approvalLists(c.env.DB, sv.businessId, now()));
});
barPurchaseRoutes.get('/serve/approve-purchases/:id', async (c) => {
  const sv = await currentServer(c, 'admin');
  const d = await billDetail(c.env.DB, sv.businessId, c.req.param('id'));
  if (d.status !== 'received') fail(404, 'That bill was not found.');
  return c.json(d);
});
barPurchaseRoutes.get('/serve/approve-purchases/:id/photo', async (c) => {
  const sv = await currentServer(c, 'admin');
  const pb = await one<{ photo_key: string | null }>(c.env.DB, 'SELECT photo_key FROM purchase_bills WHERE id = ? AND business_id = ?', c.req.param('id'), sv.businessId);
  if (!pb?.photo_key || !c.env.BILLS) fail(404, 'Photo not found.');
  const obj = await c.env.BILLS!.get(pb!.photo_key!);
  if (!obj) fail(404, 'Photo not found.');
  return new Response(obj!.body, { headers: { 'Content-Type': obj!.httpMetadata?.contentType ?? 'image/jpeg', 'Cache-Control': 'private, max-age=3600' } });
});
barPurchaseRoutes.post('/serve/approve-purchases/:id/approve', async (c) => {
  const sv = await currentServer(c, 'admin');
  const r = await approveBill(c.env.DB, sv.businessId, c.req.param('id'), { staffId: null, serverId: sv.id }, now());
  sendSoon(c, sv.businessId);
  return c.json(r);
});
