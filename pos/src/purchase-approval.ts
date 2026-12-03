// Approve a purchase bill (owner, 3 Dec 2026). Stock goes in when a bill is received; the bill then waits until an admin on
// the phone (Staff app, Admin mode) or the owner or a manager on the PC approves it. Approving puts one 'purchase_bill'
// message on the Bookr queue; un-approving (PC) sends the same billId as cancelled; approving again sends it again and
// Bookr replaces it. The callers check who may do it, on the server, before calling these.
import { all, newId, one, stmt, type DB } from '../../src/db';
import { fail } from '../../src/http';
import { audit } from './util';

export interface ApprovalBy { staffId: string | null; serverId: string | null }

interface BillRow { id: string; status: string; vendor: string | null; invoice_no: string | null; bill_date: string | null; read_date: string | null;
  approval: string | null; approved_at: number | null; approved_by: string | null; received_at: number | null; photo: number }

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function billRow(db: DB, bid: string, id: string) {
  return one<BillRow>(db, `SELECT pb.id, pb.status, pb.vendor, pb.invoice_no, pb.bill_date, json_extract(pb.read_json, '$.billDate') AS read_date, pb.approval,
      pb.approved_at, coalesce(st.name, sv.name) AS approved_by, pb.received_at, pb.photo_key IS NOT NULL AS photo
    FROM purchase_bills pb LEFT JOIN staff st ON st.id = pb.approved_by_staff LEFT JOIN servers sv ON sv.id = pb.approved_by_server
    WHERE pb.id = ? AND pb.business_id = ?`, id, bid);
}

/** A received bill as Bookr is sent it, with its store and who received it (for the screens). Lines are the goods
 *  received against it (purchase moves only); an amount is packs × the price a pack, rounded to the paisa. */
export async function billDetail(db: DB, bid: string, id: string) {
  const b = await billRow(db, bid, id);
  if (!b) fail(404, 'That bill was not found.');
  const moves = await all<{ name: string; item_id: string; qty: number; pack_size: number; pack_name: string; cost: number | null; shift_day: string; at: number;
    store: string; by_name: string | null; vendor: string | null }>(db, `SELECT i.name, m.vendor, m.item_id, m.qty, i.pack_size, i.pack_name, m.cost_per_pack_paise AS cost, m.shift_day, m.at, s.name AS store,
      coalesce(st.name, sv.name) AS by_name
    FROM stock_moves m JOIN stock_items i ON i.id = m.item_id JOIN stock_stores s ON s.id = m.store_id LEFT JOIN staff st ON st.id = m.by_staff LEFT JOIN servers sv ON sv.id = m.by_server
    WHERE m.business_id = ? AND m.bill_id = ? AND m.kind = 'purchase' ORDER BY m.rowid`, bid, id);
  const lines = moves.map((m) => ({ description: m.name, stockItemId: m.item_id, packs: Math.round((m.qty / m.pack_size) * 100) / 100, packName: m.pack_name,
    costPerPackPaise: m.cost, amountPaise: m.cost === null ? 0 : Math.round((m.qty * m.cost) / m.pack_size) }));
  const receivedDay = moves.length ? moves.map((m) => m.shift_day).sort()[0] : null;
  const billDate = [b!.bill_date, b!.read_date, receivedDay].find((d) => typeof d === 'string' && DATE.test(d)) ?? null;
  return { id: b!.id, status: b!.status, vendor: b!.vendor ?? moves[0]?.vendor ?? '', invoiceNo: b!.invoice_no, billDate, approval: b!.approval,
    approvedBy: b!.approved_by, approvedAt: b!.approved_at, receivedAt: b!.received_at ?? (moves[0]?.at ?? null), receivedBy: moves[0]?.by_name ?? null,
    store: moves[0]?.store ?? null, photo: !!b!.photo, lines, totalPaise: lines.reduce((t, l) => t + l.amountPaise, 0) };
}

const nameOf = async (db: DB, by: ApprovalBy) => (await one<{ name: string }>(db, by.staffId ? 'SELECT name FROM staff WHERE id = ?' : 'SELECT name FROM servers WHERE id = ?',
  by.staffId ?? by.serverId))?.name ?? '';

/** Approve: only a received bill with goods on it, not already approved. Queues the 'purchase_bill' message. */
export async function approveBill(db: DB, bid: string, id: string, by: ApprovalBy, t: number) {
  const d = await billDetail(db, bid, id);
  if (d.status !== 'received' || !d.lines.length) fail(409, 'Only a bill whose goods were received can be approved.');
  if (d.approval === 'approved') fail(409, `This bill was already approved by ${d.approvedBy ?? 'someone'}.`);
  const approvedBy = await nameOf(db, by);
  const body = { billId: d.id, status: 'approved', vendor: d.vendor, invoiceNo: d.invoiceNo ?? '', billDate: d.billDate, totalPaise: d.totalPaise,
    lines: d.lines.map(({ description, stockItemId, packs, amountPaise }) => ({ description, stockItemId, packs, amountPaise })), approvedBy, approvedAt: t };
  const res = await db.batch([
    stmt(db, `UPDATE purchase_bills SET approval = 'approved', approved_by_staff = ?, approved_by_server = ?, approved_at = ?, cancelled_by_staff = NULL, cancelled_at = NULL
      WHERE id = ? AND business_id = ? AND status = 'received' AND (approval IS NULL OR approval = 'cancelled')`, by.staffId, by.serverId, t, id, bid),
    // Queued only when this approval is the one that took (two people tapping at once send it once).
    stmt(db, `INSERT INTO outbox (id, business_id, kind, body, created_at) SELECT ?, ?, 'purchase_bill', ?, ? WHERE changes() = 1`, newId(), bid, JSON.stringify(body), t),
    audit(db, bid, by.staffId, 'purchase.approve', 'purchase_bills', id, { approval: d.approval }, { approval: 'approved', byServer: by.serverId, totalPaise: d.totalPaise }),
  ]);
  if (!res[0].meta.changes) fail(409, 'This bill was approved by someone else just now.');
  return { ...d, approval: 'approved', approvedBy, approvedAt: t };
}

/** Un-approve (PC): Bookr is sent the same billId as cancelled. Approving again later sends it again. */
export async function unapproveBill(db: DB, bid: string, id: string, staffId: string, t: number) {
  const d = await billDetail(db, bid, id);
  if (d.approval !== 'approved') fail(409, 'This bill is not approved.');
  const body = { billId: d.id, status: 'cancelled', vendor: d.vendor, invoiceNo: d.invoiceNo ?? '', billDate: d.billDate, totalPaise: d.totalPaise,
    lines: d.lines.map(({ description, stockItemId, packs, amountPaise }) => ({ description, stockItemId, packs, amountPaise })),
    approvedBy: d.approvedBy ?? '', approvedAt: d.approvedAt, cancelledBy: await nameOf(db, { staffId, serverId: null }), cancelledAt: t };
  const res = await db.batch([
    stmt(db, `UPDATE purchase_bills SET approval = 'cancelled', cancelled_by_staff = ?, cancelled_at = ? WHERE id = ? AND business_id = ? AND approval = 'approved'`, staffId, t, id, bid),
    stmt(db, `INSERT INTO outbox (id, business_id, kind, body, created_at) SELECT ?, ?, 'purchase_bill', ?, ? WHERE changes() = 1`, newId(), bid, JSON.stringify(body), t),
    audit(db, bid, staffId, 'purchase.unapprove', 'purchase_bills', id, { approval: 'approved', approvedBy: d.approvedBy }, { approval: 'cancelled' }),
  ]);
  if (!res[0].meta.changes) fail(409, 'This bill was changed by someone else just now.');
  return { ...d, approval: 'cancelled' };
}

/** Received bills waiting for approval (never approved, or un-approved), and those approved in the last 7 days. */
export async function approvalLists(db: DB, bid: string, t: number) {
  const q = (where: string, ...p: unknown[]) => all<{ id: string; vendor: string | null; invoiceNo: string | null; billDate: string | null; readDate: string | null;
    day: string | null; store: string | null; lines: number; totalPaise: number; receivedBy: string | null; receivedAt: number | null; approvedBy: string | null; approvedAt: number | null; approval: string | null }>(db,
    `SELECT pb.id, pb.vendor, pb.invoice_no AS invoiceNo, pb.bill_date AS billDate, json_extract(pb.read_json, '$.billDate') AS readDate, min(m.shift_day) AS day, min(s.name) AS store,
       count(m.id) AS lines, sum(CASE WHEN m.cost_per_pack_paise IS NULL THEN 0 ELSE round(m.qty * 1.0 * m.cost_per_pack_paise / i.pack_size) END) AS totalPaise,
       min(coalesce(rs.name, rv.name)) AS receivedBy, coalesce(pb.received_at, min(m.at)) AS receivedAt, coalesce(ast.name, asv.name) AS approvedBy, pb.approved_at AS approvedAt, pb.approval
     FROM purchase_bills pb JOIN stock_moves m ON m.bill_id = pb.id AND m.kind = 'purchase' JOIN stock_items i ON i.id = m.item_id JOIN stock_stores s ON s.id = m.store_id
       LEFT JOIN staff rs ON rs.id = m.by_staff LEFT JOIN servers rv ON rv.id = m.by_server LEFT JOIN staff ast ON ast.id = pb.approved_by_staff LEFT JOIN servers asv ON asv.id = pb.approved_by_server
     WHERE pb.business_id = ? AND pb.status = 'received' AND ${where} GROUP BY pb.id ORDER BY coalesce(pb.received_at, min(m.at)) DESC LIMIT 60`, bid, ...p);
  const tidy = (r: Awaited<ReturnType<typeof q>>[number]) => {
    const { readDate, day, ...x } = r;
    return { ...x, billDate: [r.billDate, readDate, day].find((d) => typeof d === 'string' && DATE.test(d)) ?? null };
  };
  const [waiting, approved] = await Promise.all([q("(pb.approval IS NULL OR pb.approval = 'cancelled')"), q("pb.approval = 'approved' AND pb.approved_at > ?", t - 7 * 86_400_000)]);
  return { waiting: waiting.map(tidy), approved: approved.map(tidy) };
}
