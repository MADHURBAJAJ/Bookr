// Posts in WhatsApp groups that Bookr queued (29 Nov 2026, the owner's choice): text messages and ✅ reactions, only in
// the groups Bookr marks for posting (postGroups in the heartbeat answer), only what Bookr queued, at most 60 a rolling
// hour per group (messages and reactions together). Nothing to private chats, nothing else.
//
// Every 15 seconds while connected: GET /api/wa/outbox (up to 10 items, in the order to send), send each one through
// src/whatsapp.js (postToGroup, under the guard's groupPermit), then POST /api/wa/outbox/ack once per item.
//
//   data/posts.json   the sends of the last hour per group (the cap, so a restart does not reset it), and the items
//                     already dealt with (3 days), so an item is never sent twice even when its ack did not reach Bookr

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jidNormalizedUser } from 'baileys';
import { GuardError } from './guard.js';

export const CAP_PER_HOUR = 60;
const HOUR = 3600_000;
const KEEP_DONE_MS = 3 * 86400_000;
const POLL_MS = 15_000;
const SEND_TRIES = 3;
const REACTIONS = new Set(['✅', '✅️']);

/** The hourly cap and the items already dealt with, kept on disk. */
export function openPostLog(dataDir, now = () => Date.now()) {
  const file = join(dataDir, 'posts.json');
  let st = { sends: {}, done: {} };
  if (existsSync(file)) {
    try { const j = JSON.parse(readFileSync(file, 'utf8')); st = { sends: j.sends ?? {}, done: j.done ?? {} }; } catch { /* starts empty */ }
  }
  const tidy = () => {
    for (const [g, list] of Object.entries(st.sends)) {
      const kept = list.filter((t) => now() - t < HOUR);
      if (kept.length) st.sends[g] = kept; else delete st.sends[g];
    }
    for (const [id, d] of Object.entries(st.done)) if (now() - d.at > KEEP_DONE_MS) delete st.done[id];
  };
  const save = () => { tidy(); try { writeFileSync(file, JSON.stringify(st)); } catch { /* a full disk must not stop the listener */ } };
  tidy();
  return {
    /** Sends in the group in the last hour. */
    count: (g) => (st.sends[g] ?? []).filter((t) => now() - t < HOUR).length,
    /** Whether one more send fits under the cap. */
    allow(g) { return this.count(g) < CAP_PER_HOUR; },
    /** One send went out (called by the guard as the frame passes). */
    note(g) { (st.sends[g] ??= []).push(now()); save(); },
    /** The item already dealt with: { ack, acked }, or undefined. */
    done: (id) => st.done[id],
    setDone(id, ack, acked) { st.done[id] = { ack, acked, at: st.done[id]?.at ?? now() }; save(); },
    unacked: () => Object.entries(st.done).filter(([, d]) => !d.acked).map(([id, d]) => ({ id, ack: d.ack })),
  };
}

/** The id to tag for the sender of a kept message: its WhatsApp id as given, else its phone number; null when unknown. */
export function mentionOf(entry) {
  if (!entry) return null;
  if (entry.participant) return jidNormalizedUser(entry.participant);
  return entry.number ? `${entry.number}@s.whatsapp.net` : null;
}

/**
 * Puts the tag of the poster into the text: {poster} becomes @<their id's number part> and their id goes in mentions.
 * Without a known sender, "{poster} " (and any other {poster}) is taken out and nothing is tagged.
 */
export function fillPoster(text, mentionJid) {
  const t = String(text ?? '');
  if (!t.includes('{poster}')) return { text: t, mentions: [] };
  if (!mentionJid) return { text: t.replace(/\{poster\} /g, '').replace(/\{poster\}/g, '').trim(), mentions: [] };
  const tag = `@${String(mentionJid).split('@')[0].split(':')[0]}`;
  return { text: t.replace(/\{poster\}/g, tag), mentions: [mentionJid] };
}

/**
 * deps: { log, bookr, keys (src/keys.js), postLog, posts(groupId) → may post there, wa() → the WhatsApp handle or null, now? }
 * tick() polls once; start() every 15 seconds.
 */
export function createPoster({ log, bookr, keys, postLog, posts, wa, now = () => Date.now() }) {
  let busy = false;
  let timer = null;
  const tries = new Map();
  const capNoted = new Map();

  async function ack(id, body) {
    postLog.setDone(id, body, false);
    try {
      const r = await bookr.ack(body);
      if ((r.status >= 200 && r.status < 300) || (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429)) {
        postLog.setDone(id, body, true);
        if (r.status >= 400) log.warn(`Bookr answered ${r.status} to the ack of post ${id}; not sent again.`);
        return true;
      }
      log.debug(`ack ${id}: Bookr answered ${r.status}; tried again later`);
    } catch (e) { log.debug(`ack ${id}: ${e.message}; tried again later`); }
    return false;
  }

  /** What to send for one item, or { error } when it cannot be sent. */
  function prepare(item) {
    const g = String(item.groupId ?? '');
    if (!/^[0-9-]+@g\.us$/.test(g) || !posts(g)) return { error: 'group not marked for posting' };
    if (item.kind === 'react') {
      const emoji = item.react?.emoji;
      if (!REACTIONS.has(emoji)) return { error: 'only ✅ reactions are allowed' };
      const e = keys.get(item.react?.messageId);
      if (!e || e.group !== g) return { error: 'reacted message unknown' };
      return { send: { kind: 'react', emoji: '✅', key: keys.keyOf(e) } };
    }
    if (item.kind === 'message') {
      if (typeof item.text !== 'string' || !item.text.trim()) return { error: 'no text' };
      if (item.text.length > 4000) return { error: 'text too long' };
      let quoted;
      if (item.quote) {
        const q = keys.get(item.quote);
        if (!q || q.group !== g) return { error: 'quoted message unknown' };
        quoted = { key: keys.keyOf(q), message: q.quote ?? { conversation: '' } };
      }
      let mentionJid = null;
      if (item.mention) {
        const m = keys.get(item.mention);
        if (m && m.group === g) mentionJid = mentionOf(m);
      }
      const { text, mentions } = fillPoster(item.text, mentionJid);
      if (!text) return { error: 'no text' };
      return { send: { kind: 'message', text, mentions, quoted } };
    }
    return { error: 'unknown kind' };
  }

  async function tick() {
    if (busy) return;
    const handle = wa();
    if (!handle?.canPost?.()) return;
    busy = true;
    try {
      // Acks that did not reach Bookr last time go first.
      for (const { id, ack: body } of postLog.unacked()) await ack(id, body);
      let r;
      try { r = await bookr.outbox(); } catch (e) { log.debug(`outbox: ${e.message}`); return; }
      if (r.status !== 200 || !Array.isArray(r.body?.send)) { if (r.status !== 404) log.debug(`outbox: Bookr answered ${r.status}`); return; }
      for (const item of r.body.send.slice(0, 10)) {
        const id = String(item?.id ?? '');
        if (!id) continue;
        const already = postLog.done(id);
        if (already) { await ack(id, already.ack); continue; }   // dealt with before: never sent twice
        const p = prepare(item);
        if (p.error) {
          log.info(`Post ${id} not sent: ${p.error}.`);
          await ack(id, { id, ok: false, error: p.error });
          continue;
        }
        const g = item.groupId;
        if (!postLog.allow(g)) {
          // Left for later, not acked: Bookr serves it again.
          if (now() - (capNoted.get(g) ?? 0) > HOUR) { log.warn(`Posts in ${g} held: ${CAP_PER_HOUR} sent in the last hour, the most allowed.`); capNoted.set(g, now()); }
          continue;
        }
        if (!wa()?.canPost?.()) break;
        let res;
        try {
          res = await wa().postToGroup(g, p.send);
        } catch (e) {
          if (e?.sentIds?.length) res = { id: e.sentIds[0] };   // the frame went out before the error: it was sent
          else if (e instanceof GuardError || e?.guard) {
            log.error(`Post ${id} stopped by the send guard (${e.kind ?? e.message}).`);
            await ack(id, { id, ok: false, error: 'blocked by the send guard' });
            continue;
          } else {
            const n = (tries.get(id) ?? 0) + 1;
            tries.set(id, n);
            log.warn(`Post ${id} not sent (try ${n} of ${SEND_TRIES}): ${e.message}`);
            if (n >= SEND_TRIES) { tries.delete(id); await ack(id, { id, ok: false, error: `could not send: ${String(e.message).slice(0, 100)}` }); }
            continue;
          }
        }
        tries.delete(id);
        log.info(`Posted ${item.kind === 'react' ? 'a ✅ reaction' : 'a message'} for Bookr (${id}) in ${g} (${postLog.count(g)} of ${CAP_PER_HOUR} this hour).`);
        await ack(id, { id, ok: true, ...(res?.id ? { sentMessageId: res.id } : {}) });
      }
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    prepare,
    start() { if (!timer) timer = setInterval(() => void tick(), POLL_MS); },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
