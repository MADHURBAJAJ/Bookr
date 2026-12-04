import { RoomMsgError, roomDay, roomOpening, seenRoom } from '../roomSales';
import { Hono } from 'hono';
import { requireRole } from '../auth';
import type { AppEnv } from '../types';
import { all, one } from '../db';
import { body, fail, text } from '../http';
import { addDays, istDay } from '../time';
import { CashBookError, bookCash, cashToBook, doneCash, skipCash, undoCash } from '../cashToBook';
import { ProofBookError, bookProof, doneProof, proofToBook, skipProof, undoProof } from '../proofToBook';
import { BookError, bookLines, doneLines, skipLine, toBook, undoLine } from '../bankBook';
import { MoneyInError, bookIn, doneIn, moneyIn, skipIn } from '../moneyIn';
import { UpiBookError, bookUpi, undoUpi, upiView } from '../upiStatement';
import { todayFlow } from '../today';
import { GROUPS, LEDGER_START, LedgerError, addLedger, books, editLedger, dayBook, deleteLedger, ledgerEntries, ledgerList, moveLines, mapSection, openingSaved, openingSuggest, saveOpening, sections, type Group } from '../ledger';

/** Full accounts (3 Dec 2026): Day book, Ledgers, Opening and Sales sections. Owner and Accountant only, per business. */
export const ledgerRoutes = new Hono<AppEnv>();
const isDay = (d: string | undefined): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
const P = '/businesses/:businessId/ledger';

ledgerRoutes.get(`${P}/day/:day`, requireRole('ledger.view'), async (c) => {
  const day = c.req.param('day');
  if (!isDay(day)) fail(400, 'A day is YYYY-MM-DD.');
  return c.json(await dayBook(c.env.DB, c.get('businessId'), day));
});

ledgerRoutes.get(`${P}/ledgers`, requireRole('ledger.view'), async (c) => {
  const upTo = c.req.query('upTo');
  const day = isDay(upTo) ? upTo : istDay(Date.now());
  return c.json({ upTo: day, start: LEDGER_START, groups: GROUPS, ledgers: await ledgerList(c.env.DB, c.get('businessId'), day) });
});

ledgerRoutes.get(`${P}/ledgers/:id`, requireRole('ledger.view'), async (c) => {
  const q = c.req.query();
  const to = isDay(q.to) ? q.to : istDay(Date.now());
  const from = isDay(q.from) ? q.from : addDays(LEDGER_START, -1);
  const r = await ledgerEntries(c.env.DB, c.get('businessId'), c.req.param('id'), from, to);
  if (!r) fail(404, 'No such ledger.');
  return c.json(r);
});

ledgerRoutes.post(`${P}/ledgers`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const name = text(data, 'name', 'Name', { max: 80 })!;
  const parentId = typeof data.parentId === 'string' && data.parentId ? data.parentId : null;
  try { return c.json({ id: await addLedger(c.env.DB, c.get('businessId'), { name, parentId, group: typeof data.group === 'string' ? data.group : undefined }) }, 201); }
  catch (e) { if (e instanceof LedgerError) fail(e.message.includes('already') ? 409 : 400, e.message); throw e; }
});

/** Deletes an unused ledger or group (no entries, nothing under it). */
ledgerRoutes.delete(`${P}/ledgers/:id`, requireRole('ledger.post'), async (c) => {
  try { await deleteLedger(c.env.DB, c.get('businessId'), c.req.param('id')); }
  catch (e) { if (e instanceof LedgerError) fail(e.message === 'No such ledger.' ? 404 : 400, e.message); throw e; }
  return c.json({ ok: true });
});

/** Clears a ledger's "Other" pile: moves its own entries to ledgers under it, or back (Undo). */
ledgerRoutes.post(`${P}/ledgers/:id/move`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const moves = Array.isArray(data.moves) ? data.moves.filter((m: unknown): m is { lineId: string; toLedgerId: string } => !!m && typeof m === 'object'
    && typeof (m as { lineId?: unknown }).lineId === 'string' && typeof (m as { toLedgerId?: unknown }).toLedgerId === 'string') : [];
  try { return c.json({ moved: await moveLines(c.env.DB, c.get('businessId'), c.req.param('id'), moves, c.get('user').id) }); }
  catch (e) { if (e instanceof LedgerError) fail(e.message === 'No such ledger.' ? 404 : 400, e.message); throw e; }
});

/** Rename, or move under another ledger (parentId) or to the top of a group (parentId null + group). */
ledgerRoutes.patch(`${P}/ledgers/:id`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const name = data.name === undefined ? undefined : text(data, 'name', 'Name', { max: 80 })!;
  const parentId = data.parentId === undefined ? undefined : typeof data.parentId === 'string' && data.parentId ? data.parentId : null;
  try { await editLedger(c.env.DB, c.get('businessId'), c.req.param('id'), { name, parentId, group: typeof data.group === 'string' ? data.group : undefined }); }
  catch (e) { if (e instanceof LedgerError) fail(e.message.includes('already') ? 409 : e.message === 'No such ledger.' ? 404 : 400, e.message); throw e; }
  return c.json({ ok: true });
});

ledgerRoutes.get(`${P}/opening`, requireRole('ledger.view'), async (c) => {
  const db = c.env.DB, bid = c.get('businessId');
  const [suggested, saved, ledgers] = [await openingSuggest(db, bid), await openingSaved(db, bid), await ledgerList(db, bid, addDays(LEDGER_START, -1))];
  const bk = await books(db, bid);
  const ro = await roomOpening(db, bid, bk);
  const posFile = ro ? { at: ro.at, newerThanSaved: !!saved && ro.at > saved.savedAt, lines: ro.lines } : null;
  return c.json({ asAt: addDays(LEDGER_START, -1), start: LEDGER_START, suggested, saved, posFile, groups: GROUPS, openingDiffId: bk.sys.opening_diff,
    ledgers: ledgers.map(({ id, name, grp, group }) => ({ id, name, grp, group })) });
});

ledgerRoutes.put(`${P}/opening`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  if (!Array.isArray(data.lines) || data.lines.length > 500) fail(400, 'Send the opening lines.');
  const lines = (data.lines as unknown[]).map((l) => {
    const x = l as Record<string, unknown>;
    const ok = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
    if (!x || typeof x.ledgerId !== 'string' || !ok(x.drPaise) || !ok(x.crPaise) || ((x.drPaise as number) && (x.crPaise as number))) fail(400, 'Each line is a ledger with Dr or Cr.');
    return { ledgerId: x.ledgerId, drPaise: x.drPaise as number, crPaise: x.crPaise as number, note: typeof x.note === 'string' ? x.note.slice(0, 200) : null };
  });
  const seen = new Set<string>();
  for (const l of lines) { if (seen.has(l.ledgerId)) fail(400, 'A ledger is in the opening twice.'); seen.add(l.ledgerId); }
  try { await saveOpening(c.env.DB, c.get('businessId'), lines, c.get('user').id); }
  catch (e) { if (e instanceof Error && e.message.includes('not of this business')) fail(400, e.message); throw e; }
  return c.json(await openingSaved(c.env.DB, c.get('businessId')));
});

ledgerRoutes.get(`${P}/sections`, requireRole('ledger.view'), async (c) => {
  const db = c.env.DB, bid = c.get('businessId');
  const list = await sections(db, bid);
  const sales = await all<{ id: string; name: string }>(db, "SELECT id, name FROM ledgers WHERE business_id = ? AND grp IN ('sales', 'direct_income') ORDER BY name", bid);
  return c.json({ start: LEDGER_START, sections: list, salesLedgers: sales });
});

ledgerRoutes.put(`${P}/sections`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const section = text(data, 'section', 'Section', { max: 80 })!;
  if (section === '(no section)') fail(400, 'Bills with no section go to Sales: unmapped.');
  const ledgerId = text(data, 'ledgerId', 'Ledger')!;
  const bid = c.get('businessId');
  if (!await one(c.env.DB, "SELECT 1 FROM ledgers WHERE id = ? AND business_id = ? AND grp IN ('sales', 'direct_income')", ledgerId, bid)) fail(400, 'Choose a sales ledger.');
  return c.json({ reposted: await mapSection(c.env.DB, bid, section, ledgerId) });
});

// ---------- Bank to book (3 Dec 2026): payments out of the bank, booked from the statement.

ledgerRoutes.get(`${P}/bank`, requireRole('ledger.view'), async (c) => {
  const db = c.env.DB, bid = c.get('businessId');
  return c.json({ ...(await toBook(db, bid)), done: await doneLines(db, bid, 2000) });
});

ledgerRoutes.post(`${P}/bank/book`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  if (!Array.isArray(data.items) || !data.items.length || data.items.length > 100) fail(400, 'Send the lines to book.');
  const results: { rowIds: string[]; voucherId?: string; error?: string }[] = [];
  for (const raw of data.items as Record<string, unknown>[]) {
    const rowIds = Array.isArray(raw?.rowIds) ? raw.rowIds.filter((x): x is string => typeof x === 'string') : [];
    const lines = Array.isArray(raw?.lines) ? (raw.lines as Record<string, unknown>[]).map((l) => ({ ledgerId: String(l?.ledgerId ?? ''), paise: l?.paise as number })) : [];
    try {
      results.push({ rowIds, voucherId: await bookLines(c.env.DB, c.get('businessId'), c.get('user').id,
        { rowIds, lines, remember: raw.remember === true, note: typeof raw.note === 'string' ? raw.note.trim().slice(0, 120) || null : null }) });
    } catch (e) {
      if (!(e instanceof BookError)) throw e;
      results.push({ rowIds, error: e.message });
    }
  }
  return c.json({ results });
});

ledgerRoutes.post(`${P}/bank/skip`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Bank line')!;
  const note = text(data, 'note', 'Why', { max: 200 })!;
  try { await skipLine(c.env.DB, c.get('businessId'), c.get('user').id, rowId, note); } catch (e) { if (e instanceof BookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

ledgerRoutes.post(`${P}/bank/undo`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Bank line')!;
  try { await undoLine(c.env.DB, c.get('businessId'), rowId); } catch (e) { if (e instanceof BookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

/** Cash to book (4 Dec 2026): cash paid out of the POS drawer from the books start, each with Bookr's suggestion. */
ledgerRoutes.get(`${P}/cash`, requireRole('ledger.view'), async (c) => {
  const db = c.env.DB, bid = c.get('businessId');
  return c.json({ ...(await cashToBook(db, bid)), done: await doneCash(db, bid) });
});

ledgerRoutes.post(`${P}/cash/book`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const items = Array.isArray(data.items) ? data.items.slice(0, 200) : [];
  const results: { rowIds: string[]; voucherId?: string; error?: string }[] = [];
  for (const x of items as { rowIds?: unknown; lines?: unknown; remember?: unknown }[]) {
    const rowIds = Array.isArray(x?.rowIds) ? x.rowIds.filter((i): i is string => typeof i === 'string') : [];
    const lines = Array.isArray(x?.lines) ? (x.lines as { ledgerId?: unknown; paise?: unknown }[]).map((l) => ({ ledgerId: String(l?.ledgerId ?? ''), paise: Number(l?.paise) })) : [];
    try { results.push({ rowIds, voucherId: await bookCash(c.env.DB, c.get('businessId'), c.get('user').id, { rowIds, lines, remember: x?.remember === true }) }); }
    catch (e) { if (e instanceof CashBookError) results.push({ rowIds, error: e.message }); else throw e; }
  }
  return c.json({ results });
});

ledgerRoutes.post(`${P}/cash/skip`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Cash line', { max: 100 })!;
  const note = text(data, 'note', 'Why', { max: 200 })!;
  try { await skipCash(c.env.DB, c.get('businessId'), c.get('user').id, rowId, note); } catch (e) { if (e instanceof CashBookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

ledgerRoutes.post(`${P}/cash/undo`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Cash line', { max: 100 })!;
  try { await undoCash(c.env.DB, c.get('businessId'), rowId); } catch (e) { if (e instanceof CashBookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

/** Proof to book (4 Dec 2026): differences between a payment screenshot and what staff ticked, each with Bookr's suggestion. */
ledgerRoutes.get(`${P}/proof`, requireRole('ledger.view'), async (c) => {
  const db = c.env.DB, bid = c.get('businessId');
  return c.json({ ...(await proofToBook(db, bid)), done: await doneProof(db, bid) });
});

ledgerRoutes.post(`${P}/proof/book`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const items = Array.isArray(data.items) ? data.items.slice(0, 200) : [];
  const results: { rowIds: string[]; voucherId?: string; error?: string }[] = [];
  for (const x of items as { rowIds?: unknown; lines?: unknown; remember?: unknown }[]) {
    const rowIds = Array.isArray(x?.rowIds) ? x.rowIds.filter((i): i is string => typeof i === 'string').slice(0, 200) : [];
    const lines = Array.isArray(x?.lines) ? (x.lines as { ledgerId?: unknown; paise?: unknown }[]).map((l) => ({ ledgerId: String(l?.ledgerId ?? ''), paise: Number(l?.paise) })) : [];
    try { results.push({ rowIds, voucherId: await bookProof(c.env.DB, c.get('businessId'), c.get('user').id, { rowIds, lines, remember: x?.remember === true }) }); }
    catch (e) { if (e instanceof ProofBookError) results.push({ rowIds, error: e.message }); else throw e; }
  }
  return c.json({ results });
});

ledgerRoutes.post(`${P}/proof/skip`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Screenshot', { max: 100 })!;
  const note = text(data, 'note', 'Why', { max: 200 })!;
  try { await skipProof(c.env.DB, c.get('businessId'), c.get('user').id, rowId, note); } catch (e) { if (e instanceof ProofBookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

ledgerRoutes.post(`${P}/proof/undo`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Screenshot', { max: 100 })!;
  try { await undoProof(c.env.DB, c.get('businessId'), rowId); } catch (e) { if (e instanceof ProofBookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

/** Today (4 Dec 2026): the oldest open day and what each step still has. */
ledgerRoutes.get(`${P}/today`, requireRole('ledger.view'), async (c) => c.json(await todayFlow(c.env.DB, c.get('businessId'))));

/** Book bank · Money in (4 Dec 2026): money into the bank other than guest UPI. Undo is the Money out undo. */
ledgerRoutes.get(`${P}/bank-in`, requireRole('ledger.view'), async (c) => {
  const db = c.env.DB, bid = c.get('businessId');
  return c.json({ ...(await moneyIn(db, bid)), done: await doneIn(db, bid) });
});

ledgerRoutes.post(`${P}/bank-in/book`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const items = Array.isArray(data.items) ? data.items.slice(0, 100) : [];
  const results: { rowIds: string[]; voucherId?: string; error?: string }[] = [];
  for (const x of items as { rowIds?: unknown; lines?: unknown; remember?: unknown; pairRowId?: unknown; payoutRef?: unknown }[]) {
    const rowIds = Array.isArray(x?.rowIds) ? x.rowIds.filter((i): i is string => typeof i === 'string').slice(0, 200) : [];
    const lines = Array.isArray(x?.lines) ? (x.lines as { ledgerId?: unknown; paise?: unknown }[]).map((l) => ({ ledgerId: String(l?.ledgerId ?? ''), paise: Number(l?.paise) })) : [];
    try { results.push({ rowIds, voucherId: await bookIn(c.env.DB, c.get('businessId'), c.get('user').id,
      { rowIds, lines, remember: x?.remember === true, pairRowId: typeof x?.pairRowId === 'string' ? x.pairRowId : null,
        payoutRef: typeof x?.payoutRef === 'string' ? x.payoutRef.slice(0, 120) : null }) }); }
    catch (e) { if (e instanceof MoneyInError) results.push({ rowIds, error: e.message }); else throw e; }
  }
  return c.json({ results });
});

ledgerRoutes.post(`${P}/bank-in/skip`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const rowId = text(data, 'rowId', 'Bank line')!;
  const note = text(data, 'note', 'Why', { max: 200 })!;
  try { await skipIn(c.env.DB, c.get('businessId'), c.get('user').id, rowId, note); } catch (e) { if (e instanceof MoneyInError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

/** Room sales (4 Dec 2026): the POS's room invoices of a day, how each was paid, and what is left to look at. */
ledgerRoutes.get(`${P}/rooms/:day`, requireRole('ledger.view'), async (c) => {
  const day = c.req.param('day');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < LEDGER_START) fail(400, 'Choose a day from 1 Dec 2026.');
  return c.json(await roomDay(c.env.DB, c.get('businessId'), day));
});

ledgerRoutes.post(`${P}/rooms/seen`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  try { await seenRoom(c.env.DB, c.get('businessId'), c.get('user').id, { kind: text(data, 'kind', 'What')!, id: text(data, 'id', 'Which')! }); }
  catch (e) { if (e instanceof RoomMsgError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});

/** Reconcile UPI (4 Dec 2026): a shift's POS UPI against the bank, each line booked against UPI to clear. */
ledgerRoutes.get(`${P}/upi/:day`, requireRole('ledger.view'), async (c) => {
  const day = c.req.param('day');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < LEDGER_START) fail(400, 'Choose a shift from 1 Dec 2026.');
  return c.json(await upiView(c.env.DB, c.get('businessId'), day));
});

ledgerRoutes.post(`${P}/upi/book`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const day = text(data, 'day', 'Shift', { max: 10 })!, key = text(data, 'key', 'Line', { max: 400 })!;
  const lines = Array.isArray(data.lines) ? (data.lines as { ledgerId?: unknown; paise?: unknown }[]).slice(0, 20).map((l) => ({ ledgerId: String(l?.ledgerId ?? ''), paise: Number(l?.paise) })) : [];
  try { return c.json({ voucherId: await bookUpi(c.env.DB, c.get('businessId'), c.get('user').id, { day, key, lines, bookingKey: typeof data.bookingKey === 'string' ? data.bookingKey : null }) }); }
  catch (e) { if (e instanceof UpiBookError) fail(400, e.message); throw e; }
});

ledgerRoutes.post(`${P}/upi/undo`, requireRole('ledger.post'), async (c) => {
  const data = await body(c);
  const day = text(data, 'day', 'Shift', { max: 10 })!, key = text(data, 'key', 'Line', { max: 400 })!;
  try { await undoUpi(c.env.DB, c.get('businessId'), day, key); } catch (e) { if (e instanceof UpiBookError) fail(400, e.message); throw e; }
  return c.json({ ok: true });
});
