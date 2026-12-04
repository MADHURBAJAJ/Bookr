// Card reports from the POS (5 Dec 2026): the POS reads xoxohostel@gmail.com, where the owner's filter forwards ICICI's
// MerchantStatement mails, and sends each mail's files as a card_report message. Each file is kept in R2 and noted as an
// inbound_mails row ('pos:<mail ref>/<file name>'), so it is read once; the reading (a PDF goes to Claude) happens after
// the POS has its answer, and any file not read yet is read at the next sync (9 am, noon, or Sync).

import type { Env } from './types';
import { all, newId, one, stmt } from './db';
import { isCardReportName } from './cardsettlement';
import { readReportFile } from './mail';

type Obj = Record<string, unknown>;
const NOT_READ = 'Not read yet.';
const MAX_BYTES = 5 * 1024 * 1024;

/** Keeps the report files of one card_report message. Returns the rows to read, or why it was refused. */
export async function fileCardReport(env: Env, bid: string, body: Obj | null, t: number):
  Promise<{ ok: true; duplicate: boolean; ids: string[] } | { ok: false; error: string }> {
  if (!body) return { ok: false, error: 'body is missing.' };
  const ref = typeof body.ref === 'string' ? body.ref.trim().slice(0, 300) : '';
  if (!ref) return { ok: false, error: 'ref is missing.' };
  const files = Array.isArray(body.files) ? (body.files as Obj[]) : [];
  if (!files.length || files.length > 5) return { ok: false, error: 'files must hold 1 to 5 files.' };
  const at = typeof body.receivedAt === 'number' && Number.isSafeInteger(body.receivedAt) ? body.receivedAt : t;
  const decoded: { name: string; bytes: Uint8Array }[] = [];
  for (const f of files) {
    const name = typeof f?.name === 'string' ? f.name.trim().slice(0, 300) : '';
    if (!name || typeof f.base64 !== 'string') return { ok: false, error: 'Each file needs a name and base64.' };
    if (!isCardReportName(name)) continue; // not the ICICI POS report: left out
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(f.base64), (ch) => ch.charCodeAt(0)); } catch { return { ok: false, error: `${name}: base64 could not be read.` }; }
    if (!bytes.length || bytes.length > MAX_BYTES) return { ok: false, error: `${name}: empty or larger than 5 MB.` };
    decoded.push({ name, bytes });
  }
  if (!decoded.length) return { ok: false, error: 'No ICICI POS report file (…ICICI_POS….zip, .xlsx or .pdf) in this mail.' };
  const ids: string[] = [];
  let fresh = 0;
  for (const f of decoded) {
    const messageId = `pos:${ref}/${f.name}`;
    if (await one(env.DB, 'SELECT 1 FROM inbound_mails WHERE business_id = ? AND message_id = ?', bid, messageId)) continue;
    const id = newId();
    const ext = /\.(zip|pdf|xlsx)$/i.exec(f.name)![1].toLowerCase();
    const key = `mail/${bid}/${id}.${ext}`;
    await env.UPLOADS.put(key, f.bytes, { httpMetadata: { contentType: ext === 'zip' ? 'application/zip' : ext === 'pdf' ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } });
    await stmt(env.DB, `INSERT INTO inbound_mails (id, business_id, message_id, from_addr, subject, received_at, r2_key, status, note, created_at)
      VALUES (?, ?, ?, 'POS (xoxohostel mail)', ?, ?, ?, 'failed', ?, ?) ON CONFLICT (business_id, message_id) DO NOTHING`,
      id, bid, messageId, f.name, at, key, NOT_READ, t).run();
    ids.push(id);
    fresh += 1;
  }
  return { ok: true, duplicate: fresh === 0, ids };
}

/** Reads the POS's report files not read yet (all, or the ones given), oldest first, a few at a time. */
export async function readPosCardFiles(env: Env, bid: string, only?: string[]) {
  const rows = await all<{ id: string; subject: string; r2_key: string }>(env.DB, `SELECT id, subject, r2_key FROM inbound_mails
    WHERE business_id = ? AND message_id LIKE 'pos:%' AND status = 'failed' AND note = ? ORDER BY received_at LIMIT 10`, bid, NOT_READ);
  let files = 0, added = 0;
  const problems: string[] = [];
  for (const r of rows.filter((x) => !only || only.includes(x.id))) {
    const obj = await env.UPLOADS.get(r.r2_key);
    if (!obj) continue;
    const res = await readReportFile(env.DB, bid, r.id, r.subject, new Uint8Array(await obj.arrayBuffer()), env);
    await stmt(env.DB, 'UPDATE inbound_mails SET status = ?, note = ? WHERE id = ?', res.ok ? 'read' : 'failed', res.note.slice(0, 1000), r.id).run();
    files += 1;
    added += res.added;
    if (!res.ok) problems.push(res.note);
  }
  return { files, added, problems };
}
