// ICICI card statements to Bookr (owner, 5 Dec 2026). ICICI mails a "MerchantStatement-DD-MMM-YYYY" every day (one zip
// with the day's PDF); Gmail forwards it to the POS (BOOKING_MAIL_FROM "card"), which keeps it like a booking mail and
// queues one card_report message with the mail's files as they came (base64), once per mail. It waits until Bookr
// stores them (BOOKR_CARDS = '1'). The POS does not open or read the files.
import type { Email } from 'postal-mime';
import { newId, now, stmt } from '../../src/db';
import type { Env } from './types';

export const isCardReport = (mail: Pick<Email, 'subject'>) => /Merchant\s*Statement/i.test(mail.subject ?? '');
/** Far below D1's row limit; ICICI's daily zip is about 70 KB. */
const MAX_BYTES = 1_200_000;

function base64(b: ArrayBuffer | Uint8Array | string) {
  const u = typeof b === 'string' ? new TextEncoder().encode(b) : b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Queues a kept card statement mail. `ref` is the mail's id: the Gmail id for a mail brought in by import, else its Message-ID. */
export async function queueCardReport(env: Env, bid: string, mailId: string, mail: Email, messageId: string, receivedAt: number) {
  const files = (mail.attachments ?? []).filter((a) => a.filename && a.disposition !== 'inline')
    .map((a) => ({ name: a.filename!, contentType: a.mimeType || 'application/octet-stream', base64: base64(a.content as ArrayBuffer) }));
  if (!files.length) return { status: 'failed' as const, note: 'A card statement with no file.' };
  const size = files.reduce((s, f) => s + f.base64.length, 0);
  if (size > MAX_BYTES) return { status: 'failed' as const, note: `A card statement too big to send (${Math.round(size / 1024)} KB).` };
  const ref = messageId.replace(/^import:/, '').replace(/^<|>$/g, '');
  const body = { v: 1, ref, receivedAt, subject: (mail.subject ?? '').replace(/^\s*(?:(?:fwd?|fw)\s*:\s*)+/i, ''), mailId, files };
  const r = await stmt(env.DB, `INSERT INTO outbox (id, business_id, kind, body, created_at) SELECT ?1, ?2, 'card_report', ?3, ?4
    WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE business_id = ?2 AND kind = 'card_report' AND json_extract(body, '$.ref') = json_extract(?3, '$.ref'))`,
    newId(), bid, JSON.stringify(body), now()).run();
  return { status: 'read' as const, note: `Card statement: ${files.map((f) => f.name).join(', ')}; ${r.meta.changes ? 'queued for Bookr' : 'already queued'}.` };
}
