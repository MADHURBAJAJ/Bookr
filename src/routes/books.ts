import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../auth';
import { all, isUniqueViolation, newId, now, one, stmt, type DB } from '../db';
import { body, date, fail, isUuid, paise, text } from '../http';
import { auditAccountAfter, auditAccountBefore } from '../audit';
import { booksStartStatements } from '../bank';

export const bookRoutes = new Hono<AppEnv>();

// ---- Accounts: Cash and each bank account, with an opening balance (integer paise) on an opening date.

function accountInput(data: Record<string, unknown>) {
  const kind = data.kind;
  if (kind !== 'cash' && kind !== 'bank') fail(400, 'Kind must be cash or bank.');
  return {
    name: text(data, 'name', 'Account name', { max: 120 })!,
    kind,
    accountNumber: text(data, 'accountNumber', 'Account number', { optional: true, max: 40 }),
    openingBalancePaise: paise(data, 'openingBalance', 'Opening balance'),
    openingDate: date(data, 'openingDate', 'Opening date'),
  };
}

const DUPLICATE_ACCOUNT = 'An account with this name already exists.';

// A bank account's branch (approved 1 Dec 2026): which school it belongs to, or a common branch for the group. Only a
// bank account takes one here; a cash account with a branch is a cashier's book, set up on Schools and cashiers.
async function bankBranch(db: DB, bid: string, kind: string, data: Record<string, unknown>) {
  if (kind !== 'bank' || data.branchId == null || data.branchId === '') return null;
  const id = String(data.branchId);
  if (!isUuid(id) || !(await one(db, 'SELECT 1 AS ok FROM branches WHERE id = ? AND business_id = ?', id, bid))) fail(400, 'Choose the branch.');
  return id;
}

bookRoutes.get('/businesses/:businessId/accounts', requireRole('accounts.view'), async (c) => {
  const accounts = await all(c.env.DB, `
    SELECT a.id, a.name, a.kind, a.account_number AS accountNumber, a.identifiers,
           a.opening_balance_paise AS openingBalancePaise, a.opening_date AS openingDate,
           CASE WHEN a.kind = 'bank' THEN a.branch_id END AS branchId, CASE WHEN a.kind = 'bank' THEN b.name END AS branchName,
           CASE WHEN a.kind = 'bank' THEN coalesce(b.is_common, 0) END AS branchCommon
    FROM accounts a LEFT JOIN branches b ON b.id = a.branch_id WHERE a.business_id = ? ORDER BY a.kind = 'bank', a.name`, c.get('businessId'));
  const branches = await all(c.env.DB, 'SELECT id, name, is_common AS common FROM branches WHERE business_id = ? ORDER BY is_common, name', c.get('businessId'));
  return c.json({ accounts: accounts.map((a) => ({ ...a, identifiers: JSON.parse((a as { identifiers: string }).identifiers) })), branches });
});

// Every account change and its audit row are one batch: both land or neither does.
bookRoutes.post('/businesses/:businessId/accounts', requireRole('accounts.edit'), async (c) => {
  const data = await body(c);
  const a = accountInput(data);
  const db = c.env.DB;
  const bid = c.get('businessId');
  const branchId = await bankBranch(db, bid, a.kind, data);
  const id = newId();
  const t = now();
  try {
    await db.batch([
      stmt(db, `INSERT INTO accounts (id, business_id, name, kind, account_number, opening_balance_paise, opening_date, created_at, branch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, bid, a.name, a.kind, a.accountNumber, a.openingBalancePaise, a.openingDate, t, branchId),
      auditAccountAfter(db, { businessId: bid, userId: c.get('user').id, action: 'account.create', accountId: id, at: t, isCreate: true }),
    ]);
    await db.batch(booksStartStatements(db, id, t));
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, DUPLICATE_ACCOUNT);
    throw e;
  }
  return c.json({ id }, 201);
});

bookRoutes.patch('/businesses/:businessId/accounts/:accountId', requireRole('accounts.edit'), async (c) => {
  const accountId = c.req.param('accountId');
  if (!isUuid(accountId)) fail(404, 'Account not found.');
  const data = await body(c);
  const a = accountInput(data);
  const db = c.env.DB;
  const bid = c.get('businessId');
  const branchId = await bankBranch(db, bid, a.kind, data);
  const e = { businessId: bid, userId: c.get('user').id, action: 'account.update', accountId, at: now() };
  let results: D1Result[];
  try {
    results = await db.batch([
      auditAccountBefore(db, e),
      // A bank account takes the branch sent; a cash account keeps its own (its book's school), unless it was a bank account.
      stmt(db, `UPDATE accounts SET name = ?, kind = ?, account_number = ?, opening_balance_paise = ?, opening_date = ?,
          branch_id = CASE WHEN ? = 'bank' THEN ? WHEN kind = 'bank' THEN NULL ELSE branch_id END
        WHERE id = ? AND business_id = ?`, a.name, a.kind, a.accountNumber, a.openingBalancePaise, a.openingDate, a.kind, branchId, accountId, bid),
      auditAccountAfter(db, { ...e, isCreate: false }),
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) fail(409, DUPLICATE_ACCOUNT);
    throw err;
  }
  // No row in this business: the batch changed nothing (no audit row either).
  if (!results[1].meta.changes) fail(404, 'Account not found.');
  // The opening date is the day the books start: earlier open lines are left out, later ones open again.
  await db.batch(booksStartStatements(db, accountId, now()));
  return c.json({ ok: true });
});

/**
 * How an account appears on the business's other statements (approved 14 Nov 2026): UPI IDs, names or words. A line on
 * another account naming one of them is shown as a transfer between own accounts.
 */
bookRoutes.put('/businesses/:businessId/accounts/:accountId/identifiers', requireRole('accounts.edit'), async (c) => {
  const accountId = c.req.param('accountId');
  if (!isUuid(accountId)) fail(404, 'Account not found.');
  const data = await body(c);
  if (!Array.isArray(data.identifiers)) fail(400, 'Send the list of words.');
  const words = [...new Map((data.identifiers as unknown[]).filter((w): w is string => typeof w === 'string').map((w) => w.trim()).filter((w) => w.length >= 3)
    .map((w) => [w.toLowerCase(), w.slice(0, 60)] as const)).values()].slice(0, 30);
  const db = c.env.DB;
  const bid = c.get('businessId');
  const e = { businessId: bid, userId: c.get('user').id, action: 'account.identifiers', accountId, at: now() };
  const results = await db.batch([
    auditAccountBefore(db, e),
    stmt(db, 'UPDATE accounts SET identifiers = ? WHERE id = ? AND business_id = ?', JSON.stringify(words), accountId, bid),
    auditAccountAfter(db, { ...e, isCreate: false }),
  ]);
  if (!results[1].meta.changes) fail(404, 'Account not found.');
  return c.json({ identifiers: words });
});

// ---- Heads: income and expense categories, each with an optional Tally ledger name.

const DUPLICATE_HEAD = 'A head with this name already exists.';

bookRoutes.get('/businesses/:businessId/heads', requireRole('heads.view'), async (c) => {
  const rows = await all<{ isCustom: number }>(c.env.DB, `
    SELECT id, name, type, tally_ledger AS tallyLedger, is_custom AS isCustom
    FROM heads WHERE business_id = ?
    ORDER BY type, is_custom, name`, c.get('businessId'));
  return c.json({ heads: rows.map((h) => ({ ...h, isCustom: h.isCustom === 1 })) });
});

bookRoutes.post('/businesses/:businessId/heads', requireRole('heads.edit'), async (c) => {
  const data = await body(c);
  const type = data.type;
  if (type !== 'income' && type !== 'expense') fail(400, 'Type must be income or expense.');
  const name = text(data, 'name', 'Head name', { max: 80 })!;
  const tally = text(data, 'tallyLedger', 'Tally ledger name', { optional: true, max: 120 });
  const id = newId();
  try {
    await stmt(c.env.DB, `INSERT INTO heads (id, business_id, name, type, tally_ledger, is_custom, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)`, id, c.get('businessId'), name, type, tally, now()).run();
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, DUPLICATE_HEAD);
    throw e;
  }
  return c.json({ id }, 201);
});

// Type is fixed once created; name and Tally ledger can change.
bookRoutes.patch('/businesses/:businessId/heads/:headId', requireRole('heads.edit'), async (c) => {
  const headId = c.req.param('headId');
  if (!isUuid(headId)) fail(404, 'Head not found.');
  const data = await body(c);
  const name = text(data, 'name', 'Head name', { max: 80 })!;
  const tally = text(data, 'tallyLedger', 'Tally ledger name', { optional: true, max: 120 });
  try {
    const res = await stmt(c.env.DB, 'UPDATE heads SET name = ?, tally_ledger = ? WHERE id = ? AND business_id = ?',
      name, tally, headId, c.get('businessId')).run();
    if (!res.meta.changes) fail(404, 'Head not found.');
  } catch (e) {
    if (isUniqueViolation(e)) fail(409, DUPLICATE_HEAD);
    throw e;
  }
  return c.json({ ok: true });
});
