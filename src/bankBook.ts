/**
 * Bank to book (owner, 3 Dec 2026): each payment out of the bank from the books start is booked straight from the
 * statement into the new books. Nothing is booked by itself: Bookr suggests, a person books.
 *
 * - Ledgers: each old expense head becomes a ledger with the same name (purchases under Direct expenses, the rest
 *   Indirect); a "<FAMILY> WITHDRAWL" head is the family's capital account instead, as a withdrawal is not an expense.
 * - Suggestion, first that fits: a saved rule for the UPI ID or card shop; money to an own account (Transfer); how the
 *   same UPI ID or shop was booked before (old books and new); a director's name in the line (their capital account);
 *   a word in the UPI remark. Sure = a rule, or booked the same way twice or more and the amount not over twice the
 *   usual; Check = any other guess; Ask = no clue. UPI charges are one line per account and day.
 * - Book: a Payment voucher (Dr the ledgers, Cr the bank), or a Contra when the other side is an own bank or cash.
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { LEDGER_START, books, tidyName, type Group } from './ledger';
import { addDays, istToMs } from './time';

const PURCHASE = /grocery|vegetable|alchohal|alcohol|liquor|water bott|charcoal|^purchases?$|^food$/i;
const WITHDRAW = /withdraw/i;

/**
 * Ledgers from the old expense heads and, per director family, a capital account with "<Family> withdrawals" under it
 * (owner, 3 Dec 2026). A "<FAMILY> WITHDRAWL" head is that withdrawals ledger. A ledger keeps the head it came from, so
 * once renamed or moved under another ledger it is not made again. Returns name (lower) → ledger id, family → the
 * withdrawals ledger, and old head → ledger.
 */
export async function oldHeadLedgers(db: DB, bid: string) {
  await books(db, bid);
  const heads = await all<{ id: string; name: string }>(db, "SELECT id, name FROM heads WHERE business_id = ? AND type = 'expense'", bid);
  const families = (await all<{ family: string }>(db, 'SELECT DISTINCT family FROM directors WHERE business_id = ?', bid)).map((f) => f.family);
  type L = { id: string; name: string; system_key: string | null; head_id: string | null; account_id: string | null };
  const read = () => all<L>(db, 'SELECT id, name, system_key, head_id, account_id FROM ledgers WHERE business_id = ?', bid);
  let ledgers = await read();
  const t = now();
  const familyOf = (name: string) => (WITHDRAW.test(name) ? families.find((f) => name.toLowerCase().includes(f.toLowerCase())) : undefined);
  const has = (key: string) => ledgers.some((l) => l.system_key === key);
  // 1. Each family's capital account, then its withdrawals ledger under it.
  const caps = families.filter((f) => !has(`family:${f.toLowerCase()}`));
  if (caps.length) {
    await db.batch(caps.map((f) => stmt(db, `INSERT OR IGNORE INTO ledgers (id, business_id, name, grp, system_key, created_at) VALUES (?, ?, ?, 'capital', ?, ?)`,
      newId(), bid, tidyName(`${f} family (capital)`), `family:${f.toLowerCase()}`, t)));
    ledgers = await read();
  }
  const add: D1PreparedStatement[] = [];
  for (const f of families) {
    const k = f.toLowerCase();
    const cap = ledgers.find((l) => l.system_key === `family:${k}`);
    if (!cap || has(`withdrawals:${k}`)) continue;
    const head = heads.find((h) => familyOf(h.name)?.toLowerCase() === k && !ledgers.some((l) => l.head_id === h.id));
    add.push(stmt(db, `INSERT OR IGNORE INTO ledgers (id, business_id, name, grp, system_key, parent_id, head_id, created_at) VALUES (?, ?, ?, 'capital', ?, ?, ?, ?)`,
      newId(), bid, tidyName(`${f} withdrawals`), `withdrawals:${k}`, cap.id, head?.id ?? null, t));
  }
  // 2. Every other old head not yet a ledger: the ledger of the same name if there is one, else a new one.
  for (const h of heads) {
    if (familyOf(h.name) || ledgers.some((l) => l.head_id === h.id)) continue;
    const same = ledgers.find((l) => l.name.toLowerCase() === tidyName(h.name).toLowerCase() && !l.system_key && !l.account_id && !l.head_id);
    if (same) add.push(stmt(db, 'UPDATE ledgers SET head_id = ? WHERE id = ? AND head_id IS NULL', h.id, same.id));
    else add.push(stmt(db, 'INSERT OR IGNORE INTO ledgers (id, business_id, name, grp, head_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', newId(), bid, tidyName(h.name),
      (PURCHASE.test(h.name) ? 'direct_expenses' : 'indirect_expenses') satisfies Group, h.id, t));
  }
  if (add.length) { await db.batch(add); ledgers = await read(); }
  const byName = new Map(ledgers.map((l) => [l.name.toLowerCase(), l.id]));
  /** family (lower) → where a withdrawal goes: the withdrawals ledger, else the capital account. */
  const family = new Map(families.map((f) => [f.toLowerCase(), (ledgers.find((l) => l.system_key === `withdrawals:${f.toLowerCase()}`)
    ?? ledgers.find((l) => l.system_key === `family:${f.toLowerCase()}`))?.id]).filter((x): x is [string, string] => !!x[1]));
  /** The ledger an old head now is. */
  const ofHead = new Map<string, string>();
  for (const l of ledgers) if (l.head_id) ofHead.set(l.head_id, l.id);
  for (const h of heads) {
    const f = familyOf(h.name);
    if (f && !ofHead.has(h.id) && family.get(f.toLowerCase())) ofHead.set(h.id, family.get(f.toLowerCase())!);
  }
  // An old head's name finds its ledger even after the ledger is renamed.
  for (const h of heads) { const id = ofHead.get(h.id); if (id) byName.set(h.name.trim().toLowerCase(), id); }
  return { byName, family, ofHead, families };
}

type Row = { id: string; account_id: string; posted_at: number; day: string; description: string; amount_paise: number; kind: string; remark: string | null; vpa: string | null };

/** The card shop or merchant of a line with no UPI ID ("VPS/AVE MIRIAM /…" → "ave miriam"). */
export function shopOf(r: { description: string; remark: string | null; vpa: string | null }): string | null {
  if (r.vpa) return null;
  const m = /^(VPS|VIN|LIN|POS|PCD|ECM)\/([^/]+)\//i.exec(r.description);
  const s = (m?.[2] ?? r.remark ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return s || null;
}
const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
const refs = (s: string) => new Set(s.match(/\d{12}/g) ?? []);

/** Words in the UPI remark that point to a ledger (by the old head's name). A guess: always Check. */
export const WORDS: [RegExp, string][] = [
  [/salary|salar|wages/, 'salaries'], [/laundry|loundry/, 'loundry'], [/\bgas\b|gasxo|lpg|cylinder/, 'utilities'],
  [/\bac\b|xoac|paint|lock|plumb|repair|electrician|carpenter|ro\b|granite/, 'repair & maintainance'],
  [/groc|mart|blinkit|zepto|swiggy|bigbasket|oil|atta|maida|rice|ice\b|dmart/, 'grocery'], [/veg|sabzi|fruit/, 'vegetable'],
  [/alcohol|liquor|beer|wine|xoalc/, 'alchohal purchase'], [/tanker/, 'water tanker'], [/bottle|bisleri/, 'water bottels'],
  [/petrol|diesel|deisel|\bpet\b|fuel|cab|uber|ola\b|rapido/, 'conveyance'], [/electric|goa electri/, 'electricity bill'],
  [/lawyer|legal|advocate|architect|\bca\b/, 'legal exp.'], [/stationery|xerox|print/, 'stationery'], [/charcoal/, 'tandoor charcoal'],
];

export type Suggest = { state: 'sure' | 'check' | 'ask' | 'transfer'; ledgerId: string | null; why: string };

/** Every payment out of the bank from the books start not booked or skipped, each with Bookr's suggestion. */
export async function toBook(db: DB, bid: string) {
  const heads = await oldHeadLedgers(db, bid);
  const bk = await books(db, bid);
  const startMs = istToMs(...(LEDGER_START.split('-').map(Number) as [number, number, number]));
  const rows = await all<Row & { account: string }>(db, `SELECT r.id, r.account_id, r.posted_at, r.day, r.description, r.amount_paise, r.kind, r.remark, r.vpa, a.name AS account
    FROM bank_rows r JOIN accounts a ON a.id = r.account_id
    WHERE r.business_id = ? AND r.direction = 'DR' AND r.posted_at >= ? AND NOT EXISTS (SELECT 1 FROM bank_row_books k WHERE k.bank_row_id = r.id)
    ORDER BY r.posted_at, r.rowid`, bid, startMs);
  // How each UPI ID and shop was booked before: old books (by head) and new (by ledger).
  const oldBooked = await all<{ vpa: string | null; remark: string | null; description: string; head_id: string | null; amount_paise: number }>(db,
    `SELECT r.vpa, r.remark, r.description, t.head_id, r.amount_paise FROM bank_rows r JOIN transactions t ON t.id = r.transaction_id
     WHERE r.business_id = ? AND r.direction = 'DR' AND r.status = 'booked' AND t.head_id IS NOT NULL`, bid);
  const newBooked = await all<{ vpa: string | null; remark: string | null; description: string; ledger_id: string; amount_paise: number }>(db,
    `SELECT r.vpa, r.remark, r.description, l.ledger_id, r.amount_paise FROM bank_row_books k JOIN bank_rows r ON r.id = k.bank_row_id
     JOIN voucher_lines l ON l.voucher_id = k.voucher_id AND l.dr_paise > 0
     WHERE k.business_id = ? AND (SELECT count(*) FROM voucher_lines x WHERE x.voucher_id = k.voucher_id AND x.dr_paise > 0) = 1`, bid);
  const past = new Map<string, { ledgers: Map<string, number>; paise: number; n: number }>();
  const note = (key: string | null, ledger: string | undefined, paise: number) => {
    if (!key || !ledger) return;
    const p = past.get(key) ?? { ledgers: new Map(), paise: 0, n: 0 };
    p.ledgers.set(ledger, (p.ledgers.get(ledger) ?? 0) + 1); p.paise += paise; p.n++;
    past.set(key, p);
  };
  const keyOf = (r: { vpa: string | null; remark: string | null; description: string }) => (r.vpa ? `vpa:${r.vpa.toLowerCase()}` : shopOf(r) ? `shop:${shopOf(r)}` : null);
  // The same ID can be paid for more than one thing (owner, 3 Dec: "sales" = Sales commission, "delhi" = Delhi interest): the remark picks.
  const remarkKey = (key: string | null, remark: string | null) => (key && remark?.trim() ? `${key}|r:${remark.trim().toLowerCase()}` : null);
  for (const r of oldBooked) { const k = keyOf(r), l = heads.ofHead.get(r.head_id!); note(k, l, r.amount_paise); note(remarkKey(k, r.remark), l, r.amount_paise); }
  for (const r of newBooked) { const k = keyOf(r); note(k, r.ledger_id, r.amount_paise); note(remarkKey(k, r.remark), r.ledger_id, r.amount_paise); }
  const rules = new Map((await all<{ match_kind: string; match_key: string; ledger_id: string }>(db, 'SELECT match_kind, match_key, ledger_id FROM ledger_rules WHERE business_id = ?', bid))
    .map((r) => [`${r.match_kind}:${r.match_key}`, r.ledger_id]));
  // Money to an own account: the other account's statement has the same amount in with the same reference, or the line names it.
  const others = await all<{ id: string; name: string; kind: string }>(db, "SELECT id, name, kind FROM accounts WHERE business_id = ? AND kind = 'bank'", bid);
  const credits = await all<{ account_id: string; amount_paise: number; posted_at: number; description: string }>(db,
    "SELECT account_id, amount_paise, posted_at, description FROM bank_rows WHERE business_id = ? AND direction = 'CR' AND posted_at >= ?", bid, startMs - 86_400_000);
  const STOP = new Set(['bank', 'private', 'limited', 'pvt', 'ltd', 'goa', 'inn', 'sons', 'huf', 'the', 'and']);
  const ownTo = (r: Row): string | null => {
    for (const a of others) {
      if (a.id === r.account_id) continue;
      const rf = refs(r.description);
      if (credits.some((c) => c.account_id === a.id && c.amount_paise === r.amount_paise && Math.abs(c.posted_at - r.posted_at) < 86_400_000 * 2
        && [...refs(c.description)].some((x) => rf.has(x)))) return a.id;
      const words = a.name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !STOP.has(w)).map((w) => w.slice(0, 5));
      const d = letters(r.description);
      if (/imps|neft|rtgs|mmt|inf\//i.test(r.description) && words.length >= 2 && words.filter((w) => d.includes(w)).length >= 2) return a.id;
    }
    return null;
  };
  const directors = await all<{ family: string; name: string }>(db, 'SELECT family, name FROM directors WHERE business_id = ?', bid);
  const upi = heads.byName.get('upi charges') ?? null;
  const bills = await openBills(db, bid);

  const items: { rowIds: string[]; accountId: string; account: string; bankLedgerId: string | null; day: string; at: number; paise: number; lines: number;
    paidTo: string; vpa: string | null; kind: string; key: string | null; s: Suggest }[] = [];
  const fees = new Map<string, (typeof items)[number]>();
  for (const r of rows) {
    const base = { accountId: r.account_id, account: r.account, bankLedgerId: bk.byAccount.get(r.account_id) ?? null, day: r.day, at: r.posted_at, kind: r.kind, vpa: r.vpa };
    if (r.kind === 'upi_fee') {
      const k = `${r.account_id}|${r.day}`;
      const f = fees.get(k);
      if (f) { f.rowIds.push(r.id); f.paise += r.amount_paise; f.lines++; f.paidTo = `${f.lines} lines · UPI charges`; continue; }
      const item = { ...base, rowIds: [r.id], paise: r.amount_paise, lines: 1, paidTo: '1 line · UPI charges', key: null,
        s: { state: upi ? 'sure' : 'ask', ledgerId: upi, why: 'UPI charges' } as Suggest };
      fees.set(k, item); items.push(item); continue;
    }
    const key = keyOf(r);
    const shop = shopOf(r);
    const paidTo = r.vpa ? (r.remark ?? 'UPI') : r.kind === 'card_purchase' ? `Card · ${shop?.toUpperCase() ?? ''}` : r.description.split('/').slice(0, 2).join(' · ');
    let s: Suggest = { state: 'ask', ledgerId: null, why: r.vpa && !r.remark ? 'no remark' : 'no clue' };
    const own = ownTo(r);
    const all_ = key ? past.get(key) : undefined;
    const byRemark = all_ && all_.ledgers.size > 1 ? past.get(remarkKey(key, r.remark) ?? '') : undefined;
    const p = byRemark ?? all_;
    const mixed = !!all_ && all_.ledgers.size > 1 && !byRemark;
    const text = `${r.remark ?? ''} ${r.description}`.toLowerCase();
    const dir = directors.find((d) => letters(text).includes(letters(d.name)) && letters(d.name).length >= 4);
    // A supplier bill booked and still open with this amount (from 7 days after to 60 days before the bill) is this payment.
    const bill = bills.find((b) => b.paise === r.amount_paise && b.day <= addDays(r.day, 7) && b.day >= addDays(r.day, -60));
    if (key && rules.has(key)) s = { state: 'sure', ledgerId: rules.get(key)!, why: bill?.ledger_id === rules.get(key) ? `your rule · bill ${bill!.ref ?? ''}`.trim() : 'your rule' };
    else if (bill) s = { state: 'check', ledgerId: bill.ledger_id, why: `bill ${bill.ref ?? ''} same amount`.replace('  ', ' ') };
    else if (own) s = { state: 'transfer', ledgerId: bk.byAccount.get(own) ?? null, why: 'own account' };
    else if (p) {
      const [ledgerId, n] = [...p.ledgers.entries()].sort((a, b) => b[1] - a[1])[0];
      const usual = Math.round(p.paise / p.n);
      const big = r.amount_paise > usual * 2;
      const what = `same ${r.vpa ? 'ID' : 'shop'}${byRemark ? ` "${(r.remark ?? '').trim().slice(0, 12)}"` : ''} ${n}×`;
      s = { state: mixed ? 'ask' : n >= 2 && !big ? 'sure' : 'check', ledgerId: mixed ? null : ledgerId,
        why: mixed ? `ID used for ${all_!.ledgers.size} ledgers` : big ? `${(r.amount_paise / usual).toFixed(1)}× usual ${Math.round(usual / 100).toLocaleString('en-IN')}` : what };
    } else if (dir) s = { state: 'check', ledgerId: heads.family.get(dir.family.toLowerCase()) ?? null, why: `name: ${dir.name}` };
    else {
      const w = WORDS.find(([re]) => re.test(text));
      const id = w ? heads.byName.get(w[1]) : undefined;
      if (id) s = { state: 'check', ledgerId: id, why: `"${(r.remark ?? shop ?? '').slice(0, 14)}"${r.vpa ? ' · new ID' : ''}` };
    }
    items.push({ ...base, rowIds: [r.id], paise: r.amount_paise, lines: 1, paidTo, key, s });
  }
  const ledgers = await all<{ id: string; name: string; grp: string; parentId: string | null }>(db, 'SELECT id, name, grp, parent_id AS parentId FROM ledgers WHERE business_id = ? ORDER BY name', bid);
  return { start: LEDGER_START, items, ledgers };
}

/** Supplier bills booked and still open, for Bank to book: a payment of the same amount is that bill. */
export async function openBills(db: DB, bid: string) {
  const bills = await all<{ ledger_id: string; supplier: string; ref: string | null; day: string; paise: number }>(db,
    `SELECT l.ledger_id, g.name AS supplier, v.ref, v.day, l.cr_paise AS paise FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id JOIN ledgers g ON g.id = l.ledger_id
     WHERE v.business_id = ? AND v.type = 'purchase' AND l.cr_paise > 0 AND g.grp = 'sundry_creditors' ORDER BY v.day`, bid);
  const bal = new Map((await all<{ ledger_id: string; b: number }>(db, `SELECT l.ledger_id, sum(l.cr_paise - l.dr_paise) AS b FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id
    WHERE l.business_id = ? AND g.grp = 'sundry_creditors' GROUP BY l.ledger_id`, bid)).map((r) => [r.ledger_id, r.b]));
  return bills.filter((b) => (bal.get(b.ledger_id) ?? 0) >= b.paise);
}

export class BookError extends Error {}

/** Books bank lines: one voucher per item, Dr the lines given, Cr the bank. A rule is saved when asked. */
export async function bookLines(db: DB, bid: string, userId: string, item: { rowIds: string[]; lines: { ledgerId: string; paise: number }[]; remember?: boolean; note?: string | null }) {
  if (!item.rowIds.length || item.rowIds.length > 60 || !item.lines.length || item.lines.length > 20) throw new BookError('Choose the bank lines and the ledgers.');
  const rows = await all<Row>(db, `SELECT r.id, r.account_id, r.posted_at, r.day, r.description, r.amount_paise, r.kind, r.remark, r.vpa FROM bank_rows r
    WHERE r.business_id = ? AND r.direction = 'DR' AND r.id IN (SELECT value FROM json_each(?))`, bid, JSON.stringify(item.rowIds));
  if (rows.length !== new Set(item.rowIds).size) throw new BookError('A bank line is not a payment of this business.');
  if (new Set(rows.map((r) => r.account_id)).size !== 1) throw new BookError('Book one bank account at a time.');
  if (await one(db, 'SELECT 1 FROM bank_row_books WHERE bank_row_id IN (SELECT value FROM json_each(?))', JSON.stringify(item.rowIds))) throw new BookError('A bank line is already booked.');
  const startMs = istToMs(...(LEDGER_START.split('-').map(Number) as [number, number, number]));
  if (rows.some((r) => r.posted_at < startMs)) throw new BookError('The new books start on 1 Dec 2026.');
  const total = rows.reduce((s, r) => s + r.amount_paise, 0);
  if (item.lines.some((l) => !Number.isSafeInteger(l.paise) || l.paise <= 0)) throw new BookError('Each amount is above zero.');
  if (item.lines.reduce((s, l) => s + l.paise, 0) !== total) throw new BookError('The ledgers do not add up to the bank lines.');
  const bk = await books(db, bid);
  const bank = bk.byAccount.get(rows[0].account_id);
  if (!bank) throw new BookError('This bank account has no ledger.');
  const ls = await all<{ id: string; grp: string; account_id: string | null }>(db, 'SELECT id, grp, account_id FROM ledgers WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))', bid, JSON.stringify(item.lines.map((l) => l.ledgerId)));
  if (ls.length !== new Set(item.lines.map((l) => l.ledgerId)).size) throw new BookError('A ledger is not of this business.');
  if (item.lines.some((l) => l.ledgerId === bank)) throw new BookError('Choose a ledger other than this bank.');
  const contra = ls.every((l) => l.grp === 'bank' || l.grp === 'cash');
  const r0 = rows.sort((a, b) => a.posted_at - b.posted_at)[0];
  const id = newId();
  const t = now();
  const narration = rows.length > 1 ? `${rows.length} bank lines · ${r0.kind === 'upi_fee' ? 'UPI charges' : r0.description.slice(0, 60)}`
    : [r0.remark, r0.vpa ?? shopOf(r0)].filter(Boolean).join(' · ') || r0.description.slice(0, 80);
  const batch = [
    stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'bank', ?, ?, ?, ?)`, id, bid, r0.day, contra ? 'contra' : 'payment', null, (item.note ? `${narration} · ${item.note}` : narration).slice(0, 200), r0.id, userId, t, t),
    ...item.lines.map((l) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, ?, 0)', newId(), id, bid, l.ledgerId, l.paise)),
    stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, 0, ?)', newId(), id, bid, bank, total),
    ...rows.map((r) => stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, done_by, done_at) VALUES (?, ?, ?, ?, ?)', r.id, bid, id, userId, t)),
  ];
  // A transfer to an own account: the same amount and reference coming into it is the same money, booked by this voucher too (4 Dec 2026).
  if (contra && rows.length === 1 && ls.length === 1 && ls[0].account_id) {
    const rf = [...refs(r0.description)];
    const pair = rf.length ? await one<{ id: string }>(db, `SELECT r.id FROM bank_rows r WHERE r.business_id = ? AND r.account_id = ? AND r.direction = 'CR' AND r.amount_paise = ?
      AND abs(r.posted_at - ?) < 172800000 AND (SELECT count(*) FROM json_each(?) j WHERE instr(r.description, j.value) > 0) > 0
      AND NOT EXISTS (SELECT 1 FROM bank_row_books k WHERE k.bank_row_id = r.id) LIMIT 1`, bid, ls[0].account_id, r0.amount_paise, r0.posted_at, JSON.stringify(rf)) : null;
    if (pair) batch.push(stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, done_by, done_at) VALUES (?, ?, ?, ?, ?)', pair.id, bid, id, userId, t));
  }
  // "Next time, this UPI ID / shop is this ledger": one line, one ledger.
  if (item.remember && rows.length === 1 && item.lines.length === 1) {
    const kind = r0.vpa ? 'vpa' : 'shop';
    const key = r0.vpa?.toLowerCase() ?? shopOf(r0);
    if (key) batch.push(stmt(db, `INSERT INTO ledger_rules (business_id, match_kind, match_key, ledger_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (business_id, match_kind, match_key) DO UPDATE SET ledger_id = excluded.ledger_id, created_by = excluded.created_by, created_at = excluded.created_at`,
      bid, kind, key, item.lines[0].ledgerId, userId, t));
  }
  try { await db.batch(batch); }
  catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new BookError('A bank line is already booked.'); throw e; }
  return id;
}

/** Skips a bank line (not to be booked), with a note. */
export async function skipLine(db: DB, bid: string, userId: string, rowId: string, note: string) {
  const r = await one(db, "SELECT 1 FROM bank_rows WHERE id = ? AND business_id = ? AND direction = 'DR'", rowId, bid);
  if (!r) throw new BookError('No such bank line.');
  try { await stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, note, done_by, done_at) VALUES (?, ?, NULL, ?, ?, ?)', rowId, bid, note, userId, now()).run(); }
  catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new BookError('This bank line is already booked or skipped.'); throw e; }
}

/** Undoes a booking or skip: the voucher goes (with every line it covered), or the skip. */
export async function undoLine(db: DB, bid: string, rowId: string) {
  const k = await one<{ voucher_id: string | null }>(db, 'SELECT voucher_id FROM bank_row_books WHERE bank_row_id = ? AND business_id = ?', rowId, bid);
  if (!k) throw new BookError('This bank line is not booked.');
  if (k.voucher_id && !(await one(db, "SELECT 1 FROM vouchers WHERE id = ? AND source_kind = 'bank'", k.voucher_id))) throw new BookError('Booked from the UPI statement of its shift: undo it there.');
  if (k.voucher_id) await db.batch([stmt(db, 'DELETE FROM bank_row_books WHERE voucher_id = ?', k.voucher_id), stmt(db, "DELETE FROM vouchers WHERE id = ? AND business_id = ? AND source_kind = 'bank'", k.voucher_id, bid)]);
  else await stmt(db, 'DELETE FROM bank_row_books WHERE bank_row_id = ?', rowId).run();
}

/** Lines booked or skipped from a day on, newest first, for Undo. */
export async function doneLines(db: DB, bid: string, limit = 60) {
  return all<{ rowId: string; day: string; paise: number; description: string; voucherId: string | null; note: string | null; ledgers: string | null; at: number; bankLedgerId: string | null }>(db,
    `SELECT k.bank_row_id AS rowId, r.day, r.amount_paise AS paise, r.description, k.voucher_id AS voucherId, k.note, k.done_at AS at,
       (SELECT b.id FROM ledgers b WHERE b.business_id = k.business_id AND b.account_id = r.account_id LIMIT 1) AS bankLedgerId,
       (SELECT group_concat(g.name, ' + ') FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = k.voucher_id AND l.dr_paise > 0) AS ledgers
     FROM bank_row_books k JOIN bank_rows r ON r.id = k.bank_row_id WHERE k.business_id = ? ORDER BY k.done_at DESC, r.posted_at DESC LIMIT ?`, bid, limit);
}
