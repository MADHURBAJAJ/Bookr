// School cash book (approved 20 Nov 2026). See src/cashbook.ts and migration 0030.
// Who can do what, with the existing roles:
// - Owner and Accountant: set up branches and books (accounts.edit), see every book, write in any book, tick cash
//   handed to a person, match a deposit to the bank statement (rows.approve).
// - Entry staff (the cashier): see and write only the books they keep (rows.edit), accept cash sent to their book.
// - Viewer: sees every book, changes nothing.
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../auth';
import { all, isUniqueViolation, newId, now, one, stmt, type DB } from '../db';
import { body, date, fail, isUuid, paise, signInSql, text } from '../http';
import { bookDay, bookDays, bookFor, booksOf, bookReport, headKey, depositCandidates, feeChecks, handovers, inHandThrough, receiptRange, seesAllBooks, type HandoverRow,
  CASH_DIFF_SQL, CASH_HEADS, HEAD_CHANGE_SQL, LAST_EDIT_SQL, REJECTED_DAYS, REVIEWED_SQL, fromJson } from '../cashbook';
import { can } from '../permissions';
import { MAX_UPLOAD_BYTES, serveStored, sniffImage, storageKey } from '../files';
import { refillAll } from '../fees';

export const cashBookRoutes = new Hono<AppEnv>();

const audit = (db: DB, e: { businessId: string; userId: string; action: string; table: string; rowId: string; before?: unknown; after?: unknown; at: number }) =>
  stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    e.businessId, e.userId, e.action, e.table, e.rowId, e.before === undefined ? null : JSON.stringify(e.before), e.after === undefined ? null : JSON.stringify(e.after), e.at);

const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
/** A person's notices not yet cleared, newest first (28 Nov 2026). */
async function noticesOf(db: DB, bid: string, userId: string, kind?: string) {
  const rows = await all<{ id: string; kind: string; entryId: string | null; detail: string; createdAt: number; byName: string | null }>(db,
    `SELECT n.id, n.kind, n.entry_id AS entryId, n.detail, n.created_at AS createdAt, u.name AS byName FROM notices n LEFT JOIN users u ON u.id = n.by_user_id
     WHERE n.business_id = ? AND n.user_id = ? AND n.done_at IS NULL ${kind ? 'AND n.kind = ?' : ''} ORDER BY n.created_at DESC LIMIT 100`,
    bid, userId, ...(kind ? [kind] : []));
  return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
}
const dayParam = (v: string | undefined) => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) fail(400, 'Day must be a date (YYYY-MM-DD).');
  return v;
};
const id404 = (v: string | undefined, what: string) => { if (!isUuid(v)) fail(404, `${what} not found.`); return v; };

// ---- Every book the caller may see, with cash in hand today, and cash handed over not yet shown on the other side.

cashBookRoutes.get('/businesses/:businessId/cashbooks', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  const t = today();
  const books = await booksOf(db, bid, user.id, role);
  const mine = new Set(books.map((b) => b.id));
  const [branches, open, done] = await Promise.all([
    all<{ id: string; name: string; common: number }>(db, 'SELECT id, name, is_common AS common FROM branches WHERE business_id = ? ORDER BY is_common, name', bid),
    handovers(db, bid, "AND h.status = 'sent'"),
    handovers(db, bid, "AND h.status <> 'sent' AND h.settled_at >= ?", now() - 7 * 86400000),
  ]);
  // No more counting (30 Nov 2026): a book's balance is what it should hold.
  const withCash = await Promise.all(books.map(async (b) => ({ ...b, inHandPaise: await inHandThrough(db, b, t) })));
  // A cashier sees what their own books sent and what was sent to them; the others see it all.
  const visible = (h: HandoverRow) => seesAllBooks(role) || mine.has(h.fromAccountId) || (h.toKind === 'book' && mine.has(h.toAccountId!));
  const setup = can(role, 'accounts.edit');
  const [members, banks] = setup || can(role, 'rows.approve') ? await Promise.all([
    setup ? all<{ id: string; name: string; email: string; role: string }>(db, `SELECT u.id, u.name, ${signInSql('u')} AS email, m.role FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.business_id = ? ORDER BY u.name`, bid) : Promise.resolve([]),
    all<{ id: string; name: string }>(db, "SELECT id, name FROM accounts WHERE business_id = ? AND kind = 'bank' ORDER BY name", bid),
  ]) : [[], []];
  // Inviting a cashier by phone from their book (21 Nov 2026): the Owner sees each book's pending invite and whether
  // its cashier has signed in.
  const invite = can(role, 'members.manage');
  const [pending, active] = invite ? await Promise.all([
    all<{ id: string; accountId: string; phone: string | null; createdAt: number }>(db, `SELECT id, account_id AS accountId, phone, created_at AS createdAt FROM invites
      WHERE business_id = ? AND account_id IS NOT NULL AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`, bid, now()),
    all<{ id: string; lastActiveAt: number | null; appFirstAt: number | null; appLastAt: number | null }>(db, `SELECT u.id, u.last_active_at AS lastActiveAt,
        u.app_first_at AS appFirstAt, u.app_last_at AS appLastAt FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.business_id = ?`, bid),
  ]) : [[], []];
  const pendingOf = new Map(pending.map((p) => [p.accountId, { id: p.id, phone: p.phone, createdAt: p.createdAt }]));
  const activeOf = new Map(active.map((a) => [a.id, a]));
  const booksShown = withCash.map((b) => {
    const a = b.cashierUserId ? activeOf.get(b.cashierUserId) : undefined;
    return { ...b, invite: pendingOf.get(b.id) ?? null, cashierLastActive: a?.lastActiveAt ?? null,
      cashierApp: a ? { firstAt: a.appFirstAt, lastAt: a.appLastAt } : null };
  });
  const openShown = await Promise.all(open.filter(visible).map(async (h) => ({
    ...h, deposits: h.toKind === 'bank' && can(role, 'rows.approve') ? await depositCandidates(db, bid, h) : [],
  })));
  const codes = setup ? await all<{ code: string; branchId: string | null }>(db, 'SELECT code, branch_id AS branchId FROM fee_codes WHERE business_id = ? ORDER BY code', bid) : [];
  // Cash holders added and invited by phone, whose person has not joined yet (no school and nobody keeps them yet).
  const pendingHolders = setup ? (await all<{ id: string; name: string; openingBalancePaise: number; openingDate: string }>(db, `SELECT a.id, a.name,
      a.opening_balance_paise AS openingBalancePaise, a.opening_date AS openingDate FROM accounts a
    WHERE a.business_id = ? AND a.kind = 'cash' AND a.branch_id IS NULL AND a.cashier_user_id IS NULL AND a.closed_at IS NULL
      AND (EXISTS (SELECT 1 FROM invites i WHERE i.account_id = a.id)
        OR EXISTS (SELECT 1 FROM audit_log l WHERE l.business_id = a.business_id AND l.action = 'cashbook.create' AND l.row_id = a.id)) ORDER BY a.name`, bid)).map((a) => ({ ...a, invite: pendingOf.get(a.id) ?? null })) : [];
  // Removing or closing a book (23 Nov 2026): which books were ever used (a line, or cash handed to them), and the closed ones.
  const [usedRows, closed] = setup ? await Promise.all([
    all<{ id: string }>(db, `SELECT DISTINCT account_id AS id FROM cash_entries WHERE business_id = ?
      UNION SELECT to_account_id FROM cash_handovers WHERE business_id = ? AND to_account_id IS NOT NULL`, bid, bid),
    booksOf(db, bid, user.id, role, 'only'),
  ]) : [[], []];
  const used = new Set(usedRows.map((r) => r.id));
  // A day at a glance (owner's Cash, 1 Dec 2026): for each book, that day's fee, spending and lines. Fee: the sheet's
  // lines when the sheet is in, else what the cashier typed. Rejected lines are not spending.
  const dayQ = c.req.query('day');
  const dayOf = dayQ && /^\d{4}-\d{2}-\d{2}$/.test(dayQ) && seesAllBooks(role) ? dayQ : null;
  const dayRows = dayOf ? await all<{ id: string; feeLines: number; feePaise: number | null; spentPaise: number; inPaise: number; lines: number; waiting: number }>(db, `
    SELECT account_id AS id, sum(kind = 'fee') AS feeLines,
      coalesce(sum(CASE WHEN kind = 'fee' AND fee_report_id IS NOT NULL THEN amount_paise END), sum(CASE WHEN kind = 'fee' THEN amount_paise END)) AS feePaise,
      coalesce(sum(CASE WHEN kind IN ('expense', 'other_out') AND coalesce(review_status, '') <> 'rejected' THEN amount_paise END), 0) AS spentPaise,
      coalesce(sum(CASE WHEN kind = 'other_in' AND coalesce(review_status, '') <> 'rejected' THEN amount_paise END), 0) AS inPaise,
      sum(kind <> 'fee') AS lines, sum(kind = 'expense' AND review_status IS NULL) AS waiting
    FROM cash_entries WHERE business_id = ? AND day = ? GROUP BY account_id`, bid, dayOf) : [];
  const dayBy = new Map(dayRows.map((r) => [r.id, r]));
  return c.json({ day: dayOf, dayStats: dayOf ? Object.fromEntries(books.map((b) => {
    const r = dayBy.get(b.id);
    return [b.id, { fee: !!r?.feeLines, feePaise: r?.feePaise ?? 0, spentPaise: r?.spentPaise ?? 0, inPaise: r?.inPaise ?? 0, lines: r?.lines ?? 0, waiting: r?.waiting ?? 0 }];
  })) : null,
    today: t, branches, codes, books: booksShown.map((b) => ({ ...b, used: used.has(b.id) })),
    pendingHolders: pendingHolders.map((b) => ({ ...b, used: used.has(b.id) })), closed, handovers: openShown, done: done.filter(visible),
    members, banks, can: { setup, invite, approve: can(role, 'rows.approve'), write: can(role, 'rows.edit') },
  });
});

// ---- Set up: branches, and books (a cash account with a branch and a cashier).

cashBookRoutes.post('/businesses/:businessId/branches', requireRole('accounts.edit'), async (c) => {
  const data = await body(c);
  const name = text(data, 'name', 'Branch name', { max: 80 })!;
  const common = data.common === true ? 1 : 0;
  const db = c.env.DB;
  const bid = c.get('businessId');
  const id = newId();
  const t = now();
  try {
    await db.batch([
      stmt(db, 'INSERT INTO branches (id, business_id, name, is_common, created_at) VALUES (?, ?, ?, ?, ?)', id, bid, name, common, t),
      audit(db, { businessId: bid, userId: c.get('user').id, action: 'branch.create', table: 'branches', rowId: id, after: { name, common: !!common }, at: t }),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'A branch with this name already exists.');
    throw e;
  }
  return c.json({ id }, 201);
});

// A cash holder (approved 21 Nov 2026) is a book with no school: a director, a trustee, the accounts office. It is a book
// once someone keeps it (an existing user, or the person who joins by its phone invite).
async function bookInput(db: DB, bid: string, data: Record<string, unknown>, holder = false) {
  const branchId = typeof data.branchId === 'string' && data.branchId ? data.branchId : null;
  const cashierUserId = typeof data.cashierUserId === 'string' && data.cashierUserId ? data.cashierUserId : null;
  if (holder) {
    if (branchId) fail(400, 'A cash holder is not at a school.');
    if (cashierUserId && (!isUuid(cashierUserId) || !(await one(db, 'SELECT 1 AS ok FROM memberships WHERE user_id = ? AND business_id = ?', cashierUserId, bid)))) {
      fail(400, 'Choose a user of this business, or invite them by phone after adding.');
    }
    return { branchId: null, cashierUserId };
  }
  if (!branchId) fail(400, 'Choose the branch.');
  if (!isUuid(branchId) || !(await one(db, 'SELECT 1 AS ok FROM branches WHERE id = ? AND business_id = ? AND is_common = 0', branchId, bid))) fail(400, 'Choose the branch (a school, not common expenses).');
  if (cashierUserId && (!isUuid(cashierUserId) || !(await one(db, 'SELECT 1 AS ok FROM memberships WHERE user_id = ? AND business_id = ?', cashierUserId, bid)))) {
    fail(400, 'The cashier must be a user of this business. Invite them first on Users and roles.');
  }
  return { branchId, cashierUserId };
}


// Common, not a school (28 Nov 2026): the Owner or Accountant marks an entry such as "Bajaj Group" as the group's common
// expenses. Expenses can be for it; fee report codes cannot; a cashier's book cannot belong to it.
cashBookRoutes.put('/businesses/:businessId/branches/:branchId/common', requireRole('accounts.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const id = c.req.param('branchId');
  const br = isUuid(id) ? await one<{ id: string; name: string; common: number }>(db, 'SELECT id, name, is_common AS common FROM branches WHERE id = ? AND business_id = ?', id, bid) : null;
  if (!br) fail(404, 'School not found.');
  const common = (await body(c)).common === true ? 1 : 0;
  if (common && await one(db, 'SELECT 1 AS ok FROM accounts WHERE branch_id = ? AND business_id = ?', id, bid)) fail(409, `${br.name} has a cashier's book, so it is a school. Move the book first.`);
  if (common && await one(db, 'SELECT 1 AS ok FROM fee_codes WHERE branch_id = ? AND business_id = ?', id, bid)) fail(409, `${br.name} has a fee report code, so it is a school. Remove the code first.`);
  const t = now();
  await db.batch([
    stmt(db, 'UPDATE branches SET is_common = ? WHERE id = ?', common, id),
    audit(db, { businessId: bid, userId: c.get('user').id, action: 'branch.common', table: 'branches', rowId: id, before: { common: !!br.common }, after: { common: !!common }, at: t }),
  ]);
  return c.json({ ok: true });
});
cashBookRoutes.post('/businesses/:businessId/cashbooks', requireRole('accounts.edit'), async (c) => {
  const data = await body(c);
  const db = c.env.DB;
  const bid = c.get('businessId');
  const name = text(data, 'name', 'Book name', { max: 120 })!;
  const { branchId, cashierUserId } = await bookInput(db, bid, data, data.holder === true);
  const opening = paise(data, 'openingBalance', 'Opening cash');
  const openingDate = date(data, 'openingDate', 'Opening date');
  const id = newId();
  const t = now();
  try {
    await db.batch([
      stmt(db, `INSERT INTO accounts (id, business_id, name, kind, opening_balance_paise, opening_date, created_at, branch_id, cashier_user_id)
        VALUES (?, ?, ?, 'cash', ?, ?, ?, ?, ?)`, id, bid, name, opening, openingDate, t, branchId, cashierUserId),
      audit(db, { businessId: bid, userId: c.get('user').id, action: 'cashbook.create', table: 'accounts', rowId: id,
        after: { name, branchId, cashierUserId, openingBalancePaise: opening, openingDate }, at: t }),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'An account with this name already exists.');
    throw e;
  }
  return c.json({ id }, 201);
});

cashBookRoutes.patch('/businesses/:businessId/cashbooks/:accountId', requireRole('accounts.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const accountId = id404(c.req.param('accountId'), 'Cash book');
  // A cash holder nobody keeps yet (added, not joined) is changed here too (21 Nov 2026): most often to give it to a
  // user who already signs in, e.g. a director who joined as Owner.
  const pending = await one<{ id: string; name: string; openingBalancePaise: number; openingDate: string }>(db, `SELECT a.id, a.name,
      a.opening_balance_paise AS openingBalancePaise, a.opening_date AS openingDate FROM accounts a
    WHERE a.id = ? AND a.business_id = ? AND a.kind = 'cash' AND a.branch_id IS NULL AND a.cashier_user_id IS NULL
      AND (EXISTS (SELECT 1 FROM invites i WHERE i.account_id = a.id)
        OR EXISTS (SELECT 1 FROM audit_log l WHERE l.business_id = a.business_id AND l.action = 'cashbook.create' AND l.row_id = a.id))`, accountId, bid);
  const book = pending ? { ...pending, branchId: null, cashierUserId: null as string | null } : await bookFor(db, bid, accountId, user.id, c.get('role'));
  const data = await body(c);
  const { branchId, cashierUserId } = await bookInput(db, bid, data, !book.branchId);
  if (!book.branchId && book.cashierUserId && !cashierUserId) fail(400, 'Choose who keeps this cash holder\'s book.');
  // Schools and cashiers (21 Nov 2026): the name, opening cash and opening date change here too, when sent.
  const name = data.name !== undefined ? text(data, 'name', 'Cashier name', { max: 120 })! : book.name;
  const opening = data.openingBalance !== undefined ? paise(data, 'openingBalance', 'Opening cash') : book.openingBalancePaise;
  const openingDate = data.openingDate !== undefined ? date(data, 'openingDate', 'Opening date') : book.openingDate;
  const t = now();
  try {
    await db.batch([
      stmt(db, `UPDATE accounts SET name = ?, branch_id = ?, cashier_user_id = ?, opening_balance_paise = ?, opening_date = ? WHERE id = ? AND business_id = ?`,
        name, branchId, cashierUserId, opening, openingDate, book.id, bid),
      // Someone now keeps the book: a phone invite still waiting for it would make a second login, so it is cancelled.
      ...(cashierUserId ? [stmt(db, 'UPDATE invites SET revoked_at = ? WHERE account_id = ? AND accepted_at IS NULL AND revoked_at IS NULL', t, book.id)] : []),
      audit(db, { businessId: bid, userId: user.id, action: 'cashbook.update', table: 'accounts', rowId: book.id,
        before: { name: book.name, branchId: book.branchId, cashierUserId: book.cashierUserId, openingBalancePaise: book.openingBalancePaise, openingDate: book.openingDate },
        after: { name, branchId, cashierUserId, openingBalancePaise: opening, openingDate }, at: t }),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, 'An account with this name already exists.');
    throw e;
  }
  // A new opening date changes which fee report days fill the book.
  if (openingDate !== book.openingDate) await refillAll(db, bid, user.id);
  return c.json({ ok: true });
});

// ---- Removing or closing a book (approved 23 Nov 2026). A book never used (no lines, nothing handed to it; counts
// alone do not count as use) is removed outright. A book with history is closed: it leaves the lists and the hand-over
// choices, nobody writes in it, its days stay readable, and it can be reopened. Either way a waiting phone invite for it
// is cancelled; the person's login stays (remove it on Users and roles).

async function anyBook(c: Context<AppEnv>) {
  const b = await one<{ id: string; name: string; branchId: string | null; cashierUserId: string | null; closedAt: number | null; used: number }>(c.env.DB,
    `SELECT a.id, a.name, a.branch_id AS branchId, a.cashier_user_id AS cashierUserId, a.closed_at AS closedAt,
      (EXISTS (SELECT 1 FROM cash_entries e WHERE e.account_id = a.id) OR EXISTS (SELECT 1 FROM cash_handovers h WHERE h.to_account_id = a.id)) AS used
    FROM accounts a WHERE a.id = ? AND a.business_id = ? AND a.kind = 'cash'
      AND (a.branch_id IS NOT NULL OR a.cashier_user_id IS NOT NULL OR EXISTS (SELECT 1 FROM invites i WHERE i.account_id = a.id)
        OR EXISTS (SELECT 1 FROM audit_log l WHERE l.business_id = a.business_id AND l.action = 'cashbook.create' AND l.row_id = a.id))`,
    id404(c.req.param('accountId'), 'Cash book'), c.get('businessId'));
  if (!b) fail(404, 'Cash book not found.');
  return b;
}

cashBookRoutes.delete('/businesses/:businessId/cashbooks/:accountId', requireRole('accounts.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const b = await anyBook(c);
  if (b.used) fail(409, 'This book has lines. Close it instead: its days stay readable.');
  const t = now();
  try {
    await db.batch([
      stmt(db, 'UPDATE invites SET revoked_at = ? WHERE account_id = ? AND accepted_at IS NULL AND revoked_at IS NULL', t, b.id),
      stmt(db, 'UPDATE invites SET account_id = NULL WHERE account_id = ?', b.id),
      stmt(db, 'DELETE FROM cash_counts WHERE account_id = ?', b.id),
      stmt(db, 'DELETE FROM accounts WHERE id = ? AND business_id = ?', b.id, bid),
      audit(db, { businessId: bid, userId: c.get('user').id, action: 'cashbook.remove', table: 'accounts', rowId: b.id,
        before: { name: b.name, branchId: b.branchId, cashierUserId: b.cashierUserId }, at: t }),
    ]);
  } catch (e) {
    if (/FOREIGN KEY/i.test(String(e))) fail(409, 'This book is used elsewhere in the books. Close it instead.');
    throw e;
  }
  return c.json({ ok: true });
});

cashBookRoutes.post('/businesses/:businessId/cashbooks/:accountId/close', requireRole('accounts.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const b = await anyBook(c);
  const close = (await body(c)).closed !== false;
  if (close === !!b.closedAt) return c.json({ ok: true });
  if (close) {
    const waiting = await one<{ n: number }>(db, `SELECT count(*) AS n FROM cash_handovers h JOIN cash_entries o ON o.id = h.from_entry_id
      WHERE h.status = 'sent' AND (o.account_id = ? OR h.to_account_id = ?)`, b.id, b.id);
    if (waiting!.n) fail(409, 'Cash handed over from or to this book is still on the way. Finish or undo it first.');
    const book = await one<{ id: string; branchId: string | null; openingBalancePaise: number; openingDate: string }>(db,
      'SELECT id, branch_id AS branchId, opening_balance_paise AS openingBalancePaise, opening_date AS openingDate FROM accounts WHERE id = ?', b.id);
    const inHand = await inHandThrough(db, book!, today());
    if (inHand) fail(409, `The book still shows ₹ ${(inHand / 100).toLocaleString('en-IN')} in hand. Hand it over first, so the cash is not lost from the books.`);
  }
  const t = now();
  await db.batch([
    stmt(db, 'UPDATE accounts SET closed_at = ?, closed_by = ? WHERE id = ? AND business_id = ?', close ? t : null, close ? user.id : null, b.id, bid),
    ...(close ? [stmt(db, 'UPDATE invites SET revoked_at = ? WHERE account_id = ? AND accepted_at IS NULL AND revoked_at IS NULL', t, b.id)] : []),
    audit(db, { businessId: bid, userId: user.id, action: close ? 'cashbook.close' : 'cashbook.reopen', table: 'accounts', rowId: b.id,
      after: { name: b.name, closed: close }, at: t }),
  ]);
  return c.json({ ok: true });
});

// ---- One day of a book.

cashBookRoutes.get('/businesses/:businessId/cashbooks/:accountId/day/:day', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  const book = await bookFor(db, bid, id404(c.req.param('accountId'), 'Cash book'), user.id, role);
  const day = dayParam(c.req.param('day'));
  const [d, heads, targets, banks, people, branches] = await Promise.all([
    bookDay(db, bid, book, day),
    all<{ id: string; name: string; type: string }>(db, 'SELECT id, name, type FROM heads WHERE business_id = ? ORDER BY type, name', bid),
    all<{ id: string; name: string; branchName: string | null; cashierName: string | null }>(db, `SELECT a.id, a.name, b.name AS branchName, u.name AS cashierName
      FROM accounts a LEFT JOIN branches b ON b.id = a.branch_id LEFT JOIN users u ON u.id = a.cashier_user_id
      WHERE a.business_id = ? AND a.kind = 'cash' AND a.id <> ? AND a.closed_at IS NULL AND (a.branch_id IS NOT NULL OR a.cashier_user_id IS NOT NULL) ORDER BY b.name, a.name`, bid, book.id),
    all<{ id: string; name: string }>(db, "SELECT id, name FROM accounts WHERE business_id = ? AND kind = 'bank' ORDER BY name", bid),
    all<{ name: string }>(db, `SELECT DISTINCT p.name FROM cash_handovers h JOIN parties p ON p.id = h.to_party_id WHERE h.business_id = ? ORDER BY p.name`, bid),
    all<{ id: string; name: string; common: number }>(db, 'SELECT id, name, is_common AS common FROM branches WHERE business_id = ? ORDER BY is_common, name', bid),
  ]);
  const [notices, removed] = await Promise.all([
    noticesOf(db, bid, user.id, 'line_removed'),
    all(db, `SELECT r.id, r.kind, r.amount_paise AS amountPaise, r.narration, r.note, r.removed_at AS removedAt, u.name AS removedByName
      FROM removed_cash_lines r LEFT JOIN users u ON u.id = r.removed_by WHERE r.account_id = ? AND r.day = ? ORDER BY r.removed_at`, book.id, day),
  ]);
  const canWrite = !book.closedAt && can(role, 'rows.edit') && (seesAllBooks(role) || book.cashierUserId === user.id);
  return c.json({ ...d, today: today(), heads, targets, banks, branches, notices, removed, people: people.map((p) => p.name), can: { write: canWrite, approve: can(role, 'rows.approve') } });
});

// ---- Add a line: a fee, an expense, other money in or out, or cash handed over (to a book, a person or the bank).

const KINDS = ['fee', 'other_in', 'expense', 'other_out', 'handover_out'] as const;

async function writableBook(c: Context<AppEnv>) {
  const role = c.get('role');
  const user = c.get('user');
  const book = await bookFor(c.env.DB, c.get('businessId'), id404(c.req.param('accountId'), 'Cash book'), user.id, role);
  if (!seesAllBooks(role) && book.cashierUserId !== user.id) fail(403, 'Only this book\'s cashier can write in it.');
  if (book.closedAt) fail(409, 'This book is closed. Reopen it on Schools and cashiers to write in it.');
  return book;
}

/** A school of this business for an expense, or the fallback (the book's own school) when none is given. */
async function branchFor(db: DB, bid: string, v: unknown, fallback: string | null) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v !== 'string' || !isUuid(v) || !(await one(db, 'SELECT 1 AS ok FROM branches WHERE id = ? AND business_id = ?', v, bid))) {
    fail(400, 'Choose which school this expense is for.');
  }
  return v as string;
}

cashBookRoutes.post('/businesses/:businessId/cashbooks/:accountId/entries', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await writableBook(c);
  const data = await body(c);
  const kind = data.kind as (typeof KINDS)[number];
  if (!KINDS.includes(kind)) fail(400, 'Choose what this line is: fee, expense, other money in or out, or hand over.');
  if (kind === 'fee' && !book.branchId) fail(400, 'A cash holder is not at a school, so takes no fees. Use money in.');
  const day = date(data, 'day', 'Day');
  if (day < book.openingDate) fail(400, `This book starts on ${book.openingDate}.`);
  if (day > today()) fail(400, 'That day has not come yet.');
  const amount = paise(data, 'amount', 'Amount');
  if (amount <= 0) fail(400, 'Amount must be more than ₹0.');
  const narration = text(data, 'narration', 'Details', { optional: true, max: 200 });
  // Cash short / cash extra (30 Nov 2026): the cashier's balance differs from the cash in hand. Its head is set at once and
  // it waits for the Owner, like an expense.
  const cashDiff = data.cashDiff === undefined || data.cashDiff === null ? null : data.cashDiff;
  if (cashDiff !== null && cashDiff !== 'short' && cashDiff !== 'extra') fail(400, 'Say whether the cash is short or extra.');
  if (cashDiff && kind !== (cashDiff === 'short' ? 'expense' : 'other_in')) fail(400, 'Cash short is money out; cash extra is money in.');
  if (cashDiff && !narration) fail(400, `Write why the cash is ${cashDiff}.`);
  const cashHead = cashDiff ? await headFor(db, bid, CASH_HEADS[cashDiff]) : null;
  // Cashier app (21 Nov 2026): the cashier writes what an expense or an extra receipt was for; the accountant sets the
  // head later. A head can still be given now.
  let headId: string | null = null;
  if (cashHead) headId = cashHead.id;
  else if (kind === 'expense' || kind === 'other_in') {
    headId = typeof data.headId === 'string' && data.headId ? data.headId : null;
    if (headId && (!isUuid(headId) || !(await one(db, 'SELECT 1 AS ok FROM heads WHERE id = ? AND business_id = ? AND type = ?', headId, bid, kind === 'expense' ? 'expense' : 'income')))) {
      fail(400, kind === 'expense' ? 'Choose the expense head.' : 'Choose the income head.');
    }
    if (!headId && !narration) fail(400, 'Write what this was for.');
  }
  // Which school the expense is for (28 Nov 2026): the cashier's own school unless they choose another.
  const forBranchId = kind === 'expense' ? await branchFor(db, bid, data.forBranchId, book.branchId) : null;
  // A head learnt from the same words before (28 Nov 2026) is set by itself, marked learnt.
  let learnt = 0;
  if (kind === 'expense' && !headId && !cashDiff) {
    const key = headKey(narration);
    const m = key ? await one<{ headId: string }>(db, 'SELECT head_id AS headId FROM head_memory WHERE business_id = ? AND key = ?', bid, key) : null;
    if (m) { headId = m.headId; learnt = 1; }
  }
  const entryId = newId();
  const t = now();
  const st: D1PreparedStatement[] = cashHead?.create ? [cashHead.create] : [];
  let to: { kind: 'book' | 'person' | 'bank'; accountId: string | null; partyId: string | null; name: string } | null = null;
  if (kind === 'handover_out') {
    const x = (data.to ?? {}) as Record<string, unknown>;
    if (x.kind === 'book' || x.kind === 'bank') {
      const accountId = typeof x.accountId === 'string' && isUuid(x.accountId) ? x.accountId : null;
      const a = accountId ? await one<{ name: string }>(db, 'SELECT name FROM accounts WHERE id = ? AND business_id = ? AND kind = ? AND closed_at IS NULL', accountId, bid, x.kind === 'bank' ? 'bank' : 'cash') : null;
      if (!a) fail(400, x.kind === 'bank' ? 'Choose the bank account.' : 'Choose the cashier\'s book.');
      if (accountId === book.id) fail(400, 'Cash cannot be handed to the same book.');
      to = { kind: x.kind, accountId, partyId: null, name: a.name };
    } else if (x.kind === 'person') {
      const name = text(x, 'name', 'Person\'s name', { max: 80 })!;
      const found = await one<{ id: string; name: string }>(db, 'SELECT id, name FROM parties WHERE business_id = ? AND lower(name) = lower(?)', bid, name);
      const partyId = found?.id ?? newId();
      if (!found) st.push(stmt(db, 'INSERT INTO parties (id, business_id, name, created_at) VALUES (?, ?, ?, ?)', partyId, bid, name, t));
      to = { kind: 'person', accountId: null, partyId, name: found?.name ?? name };
    } else fail(400, 'Say who the cash went to: another cashier, a person, or the bank.');
  }
  st.push(stmt(db, `INSERT INTO cash_entries (id, business_id, account_id, day, kind, amount_paise, head_id, head_learnt, narration, for_branch_id, entered_by, entered_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, entryId, bid, book.id, day, kind, amount, headId, learnt, narration, forBranchId, user.id, t, t));
  if (to) {
    st.push(stmt(db, `INSERT INTO cash_handovers (id, business_id, from_entry_id, to_kind, to_account_id, to_party_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      newId(), bid, entryId, to.kind, to.accountId, to.partyId, t));
  }
  st.push(audit(db, { businessId: bid, userId: user.id, action: 'cashbook.entry.add', table: 'cash_entries', rowId: entryId,
    after: { bookId: book.id, day, kind, amountPaise: amount, headId, narration, forBranchId, cashDiff, to: to ? { kind: to.kind, name: to.name } : null }, at: t }));
  await db.batch(st);
  return c.json({ id: entryId }, 201);
});

// Changing a book after the fact (approved 22 Nov 2026, changed 30 Nov 2026):
// - the cashier changes or removes their own lines of today and yesterday, while the Owner has not approved or rejected them;
// - the Owner changes any line, any day, also after approval or rejection (it stays approved or rejected, marked changed);
// - the Accountant changes what it was for, the day and the school, also after approval (the Owners get a notice with Change
//   back), but never an amount: they ask the Owner to fix it.
// Counting stopped on 30 Nov 2026, so an old settled count no longer locks its day.
const yesterday = () => new Date(Date.parse(`${today()}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

async function changeWindow(c: Context<AppEnv>, ...days: string[]) {
  if (!can(c.get('role'), 'rows.approve') && days.some((d) => d < yesterday())) {
    fail(403, 'You can change only today\'s and yesterday\'s lines. Ask the owner or the accountant to change an older day.');
  }
}

type LineRow = { id: string; kind: string; day: string; amountPaise: number; narration: string | null; feeReportId: string | null; reviewStatus: string | null;
  settled: number; forBranchId: string | null };

/** A line of the book that may be changed. A reviewed line only by the Owner or the Accountant (`reviewedOk`). */
async function lineOf(c: Context<AppEnv>, bookId: string, reviewedOk = false) {
  const entryId = id404(c.req.param('entryId'), 'Line');
  const e = await one<LineRow>(c.env.DB, `SELECT id, kind, day, amount_paise AS amountPaise, narration, fee_report_id AS feeReportId, review_status AS reviewStatus,
      EXISTS (SELECT 1 FROM cash_counts k WHERE k.settle_entry_id = cash_entries.id) AS settled, for_branch_id AS forBranchId
    FROM cash_entries WHERE id = ? AND account_id = ? AND business_id = ?`, entryId, bookId, c.get('businessId'));
  if (!e) fail(404, 'Line not found.');
  if (e.feeReportId) fail(409, 'This line comes from the fee report. Bring in the day\'s report again to change it.');
  if (e.settled) fail(409, 'This line came from settling a count. It cannot be changed.');
  if (e.reviewStatus && !reviewedOk) fail(409, `The owner has already ${e.reviewStatus} this line. Ask the owner to fix it.`);
  return e;
}

/**
 * Notices for a change to a line the Owner already approved or rejected (30 Nov 2026): an Accountant's change goes to every
 * Owner with Change back; an Owner's to the other Owners.
 */
async function reviewedChangeNotices(c: Context<AppEnv>, entryId: string, detail: Record<string, unknown>, at: number) {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const role = c.get('role');
  const line = await one<{ narration: string | null; amountPaise: number; day: string; bookName: string; accountId: string }>(db,
    'SELECT e.narration, e.amount_paise AS amountPaise, e.day, a.name AS bookName, e.account_id AS accountId FROM cash_entries e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?', entryId);
  return (await ownersOf(db, bid)).filter((o) => o !== user.id).map((o) => notice(db, { bid, userId: o, kind: role === 'owner' ? 'owner_change' : 'head_after_approval',
    entryId, by: user.id, detail: { ...line, ...detail, byName: user.name }, at }));
}

// Changing a line: the amount, what it was for, its day, or (an expense) its school. Each change is kept in the audit log.
cashBookRoutes.patch('/businesses/:businessId/cashbooks/:accountId/entries/:entryId', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const role = c.get('role');
  const book = await writableBook(c);
  const e = await lineOf(c, book.id, can(role, 'rows.approve'));
  if (e.kind === 'fee') fail(409, 'Change the day\'s fee cash in the fee box.');
  if (e.kind === 'handover_in') fail(409, 'This is cash accepted from another book. Remove it, and accept it again if needed.');
  const h = await one<{ status: string }>(db, 'SELECT status FROM cash_handovers WHERE from_entry_id = ?', e.id);
  if (h && h.status !== 'sent') fail(409, 'The other side already shows this cash. Undo it there first.');
  const data = await body(c);
  const day = data.day === undefined ? e.day : date(data, 'day', 'Day');
  if (day < book.openingDate) fail(400, `This book starts on ${book.openingDate}.`);
  if (day > today()) fail(400, 'That day has not come yet.');
  const amount = data.amount === undefined ? e.amountPaise : paise(data, 'amount', 'Amount');
  if (amount <= 0) fail(400, 'Amount must be more than ₹0.');
  // Never the Accountant (30 Nov 2026): the Owner fixes an amount when asked.
  if (amount !== e.amountPaise && role === 'accountant') fail(403, 'Only the owner changes an amount. Use "Ask owner to fix amount".');
  const narration = data.narration === undefined ? e.narration : text(data, 'narration', 'Details', { optional: true, max: 200 });
  if ((e.kind === 'expense' || e.kind === 'other_in') && !narration
    && !(await one(db, 'SELECT 1 AS ok FROM cash_entries WHERE id = ? AND head_id IS NOT NULL', e.id))) fail(400, 'Write what this was for.');
  const wasBranch = e.forBranchId ?? book.branchId;
  let forBranch = wasBranch;
  if (data.forBranchId !== undefined) {
    if (e.kind !== 'expense') fail(400, 'Only an expense is for a school.');
    forBranch = await branchFor(db, bid, data.forBranchId, null);
    if (!forBranch) fail(400, 'Choose which school this expense is for.');
  }
  if (day === e.day && amount === e.amountPaise && (narration ?? null) === (e.narration ?? null) && forBranch === wasBranch) return c.json({ ok: true, changed: false });
  await changeWindow(c, e.day, day);
  const t = now();
  const before = { bookId: book.id, kind: e.kind, day: e.day, amountPaise: e.amountPaise, narration: e.narration, ...(e.kind === 'expense' ? { forBranchId: wasBranch } : {}) };
  const after = { bookId: book.id, kind: e.kind, day, amountPaise: amount, narration: narration ?? null, ...(e.kind === 'expense' ? { forBranchId: forBranch } : {}) };
  await db.batch([
    stmt(db, 'UPDATE cash_entries SET day = ?, amount_paise = ?, narration = ?, for_branch_id = CASE WHEN kind = \'expense\' THEN ? ELSE for_branch_id END WHERE id = ?',
      day, amount, narration ?? null, forBranch, e.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.entry.edit', table: 'cash_entries', rowId: e.id, before, after, at: t }),
    ...(e.reviewStatus ? await reviewedChangeNotices(c, e.id, { edit: { before, after }, status: e.reviewStatus }, t) : []),
  ]);
  return c.json({ ok: true, changed: true });
});

// A line's history: when it was written and each change since, newest last.
cashBookRoutes.get('/businesses/:businessId/cashbooks/:accountId/entries/:entryId/history', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await bookFor(db, bid, id404(c.req.param('accountId'), 'Cash book'), user.id, c.get('role'));
  const entryId = id404(c.req.param('entryId'), 'Line');
  if (!(await one(db, 'SELECT 1 AS ok FROM cash_entries WHERE id = ? AND account_id = ?', entryId, book.id))) fail(404, 'Line not found.');
  const rows = await all<{ action: string; before: string | null; after: string | null; at: number; byName: string | null }>(db,
    `SELECT l.action, l.before, l.after, l.created_at AS at, u.name AS byName FROM audit_log l LEFT JOIN users u ON u.id = l.user_id
      WHERE l.business_id = ? AND l.row_table = 'cash_entries' AND l.row_id = ? AND l.action IN ('cashbook.entry.add', 'cashbook.entry.edit') ORDER BY l.id`, bid, entryId);
  return c.json({ history: rows.map((r) => ({ action: r.action === 'cashbook.entry.add' ? 'added' : 'edited', at: r.at, byName: r.byName,
    before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null })) });
});

// Removing a line. Cash handed over that the other side already shows is undone there first. A line accepting cash from
// another book can be removed: the handover goes back to waiting.
cashBookRoutes.delete('/businesses/:businessId/cashbooks/:accountId/entries/:entryId', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await writableBook(c);
  const e = await lineOf(c, book.id);
  const h = await one<{ id: string; status: string }>(db, 'SELECT id, status FROM cash_handovers WHERE from_entry_id = ?', e.id);
  if (h && h.status !== 'sent') fail(409, 'The other side already shows this cash. Undo it there first.');
  await changeWindow(c, e.day);
  const t = now();
  // An expense removed by someone other than the book's cashier (28 Nov 2026) stays on that day struck off, and the
  // cashier gets a notice. The reason is optional.
  const note = text(await body(c), 'note', 'Reason', { optional: true, max: 200 }) ?? null;
  const told = e.kind === 'expense' && book.cashierUserId && book.cashierUserId !== user.id;
  const billKeys = await all<{ k: string }>(db, 'SELECT storage_key AS k FROM cash_entry_bills WHERE entry_id = ?', e.id);
  await db.batch([
    ...(told ? [
      stmt(db, `INSERT INTO removed_cash_lines (id, business_id, account_id, day, kind, amount_paise, narration, removed_by, removed_at, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, newId(), bid, book.id, e.day, e.kind, e.amountPaise, e.narration, user.id, t, note),
      notice(db, { bid, userId: book.cashierUserId!, kind: 'line_removed', entryId: null, by: user.id,
        detail: { narration: e.narration, amountPaise: e.amountPaise, day: e.day, bookId: book.id, note, byName: user.name }, at: t }),
    ] : []),
    stmt(db, "UPDATE cash_handovers SET to_entry_id = NULL, status = 'sent', settled_by = NULL, settled_at = NULL WHERE to_entry_id = ?", e.id),
    stmt(db, 'DELETE FROM cash_entry_bills WHERE entry_id = ?', e.id),
    stmt(db, 'DELETE FROM cash_entries WHERE id = ?', e.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.entry.remove', table: 'cash_entries', rowId: e.id, before: { bookId: book.id, id: e.id, kind: e.kind, day: e.day, amountPaise: e.amountPaise, narration: e.narration }, at: t }),
  ]);
  if (billKeys.length) await c.env.UPLOADS.delete(billKeys.map((b) => b.k));
  return c.json({ ok: true });
});

// ---- Bill photos on expenses (approved 28 Nov 2026): optional, up to 3 per expense, proof only. The cashier adds them to
// their own expenses of today and yesterday (not once reviewed); the Owner and the Accountant at any time. The body is the
// file itself (JPG, PNG or PDF, checked from its first bytes); the phone makes photos small before sending.
const MAX_BILLS = 3;
async function billLine(c: Context<AppEnv>) {
  const book = await writableBook(c);
  const entryId = id404(c.req.param('entryId'), 'Line');
  const e = await one<{ id: string; kind: string; day: string; reviewStatus: string | null }>(c.env.DB,
    'SELECT id, kind, day, review_status AS reviewStatus FROM cash_entries WHERE id = ? AND account_id = ? AND business_id = ?', entryId, book.id, c.get('businessId'));
  if (!e) fail(404, 'Line not found.');
  if (e.kind !== 'expense') fail(400, 'Bill photos go on expenses.');
  if (!can(c.get('role'), 'rows.approve')) {
    if (e.reviewStatus) fail(409, `The owner has already ${e.reviewStatus} this expense. Ask the owner or the accountant to add the bill.`);
    await changeWindow(c, e.day);
  }
  return { book, e };
}

cashBookRoutes.post('/businesses/:businessId/cashbooks/:accountId/entries/:entryId/bills', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const { book, e } = await billLine(c);
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) fail(400, 'Choose a photo.');
  if (bytes.length > MAX_UPLOAD_BYTES) fail(400, 'The file is larger than 10 MB.');
  const type = sniffImage(bytes);
  if (!type) fail(400, 'Only a photo (JPG or PNG) or a PDF can be added.');
  const n = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM cash_entry_bills WHERE entry_id = ?', e.id);
  if ((n?.n ?? 0) >= MAX_BILLS) fail(409, `An expense can have up to ${MAX_BILLS} bill photos. Remove one first.`);
  const id = newId();
  const key = storageKey(bid, `bill-${id}`);
  await c.env.UPLOADS.put(key, bytes, { httpMetadata: { contentType: type } });
  const t = now();
  try {
    await db.batch([
      stmt(db, `INSERT INTO cash_entry_bills (id, business_id, entry_id, storage_key, content_type, size_bytes, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, bid, e.id, key, type, bytes.length, c.get('user').id, t),
      audit(db, { businessId: bid, userId: c.get('user').id, action: 'cashbook.bill.add', table: 'cash_entries', rowId: e.id, after: { bookId: book.id, billId: id }, at: t }),
    ]);
  } catch (err) {
    await c.env.UPLOADS.delete(key);
    throw err;
  }
  return c.json({ id }, 201);
});

cashBookRoutes.delete('/businesses/:businessId/cashbooks/:accountId/entries/:entryId/bills/:billId', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const { book, e } = await billLine(c);
  const b = await one<{ id: string; key: string }>(db, 'SELECT id, storage_key AS key FROM cash_entry_bills WHERE id = ? AND entry_id = ? AND business_id = ?',
    id404(c.req.param('billId'), 'Bill photo'), e.id, bid);
  if (!b) fail(404, 'Bill photo not found.');
  await db.batch([
    stmt(db, 'DELETE FROM cash_entry_bills WHERE id = ?', b.id),
    audit(db, { businessId: bid, userId: c.get('user').id, action: 'cashbook.bill.remove', table: 'cash_entries', rowId: e.id, before: { bookId: book.id, billId: b.id }, at: now() }),
  ]);
  await c.env.UPLOADS.delete(b.key);
  return c.json({ ok: true });
});

// Seeing a bill photo: anyone who may see that book (a cashier only their own).
cashBookRoutes.get('/businesses/:businessId/cashbooks/:accountId/bills/:billId', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await bookFor(db, bid, id404(c.req.param('accountId'), 'Cash book'), user.id, c.get('role'));
  const b = await one<{ key: string }>(db, `SELECT x.storage_key AS key FROM cash_entry_bills x JOIN cash_entries e ON e.id = x.entry_id
    WHERE x.id = ? AND x.business_id = ? AND e.account_id = ?`, id404(c.req.param('billId'), 'Bill photo'), bid, book.id);
  if (!b) fail(404, 'Bill photo not found.');
  return serveStored(c, b.key);
});

// ---- Counting cash and settling a count stopped on 30 Nov 2026: the book's balance is the cashier's balance, and a
// difference is written as "Cash short" or "Cash extra" (above). Old counts stay readable in the day and the report.
const COUNT_GONE = 'Counting is no longer used. If the cash differs from the book, write Cash short or Cash extra.';
cashBookRoutes.put('/businesses/:businessId/cashbooks/:accountId/count/:day', requireRole('rows.edit'), () => fail(409, COUNT_GONE));
cashBookRoutes.post('/businesses/:businessId/cashbooks/:accountId/count/:day/settle', requireRole('members.manage'), () => fail(409, COUNT_GONE));
cashBookRoutes.delete('/businesses/:businessId/cashbooks/:accountId/count/:day/settle', requireRole('members.manage'), () => fail(409, COUNT_GONE));

async function headFor(db: DB, bid: string, h: { name: string; type: string; tally: string }) {
  const found = await one<{ id: string }>(db, 'SELECT id FROM heads WHERE business_id = ? AND type = ? AND lower(name) = lower(?)', bid, h.type, h.name);
  if (found) return { id: found.id, create: null };
  const id = newId();
  return { id, create: stmt(db, 'INSERT INTO heads (id, business_id, name, type, tally_ledger, is_custom, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', id, bid, h.name, h.type, h.tally, now()) };
}

// The Owner's "Needs a look" (owner phone app, approved 21 Nov 2026): cash sent to the Owner's own books or to a person
// to tick, expenses and cash extra to approve or still without a head, fee totals that differ from the sheet, notices.
cashBookRoutes.get('/businesses/:businessId/owner-look', requireRole('members.manage'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const t = today();
  const books = await booksOf(db, bid, user.id, c.get('role'));
  const mine = new Set(books.filter((b) => b.cashierUserId === user.id).map((b) => b.id));
  const from = new Date(Date.parse(`${t}T00:00:00Z`) - 13 * 86400000).toISOString().slice(0, 10);
  const [open, expenses, heads] = await Promise.all([
    handovers(db, bid, "AND h.status = 'sent'"),
    all<ReviewRow>(db, `${reviewSql} AND ${REVIEWED_SQL} AND e.review_status IS NULL ORDER BY e.day, e.entered_at`, bid).then((r) => reviewRows(db, bid, r)),
    all<{ id: string; name: string; type: string }>(db, 'SELECT id, name, type FROM heads WHERE business_id = ? ORDER BY type, name', bid),
  ]);
  const fees = (await Promise.all(books.filter((b) => b.branchId).map(async (b) =>
    (await feeChecks(db, b, from > b.openingDate ? from : b.openingDate, t, false))
      .filter((f) => f.state === 'less' || f.state === 'more' || f.state === 'kept')
      .map((f) => ({ bookId: b.id, bookName: b.name, branchName: b.branchName, ...f }))))).flat();
  // Cash on the way (approved 21 Nov 2026): sent to the Owner's own book needs them at once; anything else (another book,
  // a person, the bank) once it has waited a day. A bank deposit comes with the bank credits it could be.
  const due = await Promise.all(open.filter((h) => (h.toKind === 'book' && mine.has(h.toAccountId!)) || h.day < t)
    .map(async (h) => ({ ...h, mine: h.toKind === 'book' && mine.has(h.toAccountId!), deposits: h.toKind === 'bank' ? await depositCandidates(db, bid, h) : [] })));
  const notices = await noticesOf(db, bid, user.id);
  return c.json({ today: t, handovers: due, expenses, heads, fees, notices });
});

// ---- The cashier's fee cash total for a day, and sorting out a difference with the fee day sheet (21 Nov 2026).

cashBookRoutes.put('/businesses/:businessId/cashbooks/:accountId/fee/:day', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await writableBook(c);
  const day = dayParam(c.req.param('day'));
  if (!book.branchId) fail(400, 'A cash holder is not at a school, so takes no fees.');
  if (day < book.openingDate || day > today()) fail(400, 'Enter fees for a day from the book\'s start up to today.');
  const data = await body(c);
  const amount = paise(data, 'amount', 'Total cash fees');
  if (amount < 0) fail(400, 'Total cash fees cannot be below ₹0.');
  const rec = data.receipts === undefined || data.receipts === null || data.receipts === '' ? null : Number(data.receipts);
  if (rec !== null && (!Number.isInteger(rec) || rec <= 0 || rec > 5000)) fail(400, 'Receipts must be a whole number.');
  const first = text(data, 'first', 'First receipt no.', { optional: true, max: 30 })?.replace(/\s+/g, '').toUpperCase() || null;
  const last = text(data, 'last', 'Last receipt no.', { optional: true, max: 30 })?.replace(/\s+/g, '').toUpperCase() || null;
  if ((first || last) && !(first && last)) fail(400, 'Give both the first and the last receipt no., or neither.');
  if (first && last && !receiptRange(first, last)) fail(400, 'The last receipt no. must come after the first, with the same start.');
  const [check] = await feeChecks(db, book, day, day, true);
  if (check?.sheetIn) fail(409, 'The fee day sheet is in for this day: the book uses the sheet. Sort out a difference instead.');
  const t = now();
  const id = newId();
  await db.batch([
    stmt(db, "DELETE FROM cash_entries WHERE account_id = ? AND day = ? AND kind = 'fee' AND fee_report_id IS NULL", book.id, day),
    ...(amount > 0 ? [stmt(db, `INSERT INTO cash_entries (id, business_id, account_id, day, kind, amount_paise, narration, entered_by, entered_at, created_at,
        fee_receipts, fee_first, fee_last) VALUES (?, ?, ?, ?, 'fee', ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, bid, book.id, day, amount, 'Fee cash, your total', user.id, t, t, rec, first, last)] : []),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.fee', table: 'cash_entries', rowId: `${book.id}:${day}`,
      before: check?.typedPaise != null ? { amountPaise: check.typedPaise, receipts: check.receipts, first: check.first, last: check.last } : undefined,
      after: { amountPaise: amount, receipts: rec, first, last }, at: t }),
  ]);
  return c.json({ ok: true });
});

cashBookRoutes.put('/businesses/:businessId/cashbooks/:accountId/fee/:day/settle', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await writableBook(c);
  const day = dayParam(c.req.param('day'));
  const how = (await body(c)).how;
  if (how !== 'kept' && how !== 'sheet' && how !== null) fail(400, 'Say whether to keep your amount or use the sheet.');
  const [check] = await feeChecks(db, book, day, day, true);
  if (!check?.entryId || !check.sheetIn) fail(409, 'There is no difference with the sheet to sort out on this day.');
  if (how === 'kept' && check.diffPaise <= 0) fail(400, 'Only an amount the sheet does not have can be kept.');
  const t = now();
  await db.batch([
    stmt(db, "UPDATE cash_entries SET fee_settle = ? WHERE account_id = ? AND day = ? AND kind = 'fee' AND fee_report_id IS NULL", how, book.id, day),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.fee.settle', table: 'cash_entries', rowId: `${book.id}:${day}`,
      before: { settle: check.settle }, after: { settle: how, diffPaise: check.diffPaise, missing: check.missing }, at: t }),
  ]);
  return c.json({ ok: true });
});

// ---- A book's days: what should be in hand, the fee check and the count of each (newest first).

cashBookRoutes.get('/businesses/:businessId/cashbooks/:accountId/days', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await bookFor(db, bid, id404(c.req.param('accountId'), 'Cash book'), user.id, c.get('role'));
  const through = today();
  const from = new Date(Date.parse(`${through}T00:00:00Z`) - 44 * 86400000).toISOString().slice(0, 10);
  const [days, marks] = await Promise.all([bookDays(db, book, from, through),
    // A dot on days with an expense waiting or rejected (1 Dec 2026).
    all<{ day: string; waiting: number; rejected: number }>(db, `SELECT day, sum(kind = 'expense' AND review_status IS NULL) AS waiting,
      sum(review_status = 'rejected') AS rejected FROM cash_entries WHERE account_id = ? AND day >= ? AND day <= ? GROUP BY day`, book.id, from, through)]);
  const markOf = new Map(marks.map((m) => [m.day, m]));
  return c.json({ book, today: through, days: days.reverse().map((x) => ({ ...x, waiting: markOf.get(x.day)?.waiting ?? 0, rejected: markOf.get(x.day)?.rejected ?? 0 })) });
});

// ---- Report (approved 28 Nov 2026): one book or all of them (Owner, Accountant, Viewer), Today, last 7 days or chosen
// dates. A cashier gets only their own book. The page prints to PDF on the phone.

const REPORT_MAX_DAYS = 92;
cashBookRoutes.get('/businesses/:businessId/cashbook-report', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  const from = dayParam(c.req.query('from'));
  const through = dayParam(c.req.query('to'));
  if (through < from) fail(400, 'The last day must be on or after the first day.');
  if (through > today()) fail(400, 'That day has not come yet.');
  if (Date.parse(`${through}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) >= REPORT_MAX_DAYS * 86400000) fail(400, `Choose at most ${REPORT_MAX_DAYS} days.`);
  const which = c.req.query('book') ?? 'all';
  const books = which === 'all' ? await booksOf(db, bid, user.id, role) : [await bookFor(db, bid, id404(which, 'Cash book'), user.id, role)];
  const reports = [];
  for (const b of books) reports.push(await bookReport(db, bid, b, from, through));
  return c.json({ business: (await one<{ name: string }>(db, 'SELECT name FROM businesses WHERE id = ?', bid))?.name ?? '', from, through,
    all: which === 'all', madeAt: now(), madeBy: user.name, reports });
});

// ---- Expenses and extra receipts: the accountant sets the head, the owner approves an expense or rejects it with a note.

const reviewSql = `SELECT e.id, e.account_id AS accountId, a.name AS bookName, b.name AS branchName, e.day, e.kind, e.amount_paise AS amountPaise, e.narration,
    e.entered_by AS enteredBy, ${CASH_DIFF_SQL} AS cashDiff, ${HEAD_CHANGE_SQL} AS headChange, ${LAST_EDIT_SQL} AS lastEdit,
    e.head_id AS headId, h.name AS headName, e.review_status AS reviewStatus, e.review_note AS reviewNote, ru.name AS reviewedByName, e.reviewed_at AS reviewedAt,
    u.name AS enteredByName, e.entered_at AS enteredAt, e.head_learnt AS headLearnt, coalesce(e.for_branch_id, a.branch_id) AS forBranchId, coalesce(fb.name, b.name) AS forBranchName, coalesce(fb.is_common, 0) AS forCommon,
    (SELECT group_concat(x.id) FROM cash_entry_bills x WHERE x.entry_id = e.id) AS billIds
  FROM cash_entries e JOIN accounts a ON a.id = e.account_id LEFT JOIN branches b ON b.id = a.branch_id LEFT JOIN heads h ON h.id = e.head_id
    LEFT JOIN branches fb ON fb.id = e.for_branch_id
    LEFT JOIN users u ON u.id = e.entered_by LEFT JOIN users ru ON ru.id = e.reviewed_by
  WHERE e.business_id = ? AND e.kind IN ('expense', 'other_in')`;
type ReviewRow = { id: string; accountId: string; day: string; kind: string; cashDiff: string | null; headChange: unknown; lastEdit: unknown; [k: string]: unknown };

/**
 * The marks of each line (30 Nov 2026): the head changed after approval and the last change, and on a waiting cash short the
 * expenses of that book rejected in the REJECTED_DAYS days before it (the same money may be written off again).
 */
async function reviewRows(db: DB, bid: string, rows: ReviewRow[]) {
  const shorts = rows.filter((r) => r.cashDiff === 'short');
  const first = shorts.reduce((m, r) => (r.day < m ? r.day : m), '9999-12-31');
  const rejected = shorts.length ? await all<{ id: string; accountId: string; day: string; narration: string | null; amountPaise: number; cashDiff: string | null }>(db,
    `SELECT e.id, e.account_id AS accountId, e.day, e.narration, e.amount_paise AS amountPaise, ${CASH_DIFF_SQL} AS cashDiff
     FROM cash_entries e LEFT JOIN heads h ON h.id = e.head_id
     WHERE e.business_id = ? AND e.kind = 'expense' AND e.review_status = 'rejected' AND e.day > ? ORDER BY e.day`,
    bid, new Date(Date.parse(`${first}T00:00:00Z`) - REJECTED_DAYS * 86400000).toISOString().slice(0, 10)) : [];
  return rows.map((r) => {
    const from = r.cashDiff === 'short' ? new Date(Date.parse(`${r.day}T00:00:00Z`) - REJECTED_DAYS * 86400000).toISOString().slice(0, 10) : null;
    return { ...r, headChange: fromJson(r.headChange), lastEdit: fromJson(r.lastEdit),
      rejectedBefore: from ? rejected.filter((x) => x.accountId === r.accountId && x.id !== r.id && x.day > from && x.day <= r.day) : [] };
  });
}

cashBookRoutes.get('/businesses/:businessId/cashbooks/:accountId/lines', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const book = await bookFor(db, bid, id404(c.req.param('accountId'), 'Cash book'), user.id, c.get('role'));
  const from = new Date(Date.now() + 5.5 * 3600000 - 60 * 86400000).toISOString().slice(0, 10);
  return c.json({ lines: await reviewRows(db, bid, await all<ReviewRow>(db, `${reviewSql} AND e.account_id = ? AND e.day >= ? ORDER BY e.day DESC, e.entered_at DESC`, bid, book.id, from)) });
});

cashBookRoutes.get('/businesses/:businessId/cashbook-reviews', requireRole('rows.approve'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const [waiting, heads] = await Promise.all([
    all<ReviewRow>(db, `${reviewSql} AND ((e.head_id IS NULL AND e.review_status IS NULL) OR (${REVIEWED_SQL} AND e.review_status IS NULL)) ORDER BY e.day, e.entered_at`, bid)
      .then((r) => reviewRows(db, bid, r)),
    all<{ id: string; name: string; type: string }>(db, 'SELECT id, name, type FROM heads WHERE business_id = ? ORDER BY type, name', bid),
  ]);
  return c.json({ lines: waiting, heads, can: { approve: can(role, 'members.manage') } });
});

// Changing which school an expense is for (28 Nov 2026). Owner and Accountant at any time (after approval with a notice,
// 30 Nov 2026); the cashier only on their own waiting lines of today and yesterday.
cashBookRoutes.put('/businesses/:businessId/cashbook-lines/:entryId/branch', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  const e = await one<{ id: string; accountId: string; day: string; kind: string; forBranchId: string | null; reviewStatus: string | null }>(db,
    `SELECT id, account_id AS accountId, day, kind, for_branch_id AS forBranchId, review_status AS reviewStatus FROM cash_entries WHERE id = ? AND business_id = ?`,
    id404(c.req.param('entryId'), 'Line'), bid);
  if (!e) fail(404, 'Line not found.');
  const book = await bookFor(db, bid, e.accountId, user.id, role);
  if (e.kind !== 'expense') fail(400, 'Only an expense is for a school.');
  if (!can(role, 'rows.approve')) {
    if (e.reviewStatus) fail(409, `The owner has already ${e.reviewStatus} this expense. Ask the owner to fix it.`);
    if (book.cashierUserId !== user.id) fail(403, 'Only this book\'s cashier can change it.');
    if (e.day < yesterday()) fail(403, 'You can change only today\'s and yesterday\'s lines. Ask the owner or the accountant to change an older day.');
  }
  const forBranchId = await branchFor(db, bid, (await body(c)).branchId, null);
  if (!forBranchId) fail(400, 'Choose which school this expense is for.');
  if (forBranchId === (e.forBranchId ?? book.branchId)) return c.json({ ok: true });
  const t = now();
  const before = { forBranchId: e.forBranchId ?? book.branchId };
  await db.batch([
    stmt(db, 'UPDATE cash_entries SET for_branch_id = ? WHERE id = ?', forBranchId, e.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.entry.branch', table: 'cash_entries', rowId: e.id, before, after: { forBranchId }, at: t }),
    ...(e.reviewStatus ? await reviewedChangeNotices(c, e.id, { edit: { before, after: { forBranchId } }, status: e.reviewStatus }, t) : []),
  ]);
  return c.json({ ok: true });
});

async function reviewLine(db: DB, bid: string, id: string | undefined) {
  const e = await one<{ id: string; kind: string; headId: string | null; reviewStatus: string | null; amountPaise: number; cashDiff: string | null }>(db,
    `SELECT e.id, e.kind, e.head_id AS headId, e.review_status AS reviewStatus, e.amount_paise AS amountPaise, ${CASH_DIFF_SQL} AS cashDiff
     FROM cash_entries e LEFT JOIN heads h ON h.id = e.head_id
     WHERE e.id = ? AND e.business_id = ? AND e.kind IN ('expense', 'other_in')`, id404(id, 'Line'), bid);
  if (!e) fail(404, 'Line not found.');
  return e;
}

// ---- Heads (28 Nov 2026): the Accountant (or Owner) sets them, one line or many ticked at once. An approved expense's head
// can still be changed: an Accountant's change goes to every Owner as a notice, an Owner's change to the other Owners.
// Each head set on an expense is learnt from its words and given to waiting expenses with the same words.

const isCashHead = (name: string | null | undefined) => !!name && [CASH_HEADS.short.name, CASH_HEADS.extra.name].some((n) => n.toLowerCase() === name.toLowerCase());

async function ownersOf(db: DB, bid: string) {
  return (await all<{ userId: string }>(db, "SELECT user_id AS userId FROM memberships WHERE business_id = ? AND role = 'owner'", bid)).map((x) => x.userId);
}
const notice = (db: DB, n: { bid: string; userId: string; kind: 'head_after_approval' | 'owner_change' | 'line_removed'; entryId: string | null; by: string; detail: unknown; at: number }) =>
  stmt(db, 'INSERT INTO notices (id, business_id, user_id, kind, entry_id, by_user_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    newId(), n.bid, n.userId, n.kind, n.entryId, n.by, JSON.stringify(n.detail), n.at);

async function setHeads(c: Context<AppEnv>, ids: string[], headId: unknown) {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  if (!ids.length) fail(400, 'Tick the lines first.');
  if (ids.length > 200) fail(400, 'Tick at most 200 lines at once.');
  const lines = await all<{ id: string; kind: string; headId: string | null; headName: string | null; reviewStatus: string | null; narration: string | null;
    amountPaise: number; day: string; bookName: string }>(db,
    `SELECT e.id, e.kind, e.head_id AS headId, h.name AS headName, e.review_status AS reviewStatus, e.narration, e.amount_paise AS amountPaise, e.day, a.name AS bookName
     FROM cash_entries e JOIN accounts a ON a.id = e.account_id LEFT JOIN heads h ON h.id = e.head_id
     WHERE e.business_id = ? AND e.kind IN ('expense', 'other_in') AND e.id IN (${ids.map(() => '?').join(', ')})`, bid, ...ids);
  if (lines.length !== new Set(ids).size) fail(404, 'Line not found.');
  const kinds = new Set(lines.map((l) => l.kind));
  if (kinds.size > 1) fail(400, 'Tick only expenses, or only receipts.');
  const type = lines[0].kind === 'expense' ? 'expense' : 'income';
  const head = typeof headId === 'string' && isUuid(headId)
    ? await one<{ id: string; name: string }>(db, 'SELECT id, name FROM heads WHERE id = ? AND business_id = ? AND type = ?', headId, bid, type) : null;
  if (!head) fail(400, `Choose the ${type} head.`);
  const rejected = lines.find((l) => l.reviewStatus === 'rejected');
  if (rejected) fail(409, `The owner has already rejected "${rejected.narration ?? 'this expense'}".`);
  const t = now();
  const owners = await ownersOf(db, bid);
  const st: D1PreparedStatement[] = [];
  const learn = new Map<string, string>();
  for (const l of lines) {
    if (l.headId === head.id) continue;
    st.push(stmt(db, 'UPDATE cash_entries SET head_id = ?, head_learnt = 0 WHERE id = ?', head.id, l.id),
      audit(db, { businessId: bid, userId: user.id, action: 'cashbook.head', table: 'cash_entries', rowId: l.id, before: { headId: l.headId }, after: { headId: head.id }, at: t }));
    if (l.reviewStatus === 'approved') {
      const detail = { narration: l.narration, amountPaise: l.amountPaise, day: l.day, bookName: l.bookName, beforeHeadId: l.headId, beforeHead: l.headName, afterHeadId: head.id, afterHead: head.name, byName: user.name };
      for (const o of owners) {
        if (o === user.id) continue;
        st.push(notice(db, { bid, userId: o, kind: role === 'owner' ? 'owner_change' : 'head_after_approval', entryId: l.id, by: user.id, detail, at: t }));
      }
    }
    // Cash short is not a kind of spending: nothing is learnt from its words.
    const k = l.kind === 'expense' && !isCashHead(head.name) && !isCashHead(l.headName) ? headKey(l.narration) : null;
    if (k) learn.set(k, head.id);
  }
  for (const [k, h] of learn) {
    st.push(stmt(db, `INSERT INTO head_memory (business_id, key, head_id, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (business_id, key) DO UPDATE SET head_id = excluded.head_id, updated_at = excluded.updated_at`, bid, k, h, t));
  }
  // Waiting expenses with the same words and no head yet, or a head that was only learnt, get the new head now (30 Nov 2026).
  // A head someone picked by hand is never touched.
  if (learn.size) {
    const open = await all<{ id: string; narration: string | null; headId: string | null }>(db,
      "SELECT id, narration, head_id AS headId FROM cash_entries WHERE business_id = ? AND kind = 'expense' AND (head_id IS NULL OR head_learnt = 1) AND review_status IS NULL", bid);
    for (const o of open) {
      const h = learn.get(headKey(o.narration) ?? '');
      if (h && h !== o.headId && !ids.includes(o.id)) st.push(stmt(db, 'UPDATE cash_entries SET head_id = ?, head_learnt = 1 WHERE id = ? AND (head_id IS NULL OR head_learnt = 1)', h, o.id));
    }
  }
  if (st.length) await db.batch(st);
  return lines.length;
}

cashBookRoutes.put('/businesses/:businessId/cashbook-lines/:entryId/head', requireRole('rows.approve'), async (c) => {
  await setHeads(c, [id404(c.req.param('entryId'), 'Line')], (await body(c)).headId);
  return c.json({ ok: true });
});

const idList = (v: unknown) => {
  if (!Array.isArray(v) || v.some((x) => !isUuid(x))) fail(400, 'Tick the lines first.');
  return [...new Set(v as string[])];
};
cashBookRoutes.put('/businesses/:businessId/cashbook-lines/heads', requireRole('rows.approve'), async (c) => {
  const data = await body(c);
  return c.json({ ok: true, lines: await setHeads(c, idList(data.ids), data.headId) });
});

// Approving many expenses at once (28 Nov 2026), Owner only. Each needs its head; status null puts them back to waiting
// (Undo right after approving).
cashBookRoutes.post('/businesses/:businessId/cashbook-lines/review-many', requireRole('members.manage'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const data = await body(c);
  const ids = idList(data.ids);
  if (!ids.length || ids.length > 200) fail(400, 'Tick between 1 and 200 expenses.');
  const status = data.status;
  if (status !== 'approved' && status !== null) fail(400, 'Approve, or undo.');
  const lines = await all<{ id: string; kind: string; headId: string | null; reviewStatus: string | null; narration: string | null; fromSettle: number; cashDiff: string | null }>(db,
    `SELECT e.id, e.kind, e.head_id AS headId, e.review_status AS reviewStatus, e.narration,
       EXISTS (SELECT 1 FROM cash_counts k WHERE k.settle_entry_id = e.id) AS fromSettle, ${CASH_DIFF_SQL} AS cashDiff
     FROM cash_entries e LEFT JOIN heads h ON h.id = e.head_id WHERE e.business_id = ? AND e.id IN (${ids.map(() => '?').join(', ')})`, bid, ...ids);
  if (lines.length !== ids.length) fail(404, 'Line not found.');
  for (const l of lines) {
    if (l.kind !== 'expense' && l.cashDiff !== 'extra') fail(400, 'Only expenses and cash extra are approved.');
    if (l.fromSettle) fail(409, 'A line from settling a count is not approved here.');
    if (status === 'approved' && l.reviewStatus) fail(409, `"${l.narration ?? 'An expense'}" is already ${l.reviewStatus}.`);
    if (status === 'approved' && !l.headId) fail(400, `"${l.narration ?? 'An expense'}" has no head yet.`);
    if (status === null && l.reviewStatus !== 'approved') fail(409, `"${l.narration ?? 'An expense'}" is not approved.`);
  }
  const t = now();
  await db.batch(lines.flatMap((l) => [
    stmt(db, 'UPDATE cash_entries SET review_status = ?, reviewed_by = ?, reviewed_at = ?, review_note = NULL WHERE id = ?', status, status ? user.id : null, status ? t : null, l.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.review', table: 'cash_entries', rowId: l.id, before: { status: l.reviewStatus }, after: { status, many: true }, at: t }),
  ]));
  return c.json({ ok: true, lines: lines.length });
});

// ---- Notices (28 Nov 2026): each person's own; "Approve" (done) clears it. Change back undoes a head change.
cashBookRoutes.get('/businesses/:businessId/notices', requireRole('business.view'), async (c) => {
  return c.json({ notices: await noticesOf(c.env.DB, c.get('businessId'), c.get('user').id) });
});
cashBookRoutes.post('/businesses/:businessId/notices/:noticeId/done', requireRole('business.view'), async (c) => {
  const db = c.env.DB;
  const r = await db.prepare('UPDATE notices SET done_at = ? WHERE id = ? AND business_id = ? AND user_id = ? AND done_at IS NULL')
    .bind(now(), id404(c.req.param('noticeId'), 'Notice'), c.get('businessId'), c.get('user').id).run();
  if (!r.meta.changes) fail(404, 'Notice not found.');
  return c.json({ ok: true });
});
cashBookRoutes.post('/businesses/:businessId/notices/:noticeId/change-back', requireRole('members.manage'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const n = await one<{ id: string; kind: string; entryId: string | null; detail: string }>(db,
    'SELECT id, kind, entry_id AS entryId, detail FROM notices WHERE id = ? AND business_id = ? AND user_id = ? AND done_at IS NULL',
    id404(c.req.param('noticeId'), 'Notice'), bid, c.get('user').id);
  if (!n) fail(404, 'Notice not found.');
  const d = JSON.parse(n.detail) as { beforeHeadId?: string | null; edit?: { before: Record<string, unknown>; after: Record<string, unknown> } };
  if (n.kind !== 'head_after_approval' || !n.entryId || !(d.beforeHeadId || d.edit)) fail(400, 'This change cannot be changed back here.');
  if (d.beforeHeadId) await setHeads(c, [n.entryId], d.beforeHeadId);
  else await changeBack(c, n.entryId, d.edit!.before);
  await db.prepare('UPDATE notices SET done_at = ? WHERE id = ?').bind(now(), n.id).run();
  return c.json({ ok: true });
});

/** The Owner puts back what an Accountant changed after approval (30 Nov 2026): what it was for, the day, the school. */
async function changeBack(c: Context<AppEnv>, entryId: string, was: Record<string, unknown>) {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const e = await one<{ id: string; accountId: string; kind: string; day: string; amountPaise: number; narration: string | null; forBranchId: string | null; branchId: string | null }>(db,
    `SELECT e.id, e.account_id AS accountId, e.kind, e.day, e.amount_paise AS amountPaise, e.narration, e.for_branch_id AS forBranchId, a.branch_id AS branchId
     FROM cash_entries e JOIN accounts a ON a.id = e.account_id WHERE e.id = ? AND e.business_id = ?`, entryId, bid);
  if (!e) fail(404, 'Line not found.');
  const day = typeof was.day === 'string' ? was.day : e.day;
  const narration = 'narration' in was ? (was.narration as string | null) : e.narration;
  const nowBranch = e.forBranchId ?? e.branchId;
  const branch = typeof was.forBranchId === 'string' && (await one(db, 'SELECT 1 AS ok FROM branches WHERE id = ? AND business_id = ?', was.forBranchId, bid)) ? was.forBranchId : nowBranch;
  const t = now();
  await db.batch([
    stmt(db, 'UPDATE cash_entries SET day = ?, narration = ?, for_branch_id = CASE WHEN kind = \'expense\' THEN ? ELSE for_branch_id END WHERE id = ?', day, narration, branch, e.id),
    audit(db, { businessId: bid, userId: c.get('user').id, action: 'cashbook.entry.edit', table: 'cash_entries', rowId: e.id,
      before: { bookId: e.accountId, kind: e.kind, day: e.day, amountPaise: e.amountPaise, narration: e.narration, forBranchId: nowBranch },
      after: { bookId: e.accountId, kind: e.kind, day, amountPaise: e.amountPaise, narration, forBranchId: branch, changedBack: true }, at: t }),
  ]);
}

// "Ask owner to fix" (30 Nov 2026): the Accountant (never changes an amount) or the cashier (a line the Owner already approved
// or rejected) tells every Owner what is wrong; the Owner fixes it or keeps it.
cashBookRoutes.post('/businesses/:businessId/cashbook-lines/:entryId/ask-fix', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  if (role === 'owner') fail(400, 'Change it yourself with ✎ on the line.');
  const e = await one<{ id: string; accountId: string; kind: string; day: string; amountPaise: number; narration: string | null; bookName: string; feeReportId: string | null }>(db,
    `SELECT e.id, e.account_id AS accountId, e.kind, e.day, e.amount_paise AS amountPaise, e.narration, a.name AS bookName, e.fee_report_id AS feeReportId
     FROM cash_entries e JOIN accounts a ON a.id = e.account_id WHERE e.id = ? AND e.business_id = ?`, id404(c.req.param('entryId'), 'Line'), bid);
  if (!e) fail(404, 'Line not found.');
  const book = await bookFor(db, bid, e.accountId, user.id, role);
  if (!seesAllBooks(role) && book.cashierUserId !== user.id) fail(403, 'Only this book\'s cashier can ask about it.');
  if (e.kind === 'fee' || e.feeReportId) fail(400, 'Fee cash comes from the fee box and the fee sheet.');
  const note = text(await body(c), 'note', 'What is wrong', { max: 200 })!;
  const t = now();
  const owners = await ownersOf(db, bid);
  if (!owners.length) fail(409, 'This business has no owner to ask.');
  await db.batch([
    ...owners.map((o) => notice(db, { bid, userId: o, kind: 'owner_change', entryId: e.id, by: user.id,
      detail: { askFix: true, note, narration: e.narration, amountPaise: e.amountPaise, day: e.day, bookName: e.bookName, accountId: e.accountId, byName: user.name }, at: t })),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.askfix', table: 'cash_entries', rowId: e.id, after: { note }, at: t }),
  ]);
  return c.json({ ok: true });
});

cashBookRoutes.post('/businesses/:businessId/cashbook-lines/:entryId/review', requireRole('members.manage'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const e = await reviewLine(db, bid, c.req.param('entryId'));
  if (e.kind !== 'expense' && e.cashDiff !== 'extra') fail(400, 'Only expenses and cash extra are approved.');
  if (await one(db, 'SELECT 1 AS ok FROM cash_counts WHERE settle_entry_id = ?', e.id)) fail(409, 'This line came from settling a count. Undo the settle instead.');
  const data = await body(c);
  const status = data.status;
  if (status !== 'approved' && status !== 'rejected' && status !== null) fail(400, 'Approve or reject.');
  const note = text(data, 'note', 'Note', { optional: true, max: 300 }) ?? null;
  if (status === 'approved' && !e.headId) fail(400, 'The accountant sets the head first.');
  if (status === 'rejected' && !note) fail(400, 'Write why it is rejected.');
  const t = now();
  // Reopening an approved expense is a change after approval: the other Owners are told (28 Nov 2026).
  const told = e.reviewStatus === 'approved' && status === null ? (await ownersOf(db, bid)).filter((o) => o !== user.id) : [];
  const line = told.length ? await one<{ narration: string | null; amountPaise: number; day: string; bookName: string }>(db,
    'SELECT e.narration, e.amount_paise AS amountPaise, e.day, a.name AS bookName FROM cash_entries e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?', e.id) : null;
  await db.batch([
    ...told.map((o) => notice(db, { bid, userId: o, kind: 'owner_change', entryId: e.id, by: user.id, detail: { ...line, reopened: true, byName: user.name }, at: t })),
    stmt(db, 'UPDATE cash_entries SET review_status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?',
      status, status ? user.id : null, status ? t : null, status ? note : null, e.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.review', table: 'cash_entries', rowId: e.id,
      before: { status: e.reviewStatus }, after: { status, note }, at: t }),
  ]);
  return c.json({ ok: true });
});

// ---- The other side of a handover.

async function handoverOf(db: DB, bid: string, id: string | undefined) {
  const [h] = await handovers(db, bid, 'AND h.id = ?', id404(id, 'Handover'));
  if (!h) fail(404, 'Handover not found.');
  return h;
}

// Accepting cash: into the receiving book (its cashier, or Owner/Accountant), or from a person (Owner/Accountant).
cashBookRoutes.post('/businesses/:businessId/handovers/:handoverId/receive', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  const h = await handoverOf(db, bid, c.req.param('handoverId'));
  if (h.status !== 'sent') fail(409, 'This cash is already shown as received.');
  const t = now();
  if (h.toKind === 'bank') fail(400, 'Cash taken to the bank is matched to the deposit in the bank statement.');
  if (h.toKind === 'person') {
    if (!can(role, 'rows.approve')) fail(403, 'Owner or Accountant ticks cash handed to a person.');
    await db.batch([
      stmt(db, "UPDATE cash_handovers SET status = 'received', settled_by = ?, settled_at = ? WHERE id = ? AND status = 'sent'", user.id, t, h.id),
      audit(db, { businessId: bid, userId: user.id, action: 'cashbook.handover.received', table: 'cash_handovers', rowId: h.id, after: { status: 'received' }, at: t }),
    ]);
    return c.json({ ok: true });
  }
  const book = await bookFor(db, bid, h.toAccountId!, user.id, role);
  if (!seesAllBooks(role) && book.cashierUserId !== user.id) fail(403, 'Only the receiving cashier can accept this.');
  const data = await body(c);
  const day = typeof data.day === 'string' && data.day ? dayParam(data.day) : h.day < book.openingDate ? book.openingDate : h.day;
  if (day < h.day) fail(400, 'Cash cannot be received before the day it was handed over.');
  if (day < book.openingDate || day > today()) fail(400, 'Choose a day from the book\'s start up to today.');
  const entryId = newId();
  await db.batch([
    stmt(db, `INSERT INTO cash_entries (id, business_id, account_id, day, kind, amount_paise, narration, entered_by, entered_at, created_at)
      VALUES (?, ?, ?, ?, 'handover_in', ?, ?, ?, ?, ?)`, entryId, bid, book.id, day, h.amountPaise, `From ${h.fromBookName}${h.narration ? `: ${h.narration}` : ''}`.slice(0, 200), user.id, t, t),
    stmt(db, "UPDATE cash_handovers SET to_entry_id = ?, status = 'received', settled_by = ?, settled_at = ? WHERE id = ? AND status = 'sent'", entryId, user.id, t, h.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.handover.received', table: 'cash_handovers', rowId: h.id, after: { status: 'received', entryId, day }, at: t }),
  ]);
  return c.json({ ok: true, entryId });
});

cashBookRoutes.post('/businesses/:businessId/handovers/:handoverId/deposit', requireRole('rows.approve'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const user = c.get('user');
  const h = await handoverOf(db, bid, c.req.param('handoverId'));
  if (h.toKind !== 'bank') fail(400, 'Only cash taken to the bank is matched to a deposit.');
  if (h.status !== 'sent') fail(409, 'This cash is already matched to a deposit.');
  const rowId = (await body(c)).bankRowId;
  const ok = (await depositCandidates(db, bid, h)).find((r) => r.id === rowId);
  if (!ok) fail(400, `Choose a deposit of this amount in ${h.toName} within a week of the handover.`);
  const t = now();
  await db.batch([
    stmt(db, "UPDATE cash_handovers SET bank_row_id = ?, status = 'deposited', settled_by = ?, settled_at = ? WHERE id = ? AND status = 'sent'", ok.id, user.id, t, h.id),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.handover.deposited', table: 'cash_handovers', rowId: h.id, after: { status: 'deposited', bankRowId: ok.id }, at: t }),
  ]);
  return c.json({ ok: true });
});

// Undo: back to waiting. A book's accepting line is removed with it.
cashBookRoutes.post('/businesses/:businessId/handovers/:handoverId/undo', requireRole('rows.edit'), async (c) => {
  const db = c.env.DB;
  const bid = c.get('businessId');
  const role = c.get('role');
  const user = c.get('user');
  const h = await handoverOf(db, bid, c.req.param('handoverId'));
  if (h.status === 'sent') return c.json({ ok: true });
  if (h.toKind === 'book') {
    const book = await bookFor(db, bid, h.toAccountId!, user.id, role);
    if (!seesAllBooks(role) && book.cashierUserId !== user.id) fail(403, 'Only the receiving cashier can undo this.');
  } else if (!can(role, 'rows.approve')) fail(403, 'Owner or Accountant can undo this.');
  const t = now();
  await db.batch([
    stmt(db, "UPDATE cash_handovers SET to_entry_id = NULL, bank_row_id = NULL, status = 'sent', settled_by = NULL, settled_at = NULL WHERE id = ?", h.id),
    ...(h.toEntryId ? [stmt(db, 'DELETE FROM cash_entries WHERE id = ?', h.toEntryId)] : []),
    audit(db, { businessId: bid, userId: user.id, action: 'cashbook.handover.undo', table: 'cash_handovers', rowId: h.id,
      before: { status: h.status, toEntryId: h.toEntryId, bankRowId: h.bankRowId }, after: { status: 'sent' }, at: t }),
  ]);
  return c.json({ ok: true });
});
