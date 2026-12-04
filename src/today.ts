/**
 * Today (owner, 4 Dec 2026, mock approved): the oldest day not yet closed in the new books, and what each of its four
 * steps still has. Closed is worked out, not saved: no proof waiting, nothing to book, and the UPI statement reconciled.
 */
import { roomCounts } from './roomSales';
import { all, type DB } from './db';
import { LEDGER_START } from './ledger';
import { cashToBook } from './cashToBook';
import { toBook } from './bankBook';
import { moneyIn } from './moneyIn';
import { upiView } from './upiStatement';
import { addDays, istDay, shiftWindow } from './time';

export async function todayFlow(db: DB, bid: string, nowMs = Date.now()) {
  const last = istDay(nowMs);
  const days: string[] = [];
  for (let d = LEDGER_START; d <= last && days.length < 62; d = addDays(d, 1)) if (shiftWindow(d).to <= nowMs) days.push(d);
  const proofs = new Map((await all<{ day: string; n: number }>(db, `SELECT shift_day AS day, count(*) AS n FROM proof_uploads
    WHERE business_id = ? AND shift_day >= ? AND status IN ('reading', 'needs', 'pending') GROUP BY shift_day`, bid, LEDGER_START)).map((r) => [r.day, r.n]));
  const count = (xs: { day: string }[]) => xs.reduce((m, x) => m.set(x.day, (m.get(x.day) ?? 0) + 1), new Map<string, number>());
  const [cash, out, inn] = await Promise.all([cashToBook(db, bid), toBook(db, bid), moneyIn(db, bid)]);
  const cashBy = count(cash.items), outBy = count(out.items), inBy = count(inn.items);
  const box = (v: Awaited<ReturnType<typeof upiView>>) => ({ pos: v.pos.paise, diffs: v.diffs.paise + v.bankOnly.paise, bank: v.bank.paise, bankLines: v.bank.count,
    accounts: v.recv.accounts.map((a) => a.account), qr: v.qr.expected, qrSettled: v.qr.settled, qrOn: v.qr.on[0] ?? null, notYet: v.notInBank.paise - v.qr.expected });
  const out_: { day: string; proofs: number; cash: number; bankOut: number; moneyIn: number; upi: number; agrees: boolean; reconciled: boolean; closed: boolean; box: ReturnType<typeof box>;
    rooms: Awaited<ReturnType<typeof roomCounts>> }[] = [];
  for (const day of days) {
    const v = await upiView(db, bid, day, nowMs);
    const r = { day, proofs: proofs.get(day) ?? 0, cash: cashBy.get(day) ?? 0, bankOut: outBy.get(day) ?? 0, moneyIn: inBy.get(day) ?? 0, upi: v.toBook, agrees: v.agrees,
      reconciled: v.reconciled, closed: false, box: box(v), rooms: await roomCounts(db, bid, day) };
    // Room sales (4 Dec 2026): a day closes only with nothing left to ask on its room invoices and check-outs.
    r.closed = !r.proofs && !r.cash && !r.bankOut && !r.moneyIn && v.reconciled && !r.rooms.ask;
    out_.push(r);
  }
  // The shift still open: only its UPI so far, for the box on Book bank.
  const cur = days.length ? addDays(days[days.length - 1], 1) : LEDGER_START;
  const running = cur <= last || shiftWindow(cur).from <= nowMs ? { day: cur, proofs: proofs.get(cur) ?? 0, cash: cashBy.get(cur) ?? 0, bankOut: outBy.get(cur) ?? 0,
    moneyIn: inBy.get(cur) ?? 0, box: box(await upiView(db, bid, cur, nowMs)) } : null;
  const open = out_.find((d) => !d.closed) ?? null;
  return { start: LEDGER_START, open, days: out_, running };
}
