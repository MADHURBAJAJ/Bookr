/**
 * The old way is view only (owner approved 4 Dec 2026, mock "Old screens become view only"; no unlock).
 *
 * Since 1 Dec 2026 the books are kept the new way: Day check, Bank to book, Cash to book, POS sales. The old shift
 * engine (Bring in → Review → Compare → Reconcile → Save shift → Reopen) and linking a bank line or a card payment to a
 * sale no longer change anything. Old days still open, read and download. Ten November days were left unsaved on purpose.
 * A wrong old figure is put right with a journal in the new books.
 *
 * Still working: bank statement sync, paste and source; booking bank lines on the old Bank screen; card company reports,
 * card settlements and card rules; proof photos (their routes live under /proof); WhatsApp; loans; parties; heads.
 */
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types';

/** Writes refused, as [method, path after /businesses/:id]. Paths are anchored, so /proof/uploads is not touched. */
const LOCKED: Array<[string, RegExp]> = [
  // Bring in: register, expense list, cash summary and bill photos, their rows, reading them.
  ['POST', /^\/uploads$/],
  ['DELETE', /^\/uploads\/[^/]+$/],
  ['PATCH', /^\/uploads\/[^/]+$/],
  ['*', /^\/uploads\/[^/]+\/(register-rows|shift-payments|move-column(\/undo)?|fill-discounts|expense-rows(\/approve)?|read|read-totals)$/],
  ['*', /^\/(register-rows|expense-rows|cash-summaries|register-payments)\//],
  ['*', /^\/ocr\/(queue|accuracy\/[^/]+)$/],
  // Software report and its conflicts.
  ['*', /^\/(sales-reports|conflicts)(\/|$)/],
  // Compare, credit and complimentary, cash decisions, Save shift and Reopen, every shift choice.
  ['*', /^\/(comparisons|shifts|credit-bills|cash-excess|cash-shortages|cash|sales|counted-twice|group-parts|bill-parts|upi-shortage|bill-type-heads)\//],
  ['*', /^\/upi-shortage$/],
  // Linking a bank line to a sale.
  ['*', /^\/bank-rows\/(match-clear|match-many|match-set)$/],
  ['*', /^\/bank-rows\/[^/]+\/(match|match-with-difference|settlement-split|slip-fix|fix-bill|owed-paid|reversed-unpaid)$/],
  // Linking a card payment to a sale, and the card tab's decisions on a payment.
  ['*', /^\/cards\/(match|was-upi)$/],
  ['*', /^\/cards\/[^/]+\/(unmatch|tip|book|director|upi-on-machine|was-card)$/],
];

export const OLD_VIEW_ONLY = 'The old shift screens are view only since 4 Dec 2026. Put an old figure right with a journal in the books.';

export function isOldWrite(method: string, rest: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  return LOCKED.some(([m, re]) => (m === '*' || m === method) && re.test(rest));
}

/** Refuses the old engine's writes. OLD_ENGINE_OPEN is for tests that build old days as their starting point; it is
 *  never set on the Worker (a test checks wrangler.jsonc). */
export const oldLock: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.env.OLD_ENGINE_OPEN === '1') return next();
  const m = /^(?:\/api)?\/businesses\/[^/]+(\/.*)$/.exec(c.req.path);
  if (m && isOldWrite(c.req.method, m[1])) return c.json({ error: OLD_VIEW_ONLY, code: 'old_view_only' }, 403);
  return next();
};
