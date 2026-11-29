// Cash sheets from WhatsApp (approved 29 Nov 2026). The listener's photos come to Bookr; when the WhatsApp reader sees a
// bill register page, an expense list or a cash summary, the photo is filed as a page on Review for its day, and the
// page reader reads it in full (the same reading, with what it has learnt, as a page uploaded by hand). The accountant
// checks every row there, and can sort a photo again (another kind or another day) or say it is not a sheet.

import type { Env } from './types';
import { addDays, istDay, shiftDayOf } from './time';
import { all, newId, now, one, stmt } from './db';
import { storageKey } from './files';
import { enqueueReads } from './routes/ocr';

/**
 * The day a sheet is for: the date written on it when there is one that makes sense (not after the day it was sent,
 * not more than a week before its shift), else the shift it was sent in (8 am to 8 am, by WhatsApp time).
 */
export function sheetDay(sentAt: number, sheetDate: string | null): string {
  const shift = shiftDayOf(sentAt);
  if (sheetDate && sheetDate <= istDay(sentAt) && sheetDate >= addDays(shift, -7)) return sheetDate;
  return shift;
}

export const SHEET_KINDS = ['bill_register', 'expense_list', 'cash_summary'] as const;
export type SheetKind = (typeof SHEET_KINDS)[number];
export const isSheet = (k: string | null | undefined): k is SheetKind => SHEET_KINDS.includes(k as SheetKind);

type Row = { id: string; business_id: string; kind: string | null; file_key: string; media_type: string; content_sha256: string;
  sent_at: number; sheet_date: string | null; upload_id: string | null };

/** Files one WhatsApp sheet as a page on Review and queues its reading. A photo already there (same file) is linked to it. */
export async function fileSheet(env: Env, itemId: string, opts: { day?: string; by?: string | null } = {}): Promise<string | null> {
  const db = env.DB;
  const it = await one<Row>(db, `SELECT id, business_id, kind, file_key, media_type, content_sha256, sent_at, sheet_date, upload_id
    FROM wa_items WHERE id = ?`, itemId);
  if (!it || !isSheet(it.kind) || it.upload_id) return it?.upload_id ?? null;
  const bid = it.business_id;
  const t = now();
  const same = await one<{ id: string }>(db, 'SELECT id FROM uploads WHERE business_id = ? AND content_sha256 = ?', bid, it.content_sha256);
  if (same) {
    await db.batch([
      stmt(db, "UPDATE wa_items SET upload_id = ?, status = 'confirmed' WHERE id = ?", same.id, it.id),
      stmt(db, 'UPDATE uploads SET wa_item_id = ? WHERE id = ? AND wa_item_id IS NULL', it.id, same.id),
    ]);
    return same.id;
  }
  const obj = await env.UPLOADS.get(it.file_key);
  if (!obj) return null;
  const day = opts.day ?? sheetDay(it.sent_at, it.sheet_date);
  const id = newId();
  const key = storageKey(bid, id);
  await env.UPLOADS.put(key, await obj.arrayBuffer(), { httpMetadata: { contentType: it.media_type } });
  try {
    await db.batch([
      stmt(db, `INSERT INTO uploads (id, business_id, kind, business_day, storage_key, content_sha256, status, uploaded_by, created_at, wa_item_id)
        VALUES (?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)`, id, bid, it.kind, day, key, it.content_sha256, opts.by ?? null, t, it.id),
      ...(it.kind === 'cash_summary' ? [stmt(db, `INSERT INTO cash_summaries (id, business_id, upload_id, shift_day, status, created_at)
        VALUES (?, ?, ?, ?, 'draft', ?)`, newId(), bid, id, day, t)] : []),
      // Filed: off the WhatsApp inbox for good, so a page the accountant deletes does not come back.
      stmt(db, "UPDATE wa_items SET upload_id = ?, status = 'confirmed' WHERE id = ?", id, it.id),
      stmt(db, `INSERT INTO audit_log (business_id, user_id, action, row_table, row_id, before, after, created_at)
        VALUES (?, ?, 'wa.sheet', 'uploads', ?, NULL, ?, ?)`, bid, opts.by ?? null, id, JSON.stringify({ waItemId: it.id, kind: it.kind, day }), t),
    ]);
  } catch (e) {
    await env.UPLOADS.delete(key);
    throw e;
  }
  await enqueueReads(db, bid, opts.by ?? null, [id]);
  return id;
}

/** Sheets sorted but not yet filed (e.g. the file copy failed): tried again by the minute job. */
export async function fileWaitingSheets(env: Env): Promise<number> {
  const rows = await all<{ id: string }>(env.DB, `SELECT id FROM wa_items WHERE kind IN ('bill_register', 'expense_list', 'cash_summary')
    AND upload_id IS NULL AND read_status = 'read' AND status = 'pending' ORDER BY sent_at LIMIT 20`);
  let n = 0;
  for (const r of rows) if (await fileSheet(env, r.id).catch(() => null)) n += 1;
  return n;
}

