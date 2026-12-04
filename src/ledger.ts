/**
 * Full accounts (owner, 3 Dec 2026): double-entry books like Tally, with Bookr's own screens. They start on 1 Dec 2026
 * (LEDGER_START) with an opening as at 30 Nov. Owner and Accountant use them ("New" in the menu); the old single-entry
 * books stay as they are until the old screens are removed.
 *
 * - Ledgers sit in Tally-style groups. System ledgers (system_key) are the ones Bookr posts to by itself: Cash (counter),
 *   UPI to clear, Card to clear, the debtors, Advances from guests, Output CGST and SGST, Service charge (hotel income),
 *   Round off, Discount allowed (shown against sales), Complimentary, Suspense, Opening difference. Each cash or bank
 *   account of the business has its own ledger.
 * - Each POS bill is a Sales voucher: Dr how it was paid (cash, UPI to clear, card to clear, guest credit account, room
 *   account, complimentary, guest advance), Dr discounts; Cr sales by the menu section of each item (mapped to a sales
 *   ledger; a section not mapped, "Other" or a bill with no section goes to Sales: unmapped), Cr service charge, CGST,
 *   SGST, and round off. Anything that does not add up goes to Suspense with a note, so a voucher always balances.
 * - Each POS receipt (money in on a guest or room account) and each Djubo advance is a Receipt voucher.
 * - A voided bill or a cancelled receipt loses its voucher.
 * Posting is idempotent: one voucher per source (vouchers_source_key); posting again replaces it.
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { addDays, istToMs } from './time';

export const LEDGER_START = '2026-12-01';

export type Group = 'capital' | 'loans' | 'current_liabilities' | 'duties_taxes' | 'sundry_creditors' | 'suspense' | 'fixed_assets' | 'current_assets'
  | 'cash' | 'bank' | 'sundry_debtors' | 'deposits' | 'sales' | 'direct_income' | 'indirect_income' | 'direct_expenses' | 'indirect_expenses';
export const GROUPS: Record<Group, { label: string; side: 'asset' | 'liability' | 'income' | 'expense' }> = {
  capital: { label: 'Capital', side: 'liability' },
  loans: { label: 'Loans', side: 'liability' },
  current_liabilities: { label: 'Current liabilities', side: 'liability' },
  duties_taxes: { label: 'Duties and taxes', side: 'liability' },
  sundry_creditors: { label: 'Sundry creditors', side: 'liability' },
  suspense: { label: 'Suspense', side: 'liability' },
  fixed_assets: { label: 'Fixed assets', side: 'asset' },
  current_assets: { label: 'Current assets', side: 'asset' },
  cash: { label: 'Cash', side: 'asset' },
  bank: { label: 'Bank accounts', side: 'asset' },
  sundry_debtors: { label: 'Sundry debtors', side: 'asset' },
  deposits: { label: 'Deposits', side: 'asset' },
  sales: { label: 'Sales', side: 'income' },
  direct_income: { label: 'Direct income', side: 'income' },
  indirect_income: { label: 'Indirect income', side: 'income' },
  direct_expenses: { label: 'Direct expenses', side: 'expense' },
  indirect_expenses: { label: 'Indirect expenses', side: 'expense' },
};

/** The ledgers Bookr posts to by itself, made once per business. */
const SYSTEM: [key: string, name: string, grp: Group][] = [
  ['cash_counter', 'Cash (counter)', 'cash'],
  ['upi_clear', 'UPI to clear', 'current_assets'],
  ['card_clear', 'Card to clear', 'current_assets'],
  ['debtors_credit', 'Guest credit accounts', 'sundry_debtors'],
  ['debtors_room', 'Room accounts', 'sundry_debtors'],
  ['advances', 'Advances from guests', 'current_liabilities'],
  ['cgst_out', 'Output CGST', 'duties_taxes'],
  ['sgst_out', 'Output SGST', 'duties_taxes'],
  ['service_charge', 'Service charge', 'sales'],
  ['round_off', 'Round off', 'indirect_expenses'],
  ['discount_allowed', 'Discount allowed', 'sales'],
  ['complimentary', 'Complimentary', 'indirect_expenses'],
  ['sales_unmapped', 'Sales: unmapped', 'sales'],
  ['sales_food', 'Sales: Food', 'sales'],
  ['sales_beverages', 'Sales: Beverages', 'sales'],
  ['sales_bar', 'Sales: Bar', 'sales'],
  ['sales_rooms', 'Sales: Rooms', 'sales'],
  ['suspense', 'Suspense', 'suspense'],
  ['opening_diff', 'Opening difference', 'capital'],
  // Room sales (4 Dec 2026): a debtor per OTA, and what an OTA payout takes off (GST on commission is not claimed: a cost).
  ['ota_makemytrip', 'Make My Trip', 'sundry_debtors'],
  ['ota_goibibo', 'Goibibo', 'sundry_debtors'],
  ['ota_cleartrip', 'Cleartrip', 'sundry_debtors'],
  ['ota_commission', 'OTA commission', 'indirect_expenses'],
  ['ota_commission_gst', 'GST on OTA commission', 'indirect_expenses'],
  ['tcs_receivable', 'TCS receivable', 'current_assets'],
  ['tds_receivable', 'TDS receivable', 'current_assets'],
];

/** A first guess for a menu section's sales ledger (the owner can move any): bar, beverages, rooms, else food. */
export function guessSection(section: string): string {
  const s = section.toLowerCase();
  if (s === 'other') return 'sales_unmapped';
  if (/\bbar\b|beer|wine|liquor|peg|bottle|spirit|whisk|vodka|rum\b|cocktail/.test(s)) return 'sales_bar';
  if (/room|hotel|stay|laundry/.test(s)) return 'sales_rooms';
  if (/beverage|drink|juice|shake|coffee|tea|mocktail|soda/.test(s)) return 'sales_beverages';
  return 'sales_food';
}

/**
 * Ledger names (owner, 3 Dec 2026): each word starts with a capital, the rest small ("ALCHOHAL PURCHASE" → "Alchohal
 * Purchase"). Short joining words stay small after the first word, and known short forms stay in capitals (UPI, CGST, HUF).
 */
const CAPS = new Set(['upi', 'cgst', 'sgst', 'igst', 'gst', 'tds', 'tcs', 'ota', 'huf', 'icici', 'hdfc', 'sbi', 'pnb', 'idfc', 'au', 'neft', 'imps', 'rtgs', 'pos', 'ac', 'ca', 'llp', 'pvt', 'xoxo', 'nc', 'ro', 'tv']);
const SMALL = new Set(['to', 'of', 'and', 'for', 'the', 'in', 'on', 'by', 'from', 'with', 'at', 'a', 'an', 'or']);
export function tidyName(name: string): string {
  let first = true;
  return name.trim().replace(/\s+/g, ' ').replace(/[A-Za-z][A-Za-z']*/g, (w) => {
    const l = w.toLowerCase();
    const out = CAPS.has(l) ? l.toUpperCase() : !first && SMALL.has(l) ? l : l[0].toUpperCase() + l.slice(1);
    first = false;
    return out;
  });
}

export interface Books { sys: Record<string, string>; byAccount: Map<string, string>; sections: Map<string, string | null> }

/** Makes the system ledgers and a ledger for each cash and bank account if missing; returns where to post. */
export async function books(db: DB, bid: string, again = false): Promise<Books> {
  const t = now();
  const have = await all<{ id: string; system_key: string | null; account_id: string | null; name: string }>(db,
    'SELECT id, system_key, account_id, name FROM ledgers WHERE business_id = ?', bid);
  const add: D1PreparedStatement[] = [];
  // Names made before the rule, put right once (only the letters' case changes, so no name can clash).
  for (const l of have) { const n = tidyName(l.name); if (n !== l.name) add.push(stmt(db, 'UPDATE ledgers SET name = ? WHERE id = ?', n, l.id)); }
  const names = new Set(have.map((l) => l.name.toLowerCase()));
  for (const [key, name, grp] of SYSTEM) {
    if (have.some((l) => l.system_key === key)) continue;
    // A ledger the owner already made with this name becomes the system one.
    const same = have.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (same) add.push(stmt(db, 'UPDATE ledgers SET system_key = ? WHERE id = ? AND system_key IS NULL', key, same.id));
    else { add.push(stmt(db, 'INSERT OR IGNORE INTO ledgers (id, business_id, name, grp, system_key, created_at) VALUES (?, ?, ?, ?, ?, ?)', newId(), bid, tidyName(name), grp, key, t)); names.add(name.toLowerCase()); }
  }
  const accounts = await all<{ id: string; name: string; kind: string }>(db, "SELECT id, name, kind FROM accounts WHERE business_id = ? AND kind IN ('cash', 'bank')", bid);
  for (const a of accounts) {
    if (have.some((l) => l.account_id === a.id)) continue;
    let name = a.name;
    if (names.has(name.toLowerCase())) name = `${a.name} (${a.kind})`;
    if (names.has(name.toLowerCase())) continue;
    names.add(name.toLowerCase());
    add.push(stmt(db, 'INSERT OR IGNORE INTO ledgers (id, business_id, name, grp, account_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', newId(), bid, tidyName(name), a.kind === 'bank' ? 'bank' : 'cash', a.id, t));
  }
  // Two requests at once may both add them: OR IGNORE keeps the first, and the second reads it back (once).
  if (add.length && !again) {
    await db.batch(add);
    return books(db, bid, true);
  }
  const sys: Record<string, string> = {};
  const byAccount = new Map<string, string>();
  for (const l of have) { if (l.system_key) sys[l.system_key] = l.id; if (l.account_id) byAccount.set(l.account_id, l.id); }
  const sections = new Map((await all<{ section: string; ledger_id: string | null }>(db, 'SELECT section, ledger_id FROM sales_sections WHERE business_id = ?', bid))
    .map((s) => [s.section, s.ledger_id]));
  return { sys, byAccount, sections };
}

type Line = { ledger: string; dr: number; cr: number; party?: string | null; note?: string | null };
const dr = (ledger: string, p: number, extra: Partial<Line> = {}): Line => ({ ledger, dr: p, cr: 0, ...extra });
const cr = (ledger: string, p: number, extra: Partial<Line> = {}): Line => ({ ledger, dr: 0, cr: p, ...extra });

/** Lines that add up: zero lines dropped, the same ledger and party joined, any difference to Suspense. */
function settle(lines: Line[], suspense: string, why: string): Line[] {
  const out: Line[] = [];
  for (const l of lines) {
    if (!l.dr && !l.cr) continue;
    if (l.dr < 0 || l.cr < 0) { out.push(l.dr < 0 ? cr(l.ledger, -l.dr, l) : dr(l.ledger, -l.cr, l)); continue; }
    out.push(l);
  }
  const joined = new Map<string, Line>();
  for (const l of out) {
    const k = `${l.ledger}|${l.party ?? ''}|${l.note ?? ''}`;
    const j = joined.get(k);
    if (!j) { joined.set(k, { ...l }); continue; }
    const net = j.dr - j.cr + l.dr - l.cr;
    j.dr = Math.max(net, 0); j.cr = Math.max(-net, 0);
  }
  const res = [...joined.values()].filter((l) => l.dr || l.cr);
  const diff = res.reduce((s, l) => s + l.dr - l.cr, 0);
  if (diff) res.push(diff > 0 ? cr(suspense, diff, { note: why }) : dr(suspense, -diff, { note: why }));
  return res;
}

/** Writes one voucher for a source, replacing what was there. */
async function write(db: DB, bid: string, v: { day: string; type: string; ref: string | null; narration: string | null; sourceKind: string; sourceId: string; by?: string | null },
  lines: Line[]) {
  const t = now();
  const old = await one<{ id: string; created_at: number }>(db, 'SELECT id, created_at FROM vouchers WHERE business_id = ? AND source_kind = ? AND source_id = ?', bid, v.sourceKind, v.sourceId);
  const id = old?.id ?? newId();
  await db.batch([
    ...(old ? [stmt(db, 'DELETE FROM voucher_lines WHERE voucher_id = ?', id),
      stmt(db, 'UPDATE vouchers SET day = ?, type = ?, ref = ?, narration = ?, updated_at = ? WHERE id = ?', v.day, v.type, v.ref, v.narration, t, id)]
      : [stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, bid, v.day, v.type, v.ref, v.narration, v.sourceKind, v.sourceId, v.by ?? null, t, t)]),
    ...lines.map((l) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise, party, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      newId(), id, bid, l.ledger, l.dr, l.cr, l.party ?? null, l.note ?? null)),
  ]);
  return id;
}

type BillRow = { id: string; bill_no: string; shift_day: string; place: string | null; guest_name: string | null; gross_paise: number; discount_paise: number;
  cgst_paise: number; sgst_paise: number; round_off_paise: number; total_paise: number; settle_discount_paise: number; body: string };
type PayRow = { bill_id: string | null; payment_id: string; kind: string; mode: string; amount_paise: number; debtor_name: string | null; account_id: string | null };

const PAY_LEDGER: Record<string, string> = { cash: 'cash_counter', upi: 'upi_clear', bank: 'upi_clear', card: 'card_clear', credit: 'debtors_credit', room: 'debtors_room',
  comp: 'complimentary', advance: 'advances' };

/** A POS bill's Sales voucher lines. */
export function billLines(b: BillRow, pays: PayRow[], bk: Books): Line[] {
  const s = bk.sys;
  let body: { bill?: { items?: { category?: string | null; amountPaise?: number }[]; serviceChargePaise?: number } } = {};
  try { body = JSON.parse(b.body); } catch { /* kept as unmapped */ }
  const lines: Line[] = [];
  for (const p of pays) {
    const key = PAY_LEDGER[p.mode] ?? 'suspense';
    // Cash into a named cash account goes to that account's ledger.
    const ledger = p.mode === 'cash' && p.account_id && bk.byAccount.get(p.account_id) ? bk.byAccount.get(p.account_id)! : s[key];
    lines.push(dr(ledger, p.amount_paise, p.mode === 'credit' || p.mode === 'room' || p.mode === 'comp' ? { party: p.debtor_name } : {}));
  }
  lines.push(dr(s.discount_allowed, b.discount_paise + b.settle_discount_paise));
  // Sales by menu section; what the items do not cover goes to Sales: unmapped.
  const items = body.bill?.items ?? [];
  let covered = 0;
  for (const it of items) {
    const amt = Number.isSafeInteger(it.amountPaise) ? it.amountPaise! : 0;
    if (!amt) continue;
    const sec = typeof it.category === 'string' && it.category.trim() ? it.category.trim() : null;
    const ledger = sec ? bk.sections.get(sec) ?? s[guessSection(sec)] ?? s.sales_unmapped : s.sales_unmapped;
    lines.push(cr(ledger, amt));
    covered += amt;
  }
  if (b.gross_paise - covered) lines.push(cr(s.sales_unmapped, b.gross_paise - covered));
  lines.push(cr(s.cgst_out, b.cgst_paise), cr(s.sgst_out, b.sgst_paise));
  // Service charge as the POS sent it; else what the bill leaves once sales, discount, tax and round off are taken out.
  const sc = Number.isSafeInteger(body.bill?.serviceChargePaise) ? body.bill!.serviceChargePaise!
    : b.total_paise - b.gross_paise + b.discount_paise - b.cgst_paise - b.sgst_paise - b.round_off_paise;
  lines.push(cr(s.service_charge, sc));
  lines.push(b.round_off_paise >= 0 ? cr(s.round_off, b.round_off_paise) : dr(s.round_off, -b.round_off_paise));
  return settle(lines, s.suspense, `Bill ${b.bill_no} does not add up`);
}

const BILL_SQL = `SELECT b.id, b.bill_no, b.shift_day, b.place, b.guest_name, b.gross_paise, b.discount_paise, b.cgst_paise, b.sgst_paise, b.round_off_paise, b.total_paise,
    b.settle_discount_paise, m.body FROM pos_bills b JOIN pos_messages m ON m.id = b.message_id`;
const VOIDED = `EXISTS (SELECT 1 FROM pos_voids v WHERE v.business_id = b.business_id AND v.bill_no = b.bill_no)`;

/** Posts (or re-posts) one POS bill; a voided bill, or one before the books start, loses its voucher. */
export async function postBill(db: DB, bid: string, billId: string, bk?: Books) {
  const b = await one<BillRow & { voided: number }>(db, `${BILL_SQL.replace('m.body', `m.body, ${VOIDED} AS voided`)} WHERE b.business_id = ? AND b.id = ?`, bid, billId);
  if (!b || b.voided || b.shift_day < LEDGER_START) {
    await stmt(db, "DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_bill' AND source_id = ?", bid, billId).run();
    return null;
  }
  const k = bk ?? await books(db, bid);
  const pays = await all<PayRow>(db, 'SELECT bill_id, payment_id, kind, mode, amount_paise, debtor_name, account_id FROM pos_payment_lines WHERE business_id = ? AND bill_id = ?', bid, billId);
  return write(db, bid, { day: b.shift_day, type: 'sales', ref: b.bill_no, narration: [b.place, b.guest_name].filter(Boolean).join(' · ') || null, sourceKind: 'pos_bill', sourceId: b.id },
    billLines(b, pays, k));
}

/** Posts (or re-posts) one POS receipt or advance; a cancelled one loses its voucher. */
export async function postReceipt(db: DB, bid: string, paymentId: string, bk?: Books) {
  const pays = await all<PayRow & { shift_day: string; account_kind: string | null; receipt_no: string | null }>(db,
    `SELECT l.bill_id, l.payment_id, l.kind, l.mode, l.amount_paise, l.debtor_name, l.account_id, l.shift_day,
       json_extract(m.body, '$.account.kind') AS account_kind, json_extract(m.body, '$.receiptNo') AS receipt_no
     FROM pos_payment_lines l LEFT JOIN pos_messages m ON m.id = l.message_id
     WHERE l.business_id = ? AND l.payment_id = ? AND l.bill_id IS NULL AND l.kind IN ('receipt', 'advance')`, bid, paymentId);
  if (!pays.length || pays[0].shift_day < LEDGER_START) {
    await stmt(db, "DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_receipt' AND source_id = ?", bid, paymentId).run();
    return null;
  }
  const k = bk ?? await books(db, bid);
  const s = k.sys;
  const lines: Line[] = [];
  for (const p of pays) {
    lines.push(dr(p.mode === 'cash' && p.account_id && k.byAccount.get(p.account_id) ? k.byAccount.get(p.account_id)! : s[PAY_LEDGER[p.mode] ?? 'suspense'], p.amount_paise));
    lines.push(cr(p.kind === 'advance' ? s.advances : p.account_kind === 'room' ? s.debtors_room : s.debtors_credit, p.amount_paise, { party: p.debtor_name }));
  }
  const p0 = pays[0];
  return write(db, bid, { day: p0.shift_day, type: 'receipt', ref: p0.receipt_no, narration: p0.debtor_name, sourceKind: 'pos_receipt', sourceId: paymentId },
    settle(lines, s.suspense, 'Receipt does not add up'));
}

/** Posted at most per call, to stay inside a request's database limit; the page asks again for the rest. */
const CATCH_UP_MAX = 50;

/** Brings a day's POS vouchers up to date: posts bills and receipts with none, drops those voided or cancelled. Returns how many are left. */
export async function catchUp(db: DB, bid: string, day: string): Promise<number> {
  if (day < LEDGER_START) return 0;
  const bk = await books(db, bid);
  await db.batch([
    stmt(db, `DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_bill' AND day = ? AND source_id IN
      (SELECT b.id FROM pos_bills b WHERE b.business_id = ? AND b.shift_day = ? AND ${VOIDED})`, bid, day, bid, day),
    stmt(db, `DELETE FROM vouchers WHERE business_id = ? AND source_kind = 'pos_receipt' AND day = ? AND NOT EXISTS
      (SELECT 1 FROM pos_payment_lines l WHERE l.business_id = vouchers.business_id AND l.payment_id = vouchers.source_id AND l.bill_id IS NULL)`, bid, day),
  ]);
  const bills = await all<{ id: string }>(db, `SELECT b.id FROM pos_bills b WHERE b.business_id = ? AND b.shift_day = ? AND NOT ${VOIDED}
    AND NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.business_id = b.business_id AND v.source_kind = 'pos_bill' AND v.source_id = b.id)`, bid, day);
  let budget = CATCH_UP_MAX;
  for (const b of bills.slice(0, budget)) await postBill(db, bid, b.id, bk);
  budget -= Math.min(bills.length, budget);
  const recs = await all<{ payment_id: string }>(db, `SELECT DISTINCT l.payment_id FROM pos_payment_lines l WHERE l.business_id = ? AND l.shift_day = ? AND l.bill_id IS NULL
    AND l.kind IN ('receipt', 'advance') AND NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.business_id = l.business_id AND v.source_kind = 'pos_receipt' AND v.source_id = l.payment_id)`, bid, day);
  for (const r of recs.slice(0, budget)) await postReceipt(db, bid, r.payment_id, bk);
  budget -= Math.min(recs.length, budget);
  // Room invoices and credit notes (4 Dec 2026), loaded here only when asked for, as roomSales.ts imports this module.
  const { catchUpRooms } = await import('./roomSales');
  const rooms = await catchUpRooms(db, bid, day, bk, budget);
  return Math.max(bills.length + recs.length - CATCH_UP_MAX, 0) + rooms;
}

/** The Day book: every voucher of the day with its lines, and the day's total per ledger by voucher type. */
export async function dayBook(db: DB, bid: string, day: string) {
  const left = await catchUp(db, bid, day);
  const vs = await all<{ id: string; type: string; ref: string | null; narration: string | null; source_kind: string; source_id: string | null }>(db,
    'SELECT id, type, ref, narration, source_kind, source_id FROM vouchers WHERE business_id = ? AND day = ? ORDER BY type, ref, created_at', bid, day);
  const ls = await all<{ voucher_id: string; ledger_id: string; name: string; grp: string; dr_paise: number; cr_paise: number; party: string | null; note: string | null }>(db,
    `SELECT l.voucher_id, l.ledger_id, g.name, g.grp, l.dr_paise, l.cr_paise, l.party, l.note FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     JOIN ledgers g ON g.id = l.ledger_id WHERE v.business_id = ? AND v.day = ? ORDER BY l.dr_paise DESC, l.cr_paise`, bid, day);
  const byV = new Map<string, typeof ls>();
  for (const l of ls) byV.set(l.voucher_id, [...(byV.get(l.voucher_id) ?? []), l]);
  const vouchers = vs.map((v) => ({ id: v.id, type: v.type, ref: v.ref, narration: v.narration, source: v.source_kind,
    lines: (byV.get(v.id) ?? []).map((l) => ({ ledgerId: l.ledger_id, ledger: l.name, drPaise: l.dr_paise, crPaise: l.cr_paise, party: l.party, note: l.note })) }));
  // Per type: each ledger's Dr and Cr for the day.
  const totals: Record<string, { ledgerId: string; ledger: string; drPaise: number; crPaise: number }[]> = {};
  for (const v of vouchers) {
    const t = (totals[v.type] ??= []);
    for (const l of v.lines) {
      let x = t.find((y) => y.ledgerId === l.ledgerId);
      if (!x) { x = { ledgerId: l.ledgerId, ledger: l.ledger, drPaise: 0, crPaise: 0 }; t.push(x); }
      x.drPaise += l.drPaise; x.crPaise += l.crPaise;
    }
  }
  for (const t of Object.values(totals)) t.sort((a, b) => b.drPaise - a.drPaise || b.crPaise - a.crPaise);
  const counts: Record<string, number> = {};
  for (const v of vouchers) counts[v.type] = (counts[v.type] ?? 0) + 1;
  const bk = await books(db, bid);
  const unmapped = ls.filter((l) => l.ledger_id === bk.sys.sales_unmapped).reduce((s, l) => s + l.cr_paise - l.dr_paise, 0);
  const suspense = ls.filter((l) => l.ledger_id === bk.sys.suspense).length;
  return { day, start: LEDGER_START, left, vouchers, totals, counts, unmappedPaise: unmapped, suspenseLines: suspense };
}

/** Every ledger with its group and balance (Dr positive) up to a day. */
export async function ledgerList(db: DB, bid: string, upTo: string) {
  await books(db, bid);
  const rows = await all<{ id: string; name: string; grp: string; system_key: string | null; account_id: string | null; parent_id: string | null; dr: number | null; cr: number | null; n: number }>(db,
    `SELECT g.id, g.name, g.grp, g.system_key, g.account_id, g.parent_id, sum(l.dr_paise) AS dr, sum(l.cr_paise) AS cr, count(l.id) AS n
     FROM ledgers g LEFT JOIN voucher_lines l ON l.ledger_id = g.id AND l.voucher_id IN (SELECT id FROM vouchers WHERE business_id = ? AND day <= ?)
     WHERE g.business_id = ? GROUP BY g.id ORDER BY g.grp, g.name`, bid, upTo, bid);
  return rows.map((r) => ({ id: r.id, name: r.name, grp: r.grp, group: GROUPS[r.grp as Group]?.label ?? r.grp, system: !!r.system_key, accountId: r.account_id,
    parentId: r.parent_id, fixed: !canMove(r), canHold: canHold(r), balancePaise: (r.dr ?? 0) - (r.cr ?? 0), entries: r.n }));
}

// ---------- Sub-ledgers (owner, 3 Dec 2026): a ledger under a ledger, up to three levels below the group, in the parent's group.

export const MAX_DEPTH = 3;
type LRow = { id: string; name: string; grp: string; system_key: string | null; account_id: string | null; parent_id: string | null };
/** Bookr's own ledgers and the bank and cash ledgers stay where they are; the rest can be renamed and moved. */
const canMove = (l: { system_key: string | null; account_id: string | null }) => !l.system_key && !l.account_id;
/** Ledgers can go under any ledger of the owner's, or under a family's capital or withdrawals ledger. */
const canHold = (l: { system_key: string | null; account_id: string | null }) => !l.account_id && (!l.system_key || /^(family|withdrawals):/.test(l.system_key));

export class LedgerError extends Error {}

/** Adds a ledger at the top of a group, or under another ledger (then in that ledger's group). */
export async function addLedger(db: DB, bid: string, x: { name: string; group?: string; parentId?: string | null }) {
  x = { ...x, name: tidyName(x.name) };
  const all_ = await all<LRow>(db, 'SELECT id, name, grp, system_key, account_id, parent_id FROM ledgers WHERE business_id = ?', bid);
  if (all_.some((l) => l.name.toLowerCase() === x.name.toLowerCase())) throw new LedgerError('A ledger with this name is already there.');
  let grp = x.group;
  if (x.parentId) {
    const p = placeUnder(all_, x.parentId, null);
    grp = p.grp;
  } else if (!grp || !(grp in GROUPS)) throw new LedgerError('Choose a group.');
  const id = newId();
  await stmt(db, 'INSERT INTO ledgers (id, business_id, name, grp, parent_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, bid, x.name, grp, x.parentId || null, now()).run();
  return id;
}

/** Checks a ledger can go under parentId (moving `self` with its own sub-ledgers); returns the parent. */
function placeUnder(ls: LRow[], parentId: string, self: string | null) {
  const p = ls.find((l) => l.id === parentId);
  if (!p) throw new LedgerError('Choose a ledger of this business to put it under.');
  if (!canHold(p)) throw new LedgerError(`Ledgers cannot go under ${p.name}.`);
  const depthOf = (id: string | null): number => { let d = 0; for (let l = ls.find((x) => x.id === id); l; l = ls.find((x) => x.id === l!.parent_id)) d++; return d; };
  const below = (id: string): number => 1 + Math.max(0, ...ls.filter((l) => l.parent_id === id).map((l) => below(l.id)));
  if (self) for (let l: LRow | undefined = p; l; l = ls.find((x) => x.id === l!.parent_id)) if (l.id === self) throw new LedgerError('A ledger cannot go under itself or a ledger under it.');
  if (depthOf(p.id) + (self ? below(self) : 1) > MAX_DEPTH) throw new LedgerError(`Ledgers go at most ${MAX_DEPTH} levels deep.`);
  return p;
}

/** Renames and moves a ledger: under another ledger (into its group, with its own sub-ledgers), or to the top of a group. */
export async function editLedger(db: DB, bid: string, id: string, x: { name?: string; parentId?: string | null; group?: string }) {
  const ls = await all<LRow>(db, 'SELECT id, name, grp, system_key, account_id, parent_id FROM ledgers WHERE business_id = ?', bid);
  const me = ls.find((l) => l.id === id);
  if (!me) throw new LedgerError('No such ledger.');
  if (!canMove(me)) throw new LedgerError('Bookr keeps this ledger as it is.');
  const name = tidyName(x.name ?? me.name);
  if (ls.some((l) => l.id !== id && l.name.toLowerCase() === name.toLowerCase())) throw new LedgerError('A ledger with this name is already there.');
  let parent = me.parent_id, grp = me.grp;
  if (x.parentId !== undefined) {
    if (x.parentId) { parent = x.parentId; grp = placeUnder(ls, x.parentId, id).grp; }
    else { if (!x.group || !(x.group in GROUPS)) throw new LedgerError('Choose a group.'); parent = null; grp = x.group; }
  }
  const tree: string[] = [];
  const walk = (i: string) => { tree.push(i); ls.filter((l) => l.parent_id === i).forEach((l) => walk(l.id)); };
  walk(id);
  await db.batch([stmt(db, 'UPDATE ledgers SET name = ?, parent_id = ? WHERE id = ? AND business_id = ?', name, parent, id, bid),
    stmt(db, 'UPDATE ledgers SET grp = ? WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))', grp, bid, JSON.stringify(tree))]);
}

/** Deletes a ledger nobody has used: one of the owner's, with no entries and nothing under it (a group made by mistake). */
export async function deleteLedger(db: DB, bid: string, id: string) {
  const l = await one<LRow>(db, 'SELECT id, name, grp, system_key, account_id, parent_id FROM ledgers WHERE id = ? AND business_id = ?', id, bid);
  if (!l) throw new LedgerError('No such ledger.');
  if (!canMove(l)) throw new LedgerError('Bookr keeps this ledger as it is.');
  if (await one(db, 'SELECT 1 FROM ledgers WHERE parent_id = ? AND business_id = ? LIMIT 1', id, bid)) throw new LedgerError('It has ledgers under it. Move them first.');
  if (await one(db, 'SELECT 1 FROM voucher_lines WHERE ledger_id = ? AND business_id = ? LIMIT 1', id, bid)) throw new LedgerError('It has entries, so it stays.');
  await stmt(db, 'DELETE FROM ledgers WHERE id = ? AND business_id = ?', id, bid).run();
}

/** One ledger's entries between two days, with the balance brought forward and running. */
export async function ledgerEntries(db: DB, bid: string, ledgerId: string, from: string, to: string) {
  const g = await one<{ id: string; name: string; grp: string; system_key: string | null; account_id: string | null; parent_id: string | null }>(db,
    'SELECT id, name, grp, system_key, account_id, parent_id FROM ledgers WHERE id = ? AND business_id = ?', ledgerId, bid);
  if (!g) return null;
  const bf = await one<{ b: number | null }>(db, `SELECT sum(l.dr_paise - l.cr_paise) AS b FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
    WHERE l.ledger_id = ? AND v.business_id = ? AND v.day < ?`, ledgerId, bid, from);
  const rows = await all<{ day: string; type: string; ref: string | null; narration: string | null; dr_paise: number; cr_paise: number; party: string | null; note: string | null; voucher_id: string }>(db,
    `SELECT v.day, v.type, v.ref, v.narration, l.dr_paise, l.cr_paise, l.party, l.note, v.id AS voucher_id FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.ledger_id = ? AND v.business_id = ? AND v.day BETWEEN ? AND ? ORDER BY v.day, v.type, v.ref LIMIT 2000`, ledgerId, bid, from, to);
  let run = bf?.b ?? 0;
  return { ledger: { id: g.id, name: g.name, grp: g.grp, group: GROUPS[g.grp as Group]?.label ?? g.grp, parentId: g.parent_id, fixed: !canMove(g) }, from, to, broughtForwardPaise: bf?.b ?? 0,
    entries: rows.map((r) => { run += r.dr_paise - r.cr_paise; return { day: r.day, type: r.type, ref: r.ref, narration: r.narration, party: r.party, note: r.note,
      drPaise: r.dr_paise, crPaise: r.cr_paise, balancePaise: run, voucherId: r.voucher_id }; }),
    ...(await familyView(db, bid, g, from, to)) };
}

// ---------- A ledger with ledgers under it (owner, 4 Dec 2026: "keep both"). The parent keeps its own entries; those are its
// "Other" pile, shown as "<Name> – Other" and cleared by moving each entry to a ledger under it. A move only changes the
// entry's ledger (day, amount and the other side stay) and is written to the audit log; it can be moved back.

/** The ledgers under a ledger, in tree order, with their depth below it. */
function under(ls: { id: string; name: string; parent_id: string | null }[], id: string) {
  const out: { id: string; name: string; depth: number }[] = [];
  const walk = (pid: string, d: number) => ls.filter((l) => l.parent_id === pid).sort((a, b) => a.name.localeCompare(b.name))
    .forEach((l) => { out.push({ id: l.id, name: l.name, depth: d }); walk(l.id, d + 1); });
  walk(id, 1);
  return out;
}

/** Vouchers Bookr writes again from their source (POS, Day check, Opening) would undo a move, so only these can be moved. */
const MOVABLE = new Set(['bank', 'manual']);
const FROM_WHERE: Record<string, string> = { pos_bill: 'from a POS bill', pos_receipt: 'from a POS receipt', pos_purchase: 'from a POS purchase bill',
  day_check: 'from Day check', opening: 'set in Opening' };
const STOP = new Set(['the', 'and', 'for', 'via', 'ref', 'txn', 'chq', 'inr', 'rs', 'dr', 'cr', 'from', 'with', 'paid', 'payment', 'upi', 'imps', 'neft', 'rtgs', 'bank', 'cash', 'other', 'this', 'that', 'month', 'icici', 'hdfc', 'transfer', 'ltd', 'limited']);
const words = (s: string) => [...new Set((s.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !STOP.has(w)))];

async function familyView(db: DB, bid: string, g: { id: string; name: string }, from: string, to: string) {
  const ls = await all<{ id: string; name: string; parent_id: string | null }>(db, 'SELECT id, name, parent_id FROM ledgers WHERE business_id = ?', bid);
  const kids = under(ls, g.id);
  if (!kids.length) return {};
  const ids = JSON.stringify([g.id, ...kids.map((k) => k.id)]);
  const sums = await all<{ ledger_id: string; bf: number | null; dr: number | null; cr: number | null }>(db,
    `SELECT l.ledger_id, sum(CASE WHEN v.day < ? THEN l.dr_paise - l.cr_paise END) AS bf, sum(CASE WHEN v.day >= ? THEN l.dr_paise END) AS dr,
       sum(CASE WHEN v.day >= ? THEN l.cr_paise END) AS cr FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.business_id = ? AND v.day <= ? AND l.ledger_id IN (SELECT value FROM json_each(?)) GROUP BY l.ledger_id`, from, from, from, bid, to, ids);
  const sumOf = (id: string) => { const x = sums.find((r) => r.ledger_id === id); return { bfPaise: x?.bf ?? 0, drPaise: x?.dr ?? 0, crPaise: x?.cr ?? 0 }; };
  const rows = await all<{ ledger_id: string; day: string; type: string; ref: string | null; narration: string | null; dr_paise: number; cr_paise: number; party: string | null; note: string | null }>(db,
    `SELECT l.ledger_id, v.day, v.type, v.ref, v.narration, l.dr_paise, l.cr_paise, l.party, l.note FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.business_id = ? AND v.day BETWEEN ? AND ? AND l.ledger_id IN (SELECT value FROM json_each(?)) ORDER BY v.day, v.type, v.ref LIMIT 2000`, bid, from, to, ids);
  const name = new Map([[g.id, g.name], ...kids.map((k) => [k.id, k.name] as [string, string])]);
  const own = sumOf(g.id);
  let run = [own, ...kids.map((k) => sumOf(k.id))].reduce((t, x) => t + x.bfPaise, 0);
  const allBf = run;
  // The pile: every entry of the parent's own, whatever the days, with a suggested ledger under it.
  const pile = await all<{ id: string; day: string; type: string; ref: string | null; narration: string | null; dr_paise: number; cr_paise: number; party: string | null; note: string | null; src: string }>(db,
    `SELECT l.id, v.day, v.type, v.ref, v.narration, l.dr_paise, l.cr_paise, l.party, l.note, v.source_kind AS src FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.business_id = ? AND l.ledger_id = ? ORDER BY v.day, v.ref LIMIT 500`, bid, g.id);
  const past = pile.length ? await all<{ ledger_id: string; t: string }>(db,
    `SELECT l.ledger_id, coalesce(v.narration, '') || ' ' || coalesce(l.party, '') || ' ' || coalesce(l.note, '') AS t FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.business_id = ? AND l.ledger_id IN (SELECT value FROM json_each(?)) ORDER BY v.day DESC LIMIT 3000`, bid, JSON.stringify(kids.map((k) => k.id))) : [];
  const seen = new Map<string, Map<string, number>>();
  for (const p of past) for (const w of words(p.t)) { const m = seen.get(w) ?? new Map(); m.set(p.ledger_id, (m.get(p.ledger_id) ?? 0) + 1); seen.set(w, m); }
  const mine = new Set(words(g.name));
  const suggest = (t: string): { ledgerId: string; why: string } | null => {
    const ws = words(t);
    const byName = kids.filter((k) => words(k.name).some((w) => !mine.has(w) && ws.includes(w)));
    if (byName.length === 1) { const w = words(byName[0].name).find((x) => !mine.has(x) && ws.includes(x))!; return { ledgerId: byName[0].id, why: `"${w}" in the details` }; }
    let best: { ledgerId: string; why: string; n: number } | null = null;
    for (const w of ws) {
      const m = seen.get(w);
      if (!m) continue;
      const tot = [...m.values()].reduce((a, b) => a + b, 0);
      for (const [lid, n] of m) if (n >= 2 && n / tot >= 0.8 && (!best || n > best.n)) best = { ledgerId: lid, why: `"${w}" booked to ${name.get(lid)} ${n} times`, n };
    }
    return best ? { ledgerId: best.ledgerId, why: best.why } : null;
  };
  return {
    own,
    under: kids.map((k) => ({ ...k, ...sumOf(k.id) })),
    allBroughtForwardPaise: allBf,
    allEntries: rows.map((r) => { run += r.dr_paise - r.cr_paise; return { ledgerId: r.ledger_id, ledger: name.get(r.ledger_id), day: r.day, type: r.type, ref: r.ref,
      narration: r.narration, party: r.party, note: r.note, drPaise: r.dr_paise, crPaise: r.cr_paise, balancePaise: run }; }),
    pile: pile.map((r) => ({ lineId: r.id, day: r.day, type: r.type, ref: r.ref, narration: r.narration, party: r.party, note: r.note, drPaise: r.dr_paise, crPaise: r.cr_paise,
      movable: MOVABLE.has(r.src), from: FROM_WHERE[r.src] ?? null, suggest: MOVABLE.has(r.src) ? suggest(`${r.narration ?? ''} ${r.party ?? ''} ${r.note ?? ''}`) : null })),
  };
}

/** Moves entries between a ledger and the ledgers under it (clearing its pile, or Undo). Each move goes to the audit log. */
export async function moveLines(db: DB, bid: string, familyOf: string, moves: { lineId: string; toLedgerId: string }[], userId: string) {
  const ls = await all<{ id: string; name: string; parent_id: string | null }>(db, 'SELECT id, name, parent_id FROM ledgers WHERE business_id = ?', bid);
  if (!ls.some((l) => l.id === familyOf)) throw new LedgerError('No such ledger.');
  const fam = new Set([familyOf, ...under(ls, familyOf).map((k) => k.id)]);
  if (fam.size === 1) throw new LedgerError('This ledger has no ledgers under it.');
  if (!moves.length || moves.length > 500) throw new LedgerError('Choose 1 to 500 entries to move.');
  const lines = await all<{ id: string; ledger_id: string; src: string }>(db,
    `SELECT l.id, l.ledger_id, v.source_kind AS src FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.business_id = ? AND l.id IN (SELECT value FROM json_each(?))`, bid, JSON.stringify(moves.map((m) => m.lineId)));
  const t = now();
  const sts = [];
  for (const m of moves) {
    const l = lines.find((x) => x.id === m.lineId);
    if (!l || !fam.has(l.ledger_id)) throw new LedgerError('An entry is not in this ledger or a ledger under it.');
    if (!fam.has(m.toLedgerId)) throw new LedgerError('Move it to a ledger under this one.');
    if (!MOVABLE.has(l.src)) throw new LedgerError(`An entry ${FROM_WHERE[l.src] ?? 'from elsewhere'} is changed where it comes from.`);
    if (l.ledger_id === m.toLedgerId) continue;
    sts.push(stmt(db, 'UPDATE voucher_lines SET ledger_id = ? WHERE id = ? AND business_id = ? AND ledger_id = ?', m.toLedgerId, l.id, bid, l.ledger_id),
      stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, 'voucher_line.move', 'voucher_lines', ?, ?, ?, ?)`,
        bid, userId, l.id, JSON.stringify({ ledgerId: l.ledger_id }), JSON.stringify({ ledgerId: m.toLedgerId }), t));
  }
  if (sts.length) await db.batch(sts);
  return sts.length / 2;
}

/**
 * The opening as at the day before the books start, as the owner set it (3 Dec 2026): cash from the POS (the first day's
 * expected drawer cash less that day's cash in), each bank from its statement balance at the end of that day, the debtors and the guest
 * advances worked out from the POS lines before the start, card money swiped before the start not yet paid out. The rest
 * (creditors, loans, directors, assets) the owner adds later. Suggested only; saved when the owner saves the opening.
 */
export async function openingSuggest(db: DB, bid: string) {
  const bk = await books(db, bid);
  const s = bk.sys;
  const startMs = istToMs(...(LEDGER_START.split('-').map(Number) as [number, number, number]), 0, 0);
  const out: { ledgerId: string; drPaise: number; crPaise: number; from: string }[] = [];
  // Cash: what the drawer was expected to hold at the first day's close, less the cash taken in that day = the cash it started with.
  const close = await one<{ expected_paise: number | null }>(db, 'SELECT expected_paise FROM pos_shift_closes WHERE business_id = ? AND shift_day = ?', bid, LEDGER_START);
  const cashIn = await one<{ p: number | null }>(db, "SELECT sum(amount_paise) AS p FROM pos_payment_lines WHERE business_id = ? AND shift_day = ? AND mode = 'cash'", bid, LEDGER_START);
  const cash = close?.expected_paise != null ? close.expected_paise - (cashIn?.p ?? 0) : 0;
  if (cash > 0) out.push({ ledgerId: s.cash_counter, drPaise: cash, crPaise: 0, from: `POS: cash expected at the ${LEDGER_START} close − cash taken in that day` });
  const banks = await all<{ ledger_id: string; balance: number | null; at: number | null }>(db,
    `SELECT g.id AS ledger_id, (SELECT r.balance_paise FROM bank_rows r WHERE r.account_id = g.account_id AND r.posted_at < ? AND r.balance_paise IS NOT NULL
       ORDER BY r.posted_at DESC, r.rowid DESC LIMIT 1) AS balance, (SELECT max(r.posted_at) FROM bank_rows r WHERE r.account_id = g.account_id AND r.posted_at < ?) AS at
     FROM ledgers g WHERE g.business_id = ? AND g.grp = 'bank'`, startMs, startMs, bid);
  for (const b of banks) {
    if (b.balance == null) continue;
    out.push({ ledgerId: b.ledger_id, drPaise: Math.max(b.balance, 0), crPaise: Math.max(-b.balance, 0), from: 'bank statement, last line before the start' });
  }
  const pos = await one<{ credit: number | null; room: number | null; rcptRoom: number | null; rcptOther: number | null; adv: number | null; advUsed: number | null; card: number | null }>(db,
    `SELECT sum(CASE WHEN l.bill_id IS NOT NULL AND l.mode = 'credit' THEN l.amount_paise END) AS credit,
       sum(CASE WHEN l.bill_id IS NOT NULL AND l.mode = 'room' THEN l.amount_paise END) AS room,
       sum(CASE WHEN l.bill_id IS NULL AND l.kind = 'receipt' AND json_extract(m.body, '$.account.kind') = 'room' THEN l.amount_paise END) AS rcptRoom,
       sum(CASE WHEN l.bill_id IS NULL AND l.kind = 'receipt' AND coalesce(json_extract(m.body, '$.account.kind'), '') <> 'room' THEN l.amount_paise END) AS rcptOther,
       sum(CASE WHEN l.bill_id IS NULL AND l.kind = 'advance' THEN l.amount_paise END) AS adv,
       sum(CASE WHEN l.bill_id IS NOT NULL AND l.mode = 'advance' THEN l.amount_paise END) AS advUsed,
       sum(CASE WHEN l.mode = 'card' THEN l.amount_paise END) AS card
     FROM pos_payment_lines l LEFT JOIN pos_messages m ON m.id = l.message_id WHERE l.business_id = ? AND l.shift_day < ?`, bid, LEDGER_START);
  const credit = (pos?.credit ?? 0) - (pos?.rcptOther ?? 0);
  const room = (pos?.room ?? 0) - (pos?.rcptRoom ?? 0);
  const adv = (pos?.adv ?? 0) - (pos?.advUsed ?? 0);
  if (credit) out.push({ ledgerId: s.debtors_credit, drPaise: Math.max(credit, 0), crPaise: Math.max(-credit, 0), from: 'POS: credit bills − receipts before the start' });
  // The POS's opening per booking (room_opening), when sent, gives Advances, Room accounts and the OTA debtors instead.
  const { roomOpening } = await import('./roomSales');
  const ro = await roomOpening(db, bid, bk);
  if (ro) {
    const by = new Map<string, { v: number; n: number }>();
    for (const l of ro.lines) { const t = by.get(l.ledgerId) ?? { v: 0, n: 0 }; t.v += l.signed; t.n++; by.set(l.ledgerId, t); }
    const was: Record<string, number> = { [s.advances]: -adv, [s.debtors_room]: room };
    for (const [ledgerId, t] of by) out.push({ ledgerId, drPaise: Math.max(t.v, 0), crPaise: Math.max(-t.v, 0),
      from: `POS opening file · ${t.n} line${t.n === 1 ? '' : 's'}${ledgerId in was ? ` (POS bills and receipts say ₹${(Math.abs(was[ledgerId]) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })} ${was[ledgerId] < 0 ? 'Cr' : 'Dr'})` : ''}` });
  } else {
    if (room) out.push({ ledgerId: s.debtors_room, drPaise: Math.max(room, 0), crPaise: Math.max(-room, 0), from: 'POS: room bills − room receipts before the start' });
    if (adv) out.push({ ledgerId: s.advances, drPaise: Math.max(-adv, 0), crPaise: Math.max(adv, 0), from: 'POS: advances received − used before the start' });
  }
  // Card: swiped before the start, less the card payouts that came in before it.
  const paid = await one<{ p: number | null }>(db, `SELECT sum(r.amount_paise) AS p FROM bank_rows r WHERE r.business_id = ? AND r.kind = 'card_settlement' AND r.direction = 'CR'
    AND r.posted_at < ? AND r.posted_at >= (SELECT min(paid_at) FROM pos_payment_lines WHERE business_id = ? AND mode = 'card')`, bid, startMs, bid);
  const card = (pos?.card ?? 0) - (paid?.p ?? 0);
  if (card > 0) out.push({ ledgerId: s.card_clear, drPaise: card, crPaise: 0, from: 'POS card swipes before the start − card payouts before it' });
  return out;
}

/** The saved opening, or null. */
export async function openingSaved(db: DB, bid: string) {
  const v = await one<{ id: string; updated_at: number }>(db, "SELECT id, updated_at FROM vouchers WHERE business_id = ? AND source_kind = 'opening' AND source_id = 'opening'", bid);
  if (!v) return null;
  // A ledger with a line per booking (the POS opening file) shows as its total.
  const lines = await all<{ ledger_id: string; v: number; n: number }>(db,
    'SELECT ledger_id, sum(dr_paise - cr_paise) AS v, count(*) AS n FROM voucher_lines WHERE voucher_id = ? GROUP BY ledger_id', v.id);
  return { savedAt: v.updated_at, lines: lines.map((l) => ({ ledgerId: l.ledger_id, drPaise: Math.max(l.v, 0), crPaise: Math.max(-l.v, 0), lines: l.n })) };
}

/** Saves the opening as at the day before the start; the difference goes to Opening difference. */
export async function saveOpening(db: DB, bid: string, lines: { ledgerId: string; drPaise: number; crPaise: number; note?: string | null }[], userId: string) {
  const bk = await books(db, bid);
  const mine = new Set((await all<{ id: string }>(db, 'SELECT id FROM ledgers WHERE business_id = ?', bid)).map((l) => l.id));
  const clean = lines.filter((l) => l.ledgerId !== bk.sys.opening_diff).map((l) => {
    if (!mine.has(l.ledgerId)) throw new Error('A ledger in the opening is not of this business.');
    return { ledger: l.ledgerId, dr: l.drPaise, cr: l.crPaise, note: l.note ?? null };
  });
  // Ledgers in the POS opening file: one line per booking, and what the owner's figure differs by on a line of its own.
  const { roomOpening } = await import('./roomSales');
  const ro = await roomOpening(db, bid, bk);
  if (ro) {
    const by = new Map<string, typeof ro.lines>();
    for (const l of ro.lines) by.set(l.ledgerId, [...(by.get(l.ledgerId) ?? []), l]);
    for (const l of [...clean]) {
      const g = by.get(l.ledger);
      if (!g) continue;
      clean.splice(clean.indexOf(l), 1);
      for (const b of g) clean.push(b.signed > 0 ? dr(b.ledgerId, b.signed, { party: b.party, note: b.note }) as never : cr(b.ledgerId, -b.signed, { party: b.party, note: b.note }) as never);
      const rest = l.dr - l.cr - g.reduce((t, b) => t + b.signed, 0);
      if (rest) clean.push((rest > 0 ? dr(l.ledger, rest, { note: 'not in the POS opening file' }) : cr(l.ledger, -rest, { note: 'not in the POS opening file' })) as never);
    }
  }
  const diff = clean.reduce((s, l) => s + l.dr - l.cr, 0);
  if (diff) clean.push(diff > 0 ? cr(bk.sys.opening_diff, diff) as never : dr(bk.sys.opening_diff, -diff) as never);
  return write(db, bid, { day: addDays(LEDGER_START, -1), type: 'opening', ref: null, narration: `Opening as at ${addDays(LEDGER_START, -1)}`, sourceKind: 'opening', sourceId: 'opening', by: userId },
    clean.filter((l) => l.dr || l.cr));
}

/** The menu sections seen on bills since the start, each with its sales ledger (mapped, or Bookr's guess). */
export async function sections(db: DB, bid: string) {
  const bk = await books(db, bid);
  const seen = await all<{ section: string; n: number; paise: number }>(db,
    `SELECT coalesce(nullif(trim(json_extract(i.value, '$.category')), ''), '(no section)') AS section, count(*) AS n, sum(json_extract(i.value, '$.amountPaise')) AS paise
     FROM pos_bills b JOIN pos_messages m ON m.id = b.message_id, json_each(json_extract(m.body, '$.bill.items')) i
     WHERE b.business_id = ? AND b.shift_day >= ? GROUP BY 1 ORDER BY paise DESC`, bid, LEDGER_START);
  const names = new Set(seen.map((x) => x.section));
  for (const k of bk.sections.keys()) if (!names.has(k)) seen.push({ section: k, n: 0, paise: 0 });
  return seen.map((x) => ({ section: x.section, items: x.n, paise: x.paise ?? 0, mapped: bk.sections.has(x.section),
    ledgerId: x.section === '(no section)' ? bk.sys.sales_unmapped : bk.sections.get(x.section) ?? bk.sys[guessSection(x.section)] ?? bk.sys.sales_unmapped }));
}

/** Maps a menu section to a sales ledger, and re-posts the bills since the start that have it. */
export async function mapSection(db: DB, bid: string, section: string, ledgerId: string) {
  await stmt(db, `INSERT INTO sales_sections (business_id, section, ledger_id, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (business_id, section) DO UPDATE SET ledger_id = excluded.ledger_id, updated_at = excluded.updated_at`, bid, section, ledgerId, now()).run();
  const bk = await books(db, bid);
  const ids = await all<{ id: string }>(db, `SELECT DISTINCT b.id FROM pos_bills b JOIN pos_messages m ON m.id = b.message_id, json_each(json_extract(m.body, '$.bill.items')) i
    WHERE b.business_id = ? AND b.shift_day >= ? AND json_extract(i.value, '$.category') = ?`, bid, LEDGER_START, section);
  for (const b of ids) await postBill(db, bid, b.id, bk);
  return ids.length;
}
export { write as writeVoucher, settle as settleLines, dr as drLine, cr as crLine, type Line };
