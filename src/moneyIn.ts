/**
 * Book bank · Money in (owner, 4 Dec 2026, mock approved): money into the bank other than guest UPI (guest UPI is booked
 * from each shift's UPI statement). Nothing is booked by itself: Bookr suggests, a person books.
 *
 * - Card settlement → Card to clear (Sure). Yes Bank QR "UPI Collection Settlement" → UPI to clear (Sure).
 * - The same amount and reference leaving another own account → a Contra; both lines are marked booked.
 * - A party paid in before (rule or past booking, e.g. MakeMyTrip by NEFT) → that ledger (Sure from twice, else Check).
 * - A director's name → the family's capital account (Check). Anything else → Suspense (Ask).
 * - Book: a Receipt voucher (Dr the bank, Cr the ledgers), or a Contra when the other side is an own bank or cash.
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { LEDGER_START, books } from './ledger';
import { istToMs, shiftWindow } from './time';
import { oldHeadLedgers } from './bankBook';
import { RoomMsgError, otaKey, otaPayoutLines, payoutFor } from './roomSales';

type Row = { id: string; account_id: string; posted_at: number; day: string; description: string; amount_paise: number; kind: string; remark: string | null; vpa: string | null };
export type InSuggest = { state: 'sure' | 'check' | 'ask' | 'transfer'; ledgerId: string | null; why: string; pairRowId?: string | null; payoutRef?: string | null };
export class MoneyInError extends Error {}

const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
const refs = (s: string) => new Set(s.match(/\d{12}/g) ?? []);
const NOISE = /^(neft|imps|rtgs|inf|inft|upi|mmt|ib|cms|ach|nach|by|to|from|transfer|trf|cr|dr|ref|utr|xx+)$/i;
const startMs = () => istToMs(...(LEDGER_START.split('-').map(Number) as [number, number, number]));
/** Guest UPI after midnight of the books start, before its 8 am shift close, is the old shift's: booked here, not in a statement. */
const firstShift = () => shiftWindow(LEDGER_START).from;

/** Who paid in, from the statement line ("NEFT/N123/MAKEMYTRIP INDIA PVT LTD/…" → "makemytrip india pvt ltd"). */
export function partyOf(r: { description: string; vpa: string | null }): string | null {
  if (r.vpa) return `vpa:${r.vpa.toLowerCase()}`;
  const parts = r.description.split(/[/\-:]/).map((p) => p.trim()).filter((p) => letters(p).length >= 4 && !NOISE.test(p) && !/\d{6,}/.test(p) && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(p));
  const best = parts.sort((a, b) => letters(b).length - letters(a).length)[0];
  return best ? `shop:${best.toLowerCase().replace(/\s+/g, ' ').slice(0, 60)}` : null;
}

/** Every line into the bank from the books start, other than guest UPI, not booked or skipped, each with Bookr's suggestion. */
export async function moneyIn(db: DB, bid: string) {
  await oldHeadLedgers(db, bid); // the family capital accounts
  const bk = await books(db, bid);
  const s0 = startMs();
  const rows = await all<Row & { account: string }>(db, `SELECT r.id, r.account_id, r.posted_at, r.day, r.description, r.amount_paise, r.kind, r.remark, r.vpa, a.name AS account
    FROM bank_rows r JOIN accounts a ON a.id = r.account_id
    WHERE r.business_id = ? AND r.direction = 'CR' AND r.kind <> 'upi_in' AND r.posted_at >= ? AND NOT EXISTS (SELECT 1 FROM bank_row_books k WHERE k.bank_row_id = r.id)
    ORDER BY r.posted_at, r.rowid`, bid, s0);
  const debits = await all<{ id: string; account_id: string; amount_paise: number; posted_at: number; description: string; booked: number }>(db,
    `SELECT r.id, r.account_id, r.amount_paise, r.posted_at, r.description, EXISTS (SELECT 1 FROM bank_row_books k WHERE k.bank_row_id = r.id) AS booked
     FROM bank_rows r WHERE r.business_id = ? AND r.direction = 'DR' AND r.posted_at >= ?`, bid, s0 - 2 * 86_400_000);
  const accounts = await all<{ id: string; name: string }>(db, "SELECT id, name FROM accounts WHERE business_id = ? AND kind = 'bank'", bid);
  const STOP = new Set(['bank', 'private', 'limited', 'pvt', 'ltd', 'goa', 'inn', 'sons', 'huf', 'the', 'and']);
  const ownFrom = (r: Row) => {
    const rf = refs(r.description);
    const d = debits.find((x) => x.account_id !== r.account_id && x.amount_paise === r.amount_paise && Math.abs(x.posted_at - r.posted_at) < 2 * 86_400_000
      && [...refs(x.description)].some((f) => rf.has(f)));
    if (d) return { accountId: d.account_id, pair: d.booked ? null : d.id };
    for (const a of accounts) {
      if (a.id === r.account_id) continue;
      const words = a.name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !STOP.has(w)).map((w) => w.slice(0, 5));
      const dl = letters(r.description);
      if (/imps|neft|rtgs|inf\//i.test(r.description) && words.length >= 2 && words.filter((w) => dl.includes(w)).length >= 2) return { accountId: a.id, pair: null };
    }
    return null;
  };
  const rules = new Map((await all<{ match_kind: string; match_key: string; ledger_id: string }>(db, 'SELECT match_kind, match_key, ledger_id FROM ledger_rules WHERE business_id = ?', bid))
    .map((r) => [`${r.match_kind}:${r.match_key}`, r.ledger_id]));
  // How each party was booked before: money in booked in the new books with one ledger credited.
  const past = new Map<string, Map<string, number>>();
  for (const p of await all<{ description: string; vpa: string | null; ledger_id: string }>(db,
    `SELECT r.description, r.vpa, l.ledger_id FROM bank_row_books k JOIN bank_rows r ON r.id = k.bank_row_id JOIN voucher_lines l ON l.voucher_id = k.voucher_id AND l.cr_paise > 0
     WHERE k.business_id = ? AND r.direction = 'CR' AND r.kind <> 'upi_in' AND (SELECT count(*) FROM voucher_lines x WHERE x.voucher_id = k.voucher_id AND x.cr_paise > 0) = 1`, bid)) {
    const key = partyOf(p);
    if (!key) continue;
    const m = past.get(key) ?? new Map<string, number>();
    m.set(p.ledger_id, (m.get(p.ledger_id) ?? 0) + 1);
    past.set(key, m);
  }
  const directors = await all<{ family: string; name: string }>(db, 'SELECT family, name FROM directors WHERE business_id = ?', bid);
  const items: { rowIds: string[]; accountId: string; account: string; bankLedgerId: string | null; day: string; at: number; paise: number; kind: string;
    paidBy: string; description: string; key: string | null; s: InSuggest }[] = [];
  // The old shift's guest UPI: one line per account, Sure, to UPI to clear (the opening has it).
  const oldUpi = await all<Row & { account: string }>(db, `SELECT r.id, r.account_id, r.posted_at, r.day, r.description, r.amount_paise, r.kind, r.remark, r.vpa, a.name AS account
    FROM bank_rows r JOIN accounts a ON a.id = r.account_id WHERE r.business_id = ? AND r.direction = 'CR' AND r.kind = 'upi_in' AND r.posted_at >= ? AND r.posted_at < ?
      AND NOT EXISTS (SELECT 1 FROM bank_row_books k WHERE k.bank_row_id = r.id) ORDER BY r.posted_at`, bid, s0, firstShift());
  for (const acct of [...new Set(oldUpi.map((r) => r.account_id))]) {
    const rs = oldUpi.filter((r) => r.account_id === acct);
    const hm = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(11, 16);
    items.push({ rowIds: rs.map((r) => r.id), accountId: acct, account: rs[0].account, bankLedgerId: bk.byAccount.get(acct) ?? null, day: rs[0].day, at: rs[0].posted_at,
      paise: rs.reduce((a, r) => a + r.amount_paise, 0), kind: 'upi_in', paidBy: 'UPI from guests · the shift before the books start',
      description: `${rs.length} payment${rs.length > 1 ? 's' : ''}, ${hm(rs[0].posted_at)} to ${hm(rs[rs.length - 1].posted_at)}`, key: null,
      s: { state: 'sure', ledgerId: bk.sys.upi_clear, why: 'after midnight, before the 8 am close: the old shift' } });
  }
  // OTA payouts (4 Dec 2026): the POS sends each with its breakdown per booking; booked from it, Cr the OTA's debtor at gross.
  const payouts = new Map<string, Awaited<ReturnType<typeof payoutFor>>>();
  for (const r of rows) if (/make\s*my\s*trip|goibibo|ibibo|clear\s*trip/i.test(r.description) || r.amount_paise >= 100_000) {
    const p = await payoutFor(db, bid, r);
    if (p) payouts.set(r.id, p);
  }
  items.push(...rows.map((r) => {
    const key = partyOf(r);
    const own = ownFrom(r);
    const p = key ? past.get(key) : undefined;
    const dir = directors.find((d) => letters(d.name).length >= 4 && letters(r.description).includes(letters(d.name)));
    let s: InSuggest = { state: 'ask', ledgerId: bk.sys.suspense ?? null, why: 'no clue · Suspense for now' };
    if (r.kind === 'card_settlement') s = { state: 'sure', ledgerId: bk.sys.card_clear, why: 'card settlement' };
    else if (/collection settlement/i.test(r.description)) s = { state: 'sure', ledgerId: bk.sys.upi_clear, why: 'UPI QR settlement' };
    else if (payouts.get(r.id)) {
      const p = payouts.get(r.id)!;
      s = { state: p.utrMatch && !p.odd ? 'sure' : 'check', ledgerId: bk.sys[otaKey(p.ota) ?? 'suspense'] ?? null, payoutRef: p.ref,
        why: `${p.ota} payout · ${p.bookings} booking${p.bookings === 1 ? '' : 's'} from the POS${p.utrMatch ? '' : ' · same ₹, check the date'}${p.odd ? ' · a line with no breakdown or not a booking' : ''}` };
    } else if (own) s = { state: 'transfer', ledgerId: bk.byAccount.get(own.accountId) ?? null, why: own.pair ? 'own account · both lines booked' : 'own account', pairRowId: own.pair };
    else if (key && rules.has(key)) s = { state: 'sure', ledgerId: rules.get(key)!, why: 'your rule' };
    else if (otaKey(r.description)) s = { state: 'check', ledgerId: bk.sys[otaKey(r.description)!] ?? null, why: 'OTA payout · none in the POS yet: books net to the debtor' };
    else if (p) {
      const [ledgerId, n] = [...p.entries()].sort((a, b) => b[1] - a[1])[0];
      s = p.size > 1 ? { state: 'ask', ledgerId: null, why: `party booked to ${p.size} ledgers` } : { state: n >= 2 ? 'sure' : 'check', ledgerId, why: `same party ${n}×` };
    } else if (dir) s = { state: 'check', ledgerId: bk.sys[`family:${dir.family.toLowerCase()}`] ?? null, why: `name: ${dir.name} · loan or director money?` };
    const party = key?.replace(/^(vpa|shop):/, '') ?? r.description.slice(0, 40);
    return { rowIds: [r.id], accountId: r.account_id, account: r.account, bankLedgerId: bk.byAccount.get(r.account_id) ?? null, day: r.day, at: r.posted_at,
      paise: r.amount_paise, kind: r.kind, paidBy: party, description: r.description, key, s };
  }));
  const ledgers = await all<{ id: string; name: string; grp: string; parentId: string | null }>(db, 'SELECT id, name, grp, parent_id AS parentId FROM ledgers WHERE business_id = ? ORDER BY name', bid);
  return { start: LEDGER_START, items, ledgers };
}

/** Books one line of money in: Dr the bank, Cr the ledgers given. A Contra marks the paired line out of the other account too. */
export async function bookIn(db: DB, bid: string, userId: string, item: { rowIds: string[]; lines: { ledgerId: string; paise: number }[]; remember?: boolean; pairRowId?: string | null; payoutRef?: string | null }) {
  const ids = [...new Set(item.rowIds)];
  if (!ids.length || ids.length > 200) throw new MoneyInError('Choose the bank lines.');
  const rows = await all<Row>(db, `SELECT id, account_id, posted_at, day, description, amount_paise, kind, remark, vpa FROM bank_rows
    WHERE business_id = ? AND direction = 'CR' AND id IN (SELECT value FROM json_each(?)) ORDER BY posted_at`, bid, JSON.stringify(ids));
  if (rows.length !== ids.length) throw new MoneyInError('No such bank line.');
  if (rows.some((x) => x.posted_at < startMs())) throw new MoneyInError('The new books start on 1 Dec 2026.');
  if (rows.some((x) => x.kind === 'upi_in' && x.posted_at >= firstShift())) throw new MoneyInError('Guest UPI is booked from the shift statement.');
  if (rows.length > 1 && (rows.some((x) => x.kind !== 'upi_in') || new Set(rows.map((x) => x.account_id)).size > 1)) throw new MoneyInError('Book one line at a time.');
  const r = { ...rows[0], amount_paise: rows.reduce((a, x) => a + x.amount_paise, 0) };
  if (await one(db, 'SELECT 1 FROM bank_row_books WHERE bank_row_id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))) throw new MoneyInError('A bank line is already booked.');
  if (item.payoutRef) return bookPayout(db, bid, userId, r, rows.length, item.payoutRef);
  if (!item.lines.length || item.lines.length > 20 || item.lines.some((l) => !Number.isSafeInteger(l.paise) || l.paise <= 0)) throw new MoneyInError('Each amount is above zero.');
  if (item.lines.reduce((s, l) => s + l.paise, 0) !== r.amount_paise) throw new MoneyInError('The ledgers do not add up to the bank line.');
  const bk = await books(db, bid);
  const bank = bk.byAccount.get(r.account_id);
  if (!bank) throw new MoneyInError('This bank account has no ledger.');
  const ls = await all<{ id: string; grp: string; account_id: string | null }>(db, 'SELECT id, grp, account_id FROM ledgers WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))',
    bid, JSON.stringify(item.lines.map((l) => l.ledgerId)));
  if (ls.length !== new Set(item.lines.map((l) => l.ledgerId)).size) throw new MoneyInError('A ledger is not of this business.');
  if (ls.some((l) => l.id === bank)) throw new MoneyInError('Choose a ledger other than this bank.');
  const contra = ls.every((l) => l.grp === 'bank' || l.grp === 'cash');
  let pair: { id: string } | null = null;
  if (item.pairRowId) {
    if (!contra || ls.length !== 1) throw new MoneyInError('Only a transfer from an own account books both lines.');
    pair = await one<{ id: string }>(db, `SELECT id FROM bank_rows WHERE id = ? AND business_id = ? AND direction = 'DR' AND account_id = ? AND amount_paise = ?`,
      item.pairRowId, bid, ls[0].account_id ?? '', r.amount_paise);
    if (!pair) throw new MoneyInError('The line out of the other account does not match.');
  }
  const id = newId(), t = now();
  const narration = rows.length > 1 ? `UPI from guests · the shift before the books start · ${rows.length} lines` : [r.remark, r.description.slice(0, 90)].filter(Boolean).join(' · ');
  const batch = [
    stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, 'bank', ?, ?, ?, ?)`, id, bid, r.day, contra ? 'contra' : 'receipt', narration.slice(0, 200), r.id, userId, t, t),
    stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, ?, 0)', newId(), id, bid, bank, r.amount_paise),
    ...item.lines.map((l) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, 0, ?)', newId(), id, bid, l.ledgerId, l.paise)),
    ...rows.map((x) => stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, done_by, done_at) VALUES (?, ?, ?, ?, ?)', x.id, bid, id, userId, t)),
  ];
  if (pair) batch.push(stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, done_by, done_at) VALUES (?, ?, ?, ?, ?)', pair.id, bid, id, userId, t));
  const key = rows.length === 1 ? partyOf(r) : null;
  if (item.remember && item.lines.length === 1 && !contra && key) {
    const [kind, k] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    batch.push(stmt(db, `INSERT INTO ledger_rules (business_id, match_kind, match_key, ledger_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (business_id, match_kind, match_key) DO UPDATE SET ledger_id = excluded.ledger_id, created_by = excluded.created_by, created_at = excluded.created_at`,
      bid, kind, k, item.lines[0].ledgerId, userId, t));
  }
  try { await db.batch(batch); }
  catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new MoneyInError('A bank line is already booked.'); throw e; }
  return id;
}

export async function skipIn(db: DB, bid: string, userId: string, rowId: string, note: string) {
  if (!(await one(db, "SELECT 1 FROM bank_rows WHERE id = ? AND business_id = ? AND direction = 'CR' AND (kind <> 'upi_in' OR posted_at < ?)", rowId, bid, firstShift()))) throw new MoneyInError('No such bank line.');
  try { await stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, note, done_by, done_at) VALUES (?, ?, NULL, ?, ?, ?)', rowId, bid, note, userId, now()).run(); }
  catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new MoneyInError('This bank line is already booked or skipped.'); throw e; }
}

/** Money in booked or skipped, newest first, for Undo (undo itself is the Money out undo: it works on any bank line). */
export async function doneIn(db: DB, bid: string, limit = 500) {
  return all<{ rowId: string; day: string; paise: number; description: string; voucherId: string | null; note: string | null; ledgers: string | null; at: number; bankLedgerId: string | null }>(db,
    `SELECT k.bank_row_id AS rowId, r.day, r.amount_paise AS paise, r.description, k.voucher_id AS voucherId, k.note, k.done_at AS at,
       (SELECT b.id FROM ledgers b WHERE b.business_id = k.business_id AND b.account_id = r.account_id LIMIT 1) AS bankLedgerId,
       (SELECT group_concat(g.name, ' + ') FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = k.voucher_id AND l.cr_paise > 0) AS ledgers
     FROM bank_row_books k JOIN bank_rows r ON r.id = k.bank_row_id
     WHERE k.business_id = ? AND r.direction = 'CR' AND (r.kind <> 'upi_in' OR r.posted_at < ?) ORDER BY k.done_at DESC, r.posted_at DESC LIMIT ?`, bid, firstShift(), limit);
}

/** Books an OTA payout from the POS's breakdown: Dr the bank (net), commission, GST on it, TCS, TDS; Cr the OTA's debtor per booking. */
async function bookPayout(db: DB, bid: string, userId: string, r: Row, count: number, ref: string) {
  if (count !== 1) throw new MoneyInError('Book one line at a time.');
  const bk = await books(db, bid);
  const bank = bk.byAccount.get(r.account_id);
  if (!bank) throw new MoneyInError('This bank account has no ledger.');
  let built: Awaited<ReturnType<typeof otaPayoutLines>>;
  try { built = await otaPayoutLines(db, bid, ref, r.amount_paise, bk); } catch (e) { if (e instanceof RoomMsgError) throw new MoneyInError(e.message); throw e; }
  const id = newId(), t = now();
  const batch = [
    stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, 'receipt', NULL, ?, 'bank', ?, ?, ?, ?)`, id, bid, r.day, `${built.ota} payout · ${built.n} bookings · ${r.description.slice(0, 80)}`.slice(0, 200), r.id, userId, t, t),
    stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, ?, 0)', newId(), id, bid, bank, r.amount_paise),
    ...built.lines.map((l) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise, party, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      newId(), id, bid, l.ledger, l.dr, l.cr, l.party ?? null, l.note ?? null)),
    stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, done_by, done_at) VALUES (?, ?, ?, ?, ?)', r.id, bid, id, userId, t),
    ...built.refs.map((x) => stmt(db, 'UPDATE pos_ota_payouts SET voucher_id = ? WHERE business_id = ? AND ref = ? AND voucher_id IS NULL', id, bid, x)),
  ];
  try { await db.batch(batch); }
  catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new MoneyInError('A bank line is already booked.'); throw e; }
  return id;
}
