// Payment proof list (approved 24 Nov 2026). Cashiers settle as usual; nothing at the counter waits on WhatsApp. In the
// background each POS bill and receipt of the shift is matched to the proof staff post in the Guest payment group:
// a UPI screenshot or a card machine slip; cash needs none (29 Nov 2026), though a cash amount in a caption is checked. The POS shows the result to
// every cashier: matched, a difference (amount or mode), no proof yet; and the proof that fits no POS bill (extras).
// Bookr only reads and compares: nothing here changes a bill, a payment or a WhatsApp item.

import { all, type DB } from './db';
import { istToMs } from './time';
import { RECEIPT_NO, readCaption, type CaptionMode, type CaptionReading } from './waCaption';

export type PosMode = 'cash' | 'upi' | 'card' | 'room' | 'credit' | 'comp' | 'advance';
export interface ProofTender {
  paymentId: string;
  mode: PosMode;
  amountPaise: number;        // this bill's share
  totalPaise: number;         // the whole tender (one payment can settle bills paid together)
  cardApproval?: string | null;
  cardLast4?: string | null;
  paidAt: number;
  debtorName?: string | null; // the folio or account a room or credit payment went to, or a receipt was taken on
}
export interface ProofBill {
  key: string;                // the POS bill id, or the payment id of a receipt
  billNo: string | null;
  receiptNo?: string | null;  // a receipt's number ("RCPT/26-27/0057"), sent by the POS from 29 Nov 2026
  kind: 'bill' | 'receipt';
  state: 'printed' | 'settled';
  totalPaise: number;
  discountPaise: number;
  at: number;                 // printed (a bill) or paid (a receipt)
  label: string | null;       // table, guest or the account a receipt is for
  tenders: ProofTender[];
  // A bill of another shift named by proof posted in this one (28 Nov 2026): matched like the others, but listed apart
  // ("Proof for earlier bills"), never as a row of this shift.
  context?: boolean;
  shiftDay?: string | null;
}
export interface ProofItem {
  id: string;
  kind: 'upi' | 'bill' | 'card' | 'other' | null;
  amountPaise: number | null;
  billNo: string | null;
  cardApproval: string | null;
  caption: string | null;
  sentAt: number;
  docAt?: number | null;      // the payment time printed on the screenshot or slip
  messageId: string;
  replyTo: string | null;
  sender: string | null;
  /** Marked Don't ask (by itself or by a paused window): no question about it in the group; still matched and ticked. */
  noAsk?: boolean;
}

/**
 * The Don't ask / Ignore mark of a photo (alias `i`): its own mark, else that of a live paused window its sent time falls
 * in (Ignore first). Ignored photos are left out of matching altogether (30 Nov 2026).
 */
export const MARK_SQL = `coalesce(i.ask_mark, (SELECT p.mark FROM wa_pauses p WHERE p.business_id = i.business_id AND p.removed_at IS NULL
    AND i.sent_at >= p.from_at AND i.sent_at < p.to_at ORDER BY p.mark = 'ignore' DESC, p.created_at DESC LIMIT 1))`;

export interface Evidence { itemId: string; kind: 'upi' | 'bill' | 'card'; amountPaise: number | null; sentAt: number; docAt: number | null; caption: string | null; how: string }
export type RowStatus = 'waiting' | 'matched' | 'difference' | 'missing' | 'not_needed';
/** The same findings as `differences` and `missing`, as data (29 Nov 2026, for the WhatsApp payment checks). */
export type Issue =
  | { type: 'missing'; mode: CaptionMode }
  | { type: 'amount'; mode: CaptionMode; postedPaise: number; settledPaise: number; bills: string[] }
  | { type: 'mode'; posted: CaptionMode; settled: PosMode[]; postedPaise: number | null; itemId: string | null }
  | { type: 'old'; itemId: string; docAt: number }
  | { type: 'discount'; captionPaise: number; billPaise: number };
/**
 * Round-off (owner, 29 Nov 2026): a difference of up to ₹50 between the proof and the bill is round-off or tip, not a
 * difference. The row is matched and shows it as a note; the shift's small shorts are added up, flagged over ₹100.
 */
export const ROUND_OFF_PAISE = 5000;
export const ROUND_OFF_SHIFT_FLAG_PAISE = 10000;
export interface RoundOff { mode: CaptionMode; diffPaise: number; key: string }
export interface ProofRow {
  key: string; billNo: string | null; receiptNo?: string | null; kind: 'bill' | 'receipt'; state: 'printed' | 'settled'; totalPaise: number; at: number; label: string | null;
  modes: { mode: PosMode; amountPaise: number }[];
  status: RowStatus;
  proof: Evidence[];
  differences: string[];
  missing: string[];
  issues: Issue[];
  /** Differences of up to ₹50, shown as a note (negative: short). */
  roundOff: RoundOff[];
}
export interface Extra { itemIds: string[]; kind: 'upi' | 'bill' | 'card'; amountPaise: number | null; sentAt: number; caption: string | null; sender: string | null; what: string }
export interface EarlierRow extends ProofRow { shiftDay: string | null }
export interface ProofList { rows: ProofRow[]; extras: Extra[]; earlier: EarlierRow[];
  /** Every bill of another shift the proof names, whether or not its proof was posted in this shift (the checks need them). */
  others: ProofRow[];
  /** The shift's round-offs: what came in short and over, each payment once; flagged when the shorts pass ₹100. */
  roundOff: { shortPaise: number; overPaise: number; count: number; flag: boolean } }

const MIN = 60_000;
const NEEDS_PROOF: PosMode[] = ['cash', 'upi', 'card'];
const NAME: Record<CaptionMode, string> = { cash: 'cash', upi: 'UPI', card: 'card' };
const OLD_MS = 3 * 60 * MIN; // a payment made 3 hours or more before its bill was printed
const wall = (ms: number) => new Date(ms).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
const rs = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const alnum = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const digits = (s: string) => s.replace(/\D/g, '');

/** The POS bills a reference in a caption or on a bill photo names: the full number ("C261124007", "261124007"), or the
 *  running number alone ("7", "007") when only one bill of the shift has it. */
export function billsNamed(ref: string, bills: ProofBill[]): ProofBill[] {
  const r = alnum(ref);
  if (!r) return [];
  if (RECEIPT_NO.test(ref.trim())) return bills.filter((b) => b.receiptNo && alnum(b.receiptNo) === r);
  const full = bills.filter((b) => b.billNo && (alnum(b.billNo) === r || (digits(r).length >= 6 && digits(b.billNo) === digits(r))));
  if (full.length) return full;
  if (!/^\d{1,4}$/.test(r)) return [];
  // Bookr POS numbers: letter, YYMMDD, then the number within the day.
  const short = bills.filter((b) => b.billNo && /^[A-Z]*\d{9,}$/.test(alnum(b.billNo)) && Number(digits(b.billNo).slice(6)) === Number(r));
  return short.length === 1 ? short : [];
}

/** Full Bookr POS bill numbers named by these photos (a caption, or the number printed on a bill photo): letter(s),
 *  YYMMDD, the number within the day, so the bill can be found whatever shift it is in. "C261128017", "261128017". */
export function namedBillNos(items: Pick<ProofItem, 'caption' | 'billNo' | 'kind'>[]): string[] {
  const out = new Set<string>();
  const add = (ref: string) => { const r = alnum(ref); if (/^[A-Z]{0,3}\d{9,12}$/.test(r)) out.add(r); };
  for (const i of items) {
    for (const ref of readCaption(i.caption).refs) add(ref);
    if (i.kind === 'bill' && i.billNo) add(i.billNo);
  }
  return [...out];
}

class Groups {
  private up = new Map<string, string>();
  find(a: string): string { const p = this.up.get(a) ?? a; if (p === a) return a; const r = this.find(p); this.up.set(a, r); return r; }
  join(a: string, b: string) { const x = this.find(a), y = this.find(b); if (x !== y) this.up.set(x, y); }
}

type Post = { id: string; items: ProofItem[]; captions: CaptionReading[]; bills: Set<string>; how: Map<string, string> };

/**
 * Matches the shift's bills and receipts to the proof posted. `pairs` are the UPI-and-bill-photo pairs already made in
 * the WhatsApp inbox. Items are those read, not duplicates and not failed payments. `from`/`to`: the shift, for extras.
 */
export function matchProof(bills: ProofBill[], items: ProofItem[], pairs: [string, string][], from: number, to: number): ProofList {
  const useful = items.filter((i) => i.kind === 'upi' || i.kind === 'bill' || i.kind === 'card');
  // A post: photos that go together, through WhatsApp replies or an inbox pair (the UPI photo and its bill photo).
  const g = new Groups();
  const byMsg = new Map(useful.map((i) => [i.messageId, i]));
  const ids = new Set(useful.map((i) => i.id));
  for (const i of useful) if (i.replyTo && byMsg.has(i.replyTo)) g.join(i.id, byMsg.get(i.replyTo)!.id);
  for (const [a, b] of pairs) if (ids.has(a) && ids.has(b)) g.join(a, b);
  const posts = new Map<string, Post>();
  for (const i of useful) {
    const k = g.find(i.id);
    const p: Post = posts.get(k) ?? { id: k, items: [], captions: [], bills: new Set(), how: new Map() };
    p.items.push(i);
    p.captions.push(readCaption(i.caption));
    posts.set(k, p);
  }
  const attach = (p: Post, b: ProofBill, how: string) => { p.bills.add(b.key); if (!p.how.has(b.key)) p.how.set(b.key, how); };

  // 1. Named: the bill number in a caption or printed on the bill photo.
  for (const p of posts.values()) {
    for (const [n, i] of p.items.entries()) {
      for (const ref of p.captions[n].refs) for (const b of billsNamed(ref, bills)) attach(p, b, 'bill no. in caption');
      if (i.kind === 'bill' && i.billNo) for (const b of billsNamed(i.billNo, bills)) attach(p, b, 'bill photo');
    }
  }
  const loose = () => [...posts.values()].filter((p) => !p.bills.size);
  // 1b. A receipt number the POS did not send (receipts before 29 Nov 2026 went without one): the one receipt of the
  //     shift with no number whose amount is the one posted.
  for (const p of loose()) {
    const named = p.items.some((i, n) => p.captions[n].refs.some((x) => RECEIPT_NO.test(x)) || (i.kind === 'bill' && RECEIPT_NO.test(i.billNo?.trim() ?? '')));
    if (!named) continue;
    const amounts = new Set([...p.items.map((i) => i.amountPaise), ...p.captions.flatMap((c) => c.tenders.map((t) => t.amountPaise))].filter((x): x is number => !!x));
    const hits = bills.filter((b) => b.kind === 'receipt' && !b.receiptNo && amounts.has(b.totalPaise));
    if (hits.length === 1) attach(p, hits[0], 'receipt no. and amount');
  }
  const tenders = bills.flatMap((b) => b.tenders.map((t) => ({ b, t })));
  const hasProof = (b: ProofBill, kind: ProofItem['kind']) => [...posts.values()].some((p) => p.bills.has(b.key) && p.items.some((i) => i.kind === kind));

  // 2. A card slip with the approval code the cashier typed.
  for (const p of loose()) {
    const slip = p.items.find((i) => i.kind === 'card' && i.cardApproval);
    const hit = slip && tenders.find(({ t }) => t.mode === 'card' && t.cardApproval && alnum(t.cardApproval) === alnum(slip.cardApproval!));
    if (hit) attach(p, hit.b, 'approval code');
  }
  // 3. The rest by amount and time, closest first: a bill photo by its total, a UPI screenshot or card slip by the
  //    payment's whole amount, posted from an hour before the payment to two hours after.
  const near = (sentAt: number, at: number) => sentAt >= at - 60 * MIN && sentAt <= at + 120 * MIN;
  const offers: { p: Post; b: ProofBill; gap: number; how: string; slot: string }[] = [];
  for (const p of loose()) {
    const sum = (kind: ProofItem['kind']) => p.items.filter((i) => i.kind === kind).reduce((s, i) => s + (i.amountPaise ?? 0), 0);
    const first = Math.min(...p.items.map((i) => i.sentAt));
    for (const kind of ['upi', 'card'] as const) {
      const amount = sum(kind);
      if (!amount) continue;
      for (const { b, t } of tenders) {
        if (t.mode === kind && t.totalPaise === amount && near(first, t.paidAt)) {
          offers.push({ p, b, gap: Math.abs(first - t.paidAt), how: 'same amount and time', slot: `${t.paymentId}|${kind}` });
        }
      }
    }
    const photo = p.items.find((i) => i.kind === 'bill' && i.amountPaise);
    if (photo && !p.items.some((i) => i.kind !== 'bill')) {
      for (const b of bills) {
        if (b.kind === 'bill' && b.totalPaise === photo.amountPaise && near(photo.sentAt, b.at)) {
          offers.push({ p, b, gap: Math.abs(photo.sentAt - b.at), how: 'same total and time', slot: `${b.key}|bill` });
        }
      }
    }
  }
  offers.sort((x, y) => x.gap - y.gap);
  const taken = new Set<string>();
  for (const o of offers) {
    if (o.p.bills.size || taken.has(o.slot)) continue;
    // Two posts of the same amount at the same distance: leave both for a person.
    if (offers.some((x) => x.p !== o.p && x.slot === o.slot && x.gap === o.gap && !x.p.bills.size)) continue;
    const kind = o.slot.endsWith('|bill') ? 'bill' : o.slot.endsWith('|card') ? 'card' : 'upi';
    // One bill photo a bill; payments are told apart by their slot (a split can have two UPI screenshots).
    if (kind === 'bill' && hasProof(o.b, kind)) continue;
    taken.add(o.slot);
    for (const t of o.b.tenders) if (o.slot.startsWith(t.paymentId)) for (const x of tenders) if (x.t.paymentId === t.paymentId) attach(o.p, x.b, o.how);
    attach(o.p, o.b, o.how);
  }

  // 4. Each bill: what it needs against what was posted.
  const rowOf = (b: ProofBill): ProofRow => {
    const mine = [...posts.values()].filter((p) => p.bills.has(b.key));
    const proof: Evidence[] = mine.flatMap((p) => p.items.map((i) => ({ itemId: i.id, kind: i.kind as Evidence['kind'], amountPaise: i.amountPaise,
      sentAt: i.sentAt, docAt: i.docAt ?? null, caption: i.caption, how: p.how.get(b.key)! })));
    const captions = mine.flatMap((p) => p.captions);
    const modes = new Map<PosMode, number>();
    const seen = new Set<string>();
    for (const t of b.tenders) {
      // A payment shared with other bills is proved by its whole amount.
      if (seen.has(t.paymentId)) continue;
      seen.add(t.paymentId);
      modes.set(t.mode, (modes.get(t.mode) ?? 0) + (NEEDS_PROOF.includes(t.mode) ? t.totalPaise : t.amountPaise));
    }
    // One payment posted for several bills (a caption naming two bills, or bills paid together): checked against what
    // those bills together were settled by in that mode, each payment counted once.
    const together = (mode: CaptionMode, has: (p: Post) => boolean) => {
      const keys = new Set<string>([b.key]);
      for (const p of mine) if (has(p)) for (const k of p.bills) keys.add(k);
      const group = bills.filter((x) => keys.has(x.key));
      const paid = new Map<string, number>();
      for (const x of group) for (const t of x.tenders) if (t.mode === mode) paid.set(t.paymentId, t.totalPaise);
      const names = group.length > 1 ? ` for ${group.map((x) => x.billNo ?? 'a receipt').join(' + ')}` : '';
      return { need: [...paid.values()].reduce((a, v) => a + v, 0), names, many: group.length > 1, nos: group.map((x) => x.billNo ?? '').filter(Boolean) };
    };
    const differences: string[] = [];
    const missing: string[] = [];
    const issues: Issue[] = [];
    const roundOff: RoundOff[] = [];
    // A difference of up to ₹50: round-off or tip, kept as a note (the issue stays for the WhatsApp checks).
    const small = (mode: CaptionMode, posted_: number, need: number, nos: string[]) => {
      const diff = posted_ - need;
      if (diff === 0 || Math.abs(diff) > ROUND_OFF_PAISE) return false;
      roundOff.push({ mode, diffPaise: diff, key: `${mode}|${nos.length ? [...nos].sort().join('+') : b.key}` });
      return true;
    };
    const posted = (kind: 'upi' | 'card') => proof.filter((e) => e.kind === kind);
    const said = (mode: CaptionMode) => captions.flatMap((c) => c.tenders.filter((t) => t.mode === mode));
    if (b.state === 'settled') {
      for (const mode of NEEDS_PROOF as CaptionMode[]) {
        const need = modes.get(mode);
        if (mode === 'cash') {
          const notes = said('cash');
          // Cash needs no note or photo (owner, 29 Nov 2026); a cash amount written in a caption is still checked.
          const written = notes.filter((n) => n.amountPaise != null).reduce((s, n) => s + n.amountPaise!, 0);
          const all = together('cash', (p) => p.captions.some((c) => c.tenders.some((t) => t.mode === 'cash')));
          if (need && written && written !== all.need) {
            if (!small('cash', written, all.need, all.nos)) differences.push(`Cash ${rs(written)} in caption, settled ${rs(all.need)} cash${all.names}`);
            issues.push({ type: 'amount', mode, postedPaise: written, settledPaise: all.need, bills: all.nos });
          }
          if (!need && notes.length) {
            differences.push(`Caption says cash, settled as ${settledAs(modes)}`);
            issues.push({ type: 'mode', posted: 'cash', settled: [...modes.keys()], postedPaise: written || null, itemId: proof[0]?.itemId ?? null });
          }
          continue;
        }
        const ev = posted(mode);
        const got = ev.reduce((s, e) => s + (e.amountPaise ?? 0), 0);
        if (need && !ev.length) { missing.push(mode === 'upi' ? 'No UPI screenshot' : 'No card slip'); issues.push({ type: 'missing', mode }); }
        const all = together(mode, (p) => p.items.some((i) => i.kind === mode));
        if (need && ev.length && got && got !== all.need) {
          if (!small(mode, got, all.need, all.nos)) differences.push(`${NAME[mode]} ${rs(got)} posted, settled ${rs(all.need)} ${NAME[mode]}${all.names}`);
          issues.push({ type: 'amount', mode, postedPaise: got, settledPaise: all.need, bills: all.nos });
        }
        if (!need && ev.length && !(all.many && got === all.need)) {
          differences.push(`${mode === 'upi' ? 'UPI screenshot' : 'Card slip'} ${got ? `${rs(got)} ` : ''}posted, settled as ${settledAs(modes)}`);
          issues.push({ type: 'mode', posted: mode, settled: [...modes.keys()], postedPaise: got || null, itemId: ev[0].itemId });
        }
        if (!need && !ev.length && said(mode).length) {
          differences.push(`Caption says ${NAME[mode]}, settled as ${settledAs(modes)}`);
          issues.push({ type: 'mode', posted: mode, settled: [...modes.keys()], postedPaise: said(mode)[0].amountPaise ?? null, itemId: proof[0]?.itemId ?? null });
        }
      }
      const disc = captions.find((c) => c.discountPaise != null)?.discountPaise;
      // An old screenshot or slip posted again for this bill: its payment was made well before the bill was printed.
      for (const e of proof) {
        if ((e.kind === 'upi' || e.kind === 'card') && e.docAt != null && e.docAt < b.at - OLD_MS) {
          differences.push(`${e.kind === 'upi' ? 'Screenshot' : 'Card slip'} is from ${wall(e.docAt)}, before the bill`);
          issues.push({ type: 'old', itemId: e.itemId, docAt: e.docAt });
        }
      }
      if (disc != null && disc !== b.discountPaise) {
        differences.push(`Discount ${rs(disc)} in caption, ${rs(b.discountPaise)} on the bill`);
        issues.push({ type: 'discount', captionPaise: disc, billPaise: b.discountPaise });
      }
    }
    const needsAny = [...modes.keys()].some((m) => m !== 'cash' && NEEDS_PROOF.includes(m));
    const status: RowStatus = b.state === 'printed' ? 'waiting'
      : differences.length ? 'difference' : missing.length ? 'missing' : needsAny || proof.length ? 'matched' : 'not_needed';
    return { key: b.key, billNo: b.billNo, receiptNo: b.receiptNo ?? null, kind: b.kind, state: b.state, totalPaise: b.totalPaise, at: b.at, label: b.label,
      modes: [...modes].map(([mode, amountPaise]) => ({ mode, amountPaise })), status, proof, differences, missing, issues, roundOff };
  };
  const rows = bills.filter((b) => !b.context).map(rowOf);
  // Bills of other shifts with proof posted in this one.
  const inShift = (e: Evidence) => e.sentAt >= from && e.sentAt < to;
  const earlier: EarlierRow[] = bills.filter((b) => b.context).map((b) => ({ ...rowOf(b), shiftDay: b.shiftDay ?? null }))
    .filter((r) => r.proof.some(inShift)).sort((a, b) => a.at - b.at);

  // 5. Extras: proof posted in the shift that fits no POS bill. A bill photo counts only when it says how it was paid
  //    or names a bill the POS does not have.
  const extras: Extra[] = [];
  for (const p of loose()) {
    const first = p.items.reduce((a, i) => (i.sentAt < a.sentAt ? i : a));
    if (first.sentAt < from || first.sentAt >= to) continue;
    const pay = p.items.find((i) => i.kind === 'upi' || i.kind === 'card');
    const photo = p.items.find((i) => i.kind === 'bill');
    const cash = p.captions.flatMap((c) => c.tenders).find((t) => t.mode === 'cash');
    if (!pay && !cash && !photo?.billNo) continue;
    const main = pay ?? photo ?? first;
    const amount = pay ? p.items.filter((i) => i.kind === main.kind).reduce((s, i) => s + (i.amountPaise ?? 0), 0) || null
      : cash?.amountPaise ?? photo?.amountPaise ?? null;
    const what = pay ? `${pay.kind === 'upi' ? 'UPI' : 'Card'}${amount ? ` ${rs(amount)}` : ''}, no POS bill`
      : `${cash ? 'Cash' : 'Bill photo'}${photo?.billNo ? ` bill ${photo.billNo}` : ''}${amount ? ` ${rs(amount)}` : ''}, not in the POS`;
    extras.push({ itemIds: p.items.map((i) => i.id), kind: main.kind as Extra['kind'], amountPaise: amount, sentAt: first.sentAt,
      caption: p.items.map((i) => i.caption).filter(Boolean).join(' / ') || null, sender: first.sender, what });
  }
  extras.sort((a, b) => a.sentAt - b.sentAt);
  // Each payment's round-off once, however many bills it paid.
  const seen = new Map<string, number>();
  for (const r of rows) for (const x of r.roundOff) seen.set(x.key, x.diffPaise);
  const diffs = [...seen.values()];
  const shortPaise = diffs.filter((d) => d < 0).reduce((t, d) => t - d, 0);
  const others = bills.filter((b) => b.context).map(rowOf);
  return { rows, extras, earlier, others, roundOff: { shortPaise, overPaise: diffs.filter((d) => d > 0).reduce((t, d) => t + d, 0), count: diffs.length,
    flag: shortPaise > ROUND_OFF_SHIFT_FLAG_PAISE } };
}

function settledAs(modes: Map<PosMode, number>) {
  const m = [...modes.keys()];
  return m.length ? m.map((x) => (x === 'upi' ? 'UPI' : x)).join(' + ') : 'nothing';
}

// ----- in the database

/** The bills the POS has sent Bookr for a shift (settled only), and money received on accounts (receipts), as the list
 *  wants them. */
export async function loadShiftBills(db: DB, bid: string, day: string): Promise<ProofBill[]> {
  const rows = await all<{ id: string; bill_no: string; place: string | null; guest_name: string | null; printed_at: number; total_paise: number; discount_paise: number }>(db,
    `SELECT id, bill_no, place, guest_name, printed_at, total_paise, discount_paise + settle_discount_paise AS discount_paise
     FROM pos_bills WHERE business_id = ? AND shift_day = ? ORDER BY settled_at`, bid, day);
  const lines = await all<{ bill_id: string | null; payment_id: string; mode: PosMode; amount_paise: number; payment_total_paise: number;
    card_approval: string | null; card_last4: string | null; debtor_name: string | null; paid_at: number; receipt_no: string | null }>(db,
    `SELECT l.bill_id, l.payment_id, l.mode, l.amount_paise, l.payment_total_paise, l.card_approval, l.card_last4, l.debtor_name, l.paid_at,
       CASE WHEN l.bill_id IS NULL THEN (SELECT json_extract(m.body, '$.receiptNo') FROM pos_messages m WHERE m.id = l.message_id) END AS receipt_no
     FROM pos_payment_lines l WHERE l.business_id = ? AND l.shift_day = ? ORDER BY l.paid_at`, bid, day);
  const tender = (l: (typeof lines)[number]) => ({ paymentId: l.payment_id, mode: l.mode, amountPaise: l.amount_paise, totalPaise: l.payment_total_paise,
    cardApproval: l.card_approval, cardLast4: l.card_last4, paidAt: l.paid_at, debtorName: l.debtor_name });
  const bills: ProofBill[] = rows.map((b) => ({ key: b.id, billNo: b.bill_no, kind: 'bill', state: 'settled', totalPaise: b.total_paise,
    discountPaise: b.discount_paise, at: b.printed_at, label: b.place ?? b.guest_name, tenders: lines.filter((l) => l.bill_id === b.id).map(tender) }));
  const receipts = new Map<string, ProofBill>();
  for (const l of lines.filter((x) => !x.bill_id)) {
    const r = receipts.get(l.payment_id) ?? { key: l.payment_id, billNo: null, receiptNo: l.receipt_no, kind: 'receipt' as const, state: 'settled' as const, totalPaise: 0, discountPaise: 0,
      at: l.paid_at, label: l.debtor_name, tenders: [] };
    r.totalPaise += l.amount_paise;
    r.tenders.push(tender(l));
    receipts.set(l.payment_id, r);
  }
  return [...bills, ...receipts.values()];
}

/** Bills the POS has sent Bookr, with their payment lines, as the proof list wants them. */
async function sentBills(db: DB, bid: string, where: string, ...args: unknown[]): Promise<ProofBill[]> {
  const rows = await all<{ id: string; bill_no: string; place: string | null; guest_name: string | null; printed_at: number; total_paise: number;
    discount_paise: number; shift_day: string }>(db,
    `SELECT id, bill_no, place, guest_name, printed_at, total_paise, discount_paise + settle_discount_paise AS discount_paise, shift_day
     FROM pos_bills WHERE business_id = ? AND ${where} ORDER BY settled_at LIMIT 600`, bid, ...args);
  if (!rows.length) return [];
  const lines: { bill_id: string; payment_id: string; mode: PosMode; amount_paise: number; payment_total_paise: number; card_approval: string | null;
    card_last4: string | null; paid_at: number; debtor_name: string | null }[] = [];
  for (let k = 0; k < rows.length; k += 80) {
    const part = rows.slice(k, k + 80).map((b) => b.id);
    lines.push(...await all<(typeof lines)[number]>(db, `SELECT bill_id, payment_id, mode, amount_paise, payment_total_paise, card_approval, card_last4, paid_at, debtor_name
      FROM pos_payment_lines WHERE business_id = ? AND bill_id IN (${part.map(() => '?').join(',')}) ORDER BY paid_at`, bid, ...part));
  }
  return rows.map((b) => ({ key: b.id, billNo: b.bill_no, kind: 'bill', state: 'settled', totalPaise: b.total_paise, discountPaise: b.discount_paise,
    at: b.printed_at, label: b.place ?? b.guest_name, shiftDay: b.shift_day,
    tenders: lines.filter((l) => l.bill_id === b.id).map((l) => ({ paymentId: l.payment_id, mode: l.mode, amountPaise: l.amount_paise,
      totalPaise: l.payment_total_paise, cardApproval: l.card_approval, cardLast4: l.card_last4, paidAt: l.paid_at, debtorName: l.debtor_name })) }));
}

/** Bills of another shift or day named by this proof (28 Nov 2026): a bill number says the day it was printed, so it is
 *  found by number among the bills the POS has sent, and matched apart from the shift's own bills (`context`). The
 *  payment checks load them too (30 Nov 2026): without them a post for the last bill of the previous shift was left
 *  unmatched and taken, by amount and time, as a second payment for a bill of this shift. */
export async function contextBills(db: DB, bid: string, bills: ProofBill[], items: Pick<ProofItem, 'caption' | 'billNo' | 'kind'>[]): Promise<ProofBill[]> {
  const have = new Set(bills.flatMap((b) => (b.billNo ? [alnum(b.billNo), b.billNo.replace(/\D/g, '')] : [])));
  const keys = new Set(bills.map((b) => b.key));
  const wanted = namedBillNos(items).filter((n) => !have.has(n) && !have.has(n.replace(/\D/g, ''))).map((n) => n.replace(/\D/g, '')).slice(0, 50);
  if (!wanted.length) return [];
  return (await sentBills(db, bid, `ltrim(upper(bill_no), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ-') IN (${wanted.map(() => '?').join(',')})`, ...wanted))
    .filter((b) => !keys.has(b.key)).map((b) => ({ ...b, context: true }));
}

/** The shift's window: from its start hour on the day to the same hour the next day (India time). */
export function shiftWindow(day: string, startHour: number): [number, number] {
  const [y, m, d] = day.split('-').map(Number);
  const from = istToMs(y, m, d, startHour);
  return [from, from + 24 * 60 * MIN];
}

/** The proof posted around a shift in the business's proof groups, and how many photos are still being read. */
export async function loadProof(db: DB, businessId: string, from: number, to: number, billNos: (string | null)[] = []) {
  // A bill number or a reply can tie a photo posted a little before the shift, or after it, to a bill of the shift.
  const lo = from - 6 * 60 * MIN, hi = to + 6 * 60 * MIN;
  // Proof posted later still for a bill of this shift (an old bill paid days after): found by the date part of its
  // number in a caption or on a bill photo, up to 30 days on (28 Nov 2026).
  const dates = [...new Set(billNos.map((n) => digits(n ?? '')).filter((d) => d.length >= 9).map((d) => d.slice(0, 6)))].slice(0, 4);
  const late = dates.length ? ` OR (i.sent_at > ? AND i.sent_at <= ? AND (${dates.map(() => '(i.caption LIKE ? OR i.bill_no LIKE ?)').join(' OR ')}))` : '';
  const lateArgs = dates.length ? [hi, hi + 30 * 24 * 60 * MIN, ...dates.flatMap((d) => [`%${d}%`, `%${d}%`])] : [];
  const rows = await all<{ id: string; kind: ProofItem['kind']; amount_paise: number | null; bill_no: string | null; card_approval: string | null;
    caption: string | null; sent_at: number; doc_at: number | null; wa_message_id: string; reply_to_id: string | null; sender: string | null; read_status: string; status: string; mark: string | null }>(db,
    `SELECT i.id, i.kind, i.amount_paise, i.bill_no, i.card_approval, i.caption, i.sent_at, i.doc_at, i.wa_message_id, i.reply_to_id,
       coalesce(i.sender_name, i.sender_number) AS sender, i.read_status, i.status, ${MARK_SQL} AS mark
     FROM wa_items i JOIN wa_groups g ON g.id = i.group_id
     WHERE i.business_id = ? AND g.pos_proof = 1 AND (i.kind IS NULL OR i.kind NOT IN ('bill_register', 'expense_list', 'cash_summary')) AND (i.sent_at BETWEEN ? AND ?${late}) ORDER BY i.sent_at`, businessId, lo, hi, ...lateArgs);
  const items: ProofItem[] = rows.filter((r) => r.read_status === 'read' && r.status !== 'rejected' && r.status !== 'duplicate' && r.mark !== 'ignore')
    .map((r) => ({ id: r.id, kind: r.kind, amountPaise: r.amount_paise, billNo: r.bill_no, cardApproval: r.card_approval, caption: r.caption,
      sentAt: r.sent_at, docAt: r.doc_at, messageId: r.wa_message_id, replyTo: r.reply_to_id, sender: r.sender, ...(r.mark === 'no_ask' ? { noAsk: true } : {}) }));
  const reading = rows.filter((r) => (r.read_status === 'waiting' || r.read_status === 'reading') && r.sent_at >= from && r.sent_at < to).length;
  const ids = items.map((i) => i.id);
  const pairs: [string, string][] = [];
  // 40 at a time: each id is bound twice, and D1 refuses more than 100 bound values (a busy shift has well over 50 photos).
  for (let k = 0; k < ids.length; k += 40) {
    const part = ids.slice(k, k + 40);
    const marks = part.map(() => '?').join(',');
    for (const p of await all<{ upi_item_id: string; bill_item_id: string }>(db,
      `SELECT upi_item_id, bill_item_id FROM wa_pairs WHERE upi_item_id IN (${marks}) OR bill_item_id IN (${marks})`, ...part, ...part)) {
      pairs.push([p.upi_item_id, p.bill_item_id]);
    }
  }
  return { items, pairs, reading };
}
