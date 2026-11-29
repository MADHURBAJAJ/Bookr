// Migration 0051 applied over a database that already holds POS data, as bookr-live does (29 Nov 2026). The first
// version rebuilt pos_messages, which six tables point to; on bookr-live D1 refused it ("FOREIGN KEY constraint failed")
// and rolled it back. The suite's other files start from an empty database, so only this file checks that case.
// All data is invented.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { splitStatements } from './d1';
import { sqliteD1 } from './sqlite-d1';

const DIR = new URL('../migrations/', import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const dir = mkdtempSync(join(tmpdir(), 'bookr-0051-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const apply = async (db: D1Database, name: string) =>
  db.batch(splitStatements(readFileSync(new URL(name, DIR), 'utf8')).map((s) => db.prepare(s)));

describe('migration 0051 over existing POS data', () => {
  it('applies with POS bills, payments, voids, shift closes, paid-outs and credit notes in place, and keeps them all', async () => {
    const { db, close } = sqliteD1(join(dir, 'live-like.sqlite'));
    try {
      for (const f of files.filter((x) => x < '0051')) await apply(db, f);
      const t = Date.UTC(2026, 10, 28, 8);
      const B = 'b0000000-0000-4000-8000-000000000001';
      const run = (q: string, ...v: unknown[]) => db.prepare(q).bind(...v).run();
      await run('INSERT INTO businesses (id, name, fy_start, created_at) VALUES (?, ?, ?, ?)', B, 'Sample Hostel', '2026-04-01', t);
      const msg = async (id: string, kind: string) =>
        run("INSERT INTO pos_messages (id, business_id, kind, body, outcome, received_at) VALUES (?, ?, ?, '{}', 'stored', ?)", id, B, kind, t);
      await msg('m1', 'bill_settled');
      await msg('m2', 'bill_void');
      await msg('m3', 'shift_closed');
      await msg('m4', 'drawer_out');
      await msg('m5', 'credit_note');
      await msg('m6', 'receipt');
      await run(`INSERT INTO pos_bills (id, business_id, message_id, bill_no, entity_name, gst_registered, printed_at, settled_at, shift_day, gross_paise,
        discount_paise, cgst_paise, sgst_paise, round_off_paise, total_paise) VALUES ('pb1', ?, 'm1', 'C261128001', 'Sample Co', 1, ?, ?, '2026-11-28', 10000, 0, 250, 250, 0, 10500)`, B, t, t);
      await run(`INSERT INTO pos_payment_lines (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, paid_at, shift_day)
        VALUES ('l1', ?, 'm1', 'pb1', 'p1', 'bill', 'upi', 10500, 10500, ?, '2026-11-28'), ('l2', ?, 'm6', NULL, 'p2', 'receipt', 'cash', 50000, 50000, ?, '2026-11-28')`, B, t, B, t);
      await run("INSERT INTO pos_voids (bill_no, business_id, message_id, total_paise, reason, voided_at, shift_day) VALUES ('C261128002', ?, 'm2', 4400, 'Wrong table', ?, '2026-11-28')", B, t);
      await run(`INSERT INTO pos_shift_closes (business_id, shift_day, message_id, counted_paise, expected_paise, difference_paise, difference_reason, closed_at, closed_by)
        VALUES (?, '2026-11-28', 'm3', 100000, 100500, -500, 'Change', ?, 'Cashier (test)')`, B, t);
      await run("INSERT INTO pos_drawer_outs (id, business_id, message_id, kind, mode, amount_paise, note, at, shift_day) VALUES ('d1', ?, 'm4', 'paid_out', 'cash', 2000, 'Milk', ?, '2026-11-28')", B, t);
      await run(`INSERT INTO pos_credit_notes (id, business_id, message_id, cn_no, bill_no, reason, taxable_paise, cgst_paise, sgst_paise, total_paise, refund_mode, at, shift_day)
        VALUES ('c1', ?, 'm5', 'CN1', 'C261128001', 'Item returned', 1000, 25, 25, 1050, 'cash', ?, '2026-11-28')`, B, t);

      await apply(db, files.find((x) => x.startsWith('0051'))!);

      const count = async (table: string) => (await db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
      expect(await Promise.all(['pos_messages', 'pos_bills', 'pos_payment_lines', 'pos_voids', 'pos_shift_closes', 'pos_drawer_outs', 'pos_credit_notes'].map(count)))
        .toEqual([6, 1, 2, 1, 1, 1, 1]);
      expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
      // The shift close keeps its figures and gets the new fields.
      expect(await db.prepare('SELECT counted_paise, difference_reason, drawer_counted, auto, recon_json FROM pos_shift_closes').first())
        .toEqual({ counted_paise: 100000, difference_reason: 'Change', drawer_counted: 1, auto: 0, recon_json: null });
      // The new kinds have their own table; a later migration can apply on top.
      await run("INSERT INTO pos_event_messages (id, business_id, kind, body, outcome, received_at) VALUES ('e1', ?, 'bill_changed', '{}', 'stored', ?)", B, t);
      await run(`INSERT INTO pos_bill_events (id, business_id, message_id, kind, change, bill_no, at, shift_day, body)
        VALUES ('ev1', ?, 'e1', 'changed', 'rebill', 'C261128001', ?, '2026-11-28', '{}')`, B, t);
      for (const f of files.filter((x) => x.slice(0, 4) > '0051')) await apply(db, f);
    } finally {
      close();
    }
  });
});
