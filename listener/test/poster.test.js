// Group posts Bookr queued (29 Nov 2026): the {poster} tag, the hourly cap kept on disk, and the poll → send → ack loop.
// Numbers and ids here are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAP_PER_HOUR, createPoster, fillPoster, mentionOf, openPostLog } from '../src/poster.js';
import { openKeyCache } from '../src/keys.js';
import { GuardError, groupPermit, checkOutgoing } from '../src/guard.js';

const G = '120363000000000001@g.us';
const OTHER = '120363000000000002@g.us';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

test('{poster} becomes the sender\'s tag; without a known sender it is taken out', () => {
  assert.deepEqual(fillPoster('{poster} please send the bill for ₹500', '919811111111@s.whatsapp.net'),
    { text: '@919811111111 please send the bill for ₹500', mentions: ['919811111111@s.whatsapp.net'] });
  assert.deepEqual(fillPoster('{poster} please send the bill', null), { text: 'please send the bill', mentions: [] });
  assert.deepEqual(fillPoster('Thanks {poster}', null), { text: 'Thanks', mentions: [] });
  assert.deepEqual(fillPoster('No tag here', '919811111111@s.whatsapp.net'), { text: 'No tag here', mentions: [] });
  assert.deepEqual(fillPoster('{poster} ok', '1234567@lid'), { text: '@1234567 ok', mentions: ['1234567@lid'] });
  assert.equal(mentionOf({ participant: '919811111111:4@s.whatsapp.net' }), '919811111111@s.whatsapp.net');
  assert.equal(mentionOf({ number: '919800000000', fromMe: true }), '919800000000@s.whatsapp.net');
  assert.equal(mentionOf(null), null);
});

test('the hourly cap is a rolling hour per group and survives a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posts-'));
  try {
    let t = 1_800_000_000_000;
    const a = openPostLog(dir, () => t);
    for (let i = 0; i < CAP_PER_HOUR; i++) { assert.ok(a.allow(G)); a.note(G); t += 1000; }
    assert.equal(a.allow(G), false, 'the 61st waits');
    assert.equal(a.allow(OTHER), true, 'another group has its own count');
    const b = openPostLog(dir, () => t);
    assert.equal(b.allow(G), false, 'a restart does not reset it');
    t += 3600_000;
    assert.equal(b.allow(G), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A poster with a stand-in Bookr and a stand-in WhatsApp that runs each send through the real guard. */
function setup({ items = [], postGroups = [G], dir } = {}) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), 'poster-'));
  let t = 1_800_000_000_000;
  const now = () => t;
  const keys = openKeyCache(dataDir, now);
  const postLog = openPostLog(dataDir, now);
  const permit = groupPermit({ now, cap: postLog });
  const acks = [];
  const sends = [];
  let served = [...items];
  let ackStatus = 200;
  const bookr = {
    async outbox() { return { status: 200, body: { send: served } }; },
    async ack(body) {
      acks.push(body);
      if (ackStatus instanceof Error) throw ackStatus;
      if (ackStatus === 200) served = served.filter((i) => i.id !== body.id);
      return { status: ackStatus, body: {} };
    },
  };
  let n = 0;
  const wa = {
    canPost: () => true,
    async postToGroup(group, send) {
      permit.open(group, send.kind);
      try {
        const id = `SENT${++n}`;
        const r = checkOutgoing(`<message to='${group}' type='${send.kind === 'react' ? 'reaction' : 'text'}' id='${id}'/>`, {}, null, permit);
        if (!r.ok) throw new GuardError(r.kind);
        sends.push([group, send]);
        return { id };
      } finally { permit.close(); }
    },
  };
  const posts = (g) => postGroups.includes(g);
  const poster = createPoster({ log: quiet, bookr, keys, postLog, posts, wa: () => wa, now });
  const seen = (id, over = {}) => keys.add({ key: { remoteJid: G, id, participant: '919811111111@s.whatsapp.net', fromMe: false, ...over },
    message: { imageMessage: { mimetype: 'image/jpeg', caption: 'UPI 500' } } });
  return {
    poster, acks, sends, keys, seen, dataDir,
    serve: (list) => { served = [...list]; },
    setAck: (s) => { ackStatus = s; },
    advance: (ms) => { t += ms; },
    done: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

test('polls the outbox, sends each item to its group, and acks it with the id WhatsApp gave', async () => {
  const s = setup({ items: [
    { id: 'q1', groupId: G, kind: 'message', text: '{poster} bill for ₹500 please', quote: 'UPI1', mention: 'UPI1' },
    { id: 'q2', groupId: G, kind: 'react', react: { messageId: 'UPI1', emoji: '✅' } },
    { id: 'q3', groupId: G, kind: 'message', text: '{poster} which bill is this?', mention: 'NOPE' },
  ] });
  try {
    s.seen('UPI1');
    await s.poster.tick();
    assert.deepEqual(s.acks, [{ id: 'q1', ok: true, sentMessageId: 'SENT1' }, { id: 'q2', ok: true, sentMessageId: 'SENT2' }, { id: 'q3', ok: true, sentMessageId: 'SENT3' }]);
    const [m1, r2, m3] = s.sends.map(([, x]) => x);
    assert.equal(m1.text, '@919811111111 bill for ₹500 please');
    assert.deepEqual(m1.mentions, ['919811111111@s.whatsapp.net']);
    assert.deepEqual(m1.quoted.key, { remoteJid: G, id: 'UPI1', fromMe: false, participant: '919811111111@s.whatsapp.net' });
    assert.deepEqual(m1.quoted.message, { imageMessage: { mimetype: 'image/jpeg', caption: 'UPI 500' } });
    assert.deepEqual(r2, { kind: 'react', emoji: '✅', key: { remoteJid: G, id: 'UPI1', fromMe: false, participant: '919811111111@s.whatsapp.net' } });
    assert.equal(m3.text, 'which bill is this?', 'unknown sender: no tag');
    assert.deepEqual(m3.mentions, []);
    await s.poster.tick();
    assert.equal(s.sends.length, 3, 'nothing again');
  } finally { s.done(); }
});

test('an item that cannot be sent is acked ok:false once, and nothing goes out', async () => {
  const s = setup({ items: [
    { id: 'b1', groupId: G, kind: 'message', text: 'see this', quote: 'UNKNOWN' },
    { id: 'b2', groupId: G, kind: 'react', react: { messageId: 'UNKNOWN', emoji: '✅' } },
    { id: 'b3', groupId: OTHER, kind: 'message', text: 'hello' },
    { id: 'b4', groupId: '919811111111@s.whatsapp.net', kind: 'message', text: 'hello' },
    { id: 'b5', groupId: G, kind: 'react', react: { messageId: 'M1', emoji: '👍' } },
    { id: 'b6', groupId: G, kind: 'message', text: 'quoting a message of another group', quote: 'M2' },
  ] });
  try {
    s.seen('M1');
    s.seen('M2', { remoteJid: OTHER });
    await s.poster.tick();
    assert.equal(s.sends.length, 0);
    assert.deepEqual(s.acks, [
      { id: 'b1', ok: false, error: 'quoted message unknown' },
      { id: 'b2', ok: false, error: 'reacted message unknown' },
      { id: 'b3', ok: false, error: 'group not marked for posting' },
      { id: 'b4', ok: false, error: 'group not marked for posting' },
      { id: 'b5', ok: false, error: 'only ✅ reactions are allowed' },
      { id: 'b6', ok: false, error: 'quoted message unknown' },
    ]);
  } finally { s.done(); }
});

test('with no groups marked for posting (postGroups missing), nothing is sent', async () => {
  const s = setup({ postGroups: [], items: [{ id: 'n1', groupId: G, kind: 'message', text: 'hello' }] });
  try {
    await s.poster.tick();
    assert.equal(s.sends.length, 0);
    assert.deepEqual(s.acks, [{ id: 'n1', ok: false, error: 'group not marked for posting' }]);
  } finally { s.done(); }
});

test('over the hourly cap, items are left for later without an ack; an hour on they go', async () => {
  const items = Array.from({ length: 65 }, (_, i) => ({ id: `c${i}`, groupId: G, kind: 'message', text: `note ${i}` }));
  const s = setup({ items });
  try {
    for (let i = 0; i < 7; i++) { await s.poster.tick(); s.advance(15_000); }   // 10 an outbox answer, as Bookr serves them
    assert.equal(s.sends.length, CAP_PER_HOUR);
    assert.equal(s.acks.length, CAP_PER_HOUR, 'the 61st and later are not acked');
    s.advance(3600_000);
    await s.poster.tick();
    assert.equal(s.sends.length, 65);
  } finally { s.done(); }
});

test('an item sent but whose ack did not reach Bookr is acked again, never sent twice', async () => {
  const s = setup({ items: [{ id: 'a1', groupId: G, kind: 'message', text: 'hello' }] });
  try {
    s.setAck(new Error('offline'));
    await s.poster.tick();
    assert.equal(s.sends.length, 1);
    s.setAck(200);
    await s.poster.tick();
    assert.equal(s.sends.length, 1, 'not sent again');
    assert.deepEqual(s.acks.map((a) => a.id), ['a1', 'a1']);
    assert.deepEqual(s.acks[1], { id: 'a1', ok: true, sentMessageId: 'SENT1' });
    s.serve([{ id: 'a1', groupId: G, kind: 'message', text: 'hello' }]);   // Bookr serves it again anyway
    await s.poster.tick();
    assert.equal(s.sends.length, 1);
  } finally { s.done(); }
});
