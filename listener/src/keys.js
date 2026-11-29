// The messages the listener has seen in groups Bookr reads (photos, files and texts), kept 3 days, so that a post Bookr
// queued can quote one, react to one, or tag its sender: WhatsApp needs the original message's key for that
// ({ remoteJid, id, participant }), and the listener cannot ask WhatsApp for it later.
//
//   data/keys.jsonl   one line per message: id, group, sender id, sender number, from the reception number, when, and a
//                     small stand-in of the message for a quote (the caption or the first 100 characters of a text)

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeMessageContent } from 'baileys';
import { senderNumberOf } from './media.js';

const KEEP_MS = 3 * 86400_000;

/** The small stand-in kept for a quote: what WhatsApp shows in the reply bubble, without the file itself. */
export function quoteStub(message) {
  const c = normalizeMessageContent(message) ?? {};
  const cut = (s, n) => (typeof s === 'string' && s.trim() ? s.trim().slice(0, n) : undefined);
  if (c.imageMessage) return { imageMessage: { mimetype: c.imageMessage.mimetype || 'image/jpeg', ...(cut(c.imageMessage.caption, 100) ? { caption: cut(c.imageMessage.caption, 100) } : {}) } };
  if (c.documentMessage) {
    const d = c.documentMessage;
    return { documentMessage: { mimetype: d.mimetype || 'application/pdf', ...(cut(d.fileName, 100) ? { fileName: cut(d.fileName, 100) } : {}), ...(cut(d.caption, 100) ? { caption: cut(d.caption, 100) } : {}) } };
  }
  const text = cut(c.conversation ?? c.extendedTextMessage?.text, 100);
  return { conversation: text ?? '' };
}

export function openKeyCache(dataDir, now = () => Date.now()) {
  const file = join(dataDir, 'keys.jsonl');
  const map = new Map();
  let lines = 0;
  const rewrite = () => {
    const cutoff = now() - KEEP_MS;
    for (const [id, e] of map) if (e.at < cutoff) map.delete(id);
    writeFileSync(file, [...map.values()].map((e) => JSON.stringify(e) + '\n').join(''));
    lines = map.size;
  };
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (e?.id) map.set(e.id, e); } catch { /* a half-written line at a power cut */ }
    }
  }
  rewrite();

  return {
    /** Keeps the key of one message seen in a read group. `me` is the linked number's ids, for its own messages. */
    add(msg, me = {}) {
      const key = msg?.key ?? {};
      if (!key.id || !key.remoteJid || map.has(key.id)) return;
      const e = {
        id: key.id,
        group: key.remoteJid,
        participant: key.participant || undefined,
        number: senderNumberOf(key, me),
        fromMe: !!key.fromMe,
        at: now(),
        quote: quoteStub(msg.message),
      };
      map.set(e.id, e);
      try { appendFileSync(file, JSON.stringify(e) + '\n'); lines += 1; } catch { /* a full disk must not stop the listener */ }
      if (lines > 2 * map.size + 500) rewrite();
    },
    /** The kept message, or null when unknown or older than 3 days. */
    get(id) {
      const e = map.get(String(id ?? ''));
      return e && now() - e.at <= KEEP_MS ? e : null;
    },
    /** The message key WhatsApp needs to quote or react to it. */
    keyOf(e) {
      return { remoteJid: e.group, id: e.id, fromMe: e.fromMe, ...(e.participant ? { participant: e.participant } : {}) };
    },
    size: () => map.size,
    prune: rewrite,
  };
}
