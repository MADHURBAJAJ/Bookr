// WhatsApp payment checks (approved 29 Nov 2026; the owner's checklist of 36 cases and the messages mock, in Hinglish).
// Every minute Bookr matches the shift's POS bills to the proof posted in the Guest payment group (src/posProof.ts) and,
// in groups switched on (wa_groups.post_checks), queues for the listener: ✅ on proof that matches, and a short reply in
// the group, quoting the photo and tagging who posted it, when something does not. A staff text reply to one of those
// messages is stored with the check for reconciliation (nothing is entered in the POS) and gets a ✅. Each check is also a
// line on the accountant's list. Rules the owner chose: a difference of up to ₹50 is round-off or tip (✅ only); first
// message 15 minutes after the bill, one reminder at 30; a tip or discount over 20% of the bill, or small differences in a
// shift adding up to more than ₹100, are flagged for the owner too; the 8 am summary goes in the same group.

import { all, newId, now, one, stmt, type DB } from './db';
import type { Env } from './types';
import { contextBills, loadProof, loadShiftBills, MARK_SQL, matchProof, shiftWindow, type Issue, type ProofBill, type ProofItem, type ProofRow } from './posProof';
import { addDays, istDay, istToMs, shiftDayOf } from './time';
import { RECEIPT_NO, readCaption } from './waCaption';

export const TOLERANCE_PAISE = 5000;
export const SHIFT_FLAG_PAISE = 10000;
export const TIP_FLAG_PCT = 20;
export const HOURLY_CAP = 60;
const MIN = 60_000;
const ASK_AFTER = 15 * MIN;
const REMIND_AFTER = 15 * MIN;      // after the first message: 30 minutes from the bill
const RECENT = 6 * 60 * MIN;        // only bills and photos of the last 6 hours are asked about or ticked
const OLD_MS = 3 * 60 * MIN;
const ADVANCE_MS = 24 * 60 * MIN;
const START_HOUR = 8;
const POSTER = '{poster} ';         // the listener puts @<number of who posted> here

const rs = (p: number) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`;
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).replace(/\s?([ap])\.?m\.?/i, ' $1m').toLowerCase();
const dayName = (day: string) => { const [, m, d] = day.split('-').map(Number); return `${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]}`; };
const MODE: Record<string, string> = { cash: 'cash', upi: 'UPI', card: 'card', room: 'room', credit: 'credit', comp: 'comp', advance: 'advance' };

// ----- the messages (as approved: Hinglish, "Reply:", "karo", "and")

/** "Bill C261129048", or "Receipt RCPT/26-27/0057 (Ms. Guest)" / "Receipt I A · Guest" for money received on an account. */
const doc = (name: string) => /^(RCPT\/|receipt )/i.test(name) ? `Receipt ${name.replace(/^receipt /i, '')}` : `Bill ${name}`;

export const MSG = {
  less: (bill: string, billP: number, got: number, what: 'UPI' | 'card slip') => what === 'UPI'
    ? `${POSTER}${doc(bill)}: bill ${rs(billP)}, UPI ${rs(got)} aaya (${rs(billP - got)} kam). Reply: discount, cash, ya doosra screenshot.`
    : `${POSTER}${doc(bill)}: bill ${rs(billP)}, card slip ${rs(got)} (${rs(billP - got)} kam). Reply: discount, cash, ya doosri slip.`,
  more: (bill: string, billP: number, got: number, what: 'UPI' | 'card slip') => what === 'UPI'
    ? `${POSTER}${doc(bill)}: bill ${rs(billP)}, UPI ${rs(got)} aaya (${rs(got - billP)} zyada). Reply: tip, ya kis doosre bill ka hai.`
    : `${POSTER}${doc(bill)}: bill ${rs(billP)}, card slip ${rs(got)} (${rs(got - billP)} zyada). Reply: tip, ya kis doosre bill ka hai.`,
  noProof: (bill: string, p: number, mode: 'upi' | 'card') => mode === 'upi'
    ? `${POSTER}${doc(bill)} · ${rs(p)} UPI: abhi tak UPI screenshot nahi aaya. Isi bill pe reply karke bhejo.`
    : `${POSTER}${doc(bill)} · ${rs(p)} card: abhi tak card slip nahi aayi. Isi bill pe reply karke bhejo.`,
  reminder: (bill: string, p: number, mode: 'upi' | 'card') => mode === 'upi'
    ? `${POSTER}Reminder: ${doc(bill).replace(/^Bill /, 'bill ')} · ${rs(p)} UPI ka screenshot abhi bhi nahi aaya.`
    : `${POSTER}Reminder: ${doc(bill).replace(/^Bill /, 'bill ')} · ${rs(p)} card ki slip abhi bhi nahi aayi.`,
  nothing: (bill: string, p: number, at: number) =>
    `${doc(bill)} · ${rs(p)} UPI POS mein ${clock(at)} pe settle hua, par yahan kuch post nahi hua. Bill and UPI screenshot post karo.`,
  split: (bill: string, cash: number, upi: number) =>
    `${POSTER}${doc(bill)}: cash ${rs(cash)} + UPI ${rs(upi)} se paid hai. ${rs(upi)} ka UPI screenshot abhi nahi aaya.`,
  failed: (bill: string | null, pending: boolean, card: boolean) => card
    ? `${POSTER}${bill ? `${doc(bill)}: ` : ''}ye card slip declined hai. Payment dobara lo.`
    : `${POSTER}${bill ? `${doc(bill)}: ` : ''}is screenshot mein payment ${pending ? 'pending' : 'failed'} hai. Guest se check karo.`,
  sameUtr: (utr: string, p: number | null, other: string) =>
    `${POSTER}Ye UPI (ref …${utr.slice(-4)}${p ? `, ${rs(p)}` : ''}) pehle hi ${other} ke liye post ho chuka hai. Is bill ka apna screenshot bhejo.`,
  unreadable: () => `${POSTER}Ye screenshot padha nahi ja raha. Saaf screenshot bhejo.`,
  whichBill: (p: number, at: number, many: boolean) =>
    many ? `${POSTER}UPI ${rs(p)}, ${clock(at)}: ye kin bills ka hai? Reply: bill numbers.` : `${POSTER}UPI ${rs(p)}, ${clock(at)}: ye kis bill ka hai? Reply: bill number.`,
  whichCard: (p: number | null, at: number) => `${POSTER}Card slip${p ? ` ${rs(p)}` : ''}, ${clock(at)}: ye kis bill ka hai? POS mein nahi mila. Reply: bill number.`,
  notInPos: (no: string | null, p: number | null) => RECEIPT_NO.test(no?.trim() ?? '')
    ? `${POSTER}Receipt ${no}${p ? ` · ${rs(p)}` : ''}: POS mein nahi mili. Reply: POS ka receipt number.`
    : `${POSTER}${no ? `Bill ${no}` : 'Ye bill'}${p ? ` · ${rs(p)}` : ''}: POS mein nahi mila. Reply: POS ka bill number.`,
  mode: (bill: string, pos: string, photo: string, p: number | null, options: string) =>
    `${POSTER}${doc(bill)}: POS mein ${pos} hai, par ${photo === 'cash' ? `photo pe cash${p ? ` ${rs(p)}` : ''} likha hai` : `ye photo${p ? ` ${rs(p)} ka` : ''} ${photo === 'upi' ? 'UPI' : 'card slip'} hai`}. Sahi kya hai? Reply: ${options}.`,
  /** One UPI for several bills, some settled to a room folio (owner, 30 Nov 2026): take a UPI receipt on each folio. */
  roomUpi: (upi: number, bills: { no: string; paise: number }[], onRoom: string[], rooms: { room: string; paise: number }[]) =>
    `${POSTER}UPI ${rs(upi)} = ${bills.map((b) => `bill ${b.no} ${rs(b.paise)}`).join(' + ').replace(/ \+ bill /g, ' + ')} ✓. ${onRoom.join(' aur ')} POS mein room pe hai. `
    + `${rooms.map((r, k) => `${k ? 'room' : 'Room'} ${r.room} pe ${rs(r.paise)}`).join(' aur ')} ki UPI receipt banao.`,
  cancelled: (bill: string, p: number, at: number) => `${doc(bill)} · ${rs(p)} ${clock(at)} pe cancel hua. Reply: reason.`,
  altered: (bill: string, before: number, after: number) => `${doc(bill)} print ke baad badla gaya: ${rs(before)} → ${rs(after)}. Reply: reason.`,
};

// ----- what staff reply

export type Answer =
  | { as: 'discount' } | { as: 'cash'; paise: number | null } | { as: 'tip' } | { as: 'other_bill'; billNos: string[] }
  | { as: 'mode'; mode: 'cash' | 'upi' | 'card' } | { as: 'bills'; billNos: string[] } | { as: 'reason'; text: string } | { as: 'note'; text: string }
  | { as: 'unclear' };

const billRefs = (t: string) => [
  ...[...t.matchAll(/\brcpt\s*\/\s*(\d{2})\s*-\s*(\d{2})\s*\/\s*([a-z]?\d{1,6})\b/gi)].map((m) => `RCPT/${m[1]}-${m[2]}/${m[3].toUpperCase()}`),
  ...[...t.matchAll(/\b[A-Za-z]{0,3}\d{6,12}\b/g)].map((m) => m[0].toUpperCase()),
];

/** Reads a staff reply for the case it answers. `side` is less or more for an amount difference. */
export function readAnswer(scenario: number, text: string, side?: 'less' | 'more'): Answer {
  const t = text.trim().toLowerCase();
  const refs = billRefs(text);
  if (scenario === 3 || scenario === 20) {
    if (side !== 'more' && /disc|discount|chhoot|chut/.test(t)) return { as: 'discount' };
    if (side === 'more' && /\btip\b|tips/.test(t)) return { as: 'tip' };
    if (refs.length) return { as: 'other_bill', billNos: refs };
    if (side !== 'more' && /cash|nakad/.test(t)) {
      const n = /(\d[\d,]*)/.exec(t);
      return { as: 'cash', paise: n ? Number(n[1].replace(/,/g, '')) * 100 : null };
    }
    return { as: 'unclear' };
  }
  if (scenario === 15) {
    const has = (re: RegExp) => re.test(t);
    const modes = (['cash', 'upi', 'card'] as const).filter((m) => has(m === 'upi' ? /\bupi\b|online|gpay|phonepe|paytm/ : m === 'card' ? /card|swipe/ : /cash|nakad/));
    return modes.length === 1 ? { as: 'mode', mode: modes[0] } : { as: 'unclear' };
  }
  if (scenario === 11 || scenario === 24) return refs.length ? { as: 'bills', billNos: refs } : { as: 'unclear' };
  if (scenario === 30 || scenario === 31) return t.length >= 2 ? { as: 'reason', text: text.trim().slice(0, 300) } : { as: 'unclear' };
  return t.length >= 2 ? { as: 'note', text: text.trim().slice(0, 300) } : { as: 'unclear' };
}

export function answerLine(a: Answer, by: string | null): string {
  const who = by ? ` (${by})` : '';
  switch (a.as) {
    case 'discount': return `reply: discount${who}`;
    case 'cash': return `reply: ${a.paise ? `${rs(a.paise)} ` : ''}cash${who}`;
    case 'tip': return `reply: tip${who}`;
    case 'other_bill': return `reply: also for ${a.billNos.join(', ')}${who}`;
    case 'mode': return `reply: ${MODE[a.mode]}${who}`;
    case 'bills': return `reply: bill ${a.billNos.join(', ')}${who}`;
    case 'reason': return `reason: ${a.text}${who}`;
    case 'note': return `reply: ${a.text}${who}`;
    default: return `reply not understood${who}`;
  }
}

// ----- the plan for one shift (pure, so it can be tested)

export interface CheckItem extends ProofItem {
  groupId: string; utr: string | null; readFailed: boolean; legible: string | null; payStatus: string | null; senderName: string | null;
}
export interface PlanCheck {
  topic: string; scenario: number; billNo: string | null; itemId: string | null; diffPaise: number | null; note: string; flag: boolean;
  /** The message to post (once), quoting and tagging the poster of `quote`. */
  ask?: { text: string; quote: string | null; groupId: string | null; reminder?: string };
  /** True when the check is settled by what was posted (the proof came): close it. */
  done?: boolean;
}
export interface Plan { reacts: { messageId: string; groupId: string }[]; checks: PlanCheck[]; /** Topics now fine (the proof came): open checks on them close. */ fine: string[] }
export interface Prior { topic: string; state: string; answer: Answer | null }
/** A UPI receipt the POS took on a folio or account (any shift), to close a room bill paid by UPI. */
export interface FolioReceipt { debtorName: string; amountPaise: number; paidAt: number }
export interface BillEvent { kind: 'void' | 'rebill' | 'reprint' | 'open'; billNo: string; beforePaise: number | null; afterPaise: number | null; at: number; reason: string | null }

const settledAt = (b: ProofBill) => Math.max(b.at, ...b.tenders.map((t) => t.paidAt));

/**
 * What to tick, ask and list for one shift at time `t`. `items` are the shift's photos (all of them, read), `prior` the
 * checks already made (with any staff answer), `events` the POS's voids and changed bills.
 */
export function planShift(day: string, t: number, bills: ProofBill[], items: CheckItem[], pairs: [string, string][], prior: Prior[], events: BillEvent[],
  folioReceipts: FolioReceipt[] = []): Plan {
  const [from, to] = shiftWindow(day, START_HOUR);
  const byId = new Map(items.map((i) => [i.id, i]));
  const answers = new Map(prior.filter((p) => p.answer).map((p) => [p.topic, p.answer!]));
  const reacts = new Map<string, string>();
  const checks: PlanCheck[] = [];
  const recent = (ms: number) => ms >= t - RECENT;
  const react = (id: string) => { const i = byId.get(id); if (i && recent(i.sentAt)) reacts.set(i.messageId, i.groupId); };

  // Photos that are not proof of a payment: failed or pending, unreadable, or a UPI already posted before (same UTR).
  const bad = new Set<string>();
  const firstUtr = new Map<string, CheckItem>();
  for (const i of [...items].sort((a, b) => a.sentAt - b.sentAt)) {
    if ((i.kind === 'upi' || i.kind === 'card') && i.payStatus && ['failed', 'pending', 'declined'].includes(i.payStatus)) {
      bad.add(i.id);
      if (recent(i.sentAt)) checks.push({ topic: `failed:${i.id}`, scenario: 6, billNo: null, itemId: i.id, diffPaise: null,
        note: `${i.kind === 'card' ? 'Card slip declined' : `UPI ${i.payStatus}`}${i.amountPaise ? ` ${rs(i.amountPaise)}` : ''}, posted ${clock(i.sentAt)}`, flag: false,
        ask: { text: MSG.failed(null, i.payStatus === 'pending', i.kind === 'card'), quote: i.messageId, groupId: i.groupId } });
      continue;
    }
    const unreadable = i.readFailed || i.legible === 'unreadable' || ((i.kind === 'upi' || i.kind === 'card') && !i.amountPaise);
    if (unreadable) {
      bad.add(i.id);
      if (recent(i.sentAt)) checks.push({ topic: `unreadable:${i.id}`, scenario: 10, billNo: null, itemId: i.id, diffPaise: null,
        note: `Photo posted ${clock(i.sentAt)} could not be read`, flag: false, ask: { text: MSG.unreadable(), quote: i.messageId, groupId: i.groupId } });
      continue;
    }
    if (i.kind === 'upi' && i.utr) {
      const first = firstUtr.get(i.utr);
      if (first && first.messageId !== i.replyTo && i.messageId !== first.replyTo) {
        bad.add(i.id);
        (i as CheckItem & { dupOf?: string }).dupOf = first.id;
      } else if (!first) firstUtr.set(i.utr, i);
    }
  }

  // A staff reply naming the bill(s) for a photo: read as if the caption said so.
  const useful = items.filter((i) => !bad.has(i.id)).map((i) => {
    const a = answers.get(`which:${i.id}`);
    return a && a.as === 'bills' ? { ...i, caption: `${i.caption ?? ''} ${a.billNos.join(' ')}`.trim() } : i;
  });
  const list = matchProof(bills, useful, pairs, from, to);
  const billOf = (itemId: string) => list.rows.find((r) => r.proof.some((e) => e.itemId === itemId))?.billNo ?? null;

  for (const i of items) {
    const dup = (i as CheckItem & { dupOf?: string }).dupOf;
    if (!dup || !recent(i.sentAt)) continue;
    const first = byId.get(dup)!;
    const other = billOf(first.id) ? `bill ${billOf(first.id)}` : `${clock(first.sentAt)} (${istDay(first.sentAt) === istDay(i.sentAt) ? 'aaj' : dayName(istDay(first.sentAt))})`;
    checks.push({ topic: `sameutr:${i.id}`, scenario: 7, billNo: null, itemId: i.id, diffPaise: null,
      note: `UPI ref …${i.utr!.slice(-4)} posted again; first posted ${clock(first.sentAt)}${billOf(first.id) ? ` for bill ${billOf(first.id)}` : ''}`, flag: false,
      ask: { text: MSG.sameUtr(i.utr!, i.amountPaise, other), quote: i.messageId, groupId: i.groupId } });
  }

  // One UPI for several bills, no caption (scenario 24): a UPI that fits no bill but adds up to bills of the last hour
  // still waiting for a screenshot, in exactly one way.
  const waitingUpi = list.rows.filter((r) => r.state === 'settled' && r.issues.some((x) => x.type === 'missing' && x.mode === 'upi'));
  const coveredBy = new Map<string, string>();
  for (const x of list.extras) {
    const item = byId.get(x.itemIds[0])!;
    if (!item) continue;
    // A card slip, or a bill photo the POS does not have (owner, 29 Nov 2026): asked in the group too. A bill photo whose
    // amount is a POS bill or receipt of the hour with no proof is left for the accountant to match, not asked.
    if (x.kind !== 'upi' || !x.amountPaise) {
      if (bad.has(item.id) || !recent(x.sentAt) || t - x.sentAt < ASK_AFTER) continue;
      const photoNo = item.kind === 'bill' ? item.billNo ?? null : null;
      const fit = x.kind === 'bill' && x.amountPaise ? list.rows.find((r) => r.state === 'settled' && !r.proof.length && r.totalPaise === x.amountPaise
        && Math.abs(settledAt(bills.find((y) => y.key === r.key)!) - x.sentAt) <= 60 * MIN) : undefined;
      if (fit) {
        checks.push({ topic: `photo:${item.id}`, scenario: 11, billNo: fit.billNo, itemId: item.id, diffPaise: null,
          note: `Bill photo${photoNo ? ` ${photoNo}` : ''} ${rs(x.amountPaise!)} at ${clock(x.sentAt)} looks like ${fit.billNo ?? `the receipt at ${clock(fit.at)}`}`, flag: false });
        continue;
      }
      // Cash is never asked about (owner, 29 Nov 2026): a photo whose caption says cash is listed for the accountant only.
      const cash = readCaption(x.caption).tenders.some((m) => m.mode === 'cash');
      const isReceipt = !!photoNo && RECEIPT_NO.test(photoNo.trim());
      checks.push({ topic: `which:${item.id}`, scenario: 11, billNo: null, itemId: item.id, diffPaise: null,
        note: `${x.kind === 'card' ? 'Card slip' : `${isReceipt ? 'Receipt photo' : 'Bill photo'}${photoNo ? ` ${photoNo}` : ''}`}${x.amountPaise ? ` ${rs(x.amountPaise)}` : ''}${cash ? ' cash' : ''} at ${clock(x.sentAt)}: not in the POS`, flag: false,
        ...(cash ? {} : { ask: { text: x.kind === 'card' ? MSG.whichCard(x.amountPaise, item.docAt ?? x.sentAt) : MSG.notInPos(photoNo, x.amountPaise), quote: item.messageId, groupId: item.groupId } }) });
      continue;
    }
    const near = waitingUpi.filter((r) => { const b = bills.find((y) => y.key === r.key)!; return Math.abs(settledAt(b) - x.sentAt) <= 60 * MIN && !coveredBy.has(r.key); });
    const upiOf = (r: ProofRow) => r.modes.find((m) => m.mode === 'upi')?.amountPaise ?? 0;
    const fits: ProofRow[][] = [];
    const walk = (k: number, picked: ProofRow[], sum: number) => {
      if (picked.length >= 2 && Math.abs(sum - x.amountPaise!) <= TOLERANCE_PAISE) fits.push(picked);
      if (picked.length === 4 || fits.length > 1) return;
      for (let j = k; j < near.length; j++) walk(j + 1, [...picked, near[j]], sum + upiOf(near[j]));
    };
    walk(0, [], 0);
    if (fits.length === 1) {
      for (const r of fits[0]) coveredBy.set(r.key, item.id);
      react(item.id);
      checks.push({ topic: `together:${item.id}`, scenario: 24, billNo: fits[0].map((r) => r.billNo).join(' + '), itemId: item.id, diffPaise: null,
        note: `UPI ${rs(x.amountPaise)} matched to ${fits[0].length} bills: ${fits[0].map((r) => r.billNo).join(' + ')}`, flag: false, done: true });
      continue;
    }
    if (!recent(x.sentAt) || t - x.sentAt < ASK_AFTER) continue;
    const many = near.length > 0 && x.amountPaise > Math.max(...near.map(upiOf));
    checks.push({ topic: `which:${item.id}`, scenario: many ? 24 : 11, billNo: null, itemId: item.id, diffPaise: null,
      note: `UPI ${rs(x.amountPaise)} at ${clock(x.sentAt)} fits no POS bill`, flag: false,
      ask: { text: MSG.whichBill(x.amountPaise, item.docAt ?? x.sentAt, many), quote: item.messageId, groupId: item.groupId } });
  }

  // A receipt by its number and who it is for (30 Nov 2026), so messages and the 8 am summary name it.
  const bill = (r: ProofRow) => r.billNo
    ?? (r.receiptNo ? `${r.receiptNo}${r.label ? ` (${r.label})` : ''}` : `receipt ${r.label ?? ''}`.trim());

  // One UPI for several bills named on it, some of them settled to a room folio (owner, 30 Nov 2026): when the bills'
  // whole totals, in any mode, come to the UPI (within ₹50) it is one payment for all of them. The screenshot is ticked
  // at once; the only thing left is the money that still sits on the room folios, so one question (no reminder) asks
  // for a UPI receipt on each, and the check closes when the POS sends receipts on those folios, taken after the
  // screenshot, that cover it. Bills of the other shift count too, so neither shift asks about its own part.
  const allRows = [...list.rows, ...(list.others ?? [])];
  const billOfRow = (r: ProofRow) => bills.find((y) => y.key === r.key)!;
  const short = (no: string) => (/^[A-Z]*\d{9,}$/.test(no) ? no.slice(-3) : no);
  const seenUpi = new Set<string>();
  for (const id of allRows.flatMap((r) => r.proof.filter((e) => e.kind === 'upi').map((e) => e.itemId))) {
    if (seenUpi.has(id) || bad.has(id)) continue;
    const group = allRows.filter((r) => r.state === 'settled' && r.proof.some((e) => e.itemId === id));
    const upiIds = [...new Set(group.flatMap((r) => r.proof.filter((e) => e.kind === 'upi').map((e) => e.itemId)))];
    for (const u of upiIds) seenUpi.add(u);
    const onRoom = group.filter((r) => billOfRow(r).tenders.some((x) => x.mode === 'room'));
    if (group.length < 2 || !onRoom.length) continue;
    const ups = upiIds.map((u) => byId.get(u)).filter((i): i is CheckItem => !!i && !!i.amountPaise);
    const posted = ups.reduce((s, i) => s + i.amountPaise!, 0);
    const total = group.reduce((s, r) => s + r.totalPaise, 0);
    if (!ups.length || Math.abs(posted - total) > TOLERANCE_PAISE) continue;
    for (const r of group) coveredBy.set(r.key, id);
    for (const i of ups) react(i.id);
    const first = ups.reduce((a, i) => (i.sentAt < a.sentAt ? i : a));
    // The order the caption names them in, else as settled.
    const pos = (r: ProofRow) => { const k = (first.caption ?? '').toUpperCase().indexOf((r.billNo ?? '#').toUpperCase()); return k < 0 ? 1e9 : k; };
    const named = [...group].sort((a, b) => pos(a) - pos(b));
    const folios = new Map<string, { room: string; paise: number }>();
    for (const r of named) for (const x of billOfRow(r).tenders.filter((y) => y.mode === 'room')) {
      const f = folios.get(x.debtorName ?? r.label ?? '') ?? { room: r.label ?? x.debtorName ?? '', paise: 0 };
      f.paise += x.amountPaise;
      folios.set(x.debtorName ?? r.label ?? '', f);
    }
    const after = Math.min(...ups.map((i) => i.sentAt)) - 10 * MIN;
    const taken = (name: string) => folioReceipts.filter((x) => x.debtorName === name && x.paidAt >= after).reduce((s, x) => s + x.amountPaise, 0);
    const need = [...folios.values()].reduce((s, f) => s + f.paise, 0);
    const got = [...folios.keys()].reduce((s, k) => s + taken(k), 0);
    const open = got < need - TOLERANCE_PAISE;
    const sum = `${named.map((r) => rs(r.totalPaise)).join(' + ')} = ${rs(total)}`;
    const note = `UPI ${rs(posted)} paid together: ✓ ${sum} · ${[...folios].map(([k, f]) => `${taken(k) >= f.paise - TOLERANCE_PAISE ? '✓' : '✗'} ${f.room} ${rs(f.paise)} ${taken(k) >= f.paise - TOLERANCE_PAISE ? 'folio receipt' : 'on room folio, no receipt'}`).join(' · ')}`;
    // Asked once, by the shift the screenshot was posted in, from 15 minutes on (an old one is only listed).
    if (first.sentAt < from || first.sentAt >= to || (open && recent(first.sentAt) && t - first.sentAt < ASK_AFTER)) continue;
    checks.push({ topic: `roomupi:${first.id}`, scenario: 32, billNo: named.map(bill).join(' + '), itemId: first.id, diffPaise: null, note, flag: false,
      ...(!open ? { done: true } : recent(first.sentAt) ? { ask: { quote: first.messageId, groupId: first.groupId,
        text: MSG.roomUpi(posted, named.map((r) => ({ no: short(bill(r)), paise: r.totalPaise })), named.filter((r) => onRoom.includes(r)).map((r) => short(bill(r))), [...folios.values()]) } } : {}) });
  }

  // Each settled bill.
  let smallShort = 0;
  for (const r of list.rows) {
    if (r.state !== 'settled') continue;
    const b = bills.find((y) => y.key === r.key)!;
    const paid = settledAt(b);
    const age = t - paid;
    const pays = r.proof.filter((e) => e.kind === 'upi' || e.kind === 'card');
    const photo = r.proof.find((e) => e.kind === 'bill');
    const anyItem = (pays[0] ?? photo) && byId.get((pays[0] ?? photo)!.itemId);
    const groupId = anyItem?.groupId ?? null;
    const cash = r.modes.find((m) => m.mode === 'cash')?.amountPaise ?? 0;
    if (coveredBy.has(r.key)) continue;

    if (r.status === 'matched') {
      for (const e of pays) react(e.itemId);
      if (!pays.length && photo && cash) react(photo.itemId);
    }
    for (const x of r.issues) {
      if (x.type === 'amount') {
        const diff = x.postedPaise - x.settledPaise;
        const main = pays.find((e) => e.kind === x.mode) ?? photo;
        if (!main) continue;
        if (Math.abs(diff) <= TOLERANCE_PAISE) {
          react(main.itemId);
          if (diff < 0) smallShort += -diff;
          checks.push({ topic: `small:${r.key}:${x.mode}`, scenario: 2, billNo: bill(r), itemId: main.itemId, diffPaise: diff,
            note: `${MODE[x.mode]} ${rs(Math.abs(diff))} ${diff < 0 ? 'short' : 'over'} (round-off or tip)`, flag: false, done: true });
          continue;
        }
        const side = diff < 0 ? 'less' : 'more';
        const topic = `amount:${r.key}:${x.mode}`;
        const a = answers.get(topic);
        const what = x.mode === 'card' ? 'card slip' : 'UPI';
        const big = Math.abs(diff) * 100 > TIP_FLAG_PCT * x.settledPaise;
        const scenario = x.mode === 'card' ? 20 : 3;
        const ok = a && a.as !== 'unclear';
        checks.push({ topic, scenario, billNo: bill(r), itemId: main.itemId, diffPaise: diff,
          note: `${what === 'UPI' ? 'UPI' : 'Card slip'} ${rs(x.postedPaise)}, settled ${rs(x.settledPaise)} (${rs(Math.abs(diff))} ${side === 'less' ? 'less' : 'more'})`,
          flag: !!ok && big && (a!.as === 'tip' || a!.as === 'discount'),
          ask: x.mode === 'cash' ? undefined : { text: side === 'less' ? MSG.less(bill(r), x.settledPaise, x.postedPaise, what) : MSG.more(bill(r), x.settledPaise, x.postedPaise, what),
            quote: byId.get(main.itemId)!.messageId, groupId } });
      } else if (x.type === 'mode') {
        const pos = r.modes.map((m) => MODE[m.mode]).join(' + ') || 'kuch nahi';
        const both = new Set<string>([x.posted, ...x.settled.filter((m) => m === 'cash' || m === 'upi' || m === 'card')]);
        const opts = ['cash', 'card', 'upi'].filter((m) => both.has(m)).map((m) => MODE[m]);
        const item = x.itemId ? byId.get(x.itemId) : anyItem;
        if (!item) continue;
        checks.push({ topic: `mode:${r.key}`, scenario: 15, billNo: bill(r), itemId: item.id, diffPaise: null,
          note: `POS says ${pos}, the photo says ${MODE[x.posted]}`, flag: false,
          ask: { text: MSG.mode(bill(r), pos, x.posted, x.postedPaise, opts.length >= 2 ? opts.slice(0, 2).join(' ya ') : `${opts[0]} ya ${pos}`), quote: item.messageId, groupId: item.groupId } });
      } else if (x.type === 'missing' && (x.mode === 'upi' || x.mode === 'card')) {
        if (!recent(paid) || age < ASK_AFTER) continue;
        const need = r.modes.find((m) => m.mode === x.mode)!.amountPaise;
        const quoteItem = photo ? byId.get(photo.itemId) ?? null : null;
        if (x.mode === 'upi' && !r.proof.length) {
          checks.push({ topic: `missing:${r.key}:upi`, scenario: 5, billNo: bill(r), itemId: null, diffPaise: null,
            note: `UPI ${rs(need)} settled ${clock(paid)}, nothing posted`, flag: false,
            ask: { text: MSG.nothing(bill(r), need, paid), quote: null, groupId: null } });
        } else if (x.mode === 'upi' && cash) {
          checks.push({ topic: `missing:${r.key}:upi`, scenario: 23, billNo: bill(r), itemId: quoteItem?.id ?? null, diffPaise: null,
            note: `Cash ${rs(cash)} + UPI ${rs(need)}: no UPI screenshot`, flag: false,
            ask: { text: MSG.split(bill(r), cash, need), quote: quoteItem?.messageId ?? null, groupId } });
        } else if (quoteItem || x.mode === 'card') {
          checks.push({ topic: `missing:${r.key}:${x.mode}`, scenario: x.mode === 'upi' ? 4 : 19, billNo: bill(r), itemId: quoteItem?.id ?? null, diffPaise: null,
            note: `${x.mode === 'upi' ? 'No UPI screenshot' : 'No card slip'} for ${rs(need)}`, flag: false,
            ask: { text: MSG.noProof(bill(r), need, x.mode), quote: quoteItem?.messageId ?? null, groupId, reminder: MSG.reminder(bill(r), need, x.mode) } });
        }
      } else if (x.type === 'old') {
        const before = b.at - x.docAt;
        const item = byId.get(x.itemId);
        if (before >= ADVANCE_MS) {
          checks.push({ topic: `old:${r.key}`, scenario: 8, billNo: bill(r), itemId: x.itemId, diffPaise: null,
            note: `Paid ${Math.round(before / ADVANCE_MS)} day(s) before the bill: advance?`, flag: false });
        } else if (before >= OLD_MS) {
          if (item) react(item.id);
          checks.push({ topic: `old:${r.key}`, scenario: 8, billNo: bill(r), itemId: x.itemId, diffPaise: null,
            note: `Paid ${Math.round(before / (60 * MIN))} h before the bill`, flag: false, done: true });
        }
      }
    }
    // The proof came: an earlier "no screenshot" check is done.
    for (const mode of ['upi', 'card'] as const) {
      if (r.modes.some((m) => m.mode === mode) && !r.issues.some((x) => x.type === 'missing' && x.mode === mode)) {
        checks.push({ topic: `missing:${r.key}:${mode}`, scenario: mode === 'upi' ? 4 : 19, billNo: bill(r), itemId: null, diffPaise: null, note: '', flag: false, done: true });
      }
    }
  }
  if (smallShort > SHIFT_FLAG_PAISE) {
    checks.push({ topic: `shiftshort:${day}`, scenario: 2, billNo: null, itemId: null, diffPaise: -smallShort,
      note: `Small differences this shift add up to ${rs(smallShort)} short`, flag: true });
  }

  // The POS's cancelled and changed bills.
  for (const e of events) {
    if (e.kind === 'open') continue;
    if (e.kind === 'reprint') {
      checks.push({ topic: `reprint:${e.billNo}:${e.at}`, scenario: 31, billNo: e.billNo, itemId: null, diffPaise: null,
        note: `Printed again${e.reason ? ` (${e.reason})` : ''}`, flag: false, done: true });
      continue;
    }
    if (!recent(e.at)) continue;
    if (e.kind === 'void') {
      checks.push({ topic: `void:${e.billNo}`, scenario: 30, billNo: e.billNo, itemId: null, diffPaise: null,
        note: `Cancelled at ${clock(e.at)}${e.reason ? `; POS reason: ${e.reason}` : ''}`, flag: false,
        ask: { text: MSG.cancelled(e.billNo, e.beforePaise ?? 0, e.at), quote: null, groupId: null } });
    } else if (e.beforePaise != null && e.afterPaise != null && e.beforePaise !== e.afterPaise) {
      checks.push({ topic: `altered:${e.billNo}`, scenario: 31, billNo: e.billNo, itemId: null, diffPaise: e.afterPaise - e.beforePaise,
        note: `Changed after printing: ${rs(e.beforePaise)} → ${rs(e.afterPaise)}${e.reason ? `; POS reason: ${e.reason}` : ''}`, flag: false,
        ask: { text: MSG.altered(e.billNo, e.beforePaise, e.afterPaise), quote: null, groupId: null } });
    }
  }
  const fine: string[] = [];
  for (const r of list.rows) {
    if (r.status === 'matched' || coveredBy.has(r.key)) fine.push(`amount:${r.key}:upi`, `amount:${r.key}:card`, `amount:${r.key}:cash`, `mode:${r.key}`, `missing:${r.key}:upi`, `missing:${r.key}:card`);
    for (const e of r.proof) fine.push(`which:${e.itemId}`, `photo:${e.itemId}`);
  }
  // Don't ask (30 Nov 2026): no question or reminder about a marked photo, whether the check is on it or quotes it.
  // The check is still made and listed, and the ✅ still goes.
  const quiet = new Set(items.filter((i) => i.noAsk).flatMap((i) => [i.id, i.messageId]));
  if (quiet.size) for (const c of checks) if (c.ask && ((c.itemId && quiet.has(c.itemId)) || (c.ask.quote && quiet.has(c.ask.quote)))) delete c.ask;
  return { reacts: [...reacts].map(([messageId, groupId]) => ({ messageId, groupId })), checks, fine };
}

/** The 8 am message for a shift: what is still open. Null when nothing is. */
export function summaryText(day: string, open: { scenario: number; billNo: string | null; note: string; diffPaise: number | null }[], unpaid: { billNo: string; paise: number }[]): string | null {
  const noProof = open.filter((c) => [4, 5, 19, 23].includes(c.scenario));
  const diffs = open.filter((c) => [3, 15, 20].includes(c.scenario));
  const other = open.filter((c) => [6, 7, 10, 11, 24, 30, 31].includes(c.scenario));
  const folio = open.filter((c) => c.scenario === 32);
  const lines: string[] = [];
  if (noProof.length) lines.push(`· ${noProof.length} bill${noProof.length > 1 ? 's' : ''} bina proof: ${noProof.map((c) => c.billNo ?? 'receipt').join(', ')}`);
  if (diffs.length) lines.push(`· ${diffs.length} amount/mode difference: ${diffs.map((c) => `${c.billNo ?? 'receipt'}${c.diffPaise ? ` (${rs(Math.abs(c.diffPaise))} ${c.diffPaise < 0 ? 'kam' : 'zyada'})` : ''}`).join(', ')}`);
  if (folio.length) lines.push(`· ${folio.length} UPI se paid, room folio pe receipt baaki: ${folio.map((c) => c.billNo ?? 'bills').join(', ')}`);
  if (other.length) lines.push(`· ${other.length} sawaal ka jawab nahi aaya`);
  if (unpaid.length) lines.push(`· ${unpaid.length} bill close pe unpaid: ${unpaid.map((u) => `${u.billNo} ${rs(u.paise)}`).join(', ')}`);
  return lines.length ? `Shift ${dayName(day)}, abhi bhi pending:\n${lines.join('\n')}` : null;
}

// ----- in the database

/** The shift's photos in groups whose checks are on, with what the checks need. */
async function shiftItems(db: DB, bid: string, from: number, to: number, billNos: (string | null)[]) {
  const { items, pairs } = await loadProof(db, bid, from, to, billNos);
  const extra = await all<{ id: string; group_id: string; utr: string | null; read_status: string; legible: string | null; pay: string | null; card: string | null;
    kind: ProofItem['kind']; amount_paise: number | null; bill_no: string | null; card_approval: string | null; caption: string | null; sent_at: number; doc_at: number | null;
    wa_message_id: string; reply_to_id: string | null; sender: string | null; status: string; mark: string | null }>(db,
    `SELECT i.id, i.group_id, i.utr, i.read_status, json_extract(i.extracted_json, '$.reading.legible') AS legible,
       json_extract(i.extracted_json, '$.reading.upi.status') AS pay, json_extract(i.extracted_json, '$.reading.card.status') AS card,
       i.kind, i.amount_paise, i.bill_no, i.card_approval, i.caption, i.sent_at, i.doc_at, i.wa_message_id, i.reply_to_id, coalesce(i.sender_name, i.sender_number) AS sender, i.status, ${MARK_SQL} AS mark
     FROM wa_items i JOIN wa_groups g ON g.id = i.group_id
     WHERE i.business_id = ? AND g.pos_proof = 1 AND g.post_checks = 1 AND i.sent_at BETWEEN ? AND ?
       AND (i.kind IS NULL OR i.kind NOT IN ('bill_register', 'expense_list', 'cash_summary'))`, bid, from - 6 * 60 * MIN, to + 6 * 60 * MIN);
  const info = new Map(extra.map((r) => [r.id, r]));
  const out: CheckItem[] = items.filter((i) => info.has(i.id)).map((i) => {
    const r = info.get(i.id)!;
    return { ...i, groupId: r.group_id, utr: r.utr, readFailed: false, legible: r.legible, payStatus: r.kind === 'card' ? (r.card === 'declined' ? 'declined' : null) : r.pay, senderName: r.sender };
  });
  // Photos loadProof leaves out: a failed payment (set aside when read) and photos that could not be read.
  for (const r of extra) {
    if (out.some((i) => i.id === r.id) || r.mark === 'ignore') continue;
    const failedPay = r.read_status === 'read' && r.status === 'rejected' && (r.pay === 'failed' || r.card === 'declined');
    if (r.read_status !== 'failed' && !failedPay) continue;
    out.push({ id: r.id, kind: r.kind, amountPaise: r.amount_paise, billNo: r.bill_no, cardApproval: r.card_approval, caption: r.caption, sentAt: r.sent_at,
      docAt: r.doc_at, messageId: r.wa_message_id, replyTo: r.reply_to_id, sender: r.sender, groupId: r.group_id, utr: r.utr, readFailed: r.read_status === 'failed',
      legible: r.legible, payStatus: failedPay ? (r.kind === 'card' ? 'declined' : 'failed') : null, senderName: r.sender, ...(r.mark === 'no_ask' ? { noAsk: true } : {}) });
  }
  return { items: out, pairs };
}

async function shiftEvents(db: DB, bid: string, day: string): Promise<BillEvent[]> {
  const voids = await all<{ bill_no: string; total_paise: number; reason: string; voided_at: number }>(db,
    'SELECT bill_no, total_paise, reason, voided_at FROM pos_voids WHERE business_id = ? AND shift_day = ?', bid, day);
  const ev = await all<{ kind: string; change: string | null; bill_no: string | null; before_bill_no: string | null; before_paise: number | null; after_paise: number | null; reason: string | null; at: number }>(db,
    'SELECT kind, change, bill_no, before_bill_no, before_paise, after_paise, reason, at FROM pos_bill_events WHERE business_id = ? AND shift_day = ?', bid, day);
  return [
    ...voids.map((v) => ({ kind: 'void' as const, billNo: v.bill_no, beforePaise: v.total_paise, afterPaise: null, at: v.voided_at, reason: v.reason })),
    ...ev.map((e) => ({ kind: (e.kind === 'open' ? 'open' : e.change === 'reprint' ? 'reprint' : 'rebill') as BillEvent['kind'],
      billNo: e.before_bill_no ?? e.bill_no ?? '', beforePaise: e.before_paise, afterPaise: e.after_paise, at: e.at, reason: e.reason })),
  ];
}

async function postGroup(db: DB, bid: string): Promise<string | null> {
  return (await one<{ id: string }>(db, 'SELECT id FROM wa_groups WHERE business_id = ? AND active = 1 AND pos_proof = 1 AND post_checks = 1 ORDER BY created_at LIMIT 1', bid))?.id ?? null;
}

/** A message for a check, queued only while `guard` holds (the check row just written by this run), so two runs at the
 *  same moment never post it twice. */
const queueMessage = (db: DB, bid: string, groupId: string, checkId: string | null, text: string, quote: string | null, t: number, guard: string) =>
  stmt(db, `INSERT INTO wa_outbox (id, business_id, group_id, check_id, kind, text, quote_id, mention_id, created_at)
    SELECT ?, ?, ?, ?, 'message', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM wa_checks WHERE ${guard})`,
    newId(), bid, groupId, checkId, quote ? text : text.replace(POSTER, ''), quote, quote && text.includes(POSTER) ? quote : null, t);
const queueReact = (db: DB, bid: string, groupId: string, messageId: string, t: number) =>
  stmt(db, `INSERT INTO wa_outbox (id, business_id, group_id, kind, react_to_id, emoji, created_at) VALUES (?, ?, ?, 'react', ?, '✅', ?) ON CONFLICT DO NOTHING`,
    newId(), bid, groupId, messageId, t);

/** Stores what staff replied to Bookr's messages, and ticks the reply. */
async function takeReplies(db: DB, bid: string, t: number) {
  const rows = await all<{ text_id: string; wa_message_id: string; group_id: string; text: string; sender: string | null; check_id: string; scenario: number; topic: string; diff: number | null; state: string }>(db,
    `SELECT x.id AS text_id, x.wa_message_id, x.group_id, x.text, coalesce(x.sender_name, x.sender_number) AS sender, c.id AS check_id, c.scenario, c.topic, c.diff_paise AS diff, c.state
     FROM wa_texts x JOIN wa_outbox o ON o.sent_message_id = x.reply_to_id AND o.kind = 'message' JOIN wa_checks c ON c.id = o.check_id
     WHERE x.business_id = ? AND x.used = 0 ORDER BY x.sent_at LIMIT 50`, bid);
  for (const r of rows) {
    const a = readAnswer(r.scenario, r.text, r.diff != null && r.diff > 0 ? 'more' : 'less');
    const ok = a.as !== 'unclear';
    await db.batch([
      stmt(db, `UPDATE wa_checks SET state = CASE WHEN state = 'closed' THEN state ELSE 'answered' END, answer_text = ?, answer_json = ?, answer_by = ?, answered_at = ?, updated_at = ? WHERE id = ?`,
        r.text.slice(0, 500), JSON.stringify(a), r.sender, t, t, r.check_id),
      stmt(db, 'UPDATE wa_texts SET used = 1 WHERE id = ?', r.text_id),
      ...(ok ? [queueReact(db, bid, r.group_id, r.wa_message_id, t)] : []),
    ]);
  }
  // Texts that answer nothing of Bookr's: marked so they are not looked at again.
  await stmt(db, `UPDATE wa_texts SET used = 1 WHERE business_id = ? AND used = 0 AND created_at < ?`, bid, t - 10 * MIN).run();
}

/** One business, one shift: plan and queue. */
export async function checkShift(db: DB, bid: string, day: string, t = now()) {
  const [from, to] = shiftWindow(day, START_HOUR);
  const own = await loadShiftBills(db, bid, day);
  const { items, pairs } = await shiftItems(db, bid, from, to, own.map((b) => b.billNo));
  // Bills of other shifts the proof names, so their posts are not taken for this shift's bills (30 Nov 2026).
  const bills = [...own, ...await contextBills(db, bid, own, items)];
  const prior = await all<{ id: string; topic: string; state: string; answer_json: string | null; asked_at: number | null; reminded_at: number | null }>(db,
    'SELECT id, topic, state, answer_json, asked_at, reminded_at FROM wa_checks WHERE business_id = ? AND shift_day = ?', bid, day);
  // UPI receipts on the folios this shift's room bills went to, taken from the shift's start on, in any shift.
  const folioNames = [...new Set(bills.flatMap((b) => b.tenders.filter((x) => x.mode === 'room' && x.debtorName).map((x) => x.debtorName!)))].slice(0, 80);
  const folioReceipts = folioNames.length ? await all<FolioReceipt>(db,
    `SELECT debtor_name AS debtorName, amount_paise AS amountPaise, paid_at AS paidAt FROM pos_payment_lines
     WHERE business_id = ? AND bill_id IS NULL AND mode = 'upi' AND paid_at >= ? AND debtor_name IN (${folioNames.map(() => '?').join(',')})`,
    bid, from, ...folioNames) : [];
  const plan = planShift(day, t, bills, items, pairs, prior.map((p) => ({ topic: p.topic, state: p.state, answer: p.answer_json ? JSON.parse(p.answer_json) as Answer : null })),
    await shiftEvents(db, bid, day), folioReceipts);
  // Proof added in the Staff app (Payment proof, 1 Dec 2026) counts as posted: a bill is never asked for twice.
  const inApp = new Set((await all<{ k: string }>(db, `SELECT k.target_key || ':' || k.mode AS k FROM proof_links k JOIN proof_uploads u ON u.id = k.upload_id
    WHERE k.business_id = ? AND k.target_kind IN ('bill', 'receipt') AND u.status != 'removed' AND u.created_at >= ?`, bid, from - 2 * 86_400_000)).map((x) => x.k));
  for (const c of plan.checks) {
    const m = /^missing:(.+):(upi|card)$/.exec(c.topic);
    if (m && !c.done && inApp.has(`${m[1]}:${m[2]}`)) { c.done = true; c.ask = undefined; c.note = ''; }
  }
  const fallback = await postGroup(db, bid);
  const ss: D1PreparedStatement[] = [];
  for (const r of plan.reacts) ss.push(queueReact(db, bid, r.groupId, r.messageId, t));
  const have = new Map(prior.map((p) => [p.topic, p]));
  for (const c of plan.checks) {
    const p = have.get(c.topic);
    if (c.done) {
      if (p && p.state !== 'closed') ss.push(stmt(db, `UPDATE wa_checks SET state = 'closed', note = CASE WHEN ? = '' THEN note ELSE ? END, closed_at = ?, updated_at = ? WHERE id = ?`, c.note, c.note, t, t, p.id));
      else if (!p && c.note) ss.push(stmt(db, `INSERT INTO wa_checks (id, business_id, group_id, shift_day, scenario, topic, bill_no, item_id, diff_paise, note, flag, state, created_at, updated_at, closed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'closed', ?, ?, ?) ON CONFLICT DO NOTHING`, newId(), bid, fallback, day, c.scenario, c.topic, c.billNo, c.itemId, c.diffPaise, c.note, c.flag ? 1 : 0, t, t, t));
      continue;
    }
    const groupId = c.ask?.groupId ?? fallback;
    if (!p) {
      const id = newId();
      ss.push(stmt(db, `INSERT INTO wa_checks (id, business_id, group_id, shift_day, scenario, topic, bill_no, item_id, diff_paise, note, flag, asked_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, id, bid, groupId, day, c.scenario, c.topic, c.billNo, c.itemId, c.diffPaise, c.note, c.flag ? 1 : 0,
        c.ask && groupId ? t : null, t, t));
      if (c.ask && groupId) ss.push(queueMessage(db, bid, groupId, id, c.ask.text, c.ask.quote, t, `id = '${id}'`));
    } else {
      ss.push(stmt(db, 'UPDATE wa_checks SET note = ?, diff_paise = ?, flag = max(flag, ?), bill_no = coalesce(bill_no, ?), updated_at = ? WHERE id = ?', c.note, c.diffPaise, c.flag ? 1 : 0, c.billNo, t, p.id));
      if (p.state === 'open' && c.ask?.reminder && groupId && p.asked_at && !p.reminded_at && t - p.asked_at >= REMIND_AFTER) {
        ss.push(stmt(db, 'UPDATE wa_checks SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL', t, p.id),
          queueMessage(db, bid, groupId, p.id, c.ask.reminder, c.ask.quote, t, `id = '${p.id}' AND reminded_at = ${t}`));
      }
    }
  }
  for (const topic of plan.fine) {
    const p = have.get(topic);
    if (p && p.state === 'open') ss.push(stmt(db, `UPDATE wa_checks SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND state = 'open'`, t, t, p.id));
  }
  for (let k = 0; k < ss.length; k += 50) await db.batch(ss.slice(k, k + 50));
  return plan;
}

/** The 8 am summary of a shift, once, in the business's checks group. */
async function summarise(db: DB, bid: string, day: string, t: number) {
  const groupId = await postGroup(db, bid);
  if (!groupId) return;
  const topic = `summary:${day}`;
  if (await one(db, 'SELECT 1 AS x FROM wa_checks WHERE business_id = ? AND topic = ?', bid, topic)) return;
  const open = await all<{ scenario: number; bill_no: string | null; note: string; diff_paise: number | null }>(db,
    `SELECT scenario, bill_no, note, diff_paise FROM wa_checks WHERE business_id = ? AND shift_day = ? AND state = 'open' AND asked_at IS NOT NULL ORDER BY created_at`, bid, day);
  const unpaid = await all<{ bill_no: string; after_paise: number }>(db,
    `SELECT bill_no, after_paise FROM pos_bill_events WHERE business_id = ? AND shift_day = ? AND kind = 'open'`, bid, day);
  const text = summaryText(day, open.map((o) => ({ scenario: o.scenario, billNo: o.bill_no, note: o.note, diffPaise: o.diff_paise })),
    unpaid.map((u) => ({ billNo: u.bill_no, paise: u.after_paise ?? 0 })));
  const id = newId();
  await db.batch([
    stmt(db, `INSERT INTO wa_checks (id, business_id, group_id, shift_day, scenario, topic, note, state, asked_at, created_at, updated_at, closed_at)
      VALUES (?, ?, ?, ?, 36, ?, ?, 'closed', ?, ?, ?, ?) ON CONFLICT DO NOTHING`, id, bid, groupId, day, topic, text ? '8 am summary posted' : 'Nothing open at 8 am', t, t, t, t),
    ...(text ? [queueMessage(db, bid, groupId, id, text, null, t, `id = '${id}'`)] : []),
  ]);
}

/** The minute job: every business with a checks group. */
export async function runChecks(env: Env, t = now()) {
  const db = env.DB;
  const biz = await all<{ business_id: string }>(db, 'SELECT DISTINCT business_id FROM wa_groups WHERE active = 1 AND pos_proof = 1 AND post_checks = 1');
  for (const { business_id: bid } of biz) {
    try {
      await takeReplies(db, bid, t);
      const day = shiftDayOf(t);
      await checkShift(db, bid, day, t);
      // The shift before, for proof posted late and replies; its summary at 8 am, up to two hours late.
      const prev = addDays(day, -1);
      await checkShift(db, bid, prev, t);
      const [y, m, d] = day.split('-').map(Number);
      const eight = istToMs(y, m, d, START_HOUR);
      if (t >= eight && t < eight + 2 * 60 * MIN) await summarise(db, bid, prev, t);
      // Room bills paid by UPI wait for a receipt on the folio, often taken at check-out days later: their shifts are
      // looked at again, up to a week back, so the check closes when it comes (nothing old is posted).
      const waiting = await all<{ shift_day: string }>(db, `SELECT DISTINCT shift_day FROM wa_checks WHERE business_id = ? AND topic LIKE 'roomupi:%'
        AND state IN ('open', 'answered') AND shift_day >= ? AND shift_day < ?`, bid, addDays(day, -7), prev);
      for (const w of waiting) await checkShift(db, bid, w.shift_day, t);
    } catch (e) { console.error('wa checks', bid, e); }
  }
  // Nothing old is posted: a message waiting over 3 hours, or a tick over 6 (the listener was off), is dropped.
  await stmt(db, `UPDATE wa_outbox SET status = 'dropped', error = 'Too old to post' WHERE status = 'queued'
    AND ((kind = 'message' AND created_at < ?) OR (kind = 'react' AND created_at < ?))`, t - 3 * 60 * MIN, t - 6 * 60 * MIN).run();
}

// ----- the listener's side

const SERVE_AGAIN = 2 * MIN;

/** Up to 10 things to post now: messages first, then ticks, oldest first, within 60 an hour a group. */
export async function nextSends(db: DB, t = now()) {
  const groups = await all<{ id: string; wa_group_id: string; used: number }>(db,
    `SELECT g.id, g.wa_group_id, (SELECT count(*) FROM wa_outbox o WHERE o.group_id = g.id AND ((o.status = 'sent' AND o.sent_at > ?) OR (o.status = 'queued' AND o.served_at > ?))) AS used
     FROM wa_groups g WHERE g.active = 1 AND g.post_checks = 1`, t - 60 * MIN, t - SERVE_AGAIN);
  const out: { id: string; groupId: string; kind: 'message' | 'react'; text?: string; quote?: string; mention?: string; react?: { messageId: string; emoji: string } }[] = [];
  const served: string[] = [];
  for (const g of groups) {
    const room = Math.min(HOURLY_CAP - g.used, 10 - out.length);
    if (room <= 0) continue;
    const rows = await all<{ id: string; kind: 'message' | 'react'; text: string | null; quote_id: string | null; mention_id: string | null; react_to_id: string | null; emoji: string | null }>(db,
      `SELECT id, kind, text, quote_id, mention_id, react_to_id, emoji FROM wa_outbox WHERE group_id = ? AND status = 'queued' AND (served_at IS NULL OR served_at <= ?)
       ORDER BY kind = 'react', created_at LIMIT ?`, g.id, t - SERVE_AGAIN, room);
    for (const r of rows) {
      served.push(r.id);
      out.push(r.kind === 'message'
        ? { id: r.id, groupId: g.wa_group_id, kind: 'message', text: r.text!, ...(r.quote_id ? { quote: r.quote_id } : {}), ...(r.mention_id ? { mention: r.mention_id } : {}) }
        : { id: r.id, groupId: g.wa_group_id, kind: 'react', react: { messageId: r.react_to_id!, emoji: r.emoji! } });
    }
  }
  if (served.length) await stmt(db, 'UPDATE wa_outbox SET served_at = ? WHERE id IN (SELECT value FROM json_each(?))', t, JSON.stringify(served)).run();
  return out;
}

export async function ackSend(db: DB, a: { id: string; ok: boolean; sentMessageId?: string; error?: string }, t = now()) {
  const r = await stmt(db, `UPDATE wa_outbox SET status = ?, sent_message_id = ?, error = ?, sent_at = ? WHERE id = ? AND status = 'queued'`,
    a.ok ? 'sent' : 'failed', a.sentMessageId ?? null, a.ok ? null : (a.error ?? 'Not sent').slice(0, 300), t, a.id).run();
  return r.meta.changes > 0;
}

/** Group ids the listener may post in. */
export async function postGroupIds(db: DB): Promise<string[]> {
  return (await all<{ wa_group_id: string }>(db, 'SELECT wa_group_id FROM wa_groups WHERE active = 1 AND pos_proof = 1 AND post_checks = 1')).map((g) => g.wa_group_id);
}

// ----- the accountant's list

export async function checksList(db: DB, bid: string, day: string) {
  const rows = await all<{ id: string; scenario: number; topic: string; bill_no: string | null; note: string; flag: number; state: string; diff_paise: number | null; asked_at: number | null; reminded_at: number | null;
    answer_text: string | null; answer_json: string | null; answer_by: string | null; answered_at: number | null; closed_at: number | null; closed_by_name: string | null; created_at: number;
    text: string | null; item_id: string | null; sender: string | null; sent_at: number | null; mark: string | null; mark_by: string | null; pause_from: number | null; pause_to: number | null }>(db,
    `SELECT c.id, c.scenario, c.topic, c.bill_no, c.note, c.flag, c.state, c.diff_paise, c.asked_at, c.reminded_at, c.answer_text, c.answer_json, c.answer_by, c.answered_at, c.closed_at,
       u.name AS closed_by_name, c.created_at, c.item_id, coalesce(i.sender_name, i.sender_number) AS sender, i.sent_at,
       CASE WHEN i.id IS NULL THEN NULL ELSE ${MARK_SQL} END AS mark, mu.name AS mark_by,
       CASE WHEN i.ask_mark IS NULL THEN (SELECT p.from_at FROM wa_pauses p WHERE p.business_id = i.business_id AND p.removed_at IS NULL AND i.sent_at >= p.from_at AND i.sent_at < p.to_at ORDER BY p.mark = 'ignore' DESC, p.created_at DESC LIMIT 1) END AS pause_from,
       CASE WHEN i.ask_mark IS NULL THEN (SELECT p.to_at FROM wa_pauses p WHERE p.business_id = i.business_id AND p.removed_at IS NULL AND i.sent_at >= p.from_at AND i.sent_at < p.to_at ORDER BY p.mark = 'ignore' DESC, p.created_at DESC LIMIT 1) END AS pause_to,
       (SELECT o.text FROM wa_outbox o WHERE o.check_id = c.id AND o.kind = 'message' ORDER BY o.created_at LIMIT 1) AS text
     FROM wa_checks c LEFT JOIN wa_items i ON i.id = c.item_id LEFT JOIN users u ON u.id = c.closed_by LEFT JOIN users mu ON mu.id = i.ask_mark_by
     WHERE c.business_id = ? AND c.shift_day = ? ORDER BY c.state = 'closed', c.flag DESC, c.created_at`, bid, day);
  return rows.map((r) => ({ id: r.id, scenario: r.scenario, kind: r.topic.split(':')[0], billNo: r.bill_no, note: r.note, flag: !!r.flag, state: r.state, diffPaise: r.diff_paise,
    askedAt: r.asked_at, remindedAt: r.reminded_at, itemId: r.item_id, sender: r.sender, sentAt: r.sent_at,
    message: r.text?.replace(POSTER, '@') ?? null, answer: r.answer_json ? answerLine(JSON.parse(r.answer_json) as Answer, r.answer_by) : null, answerText: r.answer_text,
    answeredAt: r.answered_at, closedAt: r.closed_at, closedBy: r.closed_by_name, createdAt: r.created_at,
    mark: r.mark ? { mark: r.mark, by: r.mark_by, pausedFrom: r.pause_from, pausedTo: r.pause_to } : null }));
}

/** The figures at the top of the list: photos ticked in the shift, and paid bills that need no proof (room, credit, cash...). */
export async function checksCounts(db: DB, bid: string, day: string) {
  const [from, to] = shiftWindow(day, START_HOUR);
  const ticked = (await one<{ n: number }>(db,
    `SELECT count(*) AS n FROM wa_outbox o JOIN wa_items i ON i.wa_message_id = o.react_to_id
     WHERE o.business_id = ? AND o.kind = 'react' AND o.status IN ('queued', 'sent') AND i.sent_at >= ? AND i.sent_at < ?`, bid, from, to))?.n ?? 0;
  const bills = await loadShiftBills(db, bid, day);
  const noProof = bills.filter((b) => b.tenders.length && b.tenders.every((x) => x.mode !== 'upi' && x.mode !== 'card')).length;
  return { ticked, noProof };
}

/** The accountant has seen the shift's small differences (up to ₹50, already ticked). */
export async function noteSmall(db: DB, bid: string, day: string, user: string, t = now()) {
  const r = await stmt(db, `UPDATE wa_checks SET closed_by = ?, updated_at = ? WHERE business_id = ? AND shift_day = ? AND topic LIKE 'small:%' AND closed_by IS NULL`, user, t, bid, day).run();
  return r.meta.changes;
}

export async function closeCheck(db: DB, bid: string, id: string, user: string, t = now()) {
  const r = await stmt(db, `UPDATE wa_checks SET state = 'closed', closed_by = ?, closed_at = ?, updated_at = ? WHERE id = ? AND business_id = ? AND state != 'closed'`, user, t, t, id, bid).run();
  return r.meta.changes > 0;
}
