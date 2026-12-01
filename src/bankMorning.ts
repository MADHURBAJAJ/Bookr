// The bank syncs by itself each morning (owner, 2 Dec 2026): at 9 am and again at 12 noon India time, Bookr does what the
// Sync button does for every business with a bank statement sheet, so the day's statement (and the card reports) are in
// without anyone pressing Sync. A run is skipped when someone already synced after that time, and each business is tried
// once per time (noted in the audit log), so a Google problem is not retried every minute; the button still works.

import type { Env } from './types';
import { all, now, stmt } from './db';
import { istDay, istToMs } from './time';
import { syncBusiness } from './routes/bank';

export const MORNING_HOURS = [9, 12];

/** The latest morning sync time already passed today (India time), or null before 9 am. */
export function dueSlot(t: number): number | null {
  const [y, m, d] = istDay(t).split('-').map(Number);
  const passed = MORNING_HOURS.map((h) => istToMs(y, m, d, h, 0)).filter((at) => at <= t);
  return passed.length ? passed[passed.length - 1] : null;
}

export async function runMorningSync(env: Env, t = now()) {
  const slot = dueSlot(t);
  if (slot == null) return [];
  const db = env.DB;
  const due = await all<{ business_id: string }>(db, `SELECT DISTINCT a.business_id FROM accounts a JOIN bank_sources s ON s.account_id = a.id
    WHERE a.kind = 'bank' AND s.sheet_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM audit_log l WHERE l.business_id = a.business_id AND l.action = 'bank.autosync' AND l.created_at >= ?)
      AND coalesce((SELECT max(x.last_synced_at) FROM bank_sources x JOIN accounts y ON y.id = x.account_id WHERE y.business_id = a.business_id), 0) < ?`, slot, slot);
  const done: { businessId: string; ok: boolean }[] = [];
  for (const { business_id: bid } of due) {
    // Claimed in one statement, so two minute runs never sync the same business twice.
    const claim = await stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at)
      SELECT ?, NULL, 'bank.autosync', 'bank_sources', ?, NULL, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE business_id = ? AND action = 'bank.autosync' AND created_at >= ?)`,
      bid, bid, JSON.stringify({ slot }), t, bid, slot).run();
    if (!claim.meta.changes) continue;
    try {
      const r = await syncBusiness(env, bid);
      await stmt(db, `UPDATE audit_log SET after = ? WHERE business_id = ? AND action = 'bank.autosync' AND created_at >= ?`,
        JSON.stringify({ slot, results: r.results.map((x) => ({ name: x.name, ok: x.ok, ...('added' in x ? { added: x.added } : { error: 'error' in x ? x.error : null }) })),
          cards: r.cards ? r.cards.ok : null }), bid, slot).run();
      done.push({ businessId: bid, ok: true });
    } catch (e) {
      console.error('morning bank sync', bid, e);
      done.push({ businessId: bid, ok: false });
    }
  }
  return done;
}
