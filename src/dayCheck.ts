/**
 * Day check (owner approved 2 Dec 2026, mock "Tue 1 Dec · Day check"; inside Days, no lock): one POS day, done the new
 * way. Read only; nothing is matched, booked or locked here.
 *
 * - UPI: each Staff app screenshot (and each extra screenshot of the same payment) is found in the bank statement, by
 *   its UTR when the screenshot shows one, else by the same amount within 20 minutes of the time on it (two of three
 *   screenshots show no UTR). Found with another amount: "Amount differs". Not found while the statement has not reached
 *   that time yet: waiting. A UPI bill, receipt or advance with no screenshot: "No screenshot".
 * - Bank: a UPI credit of the shift into the account the screenshots are paid into that no screenshot claims: "No bill".
 * - Card: each card payment of the POS is found in the card company's report (by approval code, else amount and last 4
 *   digits). No report for the shift yet: waiting. The next mornings' card payouts are shown beside it.
 * - Cash: the POS Day close count against what the POS expected. Closed without a count: "Not counted". The POS Cash book's
 *   entries (money added, expenses, deposits ...) are shown beside it: cash sales + book in - book out = what the drawer should hold.
 * The day is done when nothing is left to sort and nothing waits.
 */
import { all, one, type DB } from './db';
import { addDays, shiftWindow } from './time';
import { REASONS } from './proof';

const MIN = 60_000;
const NEAR = 20 * MIN;
const OWN_COMPANY = /EXOSPARK/i;

type Line = { kind: 'bill' | 'receipt' | 'advance'; mode: string; amount_paise: number; bill_id: string | null; payment_id: string; advance_id: string | null;
  card_approval: string | null; card_last4: string | null; paid_at: number; bill_no: string | null;
  place: string | null; guest: string | null; debtor: string | null; receipt_no: string | null; booking_no: string | null; adv_guest: string | null };
/** The time read off a screenshot, if it can be right: not after it was added, nor days before (a misread year or
 *  date, 3 Dec 2026). Otherwise null, and the screenshot is matched by when it was added, as one with no time. */
const docAt = (doc: number | null, added: number) => (doc != null && doc <= added + 5 * 60_000 && doc >= added - 3 * 86_400_000 ? doc : null);

type Upload = { id: string; mode: string; amount_paise: number | null; first_paise: number | null; utr: string | null; doc_at: number | null; created_at: number;
  read_status: string; status: string; shots: number; staff_name: string | null; ticked_paise: number; diff_paise: number | null; reason: string | null;
  remark: string | null; close_note: string | null; read_note: string | null };
type Shot = { upload_id: string; n: number; amount_paise: number | null; utr: string | null; doc_at: number | null; created_at: number; read_status: string };
type BankRow = { id: string; account_id: string; posted_at: number; amount_paise: number; upi_ref: string | null; description: string; kind: string; status: string };

export type UpiState = 'found' | 'differs' | 'notInBank' | 'waiting' | 'reading';
/** A bill, receipt or advance as staff and the owner know it (3 Dec 2026): its number, and the table or room and guest. */
export interface Ref { no: string; who: string | null }
export interface Msg { from: string; by: string; at: number; text: string | null; photo: boolean }
export interface UpiItem { state: UpiState | 'noShot'; what: string[]; refs: Ref[]; by: string | null; shotPaise: number | null; bankPaise: number | null; utr: string | null;
  at: number | null; n?: number; uploadId?: string; messages?: Msg[]; unread?: number;
  /** Not in bank (3 Dec 2026): the same amount came in that day, but for another payment, at these times. */
  sameAmountAt?: number[] }
/** A screenshot of the day whose amount is not what staff ticked (3 Dec 2026, "Needs you"): the reason staff gave and the messages on it. */
export interface NeedsItem { uploadId: string; refs: Ref[]; by: string | null; at: number; tickedPaise: number; shotPaise: number | null; diffPaise: number | null;
  status: 'needs' | 'explained'; reason: string | null; reasonLabel: string | null; remark: string | null; note: string | null; utr: string | null; timeUnsure: boolean;
  bank: UpiState | 'timeDiffers'; bankPaise: number | null; bankAt: number | null; shotAt: number | null;
  messages: Msg[]; unread?: number }
export interface DayCheck {
  day: string;
  sales: { bills: number; billsPaise: number; byMode: Record<string, number>; receiptsPaise: number; advancesPaise: number };
  upi: { n: number; paise: number; found: number; foundPaise: number; waiting: number; items: UpiItem[]; bankUpTo: number | null };
  needs: NeedsItem[];
  bankNoBill: { id: string; at: number; amountPaise: number; description: string }[];
  card: { n: number; paise: number; state: 'done' | 'noReport' | 'sort' | 'none'; found: number; missing: { what: string; amountPaise: number; approval: string | null; last4: string | null }[];
    payouts: { at: number; amountPaise: number; description: string }[] };
  cash: { paise: number; book: { n: number; inPaise: number; outPaise: number; byKind: Record<string, number>; entries: { kind: string; dir: string; amountPaise: number; what: string | null; at: number }[] };
    shouldHoldPaise: number; state: 'done' | 'notClosed' | 'notCounted' | 'short' | 'extra' | 'none'; countedPaise: number | null; expectedPaise: number | null; diffPaise: number | null; reason: string | null };
  left: number; waiting: number; status: 'done' | 'waiting' | 'sort';
}

const placeholders = (xs: unknown[]) => xs.map(() => '?').join(',');

/** The day check for one POS shift day, or null when the POS sent nothing for it. */
export async function dayCheck(db: DB, bid: string, day: string): Promise<DayCheck | null> {
  const w = shiftWindow(day);
  const lines = await all<Line>(db, `SELECT p.kind, p.mode, p.amount_paise, p.bill_id, p.payment_id, p.advance_id, p.card_approval, p.card_last4, p.paid_at, b.bill_no,
      b.place, b.guest_name AS guest, p.debtor_name AS debtor, json_extract(m.body, '$.receiptNo') AS receipt_no, a.booking_no, a.guest_name AS adv_guest
    FROM pos_payment_lines p LEFT JOIN pos_bills b ON b.id = p.bill_id LEFT JOIN pos_messages m ON m.id = p.message_id
      LEFT JOIN pos_booking_advances a ON a.business_id = p.business_id AND a.advance_id = p.advance_id
    WHERE p.business_id = ? AND p.shift_day = ? ORDER BY p.paid_at`, bid, day);
  if (!lines.length) return null;
  const bills = await one<{ n: number; paise: number | null }>(db, 'SELECT count(*) AS n, sum(total_paise) AS paise FROM pos_bills WHERE business_id = ? AND shift_day = ?', bid, day);

  // Sales by how they were paid.
  const sum = (xs: Line[]) => xs.reduce((t, l) => t + l.amount_paise, 0);
  const byMode: Record<string, number> = {};
  for (const l of lines.filter((x) => x.kind === 'bill')) byMode[l.mode] = (byMode[l.mode] ?? 0) + l.amount_paise;
  const sales = { bills: bills?.n ?? 0, billsPaise: bills?.paise ?? 0, byMode,
    receiptsPaise: sum(lines.filter((l) => l.kind === 'receipt')), advancesPaise: sum(lines.filter((l) => l.kind === 'advance')) };

  // What each line is called on screen, and the keys a screenshot is ticked against.
  const upiLines = lines.filter((l) => l.mode === 'upi' || l.mode === 'bank');
  const nameOf = (l: Line) => (l.kind === 'bill' ? l.bill_no ?? 'bill' : l.kind === 'receipt' ? 'receipt' : 'advance');
  const keyName = new Map<string, string>();
  const keyRef = new Map<string, Ref>();
  const refOf = (l: Line): Ref => {
    const no = l.bill_no ?? l.receipt_no ?? (l.booking_no ? `Advance ${l.booking_no}` : nameOf(l));
    const guest = l.guest ?? l.debtor ?? l.adv_guest;
    const who = [...new Set([l.place, guest].filter((x): x is string => !!x))].filter((x, _i, xs) => !xs.some((y) => y !== x && y.includes(x))).join(' · ');
    return { no, who: who || null };
  };
  for (const l of upiLines) for (const k of [l.bill_id, l.payment_id, l.advance_id]) if (k) { keyName.set(k, nameOf(l)); keyRef.set(k, refOf(l)); }
  const refsOf = (keys: string[]) => [...new Map(keys.map((k) => keyRef.get(k)).filter((r): r is Ref => !!r).map((r) => [r.no, r])).values()];

  // Screenshots ticked against this day's lines (added in this shift or the next).
  const uploads = await all<Upload>(db, `SELECT u.id, u.mode, u.amount_paise, u.first_paise, u.utr, u.doc_at, u.created_at, u.read_status, u.status,
      u.staff_name, u.ticked_paise, u.diff_paise, u.reason, u.remark, u.close_note, u.read_note,
      (SELECT count(*) FROM proof_shots s WHERE s.upload_id = u.id) AS shots
    FROM proof_uploads u WHERE u.business_id = ? AND u.shift_day BETWEEN ? AND ? AND u.status <> 'removed'`, bid, addDays(day, -1), addDays(day, 2));
  // Joined, not an id list: a busy day has more screenshots than D1 takes bound values (100).
  const links = uploads.length ? await all<{ upload_id: string; target_key: string }>(db,
    `SELECT k.upload_id, k.target_key FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id
     WHERE k.business_id = ? AND u.business_id = ? AND u.shift_day BETWEEN ? AND ? AND u.status <> 'removed'`, bid, bid, addDays(day, -1), addDays(day, 2)) : [];
  const keysOf = new Map<string, string[]>();
  for (const k of links) keysOf.set(k.upload_id, [...(keysOf.get(k.upload_id) ?? []), k.target_key]);
  const mine = uploads.filter((u) => u.mode !== 'card' && (keysOf.get(u.id) ?? []).some((k) => keyName.has(k)));
  const mineIds = new Set(mine.map((u) => u.id));
  const shots = mine.some((u) => u.shots) ? (await all<Shot>(db, `SELECT s.upload_id, s.n, s.amount_paise, s.utr, s.doc_at, s.created_at, s.read_status
    FROM proof_shots s JOIN proof_uploads u ON u.id = s.upload_id
    WHERE s.business_id = ? AND u.business_id = ? AND u.shift_day BETWEEN ? AND ? AND u.status <> 'removed' ORDER BY s.n`, bid, bid, addDays(day, -1), addDays(day, 2)))
    .filter((x) => mineIds.has(x.upload_id)) : [];

  // One payment per screenshot.
  type Pay = { uploadId: string; what: string[]; refs: Ref[]; paise: number | null; utr: string | null; at: number; timed: boolean; reading: boolean; n: number };
  const pays: Pay[] = [];
  for (const u of mine) {
    const what = [...new Set((keysOf.get(u.id) ?? []).map((k) => keyName.get(k)).filter((x): x is string => !!x))];
    const refs = refsOf(keysOf.get(u.id) ?? []);
    pays.push({ uploadId: u.id, what, refs, paise: u.shots ? u.first_paise : u.amount_paise, utr: u.utr, at: docAt(u.doc_at, u.created_at) ?? u.created_at, timed: docAt(u.doc_at, u.created_at) != null,
      reading: u.read_status === 'waiting' || u.read_status === 'reading', n: 1 });
    for (const s of shots.filter((x) => x.upload_id === u.id)) pays.push({ uploadId: u.id, what, refs, paise: s.amount_paise, utr: s.utr, at: docAt(s.doc_at, s.created_at) ?? s.created_at,
      timed: docAt(s.doc_at, s.created_at) != null, reading: s.read_status === 'waiting' || s.read_status === 'reading', n: s.n });
  }

  // Bank credits from a little before the shift to a day after it (late screenshots, late statement lines).
  const rows = await all<BankRow>(db, `SELECT r.id, r.account_id, r.posted_at, r.amount_paise, r.upi_ref, r.description, r.kind, r.status
    FROM bank_rows r JOIN accounts a ON a.id = r.account_id WHERE r.business_id = ? AND a.kind = 'bank' AND r.direction = 'CR' AND r.posted_at >= ? AND r.posted_at < ?
    ORDER BY r.posted_at`, bid, w.from - 2 * 60 * MIN, w.to + 24 * 60 * MIN);
  const used = new Map<string, BankRow>();
  const taken = new Set<string>();
  const utrOf = (r: BankRow, utr: string) => r.upi_ref === utr || r.description.includes(utr);
  for (const p of pays.filter((x) => x.utr)) {
    const r = rows.find((x) => !taken.has(x.id) && utrOf(x, p.utr!));
    if (r) { used.set(`${p.uploadId}#${p.n}`, r); taken.add(r.id); }
  }
  for (const p of pays.filter((x) => !used.has(`${x.uploadId}#${x.n}`) && x.paise != null)) {
    // Same amount near the time on the screenshot; with no time on it, from a little before it was added.
    const near = rows.filter((x) => !taken.has(x.id) && x.amount_paise === p.paise && x.kind !== 'card_settlement'
      && (p.timed ? Math.abs(x.posted_at - p.at) <= NEAR : x.posted_at <= p.at + 5 * MIN && x.posted_at >= p.at - 3 * NEAR));
    const r = near.sort((a, b) => Math.abs(a.posted_at - p.at) - Math.abs(b.posted_at - p.at))[0];
    if (r) { used.set(`${p.uploadId}#${p.n}`, r); taken.add(r.id); }
  }
  // Same amount, but the time on the screenshot is far off (3 Dec 2026: a time misread, 18:07 as 21:07): paired when it is
  // the only such screenshot and the only such bank credit of the shift, and shown as one item, not two.
  const qr0 = new Set([...used.values()].map((r) => r.account_id));
  const timeOff = new Set<string>();
  const loose = pays.filter((x) => !used.has(`${x.uploadId}#${x.n}`) && x.paise != null && !x.reading && !x.utr);   // a UTR not in the bank stays not found
  for (const p of loose) {
    const cands = rows.filter((x) => !taken.has(x.id) && x.kind === 'upi_in' && x.amount_paise === p.paise && x.posted_at >= w.from && x.posted_at < w.to
      && (!qr0.size || qr0.has(x.account_id)));
    if (cands.length !== 1 || loose.filter((q) => q.paise === p.paise).length !== 1) continue;
    used.set(`${p.uploadId}#${p.n}`, cands[0]); taken.add(cands[0].id); timeOff.add(`${p.uploadId}#${p.n}`);
  }
  // The account the screenshots are paid into: the one their payments were found in (all bank accounts if none yet).
  const qr = new Set([...used.values()].map((r) => r.account_id));
  const qrAccounts = qr.size ? [...qr] : [...new Set(rows.map((r) => r.account_id))];
  const upTo = qrAccounts.length ? await one<{ t: number | null }>(db,
    `SELECT max(posted_at) AS t FROM bank_rows WHERE business_id = ? AND account_id IN (${placeholders(qrAccounts)})`, bid, ...qrAccounts) : null;
  const bankUpTo = upTo?.t ?? null;

  const items: UpiItem[] = [];
  let found = 0, foundPaise = 0, waiting = 0;
  // How the bank stands for each screenshot (its first payment that is not found, else found), for Needs you.
  const bankOf = new Map<string, { bank: NeedsItem['bank']; bankPaise: number | null; bankAt: number | null; shotAt: number }>();
  const byOf = new Map(mine.map((u) => [u.id, u.staff_name]));
  for (const p of pays) {
    const r = used.get(`${p.uploadId}#${p.n}`);
    const base = { what: p.what, refs: p.refs, by: byOf.get(p.uploadId) ?? null, shotPaise: p.paise, utr: p.utr, at: p.at, uploadId: p.uploadId, ...(p.n > 1 ? { n: p.n } : {}) };
    const note = (bank: NeedsItem['bank'], paise: number | null, at: number | null) => {
      if (!bankOf.has(p.uploadId) || bankOf.get(p.uploadId)!.bank === 'found') bankOf.set(p.uploadId, { bank, bankPaise: paise, bankAt: at, shotAt: p.at });
    };
    if (r && r.amount_paise === p.paise) {
      found += 1; foundPaise += r.amount_paise;
      note(timeOff.has(`${p.uploadId}#${p.n}`) ? 'timeDiffers' : 'found', r.amount_paise, r.posted_at);
      continue;
    }
    if (r) { items.push({ ...base, state: 'differs', bankPaise: r.amount_paise }); note('differs', r.amount_paise, r.posted_at); continue; }
    const state: UpiState = p.reading ? 'reading' : bankUpTo == null || bankUpTo < p.at + NEAR ? 'waiting' : 'notInBank';
    if (state === 'waiting' || state === 'reading') waiting += 1;
    const same = state === 'notInBank' ? rows.filter((x) => x.kind === 'upi_in' && x.amount_paise === p.paise && x.posted_at >= w.from && x.posted_at < w.to).map((x) => x.posted_at) : [];
    items.push({ ...base, state, bankPaise: null, ...(same.length ? { sameAmountAt: same } : {}) });
    note(state, null, null);
  }
  // Lines with no screenshot at all.
  const ticked = new Set(links.map((k) => k.target_key));
  for (const l of upiLines) {
    if ([l.bill_id, l.payment_id, l.advance_id].some((k) => k && ticked.has(k))) continue;
    items.push({ state: 'noShot', what: [nameOf(l)], refs: [refOf(l)], by: null, shotPaise: null, bankPaise: l.amount_paise, utr: null, at: l.paid_at });
  }

  // Needs you: this day's screenshots whose amount is not what was ticked, still open (staff to explain, or the owner to close).
  const open = mine.filter((u) => u.status === 'needs' || u.status === 'explained');
  const openIds = new Set(open.map((u) => u.id));
  const msgs = mine.length ? (await all<{ target_id: string; from_side: string; by_name: string; at: number; text: string | null; photo: number }>(db,
    `SELECT m.target_id, m.from_side, m.by_name, m.at, m.text, m.file_key IS NOT NULL AS photo FROM proof_messages m JOIN proof_uploads u ON u.id = m.target_id
     WHERE m.business_id = ? AND m.target_kind = 'upload' AND u.business_id = ? AND u.shift_day BETWEEN ? AND ? ORDER BY m.at`, bid, bid, addDays(day, -1), addDays(day, 2)))
    .filter((m) => mineIds.has(m.target_id)) : [];
  const msgsOf = (id: string): Msg[] => msgs.filter((m) => m.target_id === id).map((m) => ({ from: m.from_side, by: m.by_name, at: m.at, text: m.text, photo: !!m.photo }));
  for (const i of items) if (i.uploadId) i.messages = msgsOf(i.uploadId);
  const needs: NeedsItem[] = open.map((u) => {
    const b = bankOf.get(u.id);
    return { uploadId: u.id, refs: refsOf(keysOf.get(u.id) ?? []), by: u.staff_name, at: u.created_at, tickedPaise: u.ticked_paise, shotPaise: u.amount_paise,
      diffPaise: u.diff_paise ?? (u.amount_paise == null ? null : u.amount_paise - u.ticked_paise), status: u.status as NeedsItem['status'], reason: u.reason,
      reasonLabel: u.reason ? REASONS[u.reason as keyof typeof REASONS] ?? u.reason : null, remark: u.remark, note: u.close_note, utr: u.utr,
      timeUnsure: /\btime\b/i.test(u.read_note ?? ''), bank: b?.bank ?? 'waiting', bankPaise: b?.bankPaise ?? null, bankAt: b?.bankAt ?? null, shotAt: b?.shotAt ?? null,
      messages: msgsOf(u.id) };
  }).sort((a, b) => (a.status === b.status ? a.at - b.at : a.status === 'needs' ? -1 : 1));
  // A screenshot in Needs you is not listed again under UPI.
  const listed = items.filter((i) => !i.uploadId || !openIds.has(i.uploadId));
  items.length = 0;
  items.push(...listed);
  const order: Record<UpiItem['state'], number> = { notInBank: 0, differs: 1, noShot: 2, reading: 3, waiting: 4, found: 5 };
  items.sort((a, b) => order[a.state] - order[b.state] || (a.at ?? 0) - (b.at ?? 0));

  // UPI credits of the shift into that account that no screenshot claims.
  const bankNoBill = rows.filter((r) => qrAccounts.includes(r.account_id) && r.kind === 'upi_in' && r.posted_at >= w.from && r.posted_at < w.to
    && !taken.has(r.id) && r.status !== 'booked' && r.status !== 'ignored' && !OWN_COMPANY.test(r.description))
    .map((r) => ({ id: r.id, at: r.posted_at, amountPaise: r.amount_paise, description: r.description }));

  // Card: the card company's report for the shift.
  const cardLines = lines.filter((l) => l.mode === 'card');
  const settled = cardLines.length ? await all<{ id: string; amount_paise: number; auth_code: string | null; card_last4: string | null }>(db,
    `SELECT id, amount_paise, auth_code, card_last4 FROM card_settlements WHERE business_id = ? AND txn_type = 'PURCHASE' AND paid_at >= ? AND paid_at < ?`,
    bid, w.from - 60 * MIN, w.to + 60 * MIN) : [];
  const usedCard = new Set<string>();
  const missing: DayCheck['card']['missing'] = [];
  // One card payment can be shared over bills paid together: one swipe per POS payment.
  const swipes = new Map<string, { what: string[]; amountPaise: number; approval: string | null; last4: string | null }>();
  for (const l of cardLines) {
    const s = swipes.get(l.payment_id) ?? { what: [], amountPaise: 0, approval: l.card_approval, last4: l.card_last4 };
    s.what.push(nameOf(l)); s.amountPaise += l.amount_paise; swipes.set(l.payment_id, s);
  }
  let cardFound = 0;
  for (const s of swipes.values()) {
    const hit = settled.find((x) => !usedCard.has(x.id) && s.approval && x.auth_code && x.auth_code.replace(/^0+/, '') === s.approval.replace(/^0+/, ''))
      ?? settled.find((x) => !usedCard.has(x.id) && x.amount_paise === s.amountPaise && (!s.last4 || !x.card_last4 || x.card_last4 === s.last4));
    if (hit) { usedCard.add(hit.id); cardFound += 1; } else missing.push({ what: s.what.join(', '), amountPaise: s.amountPaise, approval: s.approval, last4: s.last4 });
  }
  const payouts = rows.filter((r) => r.kind === 'card_settlement' && r.posted_at >= w.to - 4 * 60 * MIN)
    .map((r) => ({ at: r.posted_at, amountPaise: r.amount_paise, description: r.description }));
  const card: DayCheck['card'] = { n: swipes.size, paise: sum(cardLines), found: cardFound, missing: settled.length ? missing : [], payouts,
    state: !swipes.size ? 'none' : !settled.length ? 'noReport' : missing.length ? 'sort' : 'done' };

  // Cash: the POS Day close.
  const cashPaise = sum(lines.filter((l) => l.mode === 'cash'));
  const close = await one<{ counted_paise: number | null; expected_paise: number | null; difference_paise: number | null; difference_reason: string | null; drawer_counted: number }>(db,
    'SELECT counted_paise, expected_paise, difference_paise, difference_reason, drawer_counted FROM pos_shift_closes WHERE business_id = ? AND shift_day = ?', bid, day);
  // The POS Cash book (2 Dec 2026): money put in or taken out of the drawer besides sales. Only other_income is income.
  const book = await all<{ kind: string; dir: string; amount_paise: number; head: string | null; person: string | null; note: string | null; at: number }>(db,
    'SELECT kind, dir, amount_paise, head, person, note, at FROM pos_cash_entries WHERE business_id = ? AND shift_day = ? ORDER BY at', bid, day);
  const byKind: Record<string, number> = {};
  for (const e of book) byKind[e.kind] = (byKind[e.kind] ?? 0) + e.amount_paise;
  const bookIn = book.filter((e) => e.dir === 'in').reduce((t, e) => t + e.amount_paise, 0);
  const bookOut = book.filter((e) => e.dir === 'out').reduce((t, e) => t + e.amount_paise, 0);
  const diff = close?.drawer_counted ? close.difference_paise ?? (close.counted_paise ?? 0) - (close.expected_paise ?? 0) : null;
  const cash: DayCheck['cash'] = { paise: cashPaise, shouldHoldPaise: cashPaise + bookIn - bookOut,
    book: { n: book.length, inPaise: bookIn, outPaise: bookOut, byKind,
      entries: book.map((e) => ({ kind: e.kind, dir: e.dir, amountPaise: e.amount_paise, what: [e.head, e.person, e.note].filter(Boolean).join(' · ') || null, at: e.at })) }, countedPaise: close?.drawer_counted ? close.counted_paise : null, expectedPaise: close?.expected_paise ?? null,
    diffPaise: diff, reason: close?.difference_reason ?? null,
    state: !cashPaise && !close && !book.length ? 'none' : !close ? 'notClosed' : !close.drawer_counted ? 'notCounted' : diff ? (diff < 0 ? 'short' : 'extra') : 'done' };

  const upiLeft = items.filter((i) => i.state === 'notInBank' || i.state === 'differs' || i.state === 'noShot').length;
  const left = upiLeft + needs.length + bankNoBill.length + card.missing.length + (cash.state === 'done' || cash.state === 'none' ? 0 : 1);
  const wait = waiting + (card.state === 'noReport' ? 1 : 0);
  return {
    day, sales,
    upi: { n: pays.length, paise: pays.reduce((t, p) => t + (p.paise ?? 0), 0), found, foundPaise, waiting, items, bankUpTo },
    needs, bankNoBill, card, cash, left, waiting: wait, status: left ? 'sort' : wait ? 'waiting' : 'done',
  };
}
