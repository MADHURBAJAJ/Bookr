// Slow-taps log (owner, 30 Nov 2026): every tap or screen that loads or saves something is timed on this device: the
// whole wait, the server's own time (its Server-Timing header), the travel time, and drawing the screen. A tap over 1
// second is kept with who, what and when; the rest only add to the day's counts. Kept on this device only (browser
// storage, 7 days); nothing is sent anywhere and nothing waits on it.
const KEY = 'bookrSpeed.v1';
const SLOW_MS = 1000;
const KEEP_DAYS = 7;
let cur = null;

const day = (t = Date.now()) => new Date(t + 330 * 60_000).toISOString().slice(0, 10);   // the shift's calendar, IST
function read() {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? { on: true, days: {} }; } catch { return { on: true, days: {} }; }
}
function write(s) {
  try {
    const cut = day(Date.now() - KEEP_DAYS * 86_400_000);
    for (const d of Object.keys(s.days)) if (d < cut) delete s.days[d];
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch { /* storage full or blocked: the log is only a help */ }
}

export const isOn = () => read().on !== false;
export function setOn(on) { const s = read(); s.on = !!on; write(s); }
export function clear() { const s = read(); s.days = {}; write(s); }

/** A tap or screen starts; one already running (a tap that opens a screen) keeps its name. */
export function start(label, who) {
  if (cur && performance.now() - cur.t0 < 30_000) return;
  cur = isOn() ? { label, who, t0: performance.now(), at: Date.now(), calls: 0, server: 0, first: null, last: null, top: null } : null;
}
/** A call's name without the business, ids or query: "/frontdesk/today", "/orders/:id". */
const callName = (path) => String(path ?? '').split('?')[0].replace(/^\/businesses\/[^/]+/, '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id') || '/';
/** A call to the server made while the tap runs. The slowest one is kept with the tap (owner, 2 Dec 2026). */
export function call(t0, t1, serverMs, path) {
  if (!cur) return;
  const ms = t1 - t0;
  if (!cur.top || ms > cur.top.ms) cur.top = { name: callName(path), ms: Math.round(ms), server: Number.isFinite(serverMs) ? Math.round(serverMs) : null };
  cur.calls += 1;
  cur.server += Number.isFinite(serverMs) ? serverMs : 0;
  cur.first = cur.first === null ? t0 : Math.min(cur.first, t0);
  cur.last = cur.last === null ? t1 : Math.max(cur.last, t1);
}
/** The screen is drawn: the tap is over. Taps that loaded or saved nothing are not counted. */
export function end() {
  const c = cur; cur = null;
  if (!c || !c.calls) return;
  const total = performance.now() - c.t0;
  const span = Math.max(0, c.last - c.first);
  const server = Math.min(c.server, span);
  const row = { at: c.at, who: c.who ?? null, label: c.label, total: Math.round(total), server: Math.round(server), net: Math.round(span - server),
    draw: Math.round(Math.max(0, total - span)), calls: c.calls, top: c.top };
  const s = read();
  const d = (s.days[day(c.at)] ??= { screens: {}, slow: [] });
  const k = (d.screens[c.label] ??= { n: 0, slow: 0, ms: [], parts: [0, 0, 0] });
  k.n += 1; k.ms.push(row.total); if (k.ms.length > 300) k.ms.shift();
  if (row.total > SLOW_MS) {
    k.slow += 1; k.parts[0] += row.server; k.parts[1] += row.net; k.parts[2] += row.draw;
    d.slow.unshift(row); if (d.slow.length > 200) d.slow.pop();
  }
  write(s);
}

/** Which calls held up the slow taps of a day: how often each was the slowest, its average time and server time. */
function heldBy(slow) {
  const m = new Map();
  for (const r of slow) if (r.top) { const k = m.get(r.top.name) ?? { name: r.top.name, n: 0, ms: 0, sv: 0, svN: 0 }; k.n += 1; k.ms += r.top.ms; if (r.top.server !== null) { k.sv += r.top.server; k.svN += 1; } m.set(k.name, k); }
  return [...m.values()].map((k) => ({ name: k.name, n: k.n, ms: k.ms / k.n, server: k.svN ? k.sv / k.svN : null })).sort((a, b) => b.n - a.n || b.ms - a.ms);
}
const median = (xs) => { if (!xs.length) return 0; const a = [...xs].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
/** One day's numbers, for the Speed section. */
export function summary(d = day()) {
  const s = read();
  const dd = s.days[d] ?? { screens: {}, slow: [] };
  const screens = Object.entries(dd.screens).map(([label, k]) => ({ label, n: k.n, slow: k.slow, usual: median(k.ms), parts: k.parts }))
    .sort((a, b) => b.slow - a.slow || b.usual - a.usual);
  const all = Object.values(dd.screens).flatMap((k) => k.ms);
  return { on: s.on !== false, day: d, days: Object.keys(s.days).sort().reverse(), taps: screens.reduce((t, x) => t + x.n, 0), usual: median(all),
    slowN: screens.reduce((t, x) => t + x.slow, 0), slowest: dd.slow.reduce((m, r) => (!m || r.total > m.total ? r : m), null), screens, slow: dd.slow, held: heldBy(dd.slow) };
}
const sec = (ms) => `${(ms / 1000).toFixed(1)} s`;
const topText = (t) => (t ? `; slowest call ${t.name} ${sec(t.ms)}${t.server === null ? '' : ` (server ${sec(t.server)})`}` : '');
const hm = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
/** A short text to paste to Claude. */
export function copyText(d = day()) {
  const x = summary(d);
  return [`Bookr POS speed on this device, ${x.day}: ${x.taps} taps, usual ${sec(x.usual)}, ${x.slowN} over 1 s.`,
    'Screens (taps · usual · slow · slow time server/internet/drawing):',
    ...x.screens.map((k) => `- ${k.label}: ${k.n} · ${sec(k.usual)} · ${k.slow}${k.slow ? ` · ${sec(k.parts[0] / k.slow)}/${sec(k.parts[1] / k.slow)}/${sec(k.parts[2] / k.slow)}` : ''}`),
    'Slowest taps:', ...x.slow.slice().sort((a, b) => b.total - a.total).slice(0, 15)
      .map((r) => `- ${hm(r.at)} ${r.label}: ${sec(r.total)} (server ${sec(r.server)}, internet ${sec(r.net)}, drawing ${sec(r.draw)}, ${r.calls} calls)${topText(r.top)}`),
    ...(x.held.length ? ['Calls that held up slow taps (times slowest · average · its server time):', ...x.held.map((h) => `- ${h.name}: ${h.n} · ${sec(h.ms)} · ${h.server === null ? '?' : sec(h.server)}`)] : [])].join('\n');
}
export function csv(d = day()) {
  const x = summary(d);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return ['time,who,tap,total_ms,server_ms,internet_ms,drawing_ms,calls,slowest_call,slowest_call_ms,slowest_call_server_ms',
    ...x.slow.map((r) => [new Date(r.at).toISOString(), q(r.who), q(r.label), r.total, r.server, r.net, r.draw, r.calls, q(r.top?.name), r.top?.ms ?? '', r.top?.server ?? ''].join(','))].join('\n');
}
