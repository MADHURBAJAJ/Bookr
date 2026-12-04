/**
 * UPI reconciliation statement of one shift (owner, 4 Dec 2026, mock stage): every UPI payment in the POS against
 * the bank's UPI lines of the same shift, line by line, so a problem shows as one bill or one bank line.
 * Rules only, no AI: the screenshot amounts, UTRs and payees were read before, when staff added them.
 *
 *   UPI in the POS
 *   less  in the POS, not in the bank (old payment shown again, paid to a person, settles with the QR, no proof)
 *   add   bank more or less than the POS bill (the differences)
 *   add   in the bank, not in the POS
 *   =     UPI received in the bank in the shift
 *
 * Matching, first that fits, each bank line used once:
 *  1. a screenshot's UTR is the bank line's UPI reference;
 *  2. the screenshot amount, within 3 hours (payments with a screenshot first);
 *  3. the POS amount, within 3 hours;
 *  4. the same amount anywhere in the shift (flagged);
 *  5. two bank lines that add up to it, within 2 hours (flagged);
 *  6. a POS payment with no screenshot that is exactly what a matched payment was paid over, within 30 minutes
 *     (one transfer for two bills, flagged).
 */
import { all, newId, now, one, stmt, type DB } from './db';
import { LEDGER_START, books } from './ledger';
import { addDays, shiftWindow } from './time';

const H = 3_600_000;
/** Differences up to this go to Round off together; bank lines with no POS payment up to CASH_GUESS are guessed as bills marked cash. */
const SMALL = 5000, CASH_GUESS = 50000;

/** A UPI payment in the POS. `booking`: the booking number when it is a booking advance's receipt. */
export type Tender = { pid: string; kind: string; at: number; paise: number; account: string | null; bills: string[]; keys: string[]; booking?: string | null };
export type Shot = { id: string; utr: string | null; paise: number; payee: string | null; at: number; staff: string | null; keys: string[] };
export type BankLine = { id: string; at: number; paise: number; ref: string | null; desc: string; account: string; accountId?: string };
export type Settlement = { id: string; day: string; paise: number; account: string };
export type UpiInput = {
  day: string; from: number; to: number;
  tenders: Tender[]; shots: Shot[]; bank: BankLine[];
  /** Bank lines outside the shift whose reference is a screenshot's UTR; `usedBy`: another screenshot that has the same UTR. */
  elsewhere: { ref: string; at: number; account: string; usedBy?: string | null }[];
  /** Bank lines of earlier days already booked by hand to a booking's advance (Advance from guests, booking picked). */
  bookedAdvances?: { key: string; bookingNo: string; ref: string | null; at: number; paise: number }[];
  /** Bookings entered in the POS with no receipt yet, to suggest for a bank line with no POS payment. */
  openBookings?: { key: string; bookingNo: string; at: number; paise: number }[];
  /** Bulk QR settlements on the next day (one amount for the shift before). */
  settlements: Settlement[];
  /** Names of the business's bank accounts, to tell a payee that is the hotel. */
  accountNames: string[];
};

type Group = { tenders: Tender[]; shots: Shot[]; pos: number; shot: number | null; at: number; times: number[]; bank: BankLine[]; how: string | null; flag: string | null };

/**
 * A line of the statement. A line to book has a `key` (its voucher is source 'day_check', id upi:<day>:<key>), Bookr's
 * `level` and `ledgerKey` (a Bookr ledger), and `side`: whether UPI to Clear is debited or credited (the ledger takes
 * the other side). `bookingKey`: a booking (advance:<id>) to link a bank line to.
 */
export type Line = { at: number | null; text: string; paise: number; flag?: string; bills?: string[]; staff?: string | null; ref?: string | null;
  key?: string; level?: 'sure' | 'check' | 'ask'; ledgerKey?: string; side?: 'dr' | 'cr'; rowId?: string; bookingKey?: string; bookingNo?: string };

const words = (s: string | null) => (s ?? '').toLowerCase().match(/[a-z]{4,}/g) ?? [];
const GENERIC = new Set(['bank', 'private', 'limited', 'ltd', 'pvt', 'the']);

export function reconcileUpi(inp: UpiInput) {
  // 1. Payments: POS payments and the screenshots ticked to them, joined where they share a bill or receipt.
  const groups: Group[] = [];
  const byKey = new Map<string, Group>();
  for (const t of [...inp.tenders].sort((a, b) => a.at - b.at)) {
    let g = t.keys.map((k) => byKey.get(k)).find(Boolean);
    const shots = inp.shots.filter((s) => s.keys.some((k) => t.keys.includes(k)));
    if (!g) g = shots.map((s) => s.keys.map((k) => byKey.get(k)).find(Boolean)).find(Boolean);
    if (!g) { g = { tenders: [], shots: [], pos: 0, shot: null, at: t.at, times: [], bank: [], how: null, flag: null }; groups.push(g); }
    g.tenders.push(t); g.pos += t.paise; g.at = Math.min(g.at, t.at); g.times.push(t.at);
    for (const s of shots) if (!g.shots.includes(s)) { g.shots.push(s); g.times.push(s.at); for (const k of s.keys) byKey.set(k, g); }
    for (const k of t.keys) byKey.set(k, g);
  }
  for (const g of groups) g.shot = g.shots.length ? g.shots.reduce((a, s) => a + s.paise, 0) : null;

  const used = new Set<string>();
  const free = () => inp.bank.filter((b) => !used.has(b.id));
  const dist = (g: Group, b: BankLine) => Math.min(...g.times.map((t) => Math.abs(t - b.at)));
  const claim = (g: Group, pick: BankLine[], how: string, flag: string | null = null) => {
    for (const b of pick) used.add(b.id);
    g.bank.push(...pick); g.how = how; g.flag = flag;
  };
  const open = () => groups.filter((g) => !g.bank.length);
  const near = (g: Group, paise: number, within: number) =>
    free().filter((b) => b.paise === paise && dist(g, b) <= within).sort((a, b) => dist(g, a) - dist(g, b))[0];

  // 2. UTR.
  for (const g of groups) {
    const refs = g.shots.map((s) => s.utr).filter((u): u is string => !!u && u.length >= 8);
    const hit = free().filter((b) => refs.some((u) => b.ref === u || b.desc.includes(u)));
    if (hit.length) claim(g, hit, 'utr');
  }
  // 3-5. Amount and time.
  const withShotFirst = () => open().sort((a, b) => Number(!a.shots.length) - Number(!b.shots.length) || a.at - b.at);
  for (const g of withShotFirst()) if (g.shot !== null) { const b = near(g, g.shot, 3 * H); if (b) claim(g, [b], 'amount'); }
  for (const g of withShotFirst()) { const b = near(g, g.pos, 3 * H); if (b) claim(g, [b], 'amount'); }
  for (const g of withShotFirst()) {
    const b = near(g, g.shot ?? g.pos, 24 * H);
    if (b) claim(g, [b], 'amount', `same amount, ${Math.round(dist(g, b) / H)} h apart`);
  }
  for (const g of withShotFirst()) {
    const want = g.shot ?? g.pos, c = free().filter((b) => dist(g, b) <= 2 * H);
    outer: for (let i = 0; i < c.length; i++) for (let j = i + 1; j < c.length; j++) if (c[i].paise + c[j].paise === want) { claim(g, [c[i], c[j]], 'split', 'one screenshot, two payments'); break outer; }
  }
  // 6. Paid together: a POS payment with no screenshot that fills a matched payment's gap.
  for (const g of open().filter((x) => !x.shots.length)) {
    const host = groups.find((h) => h !== g && h.bank.length && h.bank.reduce((a, b) => a + b.paise, 0) - h.pos === g.pos
      && Math.abs(h.at - g.at) <= 0.5 * H);
    if (host) { host.tenders.push(...g.tenders); host.pos += g.pos; host.flag = 'one payment for two POS payments'; g.pos = 0; g.tenders = []; }
  }
  const live = groups.filter((g) => g.tenders.length);

  // 7. What is left in the POS: why it is not in the bank.
  const hotel = new Set<string>();
  for (const n of inp.accountNames) for (const w of words(n)) if (!GENERIC.has(w)) hotel.add(w);
  for (const g of live) if (g.bank.length) for (const s of g.shots) for (const w of words(s.payee)) if (!GENERIC.has(w)) hotel.add(w);
  const short = inp.accountNames.map((n) => (n.toLowerCase().match(/[a-z]+/) ?? [''])[0]).filter((w) => w.length >= 3);
  const isHotel = (p: string | null) => !p || words(p).some((w) => hotel.has(w) || [...hotel].some((h) => h.length >= 6 && (w.includes(h) || h.includes(w))))
    || short.some((w) => p.toLowerCase().replace(/[^a-z]/g, '').startsWith(w));
  const desc = (g: Group) => g.tenders.map((t) => (t.booking ? `Booking advance ${t.booking}` : t.bills.length ? `Bill ${t.bills.join(', ')}` : t.kind === 'advance' ? 'Booking advance' : 'Receipt')).join(' + ');
  const pidsOf = (g: Group) => g.tenders.map((t) => t.pid).sort().join(',');
  const when = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 16).replace('T', ' ');
  const staffOf = (g: Group) => g.shots[0]?.staff ?? null;

  const notInBank: Line[] = [];
  const toQr: Group[] = [];
  for (const g of live.filter((x) => !x.bank.length)) {
    const utrs = g.shots.map((s) => s.utr).filter(Boolean) as string[];
    const old = inp.elsewhere.find((e) => utrs.includes(e.ref));
    const base = { at: g.at, paise: g.pos, bills: g.tenders.flatMap((t) => t.bills), staff: staffOf(g), key: `nib:${pidsOf(g)}`, side: 'cr' as const };
    // A booking advance whose money was booked by hand from the bank on an earlier day.
    const prior = (inp.bookedAdvances ?? []).find((b) => g.tenders.some((t) => t.keys.includes(b.key)));
    if (prior) {
      const on = when(prior.at);
      if (prior.ref && utrs.includes(prior.ref))
        notInBank.push({ ...base, text: `${desc(g)} · paid ${on}, booked from the bank then`, flag: 'matched late ✓', level: 'sure', ledgerKey: 'advances', ref: prior.ref });
      else if (old?.usedBy)
        notInBank.push({ ...base, text: `${desc(g)} · screenshot UTR ${old.ref} was used before (${old.usedBy})`, flag: 'old payment shown again', level: 'ask', ledgerKey: 'suspense', ref: old.ref });
      else if (old)
        notInBank.push({ ...base, text: `${desc(g)} · a second payment: ₹${prior.paise / 100} booked from the bank ${on}, and UTR ${old.ref} reached ${old.account} ${when(old.at)}`, flag: 'two payments for one booking', level: 'ask', ledgerKey: 'advances', ref: old.ref });
      else
        notInBank.push({ ...base, text: `${desc(g)} · the UTR differs: bank line booked ${on} has ${prior.ref ?? 'no UTR'}, the screenshot has ${utrs[0] ?? 'none'}`, flag: prior.paise === g.pos ? 'same amount, UTR differs' : 'UTR and amount differ', level: 'check', ledgerKey: 'advances' });
      continue;
    }
    if (old?.usedBy) notInBank.push({ ...base, text: `${desc(g)} · screenshot ₹${g.shot! / 100} · its UTR reached ${old.account} on ${when(old.at)} and is on another screenshot (${old.usedBy})`, flag: 'old payment shown again', level: 'ask', ledgerKey: 'suspense', ref: old.ref });
    else if (old) notInBank.push({ ...base, text: `${desc(g)} · screenshot ₹${g.shot! / 100} · its UTR reached ${old.account} on ${when(old.at)}, before this shift`, flag: 'paid before this shift', level: 'check', ledgerKey: 'suspense', ref: old.ref });
    else if (!g.shots.length) notInBank.push({ ...base, text: `${desc(g)} · no screenshot`, flag: 'no proof, not in the bank', level: 'check', ledgerKey: 'cash_counter' });
    else if (g.shots.some((s) => !isHotel(s.payee))) notInBank.push({ ...base, text: `${desc(g)} · screenshot paid to "${g.shots.find((s) => !isHotel(s.payee))!.payee}"`, flag: 'not paid to the hotel', level: 'check', ledgerKey: 'suspense' });
    else toQr.push(g);
  }
  const qrPaise = toQr.reduce((a, g) => a + g.pos, 0);
  const settled = inp.settlements.reduce((a, s) => a + s.paise, 0);
  for (const g of toQr) notInBank.push({ at: g.at, paise: g.pos, bills: g.tenders.flatMap((t) => t.bills), staff: staffOf(g), side: 'cr',
    text: `${desc(g)} · paid to the bulk QR`, flag: settled === qrPaise ? `in the settlement of ${inp.settlements[0]?.day ?? ''} ✓` : 'expected in the next QR settlement' });

  // 8. Differences and bank lines with no POS payment.
  const all_: Line[] = live.filter((g) => g.bank.length).map((g) => ({ g, bank: g.bank.reduce((a, b) => a + b.paise, 0) }))
    .filter((x) => x.bank !== x.g.pos)
    .map(({ g, bank }) => ({ at: g.at, paise: bank - g.pos, text: `${desc(g)} · POS ₹${g.pos / 100} · bank ₹${bank / 100}`, bills: g.tenders.flatMap((t) => t.bills), staff: staffOf(g),
      flag: bank < g.pos ? 'paid less' : 'paid more', key: `diff:${pidsOf(g)}`, side: bank > g.pos ? 'dr' as const : 'cr' as const,
      level: bank < g.pos ? 'check' as const : 'ask' as const, ledgerKey: bank < g.pos ? 'discount_allowed' : 'suspense' }))
    .sort((a, b) => Math.abs(b.paise) - Math.abs(a.paise));
  // Differences within ₹50 each: one Round off line for the shift.
  const small = all_.filter((l) => Math.abs(l.paise) <= SMALL), net = small.reduce((a, l) => a + l.paise, 0);
  const diffs: Line[] = [...all_.filter((l) => Math.abs(l.paise) > SMALL), ...(small.length ? [{ at: null, paise: net, flag: 'round off',
    text: `${small.length} small difference${small.length > 1 ? 's' : ''}, each within ₹${SMALL / 100} · ${small.map((l) => (l.bills ?? []).join(', ') || l.text.split(' · ')[0]).join(', ')}`,
    bills: small.flatMap((l) => l.bills ?? []), ...(net ? { key: 'round', side: net > 0 ? 'dr' as const : 'cr' as const, level: 'sure' as const, ledgerKey: 'round_off' } : {}) }] : [])];
  const taken = new Set<string>();
  const bankOnly: Line[] = free().sort((a, b) => a.at - b.at).map((b) => {
    // A booking entered with no receipt yet, same amount, within a day: book it to that booking's advance.
    const bk = (inp.openBookings ?? []).filter((o) => !taken.has(o.key) && o.paise === b.paise && Math.abs(o.at - b.at) <= 24 * H)
      .sort((x, y) => Math.abs(x.at - b.at) - Math.abs(y.at - b.at))[0];
    const base = { at: b.at, paise: b.paise, ref: b.ref, key: `bank:${b.id}`, rowId: b.id, side: 'dr' as const };
    if (bk) { taken.add(bk.key); return { ...base, text: `UPI ${b.ref ?? ''} · ${b.account} · booking ${bk.bookingNo}, no receipt yet`, flag: `booking advance ${bk.bookingNo}?`, level: 'check' as const, ledgerKey: 'advances', bookingKey: bk.key, bookingNo: bk.bookingNo }; }
    const small_ = b.paise <= CASH_GUESS;
    return { ...base, text: `UPI ${b.ref ?? ''} · ${b.account}`, flag: small_ ? 'which bill? marked cash?' : 'which bill?', level: small_ ? 'check' as const : 'ask' as const, ledgerKey: small_ ? 'cash_counter' : 'suspense' };
  });
  const look: Line[] = live.filter((g) => g.flag).map((g) => ({ at: g.at, paise: g.bank.reduce((a, b) => a + b.paise, 0), text: desc(g), flag: g.flag!, bills: g.tenders.flatMap((t) => t.bills) }));

  const sum = (l: Line[]) => l.reduce((a, x) => a + x.paise, 0);
  const pos = inp.tenders.reduce((a, t) => a + t.paise, 0), bank = inp.bank.reduce((a, b) => a + b.paise, 0);
  return {
    day: inp.day,
    pos: { paise: pos, count: inp.tenders.length },
    notInBank: { lines: notInBank.sort((a, b) => (a.at ?? 0) - (b.at ?? 0)), paise: sum(notInBank) },
    diffs: { lines: diffs, paise: sum(diffs) },
    bankOnly: { lines: bankOnly, paise: sum(bankOnly) },
    bank: { paise: bank, count: inp.bank.length },
    agrees: pos - sum(notInBank) + sum(diffs) + sum(bankOnly) === bank,
    matched: live.filter((g) => g.bank.length).length,
    /** The shift's UPI bank lines, per account: one voucher, Dr the bank, Cr UPI to Clear. */
    receipts: [...new Set(inp.bank.map((b) => b.account))].map((account) => {
      const rs = inp.bank.filter((b) => b.account === account);
      return { account, accountId: rs[0].accountId ?? null, paise: rs.reduce((a, b) => a + b.paise, 0), rowIds: rs.map((b) => b.id) };
    }),
    look,
    qr: { expected: qrPaise, settled, on: inp.settlements.map((s) => s.day) },
  };
}

/** Reads one shift from the books and makes its statement. */
export async function upiStatement(db: DB, bid: string, day: string) {
  const { from, to } = shiftWindow(day);
  const lines = await all<{ payment_id: string; kind: string; bill_id: string | null; amount_paise: number; payment_total_paise: number; paid_at: number; account: string | null; bill_no: string | null; place: string | null; advance_id: string | null; booking_no: string | null }>(db,
    `SELECT l.payment_id, l.kind, l.bill_id, l.amount_paise, l.payment_total_paise, l.paid_at, coalesce(a.name, l.pay_account) AS account, b.bill_no, b.place,
       (SELECT v.advance_id FROM pos_booking_advances v WHERE v.business_id = l.business_id AND v.receipt_payment_id = l.payment_id) AS advance_id,
       (SELECT v.booking_no FROM pos_booking_advances v WHERE v.business_id = l.business_id AND v.receipt_payment_id = l.payment_id) AS booking_no
     FROM pos_payment_lines l LEFT JOIN accounts a ON a.id = l.account_id LEFT JOIN pos_bills b ON b.id = l.bill_id
     WHERE l.business_id = ? AND l.shift_day = ? AND l.mode = 'upi'`, bid, day);
  const tenders = new Map<string, Tender>();
  for (const l of lines) {
    const t = tenders.get(l.payment_id) ?? { pid: l.payment_id, kind: l.kind, at: l.paid_at, paise: 0, account: l.account, bills: [], keys: [`receipt:${l.payment_id}`] };
    t.paise += l.amount_paise;
    if (l.bill_id) { t.keys.push(`bill:${l.bill_id}`); if (l.bill_no) t.bills.push(`${l.bill_no}${l.place ? ` ${l.place}` : ''}`); }
    if (l.advance_id) { t.keys.push(`advance:${l.advance_id}`); t.booking = l.booking_no; }
    tenders.set(l.payment_id, t);
  }
  const shotRows = await all<{ id: string; utr: string | null; paise: number; payee: string | null; created_at: number; staff_name: string | null; target_kind: string; target_key: string }>(db,
    `SELECT u.id, u.utr, coalesce(u.amount_paise, u.ticked_paise) AS paise, u.payee, u.created_at, u.staff_name, k.target_kind, k.target_key
     FROM proof_uploads u JOIN proof_links k ON k.upload_id = u.id
     WHERE u.business_id = ? AND u.shift_day BETWEEN ? AND ? AND u.status <> 'removed' AND u.mode = 'upi'`, bid, addDays(day, -1), addDays(day, 1));
  const shots = new Map<string, Shot>();
  for (const r of shotRows) {
    const s = shots.get(r.id) ?? { id: r.id, utr: r.utr, paise: r.paise, payee: r.payee, at: r.created_at, staff: r.staff_name, keys: [] };
    s.keys.push(`${r.target_kind}:${r.target_key}`);
    shots.set(r.id, s);
  }
  const keys = new Set([...tenders.values()].flatMap((t) => t.keys));
  const mine = [...shots.values()].filter((s) => s.keys.some((k) => keys.has(k)));
  const bank = (await all<{ id: string; posted_at: number; amount_paise: number; upi_ref: string | null; description: string; account: string; account_id: string }>(db,
    `SELECT r.id, r.posted_at, r.amount_paise, r.upi_ref, r.description, a.name AS account, r.account_id FROM bank_rows r JOIN accounts a ON a.id = r.account_id
     WHERE r.business_id = ? AND r.direction = 'CR' AND r.kind = 'upi_in' AND r.posted_at >= ? AND r.posted_at < ?`, bid, from, to))
    .map((r) => ({ id: r.id, at: r.posted_at, paise: r.amount_paise, ref: r.upi_ref, desc: r.description, account: r.account, accountId: r.account_id }));
  const utrs = mine.map((s) => s.utr).filter((u): u is string => !!u && u.length >= 8).slice(0, 90);
  const elsewhere = utrs.length ? (await all<{ ref: string; at: number; account: string }>(db,
    `SELECT r.upi_ref AS ref, r.posted_at AS at, a.name AS account FROM bank_rows r JOIN accounts a ON a.id = r.account_id
     WHERE r.business_id = ? AND r.direction = 'CR' AND (r.posted_at < ? OR r.posted_at >= ?) AND r.upi_ref IN (SELECT value FROM json_each(?))`,
    bid, from, to, JSON.stringify(utrs))) : [];
  // Another screenshot (not this shift's) with the same UTR: the payment was used before.
  const reuse = utrs.length ? await all<{ utr: string; who: string }>(db,
    `SELECT utr, coalesce(staff_name, '') || ' ' || shift_day AS who FROM proof_uploads WHERE business_id = ? AND status <> 'removed' AND utr IN (SELECT value FROM json_each(?))
       AND id NOT IN (SELECT value FROM json_each(?))`, bid, JSON.stringify(utrs), JSON.stringify(mine.map((s) => s.id))) : [];
  for (const e of elsewhere) (e as { usedBy?: string | null }).usedBy = reuse.find((r) => r.utr === e.ref)?.who ?? null;
  const openBookings = (await all<{ advance_id: string; booking_no: string; entered_at: number; amount_paise: number }>(db,
    `SELECT advance_id, booking_no, entered_at, amount_paise FROM pos_booking_advances WHERE business_id = ? AND cancelled = 0 AND receipt_payment_id IS NULL
       AND entered_at >= ? AND entered_at < ? AND advance_id NOT IN (SELECT advance_id FROM bank_advance_links WHERE business_id = ?)`, bid, from - 86_400_000, to + 86_400_000, bid))
    .map((v) => ({ key: `advance:${v.advance_id}`, bookingNo: v.booking_no, at: v.entered_at, paise: v.amount_paise }));
  // Bank lines of other days booked by hand to one of this shift's bookings.
  const advIds = [...tenders.values()].flatMap((t) => t.keys.filter((k) => k.startsWith('advance:')).map((k) => k.slice(8)));
  const bookedAdvances = advIds.length ? (await all<{ advance_id: string; booking_no: string; ref: string | null; at: number; paise: number }>(db,
    `SELECT k.advance_id, k.booking_no, r.upi_ref AS ref, r.posted_at AS at, r.amount_paise AS paise FROM bank_advance_links k JOIN bank_rows r ON r.id = k.bank_row_id
     WHERE k.business_id = ? AND k.advance_id IN (SELECT value FROM json_each(?)) AND (r.posted_at < ? OR r.posted_at >= ?)`, bid, JSON.stringify(advIds), from, to))
    .map((k) => ({ key: `advance:${k.advance_id}`, bookingNo: k.booking_no, ref: k.ref, at: k.at, paise: k.paise })) : [];
  const settlements = await all<Settlement>(db,
    `SELECT r.id, r.day, r.amount_paise AS paise, a.name AS account FROM bank_rows r JOIN accounts a ON a.id = r.account_id
     WHERE r.business_id = ? AND r.direction = 'CR' AND r.day = ? AND r.description LIKE '%Collection Settlement%'`, bid, addDays(day, 1));
  const accountNames = (await all<{ name: string }>(db, 'SELECT name FROM accounts WHERE business_id = ?', bid)).map((a) => a.name);
  return reconcileUpi({ day, from, to, tenders: [...tenders.values()], shots: mine, bank, elsewhere, settlements, accountNames, bookedAdvances, openBookings });
}

// ---------- Booking from the statement (owner, 4 Dec 2026): each line its own voucher against UPI to Clear.

export class UpiBookError extends Error {}
const SRC = (day: string, key: string) => `upi:${day}:${key}`;

/** The statement with what is booked, Bookr's ledger per line, and whether the shift is reconciled. */
export async function upiView(db: DB, bid: string, day: string, nowMs = Date.now()) {
  const st = await upiStatement(db, bid, day);
  const bk = await books(db, bid);
  const booked = await all<{ source_id: string; id: string; upi: number; ledgers: string | null }>(db,
    `SELECT v.source_id, v.id, (SELECT coalesce(sum(l.dr_paise + l.cr_paise), 0) FROM voucher_lines l WHERE l.voucher_id = v.id AND l.ledger_id = ?) AS upi,
       (SELECT group_concat(g.name, ' + ') FROM voucher_lines l JOIN ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = v.id AND l.ledger_id <> ?) AS ledgers
     FROM vouchers v WHERE v.business_id = ? AND v.source_kind = 'day_check' AND v.source_id LIKE ?`, bk.sys.upi_clear, bk.sys.upi_clear, bid, `upi:${day}:%`);
  const byKey = new Map(booked.map((b) => [b.source_id.slice(`upi:${day}:`.length), b]));
  const deco = (l: Line) => {
    if (!l.key) return { ...l, booked: null, ledgerId: null };
    const b = byKey.get(l.key);
    return { ...l, ledgerId: l.ledgerKey ? bk.sys[l.ledgerKey] ?? null : null,
      booked: b ? { voucherId: b.id, ledgers: b.ledgers, changed: b.upi !== Math.abs(l.paise) } : null };
  };
  const recvTotal = st.receipts.reduce((a, r) => a + r.paise, 0);
  const rb = byKey.get('recv');
  const lines = { notInBank: st.notInBank.lines.map(deco), diffs: st.diffs.lines.map(deco), bankOnly: st.bankOnly.lines.map(deco) };
  const open = [...lines.notInBank, ...lines.diffs, ...lines.bankOnly].filter((l) => l.key && (!l.booked || l.booked.changed));
  // Booked lines the statement no longer has (a receipt came later in the shift, a screenshot was removed): undo them.
  const keys = new Set([...lines.notInBank, ...lines.diffs, ...lines.bankOnly].map((l) => l.key).filter(Boolean));
  const gone = [...byKey.entries()].filter(([k]) => k !== 'recv' && !keys.has(k)).map(([key, b]) => ({ key, voucherId: b.id, ledgers: b.ledgers, paise: b.upi }));
  const ended = nowMs >= shiftWindow(day).to;
  const recv = { paise: recvTotal, accounts: st.receipts.map(({ account, paise }) => ({ account, paise })), booked: rb ? { voucherId: rb.id, changed: rb.upi !== recvTotal } : null };
  const ledgers = await all<{ id: string; name: string; grp: string; parentId: string | null }>(db, 'SELECT id, name, grp, parent_id AS parentId FROM ledgers WHERE business_id = ? ORDER BY name', bid);
  return { ...st, notInBank: { ...st.notInBank, lines: lines.notInBank }, diffs: { ...st.diffs, lines: lines.diffs }, bankOnly: { ...st.bankOnly, lines: lines.bankOnly },
    recv, gone, ended, toBook: open.length + gone.length + (recvTotal && (!rb || rb.upi !== recvTotal) ? 1 : 0),
    reconciled: ended && st.agrees && !open.length && !gone.length && (!recvTotal || (!!rb && rb.upi === recvTotal)), clearLedgerId: bk.sys.upi_clear, ledgers };
}

/** Books one line of a shift's statement (or `recv`: the shift's UPI bank lines). The statement is worked out again first. */
export async function bookUpi(db: DB, bid: string, userId: string, item: { day: string; key: string; lines: { ledgerId: string; paise: number }[]; bookingKey?: string | null }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(item.day) || item.day < LEDGER_START) throw new UpiBookError('Choose a shift from 1 Dec 2026.');
  const v = await upiView(db, bid, item.day);
  if (!v.ended) throw new UpiBookError('This shift is not over yet.');
  const bk = await books(db, bid);
  const up = bk.sys.upi_clear, t = now(), id = newId();
  if (await one(db, "SELECT 1 FROM vouchers WHERE business_id = ? AND source_kind = 'day_check' AND source_id = ?", bid, SRC(item.day, item.key)))
    throw new UpiBookError('This line is already booked. Undo it first.');
  const insV = (type: string, narration: string) => stmt(db, `INSERT INTO vouchers (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, NULL, ?, 'day_check', ?, ?, ?, ?)`, id, bid, item.day, type, narration.slice(0, 200), SRC(item.day, item.key), userId, t, t);
  const insL = (ledger: string, dr: number, cr: number) => stmt(db, 'INSERT INTO voucher_lines (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise) VALUES (?, ?, ?, ?, ?, ?)', newId(), id, bid, ledger, dr, cr);
  if (item.key === 'recv') {
    const st = await upiStatement(db, bid, item.day);
    if (!st.receipts.length) throw new UpiBookError('No UPI came into the bank in this shift.');
    const rowIds = st.receipts.flatMap((r) => r.rowIds);
    if (await one(db, 'SELECT 1 FROM bank_row_books WHERE bank_row_id IN (SELECT value FROM json_each(?))', JSON.stringify(rowIds))) throw new UpiBookError('A bank line of this shift is already booked.');
    const batch = [insV('receipt', `UPI received · ${item.day} shift · ${rowIds.length} bank lines`)];
    for (const r of st.receipts) {
      const ledger = r.accountId ? bk.byAccount.get(r.accountId) : undefined;
      if (!ledger) throw new UpiBookError(`${r.account} has no ledger.`);
      batch.push(insL(ledger, r.paise, 0));
    }
    batch.push(insL(up, 0, st.receipts.reduce((a, r) => a + r.paise, 0)));
    for (const rid of rowIds) batch.push(stmt(db, 'INSERT INTO bank_row_books (bank_row_id, business_id, voucher_id, done_by, done_at) VALUES (?, ?, ?, ?, ?)', rid, bid, id, userId, t));
    try { await db.batch(batch); } catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new UpiBookError('This shift is already booked.'); throw e; }
    return id;
  }
  const line = [...v.notInBank.lines, ...v.diffs.lines, ...v.bankOnly.lines].find((l) => l.key === item.key);
  if (!line?.side) throw new UpiBookError('This line has changed. Refresh.');
  const amt = Math.abs(line.paise);
  if (!item.lines.length || item.lines.length > 20 || item.lines.some((l) => !Number.isSafeInteger(l.paise) || l.paise <= 0)) throw new UpiBookError('Each amount is above zero.');
  if (item.lines.reduce((a, l) => a + l.paise, 0) !== amt) throw new UpiBookError('The parts do not add up to the line.');
  const ids = [...new Set(item.lines.map((l) => l.ledgerId))];
  const n = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM ledgers WHERE business_id = ? AND id IN (SELECT value FROM json_each(?))', bid, JSON.stringify(ids));
  if (n?.n !== ids.length) throw new UpiBookError('A ledger is not of this business.');
  if (ids.includes(up)) throw new UpiBookError('Choose a ledger other than UPI to clear.');
  const batch = [insV('journal', `UPI ${item.day} shift · ${line.text}`)];
  for (const l of item.lines) batch.push(line.side === 'dr' ? insL(l.ledgerId, 0, l.paise) : insL(l.ledgerId, l.paise, 0));
  batch.push(line.side === 'dr' ? insL(up, amt, 0) : insL(up, 0, amt));
  // A bank line booked to a booking's advance: remembered, so a later screenshot of that booking is matched late.
  const bkKey = item.bookingKey ?? line.bookingKey ?? null;
  if (bkKey && line.rowId && item.lines.every((l) => l.ledgerId === bk.sys.advances)) {
    const adv = await one<{ advance_id: string; booking_no: string }>(db, 'SELECT advance_id, booking_no FROM pos_booking_advances WHERE business_id = ? AND advance_id = ?', bid, bkKey.replace(/^advance:/, ''));
    if (!adv) throw new UpiBookError('No such booking.');
    batch.push(stmt(db, 'INSERT INTO bank_advance_links (bank_row_id, business_id, advance_id, booking_no, voucher_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      line.rowId, bid, adv.advance_id, adv.booking_no, id, userId, t));
  }
  try { await db.batch(batch); } catch (e) { if (String((e as Error)?.message).includes('UNIQUE')) throw new UpiBookError('This line is already booked.'); throw e; }
  return id;
}

/** Undoes a line's booking: its voucher goes, with the bank lines and booking link it covered. */
export async function undoUpi(db: DB, bid: string, day: string, key: string) {
  const v = await one<{ id: string }>(db, "SELECT id FROM vouchers WHERE business_id = ? AND source_kind = 'day_check' AND source_id = ?", bid, SRC(day, key));
  if (!v) throw new UpiBookError('This line is not booked.');
  await db.batch([stmt(db, 'DELETE FROM bank_row_books WHERE voucher_id = ?', v.id), stmt(db, 'DELETE FROM bank_advance_links WHERE voucher_id = ?', v.id),
    stmt(db, 'DELETE FROM vouchers WHERE id = ?', v.id)]);
}

