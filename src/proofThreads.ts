// Payment proof notes and threads (owner approved 1 Dec 2026; POS side fc8084e). Staff (Staff app, through the POS server)
// and Bookr (Owner, Accountant) talk about one screenshot, or one booking advance, in a thread of messages: words, a photo,
// or both. Everyone with Payment proof sees every screenshot's thread; an advance's thread is the booking team's (the POS
// decides who sees it). "Unread" is what the other side wrote after this reader last opened the thread.

import type { Env } from './types';
import { all, newId, now, one, stmt, type DB } from './db';
import { ProofError } from './proof';

export type ThreadKind = 'upload' | 'advance';
export type Side = 'staff' | 'bookr';
export interface Reader { side: Side; key: string }       // key: 'staff:<mobile>' or 'user:<id>'
export const NOTE_MAX = 200;
export const TEXT_MAX = 1000;

export const staffReader = (staff: string, staffPhone: string | null): Reader => ({ side: 'staff', key: `staff:${staffPhone || staff}` });
export const userReader = (userId: string): Reader => ({ side: 'bookr', key: `user:${userId}` });
const other = (s: Side): Side => (s === 'staff' ? 'bookr' : 'staff');

/** The thread is about something of this business: a screenshot, or a booking advance the POS sent. */
export async function checkTarget(db: DB, bid: string, kind: ThreadKind, id: string) {
  const ok = kind === 'upload'
    ? await one(db, 'SELECT 1 AS ok FROM proof_uploads WHERE id = ? AND business_id = ?', id, bid)
    : await one(db, 'SELECT 1 AS ok FROM pos_booking_advances WHERE advance_id = ? AND business_id = ?', id, bid);
  if (!ok) throw new ProofError(404, kind === 'upload' ? 'Screenshot not found.' : 'Booking advance not found.');
}

/** How many messages each thread has, and how many from the other side this reader has not seen. */
export async function threadCounts(db: DB, bid: string, kind: ThreadKind, ids: string[], reader: Reader) {
  const out = new Map<string, { threadCount: number; unread: number }>();
  for (let k = 0; k < ids.length; k += 40) {
    const part = ids.slice(k, k + 40);
    const q = part.map(() => '?').join(',');
    for (const r of await all<{ target_id: string; n: number; unread: number }>(db,
      `SELECT m.target_id, COUNT(*) AS n,
         SUM(CASE WHEN m.from_side = ? AND m.at > coalesce((SELECT r.read_at FROM proof_message_reads r WHERE r.business_id = m.business_id
           AND r.target_kind = m.target_kind AND r.target_id = m.target_id AND r.reader = ?), 0) THEN 1 ELSE 0 END) AS unread
       FROM proof_messages m WHERE m.business_id = ? AND m.target_kind = ? AND m.target_id IN (${q}) GROUP BY m.target_id`,
      other(reader.side), reader.key, bid, kind, ...part)) {
      out.set(r.target_id, { threadCount: r.n, unread: r.unread });
    }
  }
  return (id: string) => out.get(id) ?? { threadCount: 0, unread: 0 };
}

/** The messages, oldest first; reading them marks them read for this reader. */
export async function readThread(db: DB, bid: string, kind: ThreadKind, id: string, reader: Reader) {
  await checkTarget(db, bid, kind, id);
  const rows = await all<{ id: string; from_side: Side; by_name: string; at: number; text: string | null; file_key: string | null }>(db,
    `SELECT id, from_side, by_name, at, text, file_key FROM proof_messages WHERE business_id = ? AND target_kind = ? AND target_id = ? ORDER BY at, id LIMIT 500`,
    bid, kind, id);
  const t = now();
  await stmt(db, `INSERT INTO proof_message_reads (business_id, target_kind, target_id, reader, read_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (business_id, target_kind, target_id, reader) DO UPDATE SET read_at = excluded.read_at`, bid, kind, id, reader.key, t).run();
  return { messages: rows.map((r) => ({ id: r.id, from: r.from_side, by: r.by_name, at: r.at, ...(r.text != null ? { text: r.text } : {}), photo: !!r.file_key })) };
}

/** Adds a message: words, a photo (JPEG or PNG), or both. The writer has read the thread up to it. */
export async function addMessage(env: Env, bid: string, kind: ThreadKind, id: string, by: { side: Side; name: string; phone: string | null; userId: string | null; reader: Reader },
  text: string | null, photo: { bytes: Uint8Array; type: string } | null) {
  const db = env.DB;
  await checkTarget(db, bid, kind, id);
  const words = text?.trim() ? text.trim() : null;
  if (!words && !photo) throw new ProofError(400, 'Write something or add a photo.');
  if (words && words.length > TEXT_MAX) throw new ProofError(400, `Keep it under ${TEXT_MAX} characters.`);
  const mid = newId();
  const key = photo ? `${bid}/proof-msg-${mid}` : null;
  if (photo && key) await env.UPLOADS.put(key, photo.bytes, { httpMetadata: { contentType: photo.type } });
  const t = now();
  try {
    await db.batch([
      stmt(db, `INSERT INTO proof_messages (id, business_id, target_kind, target_id, from_side, by_name, by_phone, user_id, at, text, file_key, media_type, size_bytes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, mid, bid, kind, id, by.side, by.name, by.phone, by.userId, t, words, key, photo?.type ?? null, photo?.bytes.length ?? null),
      stmt(db, `INSERT INTO proof_message_reads (business_id, target_kind, target_id, reader, read_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (business_id, target_kind, target_id, reader) DO UPDATE SET read_at = excluded.read_at`, bid, kind, id, by.reader.key, t),
    ]);
  } catch (e) {
    if (key) await env.UPLOADS.delete(key);
    throw e;
  }
  return { id: mid, from: by.side, by: by.name, at: t, ...(words ? { text: words } : {}), photo: !!photo };
}

/** The stored key of a message's photo, or a 404. */
export async function messagePhoto(db: DB, bid: string, kind: ThreadKind, id: string, mid: string) {
  const r = await one<{ file_key: string | null }>(db, 'SELECT file_key FROM proof_messages WHERE id = ? AND business_id = ? AND target_kind = ? AND target_id = ?', mid, bid, kind, id);
  if (!r?.file_key) throw new ProofError(404, 'Photo not found.');
  return r.file_key;
}

/** Staff replace the note on a screenshot (empty clears it). */
export async function setStaffNote(db: DB, bid: string, uploadId: string, note: string, by: string) {
  const n = note.trim();
  if (n.length > NOTE_MAX) throw new ProofError(400, `Keep the note under ${NOTE_MAX} characters.`);
  const t = now();
  const r = await stmt(db, 'UPDATE proof_uploads SET staff_note = ?, staff_note_by = ?, staff_note_at = ? WHERE id = ? AND business_id = ?', n || null, by, t, uploadId, bid).run();
  if (!r.meta.changes) throw new ProofError(404, 'Screenshot not found.');
  return { staffNote: n || null };
}
