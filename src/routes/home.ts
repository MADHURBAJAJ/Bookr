import { Hono } from 'hono';
import { requireRole } from '../auth';
import type { AppEnv, Env } from '../types';
import { all, one, type DB } from '../db';
import { can, type Role } from '../permissions';
import { addDays, istDay, shiftDayOf } from '../time';
import { NEEDS_DECISION, NOT_BILLED_NOTE, WATCH_DAYS } from '../sales';
import { waitingPicture } from '../waiting';
import { booksStart } from '../bank';
import { shiftCards, unsettledDays } from '../cards';
import { creditList } from '../credit';
import { cashCheck } from '../cash';
import { cardReportsStatus } from '../cardDrive';
import { daysWithoutReport } from '../reportDays';
import { daysPicture } from '../days';
import { dayCheck } from '../dayCheck';
import { threadCounts, userReader } from '../proofThreads';

export const homeRoutes = new Hono<AppEnv>();
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);


/**
 * The dashboard (approved 9 Nov 2026): the jobs waiting, most urgent first, as counts read from what is stored.
 * Nothing is written and nothing is recomputed. Same people as the dashboard ('reports.view': Owner, Accountant,
 * Viewer); every part that reads the bank or card reports is only for people who can match the bank ('bank.link'),
 * the cash check only for people who decide sales, expense photos only for people who approve them.
 */

// The shift of a bank line's posted time: India time less 8 hours (19 800 000 − 28 800 000 ms), as in Money out.
const SHIFT_OF = "date((posted_at - 9000000) / 1000, 'unixepoch')";
/** Shifts looked at for "Shifts to finish" and the cash check. Older leftovers show on the UPI and card cards. */
const SHIFT_DAYS = 30;
const CASH_DAYS = 7;
const MAX_SHIFTS = SHIFT_DAYS + 1;

type Count = { day: string; n: number };

export async function homeFor(env: Env, businessId: string, role: Role, today = istDay(Date.now())) {
  const db: DB = env.DB;
  const bank = can(role, 'bank.link');
  const decide = can(role, 'sales.decide');
  const approve = can(role, 'rows.approve');
  // Nothing before the books start (the earliest account opening date) is waiting (14 Nov 2026).
  // The books start is read with everything else (one trip to the database, not two); what is before it is dropped below.
  // The rest runs at the same time too, in a second trip: every part below needs only these.
  const since0 = addDays(today, -SHIFT_DAYS);
  const byDay = (rows: Count[]) => new Map(rows.map((r) => [r.day, r.n]));

  const [start, shifts0, toCheck, toDecide, upiBills0, upiCredits0, waiting0, uploads, regPages] = await Promise.all([
    booksStart(db, businessId),
    all<{ day: string; status: string }>(db, 'SELECT shift_day AS day, status FROM shifts WHERE business_id = ? AND shift_day >= ? ORDER BY shift_day', businessId, since0),
    all<Count>(db, `SELECT shift_day AS day, count(*) AS n FROM register_rows WHERE business_id = ? AND shift_day >= ? AND status <> 'checked' GROUP BY shift_day`, businessId, since0),
    all<Count>(db, `SELECT shift_day AS day, count(*) AS n FROM bill_comparisons WHERE business_id = ? AND shift_day >= ? AND decision IS NULL
      AND difference IN (${NEEDS_DECISION.map(() => '?').join(',')}) GROUP BY shift_day`, businessId, since0, ...NEEDS_DECISION),
    bank ? all<Count & { paise: number }>(db, `SELECT shift_day AS day, count(*) AS n, sum(amount_paise) AS paise FROM transactions WHERE business_id = ? AND type = 'income'
      AND payment_mode = 'upi' AND match_status = 'awaiting_bank_match' AND matched_bank_row IS NULL GROUP BY shift_day`, businessId) : [],
    bank ? all<Count & { paise: number }>(db, `SELECT ${SHIFT_OF} AS day, count(*) AS n, sum(amount_paise) AS paise FROM bank_rows
      WHERE business_id = ? AND kind = 'upi_in' AND status = 'unmatched' GROUP BY ${SHIFT_OF}`, businessId) : [],
    waitingPicture(db, businessId, today),
    all<{ kind: string; day: string | null }>(db, `SELECT kind, max(business_day) AS day FROM uploads WHERE business_id = ? AND kind IN ('bill_register', 'software_sales_csv') GROUP BY kind`, businessId),
    // Register pages of each shift, and how many have no rows yet (not read, or reading failed) (18 Nov 2026).
    all<{ day: string; pages: number; unread: number; failed: number }>(db, `SELECT u.business_day AS day, count(*) AS pages,
        sum(CASE WHEN NOT EXISTS (SELECT 1 FROM register_rows r WHERE r.upload_id = u.id) THEN 1 ELSE 0 END) AS unread,
        sum(CASE WHEN u.status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM uploads u WHERE u.business_id = ? AND u.kind = 'bill_register' AND u.business_day >= ? GROUP BY u.business_day`, businessId, since0),
  ]);

  const since = [since0, start].sort()[1];
  const shifts = shifts0.filter((s) => s.day >= since);
  const upiBills = upiBills0.filter((x) => x.day >= start);
  const upiCredits = upiCredits0.filter((x) => x.day >= start);
  const waiting = { ...waiting0, look: waiting0.look.filter((b) => b.day >= start), grey: waiting0.grey.filter((g) => g.day >= start) };
  // Shifts to finish: not confirmed yet, or (for the bank's people) confirmed with UPI or card items still open.
  const check = byDay(toCheck);
  const decideN = byDay(toDecide);
  const bills = byDay(upiBills);
  const credits = byDay(upiCredits);
  const listP = Promise.all(shifts.map(async (s) => {
    const cardsLeft = bank && s.status === 'confirmed' ? (await shiftCards(db, businessId, s.day, null)).left : 0;
    return {
      day: s.day, status: s.status, toCheck: check.get(s.day) ?? 0, toDecide: decideN.get(s.day) ?? 0,
      register: (() => { const g = regPages.find((x) => x.day === s.day); return { pages: g?.pages ?? 0, unread: g?.unread ?? 0, failed: g?.failed ?? 0 }; })(),
      bank: bank ? { billsLeft: bills.get(s.day) ?? 0, creditsLeft: credits.get(s.day) ?? 0, cardsLeft } : null,
    };
  }));

  // Waiting counts only what needs a look (Stage 2, 10 Nov 2026); what waits for a file is told apart.
  const greyBy = new Map<string, { waitFor: string; day: string; n: number }>();
  for (const g of waiting.grey) { const k = `${g.waitFor}|${g.day}`; const x = greyBy.get(k) ?? { waitFor: g.waitFor ?? '', day: g.day, n: 0 }; x.n += g.count ?? 1; greyBy.set(k, x); }
  // Bills written in the register but never billed in the software, closed this week (Stage 4, 10 Nov 2026).
  const notBilledP = (one<{ n: number }>(db, `SELECT count(*) AS n FROM bill_comparisons WHERE business_id = ? AND close_note = ? AND difference = 'missing_in_software'
    AND closed_at >= ?`, businessId, NOT_BILLED_NOTE, Date.now() - 7 * 86400000));
  const result = {
    today, watchDays: WATCH_DAYS, bringIn: null as null | { day: string; software: number; registerPages: number },
    missingReports: [] as { day: string; register: boolean }[],
    shifts: { count: 0, list: [] as Awaited<typeof listP> },
    waitingBills: { count: waiting.look.length, late: waiting.look.filter((b) => b.unresolved).length, firstDay: waiting.look[0]?.day ?? null, grey: [...greyBy.values()], notBilled: 0,
      // The same groups as a shift's To do (18 Nov 2026), over every saved shift: each with its count, total and shifts.
      kinds: Object.fromEntries((['not_received', 'found', 'paperwork', 'cash_wait'] as const).map((k) => {
        const xs = waiting.look.filter((b) => b.kind === k);
        return [k, { n: xs.length, paise: xs.reduce((t, b) => t + (b.amountPaise ?? 0), 0), days: [...new Set(xs.map((b) => b.day))].sort() }];
      })) as Record<'not_received' | 'found' | 'paperwork' | 'cash_wait', { n: number; paise: number; days: string[] }> },
    fresh: {
      registerDay: uploads.find((u) => u.kind === 'bill_register')?.day ?? null,
      reportDay: uploads.find((u) => u.kind === 'software_sales_csv')?.day ?? null,
      bank: null as null | { id: string; name: string; lastSyncedAt: number | null; lastAt: number | null; note: string | null; linked: boolean }[],
      cards: null as null | { folder: boolean; lastAt: number | null },
    },
    bookExpenses: null as null | { count: number; paise: number; oldestDay: string | null; accounts: { id: string; name: string; count: number; paise: number; oldestDay: string | null; lastAt: number | null }[] },
    upi: null as null | { credits: { count: number; paise: number; oldestDay: string | null; late: number }; bills: { count: number; paise: number; oldestDay: string | null } },
    cards: null as null | { days: number; netPaise: number; oldestDay: string | null },
    cash: null as null | { day: string; differencePaise: number | null; counted: boolean }[],
    photos: null as null | { count: number; paise: number; pages: { uploadId: string; day: string; count: number; paise: number }[] },
    // Credit bills still owed 30 days or more after their bill (approved 23 Nov 2026), in red.
    creditRed: [] as { guestName: string; amountPaise: number; days: number; billNo: string }[],
    // Days (approved 25 Nov 2026): how many days' money is finished, for the Today tile and the menu count.
    days: null as null | { total: number; closed: number; oldestOpen: string | null; credits: number; bills: number },
  };

  // The shift that ended at 8 am this morning, while its files are still missing (Today, approved 14 Nov 2026).
  const lastShift = addDays(shiftDayOf(Date.now()), -1);
  const bringInP = Promise.all([
    one<{ n: number }>(db, 'SELECT count(*) AS n FROM bill_comparisons WHERE business_id = ? AND shift_day = ? AND sw_amount_paise IS NOT NULL', businessId, lastShift),
    one<{ n: number }>(db, "SELECT count(*) AS n FROM uploads WHERE business_id = ? AND business_day = ? AND kind = 'bill_register'", businessId, lastShift),
    one<{ n: number }>(db, "SELECT count(*) AS n FROM shifts WHERE business_id = ? AND shift_day = ? AND status = 'confirmed'", businessId, lastShift),
  ]);
  // Calendar days of the last SHIFT_DAYS with no software report (approved 23 Nov 2026), from the first report on, and
  // whether the day's register is in. Only for a business that brings in software reports at all.
  const missingP = (async () => {
    const first = await one<{ at: number | null }>(db, 'SELECT min(covers_from) AS at FROM sales_reports WHERE business_id = ? AND replaced_by IS NULL', businessId);
    if (first?.at == null) return;
    const from = [istDay(first.at), since0].sort()[1];
    const days: string[] = [];
    for (let d = from; d < today; d = addDays(d, 1)) days.push(d);
    const missing = await daysWithoutReport(db, businessId, days, today);
    if (!missing.length) return;
    const reg = await all<{ day: string }>(db, `SELECT DISTINCT business_day AS day FROM uploads WHERE business_id = ? AND kind = 'bill_register' AND business_day BETWEEN ? AND ?`,
      businessId, missing[0], missing[missing.length - 1]);
    result.missingReports = missing.map((d) => ({ day: d, register: reg.some((r) => r.day === d) }));
  })();
  const bankP = (async () => {
  if (bank) {
    const [accounts, unbooked, unsettled, cardStatus] = await Promise.all([
      all<{ id: string; name: string; lastSyncedAt: number | null; note: string | null; linked: number; lastAt: number | null }>(db, `
        SELECT a.id, a.name, s.last_synced_at AS lastSyncedAt, s.last_sync_note AS note, s.account_id IS NOT NULL AS linked,
          (SELECT max(r.posted_at) FROM bank_rows r WHERE r.account_id = a.id) AS lastAt
        FROM accounts a LEFT JOIN bank_sources s ON s.account_id = a.id WHERE a.business_id = ? AND a.kind = 'bank' ORDER BY a.name`, businessId),
      // Bank payments not booked yet: every debit Bookr has, so up to the last bank data synced. Left-out lines are not counted.
      all<{ accountId: string; n: number; paise: number; firstAt: number }>(db, `
        SELECT account_id AS accountId, count(*) AS n, sum(amount_paise) AS paise, min(posted_at) AS firstAt FROM bank_rows
        WHERE business_id = ? AND direction = 'DR' AND status = 'unmatched' GROUP BY account_id`, businessId),
      unsettledDays(db, businessId),
      cardReportsStatus(env, businessId),
    ]);
    const per = accounts.map((a) => {
      const u = unbooked.find((x) => x.accountId === a.id);
      return { id: a.id, name: a.name, count: u?.n ?? 0, paise: u?.paise ?? 0, oldestDay: u ? shiftDayOf(u.firstAt) : null, lastAt: a.lastAt };
    }).filter((a) => a.count > 0);
    const oldest = (days: (string | null)[]) => days.filter((d): d is string => !!d).sort()[0] ?? null;
    result.bookExpenses = { count: per.reduce((t, a) => t + a.count, 0), paise: per.reduce((t, a) => t + a.paise, 0), oldestDay: oldest(per.map((a) => a.oldestDay)), accounts: per };
    const late = addDays(today, -WATCH_DAYS);
    result.upi = {
      credits: { count: upiCredits.reduce((t, x) => t + x.n, 0), paise: upiCredits.reduce((t, x) => t + x.paise, 0), oldestDay: oldest(upiCredits.map((x) => x.day)),
        late: upiCredits.filter((x) => x.day < late).reduce((t, x) => t + x.n, 0) },
      bills: { count: upiBills.reduce((t, x) => t + x.n, 0), paise: upiBills.reduce((t, x) => t + x.paise, 0), oldestDay: oldest(upiBills.map((x) => x.day)) },
    };
    result.cards = { days: unsettled.length, netPaise: unsettled.reduce((t, d) => t + d.netPaise, 0), oldestDay: unsettled[0]?.settledOn ?? null };
    result.fresh.bank = accounts.map((a) => ({ id: a.id, name: a.name, lastSyncedAt: a.lastSyncedAt, lastAt: a.lastAt, note: a.note, linked: !!a.linked }));
    result.fresh.cards = { folder: !!cardStatus.folder, lastAt: cardStatus.lastAt };
    const dp = await daysPicture(db, businessId, today, waiting0);
    result.days = { total: dp.days.length, closed: dp.closed, oldestOpen: dp.oldestOpen, credits: dp.left.credits, bills: dp.left.bills };
  }
  })();
  const decideP = (async () => {
  if (decide) {
    // Confirmed shifts of the last week whose cash is not counted yet, or differs and was not accepted.
    const days = shifts.filter((s) => s.status === 'confirmed' && s.day >= addDays(today, -CASH_DAYS));
    const checks = await Promise.all(days.map((s) => cashCheck(db, businessId, s.day)));
    result.cash = checks.filter((k) => !k.settled && (k.countedPaise == null || k.differencePaise != null))
      .map((k) => ({ day: k.day, differencePaise: k.differencePaise, counted: k.countedPaise != null,
        // What explains a short count (18 Nov 2026): the bills waiting, and what is left unexplained.
        bills: k.explained?.bills.map((b) => ({ billNo: b.billNo, amountPaise: b.partPaise })) ?? [], unexplainedPaise: k.explained?.unexplainedPaise ?? null }));
  }
  })();
  const approveP = (async () => {
  if (approve) {
    const pages = await all<{ uploadId: string; day: string; count: number; paise: number }>(db, `
      SELECT upload_id AS uploadId, min(day) AS day, count(*) AS count, sum(amount_paise) AS paise FROM transactions
      WHERE business_id = ? AND source = 'cash_photo' AND type = 'expense' AND status <> 'approved' AND upload_id IS NOT NULL
      GROUP BY upload_id HAVING min(day) >= ? ORDER BY min(day)`, businessId, start);
    result.photos = { count: pages.reduce((t, p) => t + p.count, 0), paise: pages.reduce((t, p) => t + p.paise, 0), pages };
  }
  })();
  const creditP = (async () => { result.creditRed = (await creditList(db, businessId)).red; })();
  const [list, notBilled, [sw, reg, saved]] = await Promise.all([listP, notBilledP, bringInP, bankP, decideP, approveP, missingP, creditP]);
  const open = list.filter((s) => s.status !== 'confirmed' || (s.bank && s.bank.billsLeft + s.bank.creditsLeft + s.bank.cardsLeft > 0));
  // Every shift to finish, for the strip of days on Today (18 Nov 2026).
  result.shifts = { count: open.length, list: open.slice(0, MAX_SHIFTS) };
  result.waitingBills.notBilled = notBilled?.n ?? 0;
  result.bringIn = lastShift >= start && !saved?.n && (!sw?.n || !reg?.n) ? { day: lastShift, software: sw?.n ?? 0, registerPages: reg?.n ?? 0 } : null;
  return result;
}

homeRoutes.get('/businesses/:businessId/home', requireRole('reports.view'), async (c) =>
  c.json(await homeFor(c.env, c.get('businessId'), c.get('role'))));

/** Days (approved 25 Nov 2026): every day from the books start, closed or not, and what is left by cause. Read only. */
homeRoutes.get('/businesses/:businessId/days', requireRole('bank.link'), async (c) => {
  const { detail, ...rest } = await daysPicture(c.env.DB, c.get('businessId'), istDay(Date.now()));
  void detail;
  return c.json(rest);
});
/** One day: its money in, line by line, adding up; its open credits and the bills still waiting. */
homeRoutes.get('/businesses/:businessId/days/:day', requireRole('bank.link'), async (c) => {
  const day = c.req.param('day');
  if (!isDay(day)) return c.json({ error: 'A day is YYYY-MM-DD.' }, 400);
  const p = await daysPicture(c.env.DB, c.get('businessId'), istDay(Date.now()));
  // The new way (2 Dec 2026): POS days also carry their day check (UPI by UTR, card report, cash count).
  const check = await dayCheck(c.env.DB, c.get('businessId'), day);
  // What staff wrote that this login has not read yet, on each screenshot row (3 Dec 2026).
  if (check) {
    const ids = [...new Set([...check.needs.map((n) => n.uploadId), ...check.upi.items.map((i) => i.uploadId).filter((x): x is string => !!x)])];
    const counts = await threadCounts(c.env.DB, c.get('businessId'), 'upload', ids, userReader(c.get('user').id));
    for (const n of check.needs) n.unread = counts(n.uploadId).unread;
    for (const i of check.upi.items) if (i.uploadId) i.unread = counts(i.uploadId).unread;
  }
  return c.json({ ...p.detail(day), start: p.start, lastDay: p.lastDay, check });
});
