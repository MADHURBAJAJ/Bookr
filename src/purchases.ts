/**
 * Purchases (owner, 3 Dec 2026): a supplier bill received in the POS and approved there by the admin is booked by itself
 * as a Purchase voucher: Dr bar purchases, Cr the supplier. Each supplier is a ledger under Sundry creditors, found by the
 * name on the bill (the year the POS adds, "26-27", left off) and kept when the ledger is renamed. Whoever pays the
 * supplier later (bank, cash, a director) is booked against the same ledger, so the cost is booked once.
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { LEDGER_START, writeVoucher } from './ledger';
import { oldHeadLedgers } from './bankBook';

/** "AMANCIO WINES 26-27" → "amancio wines". */
export const supplierKey = (vendor: string) => vendor.toLowerCase().replace(/\s+(fy\s*)?(20)?\d{2}\s*[-/]\s*(20)?\d{2}\s*$/, '').replace(/[^a-z0-9&]+/g, ' ').trim();
const title = (k: string) => k.replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** The supplier's ledger: by the name seen before, else a ledger of that name under Sundry creditors, else a new one. */
export async function supplierLedger(db: DB, bid: string, vendor: string): Promise<string> {
  const key = supplierKey(vendor) || vendor.trim().toLowerCase();
  const seen = await one<{ ledger_id: string }>(db, 'SELECT n.ledger_id FROM supplier_names n JOIN ledgers l ON l.id = n.ledger_id WHERE n.business_id = ? AND n.name_key = ?', bid, key);
  if (seen) return seen.ledger_id;
  let id = (await one<{ id: string }>(db, "SELECT id FROM ledgers WHERE business_id = ? AND grp = 'sundry_creditors' AND lower(name) = ?", bid, key))?.id;
  if (!id) {
    const taken = await one(db, 'SELECT 1 FROM ledgers WHERE business_id = ? AND lower(name) = ?', bid, key);
    id = newId();
    await stmt(db, "INSERT INTO ledgers (id, business_id, name, grp, created_at) VALUES (?, ?, ?, 'sundry_creditors', ?)", id, bid, taken ? `${title(key)} (supplier)` : title(key), now()).run();
  }
  await stmt(db, 'INSERT OR IGNORE INTO supplier_names (business_id, name_key, ledger_id) VALUES (?, ?, ?)', bid, key, id).run();
  return id;
}

/** Where bar stock is booked: the ledger of the old alcohol purchase head, else "Bar purchases" under Direct expenses. */
export async function barPurchases(db: DB, bid: string): Promise<string> {
  await oldHeadLedgers(db, bid);
  const old = await one<{ id: string }>(db, `SELECT l.id FROM ledgers l JOIN heads h ON h.id = l.head_id WHERE l.business_id = ? AND
    (lower(h.name) LIKE '%alch%' OR lower(h.name) LIKE '%alcoh%' OR lower(h.name) LIKE '%liquor%') ORDER BY l.created_at LIMIT 1`, bid);
  if (old) return old.id;
  await stmt(db, "INSERT OR IGNORE INTO ledgers (id, business_id, name, grp, system_key, created_at) VALUES (?, ?, 'Bar purchases', 'direct_expenses', 'purchases_bar', ?)", newId(), bid, now()).run();
  return (await one<{ id: string }>(db, "SELECT id FROM ledgers WHERE business_id = ? AND system_key = 'purchases_bar'", bid))!.id;
}

/** Books (or takes out) one POS supplier bill. */
export async function postPurchase(db: DB, bid: string, billId: string) {
  const p = await one<{ status: string; vendor: string; invoice_no: string | null; bill_day: string; total_paise: number }>(db,
    'SELECT status, vendor, invoice_no, bill_day, total_paise FROM pos_purchases WHERE business_id = ? AND bill_id = ?', bid, billId);
  if (!p || p.status !== 'approved' || p.bill_day < LEDGER_START) {
    await stmt(db, "DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_purchase' AND source_id = ?", bid, billId).run();
    return null;
  }
  const [buy, supplier] = [await barPurchases(db, bid), await supplierLedger(db, bid, p.vendor)];
  return writeVoucher(db, bid, { day: p.bill_day, type: 'purchase', ref: p.invoice_no, narration: p.vendor, sourceKind: 'pos_purchase', sourceId: billId },
    [{ ledger: buy, dr: p.total_paise, cr: 0, party: p.vendor }, { ledger: supplier, dr: 0, cr: p.total_paise, party: p.vendor }]);
}
