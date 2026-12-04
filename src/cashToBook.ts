/**
 * Cash to book (owner, 4 Dec 2026, as the approved mock): cash paid out of the POS drawer (cash book expenses and money
 * taken out, from the books start) booked into the new books the way bank lines are. Nothing is booked by itself: Bookr
 * suggests, a person books. A Payment voucher, Dr the ledgers, Cr Cash (counter); a Contra when the other side is a bank
 * or cash ledger.
 *
 * Suggestion, first that fits:
 * - money taken out: a director's name in it → that family's withdrawals (Directors); else Directors with no ledger;
 * - a saved rule for the POS head and a word in the note → Sure;
 * - how the same head and note word were booked before: twice or more and not over twice the usual → Sure, else Check;
 * - a director's name in the note → the family's withdrawals (Directors);
 * - a word in the note pointing to a ledger (as in Bank to book, or a ledger's own name) → Check, unless it is the
 *   POS head's own ledger → Sure;
 * - the POS head is a ledger's name (Groceries = Grocery) → Sure;
 * - else Ask.
 * The same amount with the same name within two days is flagged and never Sure.
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { LEDGER_START, books, tidyName } from './ledger';
import { WORDS, oldHeadLedgers, type Suggest } from './bankBook';
import { addDays } from './time';

export type CashState = Suggest['state'] | 'own';
const OUT_KINDS = ['expense', 'taken_out'];
const STOP = new Set(['sir', 'from', 'with', 'the', 'and', 'for', 'paid', 'cash', 'given', 'taken', 'out', 'bill', 'other', 'madam', 'mam', 'ji', 'bhai']);
const noteWords = (s: string | null) => [...new Set((s ?? '').toLowerCase().match(/[a-z]{3,}/g) ?? [])].filter((w) => !STOP.has(w));
const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
/** "Groceries" and "Grocery" are one name. */
const stem = (s: string) => letters(s).replace(/ies$/, 'y').replace(/(es|s)$/, '');
const rupees = (p: number) => Math.round(p / 100).toLocaleString('en-IN');
const dayShort = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

type Entry = { entry_id: string; shift_day: string; at: number; kind: string; head: string | null; person: string | null; amount_paise: number; note: string | null; by_name: string };

/** The word of a note a rule keys on: the first word that is not a joining word. */
export const keyWord = (note: string | null) => noteWords(note).find((w) => w.length > 3) ?? noteWords(note)[0] ?? null;

/** Every cash entry paid out from the books start not booked or skipped, each with Bookr's suggestion. */
export async function cashToBook(db: DB, bid: string) {
  const heads = await oldHeadLedgers(db, bid);
  const bk = await books(db, bid);
  const rows = await all<Entry>(db, `SELECT e.entry_id, e.shift_day, e.at, e.kind, e.head, e.person, e.amount_paise, e.note, e.by_name FROM pos_cash_entries e
    WHERE e.business_id = ? AND e.shift_day >= ? AND e.kind IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM cash_entry_books k WHERE k.business_id = e.business_id AND k.entry_id = e.entry_id)
    ORDER BY e.shift_day, e.at`, bid, LEDGER_START, JSON.stringify(OUT_KINDS));
  const ledgers = await all<{ id: string; name: string; grp: string; parentId: string | null; system_key: string | null; account_id: string | null }>(db,
    'SELECT id, name, grp, parent_id AS parentId, system_key, account_id FROM ledgers WHERE business_id = ? ORDER BY name', bid);
  // How each head and note word was booked before (one ledger per voucher only).
  const booked = await all<{ head: string | null; note: string | null; ledger_id: string; paise: number }>(db,
    `SELECT e.head, e.note, l.ledger_id, e.amount_paise AS paise FROM cash_entry_books k JOIN pos_cash_entries e ON e.business_id = k.business_id AND e.entry_id = k.entry_id
     JOIN voucher_lines l ON l.voucher_id = k.voucher_id AND l.dr_paise > 0
     WHERE k.business_id = ? AND (SELECT count(*) FROM voucher_lines x WHERE x.voucher_id = k.voucher_id AND x.dr_paise > 0) = 1`, bid);
  const past = new Map<string, { ledgers: Map<string, number>; paise: number; n: number }>();
  for (const b of booked) for (const w of noteWords(b.note)) {
    const k = `${(b.head ?? '').trim().toLowerCase()}|${w}`;
    const p = past.get(k) ?? { ledgers: new Map(), paise: 0, n: 0 };
    p.ledgers.set(b.ledger_id, (p.ledgers.get(b.ledger_id) ?? 0) + 1); p.paise += b.paise; p.n++;
    past.set(k, p);
  }
  const rules = new Map((await all<{ head: string; word: string; ledger_id: string }>(db, 'SELECT head, word, ledger_id FROM cash_rules WHERE business_id = ?', bid))
    .map((r) => [`${r.head}|${r.word}`, r.ledger_id]));
  const directors = await all<{ family: string; name: string }>(db, 'SELECT family, name FROM directors WHERE business_id = ?', bid);
  // Ledgers a note word can name: the user's own (not bank, cash or Bookr's), by a word of four letters or more.
  const named = ledgers.filter((l) => !l.account_id && !l.system_key);
  const GENERIC = new Set(['exp', 'expense', 'expenses', 'purchase', 'charges', 'bill', 'other', 'family', 'capital', 'withdrawals']);
  const byNoteWord = (ws: string[]) => {
    for (const w of ws) {
      const hit = WORDS.find(([re]) => re.test(w));
      const id = hit ? heads.byName.get(hit[1]) : undefined;
      if (id) return { id, w };
    }
    for (const w of ws.filter((x) => x.length >= 4 && !GENERIC.has(x))) {
      const l = named.find((x) => (x.name.toLowerCase().match(/[a-z]+/g) ?? []).some((n) => n.length >= 4 && !GENERIC.has(n) && (n === w || stem(n) === stem(w))));
      if (l) return { id: l.id, w };
    }
    return null;
  };
  const byHead = (head: string) => { const s = stem(head); return s.length >= 4 ? named.find((l) => stem(l.name) === s) ?? null : null; };
  const dirIn = (text: string) => directors.find((d) => letters(d.name).length >= 4 && letters(text).includes(letters(d.name)));
  const all_ = await all<{ entry_id: string; shift_day: string; amount_paise: number; note: string | null }>(db,
    'SELECT entry_id, shift_day, amount_paise, note FROM pos_cash_entries WHERE business_id = ? AND shift_day >= ? AND kind IN (SELECT value FROM json_each(?))',
    bid, addDays(LEDGER_START, -2), JSON.stringify(OUT_KINDS));

  const items = rows.map((e) => {
    const head = (e.head ?? '').trim();
    const ws = noteWords(`${e.note ?? ''} ${e.person ?? ''}`);
    const text = `${e.note ?? ''} ${e.person ?? ''}`;
    const dir = dirIn(text);
    const fam = dir ? heads.family.get(dir.family.toLowerCase()) ?? null : null;
    let s: { state: CashState; ledgerId: string | null; why: string } = { state: 'ask', ledgerId: null, why: head ? `head ${head} · no clue` : 'no clue' };
    if (e.kind === 'taken_out') s = { state: 'own', ledgerId: fam, why: dir ? `taken out · name: ${dir.name}` : 'taken out: choose whose' };
    else {
      const rule = ws.map((w) => rules.get(`${head.toLowerCase()}|${w}`)).find(Boolean);
      const pk = ws.map((w) => [w, past.get(`${head.toLowerCase()}|${w}`)] as const).filter(([, p]) => p && p.ledgers.size === 1).sort((a, b) => b[1]!.n - a[1]!.n)[0];
      const nw = byNoteWord(ws), hl = head ? byHead(head) : null;
      if (rule) s = { state: 'sure', ledgerId: rule, why: 'your rule' };
      else if (pk) {
        const [w, p] = pk as [string, { ledgers: Map<string, number>; paise: number; n: number }];
        const [ledgerId, n] = [...p.ledgers.entries()][0];
        const usual = Math.round(p.paise / p.n), big = e.amount_paise > usual * 2;
        s = { state: n >= 2 && !big ? 'sure' : 'check', ledgerId, why: big ? `${(e.amount_paise / usual).toFixed(1)}× usual ${rupees(usual)}` : `"${w}" booked this way ${n}×` };
      } else if (dir) s = { state: 'own', ledgerId: fam, why: `name: ${dir.name}` };
      else if (nw && hl && nw.id === hl.id) s = { state: 'sure', ledgerId: hl.id, why: `POS head ${head} = ${hl.name}` };
      else if (nw) s = { state: 'check', ledgerId: nw.id, why: `"${nw.w}" in the note${head ? `, head ${head}` : ''}` };
      else if (hl) s = { state: 'sure', ledgerId: hl.id, why: `POS head ${head} = ${hl.name}` };
      else if (ws.length && ws.length <= 2 && (e.note ?? '').length <= 24) s = { state: 'ask', ledgerId: null, why: `no ${tidyName(e.note ?? '')} ledger yet` };
    }
    // Same amount and a shared name word within two days: maybe entered twice.
    const twin = all_.find((o) => o.entry_id !== e.entry_id && o.amount_paise === e.amount_paise && Math.abs(Date.parse(o.shift_day) - Date.parse(e.shift_day)) <= 2 * 86_400_000
      && noteWords(o.note).some((w) => ws.includes(w)));
    if (twin) { s.why += ` · same ₹${rupees(e.amount_paise)} on ${dayShort(twin.shift_day)}`; if (s.state === 'sure') s.state = 'check'; }
    return { rowIds: [e.entry_id], day: e.shift_day, at: e.at, paise: e.amount_paise, lines: 1, kind: e.kind, head: head || null,
      paidTo: e.kind === 'taken_out' ? `Taken out${text.trim() ? ` · ${text.trim()}` : ''}` : (e.note?.trim() || head || 'Cash paid'),
      by: e.by_name, key: e.kind === 'expense' ? keyWord(e.note) : null, s };
  });
  return { start: LEDGER_START, cashLedgerId: bk.sys.cash_counter, items, ledgers: ledgers.map(({ id, name, grp, parentId }) => ({ id, name, grp, parentId })) };
}

export class CashBookError extends Error {}

/** Books one cash entry: a voucher, Dr the lines given, Cr Cash (counter). A rule is saved when asked. */
export async function bookCash(db: DB, bid: string, userId: string, item: { rowIds: string[]; lines: { ledgerId: string; paise: number }[]; remember?: boolean }) {
  if (item.rowIds.length !== 1 || !item.lines.length || item.lines.length > 20) throw new CashBookError('Book one cash line at a time, with its ledgers.');
  const e = await one<Entry>(db, `SELECT entry_id, shift_day, at, kind, head, person, amount_paise, note, by_name FROM pos_cash_entries
    WHERE business_id = ? AND entry_id = ? AND kind IN (SELECT value FROM json_each(?))`, bid, item.rowIds[0], JSON.stringify(OUT_KINDS));
  if (!e) throw new CashBookError('No such cash line paid out.');
  if (e.shift_day < LEDGER_START) throw new CashBookError('The new books start on 1 Dec 2026.');
  if (item.lines.some((l) => !Number.isSafeInteger(l.paise) || l.paise <= 0)) throw new CashBookError('Each amount is above zero.');
  if (item.lines.reduce((s, l) => s + l.paise, 0) !== e.amount_paise) throw new CashBookError('The ledgers do not add up to the cash line.');
  const bk = await books(db, bid);
  const cash = bk.sys.cash_counter;
  const ls = await all<{ id: string; grp: string }>(db, 'SELECT id, grp FROM ledgers WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))', bid, JSON.stringify(item.lines.map((l) => l.ledgerId)));
  if (ls.length !== new Set(item.lines.map((l) => l.ledgerId)).size) throw new CashBookError('A ledger is not of this business.');
  if (item.lines.some((l) => l.ledgerId === cash)) throw new CashBookError('Choose a ledger other than Cash (counter).');
  const contra = ls.every((l) => l.grp === 'bank' || l.grp === 'cash');
  const id = newId(), t = now();
  const narration = [e.kind === 'taken_out' ? 'Taken out' : null, e.note?.trim() || null, e.person?.trim() || null, e.head ? `head ${e.head}` : null, `by ${e.by_name}`].filter(Boolean).join(' · ');
  const batch = [
    stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, 'pos_cash', ?, ?, ?, ?)`, id, bid, e.shift_day, contra ? 'contra' : 'payment', narration.slice(0, 200), e.entry_id, userId, t, t),
    ...item.lines.map((l) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, ?, 0)', newId(), id, bid, l.ledgerId, l.paise)),
    stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, 0, ?)', newId(), id, bid, cash, e.amount_paise),
    stmt(db, 'INSERT INTO cash_entry_books (business_id, entry_id, voucher_id, paise, done_by, done_at) VALUES (?, ?, ?, ?, ?, ?)', bid, e.entry_id, id, e.amount_paise, userId, t),
  ];
  const word = keyWord(e.note);
  if (item.remember && e.kind === 'expense' && item.lines.length === 1 && word) {
    batch.push(stmt(db, `INSERT INTO cash_rules (business_id, head, word, ledger_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (business_id, head, word) DO UPDATE SET ledger_id = excluded.ledger_id, created_by = excluded.created_by, created_at = excluded.created_at`,
      bid, (e.head ?? '').trim().toLowerCase(), word, item.lines[0].ledgerId, userId, t));
  }
  try { await db.batch(batch); }
  catch (err) { if (String((err as Error)?.message).includes('UNIQUE')) throw new CashBookError('This cash line is already booked.'); throw err; }
  return id;
}

/** Skips a cash line (not to be booked), with a note. */
export async function skipCash(db: DB, bid: string, userId: string, entryId: string, note: string) {
  const e = await one<{ amount_paise: number }>(db, 'SELECT amount_paise FROM pos_cash_entries WHERE business_id = ? AND entry_id = ? AND kind IN (SELECT value FROM json_each(?))',
    bid, entryId, JSON.stringify(OUT_KINDS));
  if (!e) throw new CashBookError('No such cash line paid out.');
  try { await stmt(db, 'INSERT INTO cash_entry_books (business_id, entry_id, voucher_id, paise, note, done_by, done_at) VALUES (?, ?, NULL, ?, ?, ?, ?)', bid, entryId, e.amount_paise, note, userId, now()).run(); }
  catch (err) { if (String((err as Error)?.message).includes('UNIQUE')) throw new CashBookError('This cash line is already booked or skipped.'); throw err; }
}

/** Undoes a booking or skip: the voucher goes, or the skip. */
export async function undoCash(db: DB, bid: string, entryId: string) {
  const k = await one<{ voucher_id: string | null }>(db, 'SELECT voucher_id FROM cash_entry_books WHERE business_id = ? AND entry_id = ?', bid, entryId);
  if (!k) throw new CashBookError('This cash line is not booked.');
  await db.batch([stmt(db, 'DELETE FROM cash_entry_books WHERE business_id = ? AND entry_id = ?', bid, entryId),
    ...(k.voucher_id ? [stmt(db, "DELETE FROM vouchers WHERE id = ? AND business_id = ? AND source_kind = 'pos_cash'", k.voucher_id, bid)] : [])]);
}

/** Cash lines booked or skipped, newest first, for Undo. */
export async function doneCash(db: DB, bid: string, limit = 2000) {
  return all<{ rowId: string; day: string; paise: number; description: string; by: string; voucherId: string | null; note: string | null; ledgers: string | null; at: number }>(db,
    `SELECT k.entry_id AS rowId, e.shift_day AS day, e.amount_paise AS paise, coalesce(nullif(trim(e.note), ''), e.head, e.kind) AS description, e.by_name AS by,
       k.voucher_id AS voucherId, k.note, k.done_at AS at,
       (SELECT group_concat(g.name, ' + ') FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = k.voucher_id AND l.dr_paise > 0) AS ledgers
     FROM cash_entry_books k JOIN pos_cash_entries e ON e.business_id = k.business_id AND e.entry_id = k.entry_id
     WHERE k.business_id = ? ORDER BY k.done_at DESC, e.at DESC LIMIT ?`, bid, limit);
}
