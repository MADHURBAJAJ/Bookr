// Stock used by what is sold (25 Nov 2026: at the KOT, not at payment). Each dish's recipe comes out of its "Take stock
// from" store (3 Dec 2026), else the store that matches its station (bar or kitchen) when it is sent to the kitchen or bar, or when a no-KOT item is added. A KOT
// cancelled (an item or the whole order) always puts it back (owner's choice): food made and then cancelled shows as
// missing at the shift's stock count, with the cancel and its reason on the Daily check. Payment moves no stock.
// Orders opened before the change keep the old rule (stock at payment), so nothing is counted twice or missed.
import { all, newId, stmt, type DB } from '../../src/db';

/** Orders opened from this time take stock at the KOT; older ones at payment. Tests set it to 0. */
export const stockRule = { kotFrom: Date.parse('2026-11-25T02:30:00Z') };   // 25 Nov, 8 am India time: the shift start
export const stockAtKot = (openedAt: number) => openedAt >= stockRule.kotFrom;

export const storesOf = (db: DB, bid: string) => all<{ id: string; kind: string }>(db, 'SELECT id, kind FROM stock_stores WHERE business_id = ? ORDER BY created_at', bid);
export const storeFor = (stores: { id: string; kind: string }[], station: string) => stores.find((s) => s.kind === station) ?? stores.find((s) => s.kind === 'main');

/**
 * Take stock from (3 Dec 2026): menu items whose recipe comes out of a chosen store, apart from their KOT station — the
 * item's own choice, else its category's. Items not in the map use the store of their station (storeFor).
 */
export async function chosenStores(db: DB, bid: string, stores: { id: string; kind: string }[]) {
  const rows = await all<{ id: string; sid: string }>(db, `SELECT m.id, coalesce(m.stock_store_id, c.stock_store_id) AS sid FROM menu_items m
    LEFT JOIN menu_categories c ON c.business_id = m.business_id AND lower(c.name) = lower(m.category)
    WHERE m.business_id = ? AND coalesce(m.stock_store_id, c.stock_store_id) IS NOT NULL`, bid);
  const out = new Map<string, { id: string; kind: string }>();
  for (const r of rows) { const st = stores.find((x) => x.id === r.sid); if (st) out.set(r.id, st); }
  return out;
}
/** The store a menu item's recipe comes out of. */
export const storeOfItem = (chosen: Map<string, { id: string; kind: string }>, stores: { id: string; kind: string }[], itemId: string | null, station: string) =>
  (itemId ? chosen.get(itemId) : undefined) ?? storeFor(stores, station);

/**
 * Stock moves for dishes: `qty` is how many of the dish, positive when used, negative when it goes back. kind 'waste'
 * (made, then cancelled) needs a reason. Returned as statements for the caller's batch.
 */
export async function dishMoves(db: DB, bid: string, uses: { itemId: string; station: string; qty: number }[], kind: 'sale' | 'waste', ref: string,
  reason: string | null, staffId: string, shiftDay: string, t: number): Promise<D1PreparedStatement[]> {
  const live = uses.filter((u) => u.qty !== 0);
  if (!live.length) return [];
  const recipes = await all<{ menu_item_id: string; stock_item_id: string; qty: number }>(db,
    `SELECT menu_item_id, stock_item_id, qty FROM recipes WHERE menu_item_id IN (SELECT value FROM json_each(?))`, JSON.stringify([...new Set(live.map((u) => u.itemId))]));
  if (!recipes.length) return [];
  const stores = await storesOf(db, bid);
  const chosen = await chosenStores(db, bid, stores);
  const sum = new Map<string, { item: string; store: string; qty: number }>();
  for (const u of live) {
    const store = storeOfItem(chosen, stores, u.itemId, u.station);
    if (!store) continue;
    for (const r of recipes.filter((x) => x.menu_item_id === u.itemId)) {
      const key = `${r.stock_item_id}|${store.id}`;
      const cur = sum.get(key) ?? { item: r.stock_item_id, store: store.id, qty: 0 };
      cur.qty -= u.qty * r.qty;
      sum.set(key, cur);
    }
  }
  return [...sum.values()].filter((m) => m.qty !== 0).map((m) => stmt(db,
    'INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, ref, reason, by_staff, shift_day, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(), bid, m.item, m.store, kind, m.qty, ref.slice(0, 80), reason, staffId, shiftDay, t));
}

/** A dish cancelled after it was sent: its stock goes back. */
export async function cancelMoves(db: DB, bid: string, uses: { itemId: string; station: string; qty: number }[], ref: string, staffId: string, shiftDay: string, t: number) {
  return dishMoves(db, bid, uses.map((u) => ({ ...u, qty: -u.qty })), 'sale', ref, null, staffId, shiftDay, t);
}

/** The old rule, for orders opened before stock moved to the KOT: each settled bill's lines use their recipes at payment. */
export async function saleMoves(db: DB, bid: string, billIds: string[], staffId: string, shiftDay: string, t: number): Promise<D1PreparedStatement[]> {
  if (!billIds.length) return [];
  const rows = await all<{ bill_no: string; stock_item_id: string; use_qty: number; station: string; item_id: string }>(db, `
    SELECT b.bill_no, r.stock_item_id, sum(l.qty * r.qty) AS use_qty, m.station, l.item_id
    FROM bill_lines l JOIN bills b ON b.id = l.bill_id JOIN orders o ON o.id = b.order_id JOIN menu_items m ON m.id = l.item_id JOIN recipes r ON r.menu_item_id = l.item_id
    WHERE l.bill_id IN (${billIds.map(() => '?').join(',')}) AND o.opened_at < ? GROUP BY b.id, r.stock_item_id, m.station, l.item_id`, ...billIds, stockRule.kotFrom);
  if (!rows.length) return [];
  const stores = await storesOf(db, bid);
  const chosen = await chosenStores(db, bid, stores);
  const out: D1PreparedStatement[] = [];
  for (const r of rows) {
    const store = storeOfItem(chosen, stores, r.item_id, r.station);
    if (!store || r.use_qty <= 0) continue;
    out.push(stmt(db, "INSERT INTO stock_moves (id, business_id, item_id, store_id, kind, qty, ref, by_staff, shift_day, at) VALUES (?, ?, ?, ?, 'sale', ?, ?, ?, ?, ?)",
      newId(), bid, r.stock_item_id, store.id, -r.use_qty, r.bill_no, staffId, shiftDay, t));
  }
  return out;
}
