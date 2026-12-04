/**
 * Proof to book (owner, 4 Dec 2026, as the approved mock): where a payment screenshot and what staff ticked differ, the
 * books still carry what was ticked (the POS bill or receipt). A person books the difference here, as in Cash to book.
 * Nothing is booked by itself: Bookr suggests, a person books. Close on Payment proof stays as it is.
 *
 * - Less came than ticked: a journal, Dr the ledger chosen, Cr UPI to clear (Card to clear for a card slip).
 * - More came: Dr UPI to clear, Cr the ledger chosen.
 * - Round-offs (within ₹50) of a day are one line and one journal, net.
 * - Left out: matched screenshots, removed (wrong) ones, ones not read, booking advances (Djubo is corrected instead),
 *   and days before the books start.
 *
 * Suggestion (the owner's 3 Dec answers): staff said Discount → Discount allowed (Sure); a round-off → Round off (Sure);
 * Tip → a Tips ledger when there is one; part paid in cash → Cash (counter) (Check); "also pays something else" →
 * Suspense unless a POS receipt of the difference is in (Check); rest on another screenshot → skip (Check); no reason
 * and more came → Suspense for 7 days (Ask). A saved rule ("Next time, staff reason X with less / more coming is always this
 * ledger", proof_rules) comes first and is Sure.
 *
 * Laid out exactly as Cash to book (owner, 4 Dec 2026): one amount (the difference), the staff reason where Cash to book shows
 * the POS head, the last staff message in quotes; ⋯ has Next time, Split into parts and Skip.
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { LEDGER_START, books } from './ledger';
import { REASONS } from './proof';
import { addDays } from './time';

/** The staff reasons, short, as on Payment proof's chips. */
const SHORT: Record<string, string> = { tip: 'Tip', discount: 'Discount', part_cash: 'Part paid in cash', other_slip: 'Rest on another screenshot', other_receipt: 'Also pays something else' };

export type ProofState = 'sure' | 'check' | 'ask';
export class ProofBookError extends Error {}

const rupees = (p: number) => (Math.abs(p) % 100 ? (Math.abs(p) / 100).toFixed(2) : Math.round(Math.abs(p) / 100).toLocaleString('en-IN'));
const dayShort = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const hm = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
const BOOKABLE = "u.status IN ('needs', 'explained', 'closed', 'roundoff') AND u.amount_paise IS NOT NULL AND coalesce(u.diff_paise, 0) <> 0";

type Up = { id: string; shift_day: string; status: string; reason: string | null; ticked_paise: number; amount_paise: number; diff_paise: number;
  staff_name: string | null; created_at: number; card: number };
type Part = { upload_id: string; kind: 'bill' | 'receipt'; amount_paise: number; no: string | null; place: string | null; guest: string | null };

/** The screenshots with a difference not yet booked or skipped, from the books start. */
async function openUploads(db: DB, bid: string, ids?: string[]) {
  return all<Up>(db, `SELECT u.id, u.shift_day, u.status, u.reason, u.ticked_paise, u.amount_paise, coalesce(u.diff_paise, u.amount_paise - u.ticked_paise) AS diff_paise,
      u.staff_name, u.created_at, u.mode = 'card' AS card
    FROM proof_uploads u
    WHERE u.business_id = ? AND u.shift_day >= ? AND ${BOOKABLE}
      AND NOT EXISTS (SELECT 1 FROM proof_links k WHERE k.upload_id = u.id AND k.target_kind = 'advance')
      AND NOT EXISTS (SELECT 1 FROM proof_books b WHERE b.business_id = u.business_id AND b.upload_id = u.id)
      ${ids ? 'AND u.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY u.shift_day, u.created_at`, ...(ids ? [bid, LEDGER_START, JSON.stringify(ids)] : [bid, LEDGER_START]));
}

/** What each screenshot covers: bill numbers or receipt numbers, with the place and guest. */
async function partsOf(db: DB, bid: string, ids: string[]) {
  if (!ids.length) return new Map<string, Part[]>();
  const rows = await all<Part>(db, `SELECT k.upload_id, k.target_kind AS kind, k.amount_paise, b.bill_no AS no, b.place, b.guest_name AS guest
    FROM proof_links k LEFT JOIN pos_bills b ON k.target_kind = 'bill' AND b.business_id = k.business_id AND b.id = k.target_key
    WHERE k.business_id = ? AND k.target_kind IN ('bill', 'receipt') AND k.upload_id IN (SELECT value FROM json_each(?)) ORDER BY k.rowid`, bid, JSON.stringify(ids));
  // Receipt numbers and names, looked up apart (D1 keeps a query small).
  const rcpt = rows.filter((r) => r.kind === 'receipt');
  if (rcpt.length) {
    const keys = await all<{ upload_id: string; target_key: string }>(db, `SELECT upload_id, target_key FROM proof_links WHERE business_id = ? AND target_kind = 'receipt'
      AND upload_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`, bid, JSON.stringify(ids));
    const names = new Map((await all<{ payment_id: string; name: string | null; no: string | null }>(db,
      `SELECT l.payment_id, max(l.debtor_name) AS name, max(json_extract(m.body, '$.receiptNo')) AS no FROM pos_payment_lines l LEFT JOIN pos_messages m ON m.id = l.message_id
       WHERE l.business_id = ? AND l.payment_id IN (SELECT value FROM json_each(?)) GROUP BY l.payment_id`, bid, JSON.stringify(keys.map((k) => k.target_key)))).map((n) => [n.payment_id, n]));
    const seen = new Map<string, number>();
    for (const r of rows) {
      if (r.kind !== 'receipt') continue;
      const n = seen.get(r.upload_id) ?? 0; seen.set(r.upload_id, n + 1);
      const key = keys.filter((k) => k.upload_id === r.upload_id)[n]?.target_key;
      const x = key ? names.get(key) : undefined;
      r.no = x?.no ?? 'Receipt'; r.guest = x?.name ?? null;
    }
  }
  const by = new Map<string, Part[]>();
  for (const r of rows) by.set(r.upload_id, [...(by.get(r.upload_id) ?? []), r]);
  return by;
}

/** Every difference to book, each with Bookr's suggestion, and the ledgers to choose from. */
export async function proofToBook(db: DB, bid: string) {
  const bk = await books(db, bid);
  const ledgers = await all<{ id: string; name: string; grp: string; parentId: string | null }>(db,
    'SELECT id, name, grp, parent_id AS parentId FROM ledgers WHERE business_id = ? ORDER BY name', bid);
  const tips = ledgers.find((l) => /\btips?\b/i.test(l.name) && (l.grp === 'indirect_income' || l.grp === 'direct_income' || l.grp === 'sales'))?.id ?? null;
  const ups = await openUploads(db, bid);
  const solo = ups.filter((u) => u.status !== 'roundoff').map((u) => u.id);
  const parts = await partsOf(db, bid, solo);
  const rules = new Map((await all<{ reason: string; direction: string; ledger_id: string }>(db, 'SELECT reason, direction, ledger_id FROM proof_rules WHERE business_id = ?', bid))
    .map((r) => [`${r.reason}|${r.direction}`, r.ledger_id]));
  // The last message staff sent on each screenshot, and how many messages it has.
  const msgs = new Map((solo.length ? await all<{ target_id: string; n: number; text: string | null }>(db,
    `SELECT target_id, count(*) AS n, (SELECT m2.text FROM proof_messages m2 WHERE m2.target_kind = 'upload' AND m2.target_id = m.target_id AND m2.from_side = 'staff'
       AND m2.text IS NOT NULL AND trim(m2.text) <> '' ORDER BY m2.at DESC LIMIT 1) AS text
     FROM proof_messages m WHERE m.target_kind = 'upload' AND m.target_id IN (SELECT value FROM json_each(?)) GROUP BY target_id`, JSON.stringify(solo)) : []).map((m) => [m.target_id, m]));
  // POS receipts (UPI or card) of the screenshot days and the two after, for "also pays something else".
  const receipts = ups.some((u) => u.reason === 'other_receipt') ? await all<{ shift_day: string; paise: number; name: string | null }>(db,
    `SELECT min(shift_day) AS shift_day, sum(amount_paise) AS paise, max(debtor_name) AS name FROM pos_payment_lines
     WHERE business_id = ? AND bill_id IS NULL AND mode IN ('upi', 'card') AND shift_day >= ? GROUP BY payment_id`, bid, LEDGER_START) : [];
  const clearOf = (u: Up) => (u.card ? bk.sys.card_clear : bk.sys.upi_clear);

  const items: unknown[] = [];
  // Round-offs: one line a day (and per UPI / card).
  const ro = new Map<string, Up[]>();
  for (const u of ups.filter((x) => x.status === 'roundoff')) { const k = `${u.shift_day}|${u.card}`; ro.set(k, [...(ro.get(k) ?? []), u]); }
  for (const us of ro.values()) {
    const net = us.reduce((t, u) => t + u.diff_paise, 0);
    if (!net) continue;
    const more = us.filter((u) => u.diff_paise > 0).reduce((t, u) => t + u.diff_paise, 0), less = -us.filter((u) => u.diff_paise < 0).reduce((t, u) => t + u.diff_paise, 0);
    const n = us.length, card = !!us[0].card;
    items.push({ rowIds: us.map((u) => u.id), day: us[0].shift_day, at: us[0].created_at, paise: Math.abs(net), diff: net, lines: 1, roundOff: true,
      paidTo: `Round off · ${n} ${card ? 'card slip' : 'screenshot'}${n > 1 ? 's' : ''}`, who: 'each within ₹50', by: `${n} screenshot${n > 1 ? 's' : ''}`, time: null, reason: null, reasonKey: null,
      msg: null, msgs: 0, tickedPaise: null, camePaise: null, clearLedgerId: clearOf(us[0]), key: null,
      s: { state: 'sure' as ProofState, ledgerId: bk.sys.round_off, why: `${net < 0 ? 'less' : 'more'} came, net · ₹${rupees(more)} more, ₹${rupees(less)} less` } });
  }
  for (const u of ups.filter((x) => x.status !== 'roundoff')) {
    const ps = parts.get(u.id) ?? [];
    const d = u.diff_paise, amt = rupees(d);
    let s: { state: ProofState; ledgerId: string | null; why: string } = d > 0
      ? (d % 50_000 === 0 ? { state: 'ask', ledgerId: bk.sys.suspense, why: `₹${amt} more, a round sum: an advance? · Suspense for now` }
        : { state: 'ask', ledgerId: bk.sys.suspense, why: 'paid more, staff gave no reason · Suspense for 7 days' })
      : { state: 'ask', ledgerId: null, why: 'less came, staff gave no reason' };
    if (u.reason === 'discount') s = d < 0 ? { state: 'sure', ledgerId: bk.sys.discount_allowed, why: 'staff: Discount · your 3 Dec rule' }
      : { state: 'check', ledgerId: bk.sys.suspense, why: 'staff: Discount, but more came' };
    else if (u.reason === 'tip') s = d > 0 ? (tips ? { state: 'sure', ledgerId: tips, why: 'staff: Tip · your 3 Dec rule' } : { state: 'check', ledgerId: null, why: 'staff: Tip · no Tips ledger yet' })
      : { state: 'check', ledgerId: null, why: 'staff: Tip, but less came' };
    else if (u.reason === 'part_cash') s = { state: 'check', ledgerId: d < 0 ? bk.sys.cash_counter : null, why: d < 0 ? 'staff: part paid in cash' : 'staff: part paid in cash, but more came' };
    else if (u.reason === 'other_slip') s = { state: 'check', ledgerId: null, why: 'staff: rest on another screenshot · usually skip' };
    else if (u.reason === 'other_receipt') {
      const r = receipts.find((x) => x.paise === Math.abs(d) && x.shift_day >= u.shift_day && x.shift_day <= addDays(u.shift_day, 2));
      s = r ? { state: 'check', ledgerId: null, why: `POS receipt of ₹${amt} on ${dayShort(r.shift_day)}${r.name ? ` (${r.name})` : ''} · skip this` }
        : { state: 'check', ledgerId: bk.sys.suspense, why: 'staff say a POS receipt will take it · none in the POS yet' };
    }
    const rule = u.reason ? rules.get(`${u.reason}|${d < 0 ? 'less' : 'more'}`) : undefined;
    if (rule) s = { state: 'sure', ledgerId: rule, why: 'your rule' };
    s.why = `${d < 0 ? 'less' : 'more'} came · ${s.why}`;
    const m = msgs.get(u.id);
    const nos = ps.map((p) => p.no ?? '').filter(Boolean);
    const who = ps.map((p) => [p.place, p.guest].filter(Boolean).join(' · ') + (ps.length > 1 ? ` ₹${rupees(p.amount_paise)}` : '')).filter((x) => x.trim()).join(' · ');
    items.push({ rowIds: [u.id], day: u.shift_day, at: u.created_at, paise: Math.abs(d), diff: d, lines: 1, roundOff: false,
      paidTo: nos.join(' + ') || 'Screenshot', who, by: u.staff_name ?? 'Staff', time: hm(u.created_at), reason: u.reason ? SHORT[u.reason] ?? u.reason : null, reasonKey: u.reason,
      msg: m?.text ?? null, msgs: m?.n ?? 0, tickedPaise: u.ticked_paise, camePaise: u.amount_paise, clearLedgerId: clearOf(u), key: u.reason, s });
  }
  (items as { day: string; at: number }[]).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.at - b.at));
  const notRead = await all<{ shift_day: string; ticked_paise: number; staff_name: string | null }>(db,
    `SELECT u.shift_day, u.ticked_paise, u.staff_name FROM proof_uploads u WHERE u.business_id = ? AND u.shift_day >= ? AND u.status IN ('needs', 'explained', 'closed') AND u.amount_paise IS NULL
       AND NOT EXISTS (SELECT 1 FROM proof_links k WHERE k.upload_id = u.id AND k.target_kind = 'advance')`, bid, LEDGER_START);
  return { start: LEDGER_START, items, notRead, ledgers };
}

/** Books one difference (or one day's round-offs): a journal against UPI to clear or Card to clear. */
export async function bookProof(db: DB, bid: string, userId: string, item: { rowIds: string[]; lines: { ledgerId: string; paise: number }[]; remember?: boolean }) {
  if (!item.rowIds.length || item.rowIds.length > 200 || !item.lines.length || item.lines.length > 20) throw new ProofBookError('Book one difference at a time, with its ledgers.');
  const us = await openUploads(db, bid, item.rowIds);
  if (us.length !== new Set(item.rowIds).size) throw new ProofBookError('This difference is already booked or has changed. Refresh.');
  if (us.length > 1 && (us.some((u) => u.status !== 'roundoff') || new Set(us.map((u) => `${u.shift_day}|${u.card}`)).size > 1))
    throw new ProofBookError('Only the round-offs of one day are booked together.');
  const net = us.reduce((t, u) => t + u.diff_paise, 0);
  if (!net) throw new ProofBookError('Nothing to book: the difference is nil.');
  if (item.lines.some((l) => !Number.isSafeInteger(l.paise) || l.paise <= 0)) throw new ProofBookError('Each amount is above zero.');
  const paise = item.lines.reduce((t, l) => t + l.paise, 0);
  if (paise !== Math.abs(net)) throw new ProofBookError(item.lines.length > 1 ? 'The parts do not add up to the difference.' : 'The amount is not the difference. Refresh.');
  const bk = await books(db, bid);
  const clear = us[0].card ? bk.sys.card_clear : bk.sys.upi_clear;
  const ids = [...new Set(item.lines.map((l) => l.ledgerId))];
  const ls = await all<{ id: string }>(db, 'SELECT id FROM ledgers WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))', bid, JSON.stringify(ids));
  if (ls.length !== ids.length) throw new ProofBookError('A ledger is not of this business.');
  if (ids.includes(clear)) throw new ProofBookError(`Choose a ledger other than ${us[0].card ? 'Card' : 'UPI'} to clear.`);
  const id = newId(), t = now();
  const parts = us.length === 1 ? (await partsOf(db, bid, [us[0].id])).get(us[0].id) ?? [] : [];
  const narration = us.length > 1 || us[0].status === 'roundoff' ? `Round off · ${us.length} screenshot${us.length > 1 ? 's' : ''}`
    : [`Screenshot ${net > 0 ? 'more' : 'less'} than ticked`, parts.map((p) => p.no).filter(Boolean).join(' + '), us[0].reason ? `staff: ${REASONS[us[0].reason as keyof typeof REASONS] ?? us[0].reason}` : null, us[0].staff_name ? `by ${us[0].staff_name}` : null].filter(Boolean).join(' · ');
  const line = (ledgerId: string, dr: number, cr: number) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, ?, ?)', newId(), id, bid, ledgerId, dr, cr);
  const reason = us.length === 1 ? us[0].reason : null;
  try {
    await db.batch([
      stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 'journal', NULL, ?, 'day_check', ?, ?, ?, ?)`, id, bid, us[0].shift_day, narration.slice(0, 200), `proof:${us[0].id}`, userId, t, t),
      ...(net < 0 ? [...item.lines.map((l) => line(l.ledgerId, l.paise, 0)), line(clear, 0, paise)] : [line(clear, paise, 0), ...item.lines.map((l) => line(l.ledgerId, 0, l.paise))]),
      ...(item.remember && reason && item.lines.length === 1 ? [stmt(db, `INSERT INTO proof_rules (business_id, reason, direction, ledger_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (business_id, reason, direction) DO UPDATE SET ledger_id = excluded.ledger_id, created_by = excluded.created_by, created_at = excluded.created_at`,
        bid, reason, net < 0 ? 'less' : 'more', item.lines[0].ledgerId, userId, t)] : []),
      ...us.map((u) => stmt(db, 'INSERT INTO proof_books (business_id, upload_id, voucher_id, paise, done_by, done_at) VALUES (?, ?, ?, ?, ?, ?)', bid, u.id, id, u.diff_paise, userId, t)),
    ]);
  } catch (err) { if (String((err as Error)?.message).includes('UNIQUE')) throw new ProofBookError('This difference is already booked.'); throw err; }
  return id;
}

/** Skips a difference (not to be booked), with a note. */
export async function skipProof(db: DB, bid: string, userId: string, uploadId: string, note: string) {
  const [u] = await openUploads(db, bid, [uploadId]);
  if (!u) throw new ProofBookError('This difference is already booked or skipped, or has changed. Refresh.');
  try { await stmt(db, 'INSERT INTO proof_books (business_id, upload_id, voucher_id, paise, note, done_by, done_at) VALUES (?, ?, NULL, ?, ?, ?, ?)', bid, uploadId, u.diff_paise, note, userId, now()).run(); }
  catch (err) { if (String((err as Error)?.message).includes('UNIQUE')) throw new ProofBookError('This difference is already booked or skipped.'); throw err; }
}

/** Undoes a booking (its journal goes, with every screenshot in it) or a skip. */
export async function undoProof(db: DB, bid: string, uploadId: string) {
  const k = await one<{ voucher_id: string | null }>(db, 'SELECT voucher_id FROM proof_books WHERE business_id = ? AND upload_id = ?', bid, uploadId);
  if (!k) throw new ProofBookError('This difference is not booked.');
  await db.batch([stmt(db, 'DELETE FROM proof_books WHERE business_id = ? AND (upload_id = ? OR voucher_id = ?)', bid, uploadId, k.voucher_id ?? ''),
    ...(k.voucher_id ? [stmt(db, "DELETE FROM vouchers WHERE id = ? AND business_id = ? AND source_kind = 'day_check'", k.voucher_id, bid)] : [])]);
}

/** Differences booked or skipped, newest first, for Undo: one line per journal or skip. */
export async function doneProof(db: DB, bid: string, limit = 2000) {
  return all<{ rowId: string; day: string; paise: number; description: string; by: string; voucherId: string | null; note: string | null; ledgers: string | null; at: number }>(db,
    `SELECT min(k.upload_id) AS rowId, min(u.shift_day) AS day, abs(sum(k.paise)) AS paise, coalesce(v.narration, 'Screenshot') AS description,
       coalesce(max(u.staff_name), 'Staff') AS by, k.voucher_id AS voucherId, max(k.note) AS note, max(k.done_at) AS at,
       (SELECT group_concat(g.name, ' + ') FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = k.voucher_id
          AND g.system_key IS NOT 'upi_clear' AND g.system_key IS NOT 'card_clear') AS ledgers
     FROM proof_books k JOIN proof_uploads u ON u.id = k.upload_id LEFT JOIN vouchers v ON v.id = k.voucher_id
     WHERE k.business_id = ? GROUP BY coalesce(k.voucher_id, k.upload_id) ORDER BY max(k.done_at) DESC LIMIT ?`, bid, limit);
}
