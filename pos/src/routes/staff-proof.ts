// Payment proof in the Staff app (owner, 30 Nov 2026). Bookr does the work: the lists, search, reading each screenshot,
// matching, keeping the photos. The phone talks only to the POS; the POS asks Bookr with its own key (never on the phone)
// and says who is asking (staff, staffPhone). Desk staff (Payment proof) see this shift's UPI bills and receipts; the
// booking team (Booking advances) see only their Djubo bookings. The POS keeps no photo.
import { Hono, type Context } from 'hono';
import { all, one } from '../../../src/db';
import { body, fail } from '../../../src/http';
import { proofOn, pullConfirmed } from '../booking-advances';
import { bookrLink } from '../sync';
import { currentServer, type Server } from './serve';
import type { AppEnv } from '../types';

export const staffProofRoutes = new Hono<AppEnv>();
const MAX_UPLOAD = 10 * 1024 * 1024;
// other_slip (1 Dec 2026, card slips): the rest of the bill is on another card slip.
const REASONS = ['tip', 'other_receipt', 'discount', 'part_cash', 'other_slip', 'wrong'];

type Job = 'desk' | 'booking';
type Who = Server & { phone: string | null; job: Job; jobs: Job[] };
/**
 * The person on this phone and the job asked for (?job=desk for Payment proof, ?job=booking for Booking advances). One
 * person may have both (owner, 30 Nov 2026): each job shows only its own lists. Without ?job, their first job.
 */
async function who(c: Context<AppEnv>, want?: Job): Promise<Who> {
  const s = await currentServer(c);
  const jobs: Job[] = [...(s.access.includes('payment_proof') ? ['desk' as const] : []), ...(s.access.includes('booking_advances') ? ['booking' as const] : [])];
  if (!jobs.length) fail(403, 'You are not set up for Payment proof. Ask the owner.');
  const asked = want ?? (c.req.query('job') === 'booking' ? 'booking' : c.req.query('job') === 'desk' ? 'desk' : undefined);
  if (asked && !jobs.includes(asked)) fail(403, asked === 'booking' ? 'You are not set up for Booking advances. Ask the owner.' : 'You are not set up for Payment proof. Ask the owner.');
  const job = asked ?? jobs[0];
  const phone = (await one<{ phone: string | null }>(c.env.DB, 'SELECT phone FROM servers WHERE id = ?', s.id))?.phone ?? null;
  return { ...s, phone, job, jobs };
}
/** Bookr's address for this business, with who is asking; null when Bookr is not linked or not ready. */
function bookr(c: Context<AppEnv>, w: Who, path: string, q: Record<string, string> = {}) {
  const link = bookrLink(c.env, w.businessId);
  if (!link || !proofOn(c.env)) return null;
  const qs = new URLSearchParams({ businessId: link.bookrId, staff: w.name, staffPhone: w.phone ?? '', ...q });
  return { url: `${link.base}/api/pos/staff-proof${path}?${qs}`, headers: { Authorization: `Bearer ${link.key}` } };
}
const notReady = { ready: false, message: 'Payment proof starts once Bookr is ready. Nothing to do here yet.' };
async function relay(res: Response) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) fail(res.status === 404 ? 404 : 502, (data as { error?: string })?.error ?? 'Bookr could not answer. Try again in a minute.');
  return data as Record<string, unknown>;
}

staffProofRoutes.get('/serve/proof', async (c) => {
  const w = await who(c);
  const b = bookr(c, w, '');
  if (!b) return c.json({ ...notReady, job: w.job, name: w.name });
  // Advances Bookr has confirmed get their receipts now too, not only on the 5-minute round.
  c.executionCtx.waitUntil(pullConfirmed(c.env, w.businessId).catch(() => 0));
  const d = await relay(await fetch(b.url, { headers: b.headers }));
  // Each sees only their own lists, whatever comes back: desk staff never see the booking team's uploads.
  const desk = (k: string) => ((d[k] as { advance?: boolean; items?: { kind?: string }[] }[] | undefined) ?? [])
    .filter((u) => !u.advance && !(u.items ?? []).some((i) => i.kind === 'advance'));
  const out = w.job === 'booking' ? { advances: d.advances ?? [] } : { waiting: desk('waiting'), reading: desk('reading'), needs: desk('needs'), done: desk('done') };
  // threads: Bookr keeps notes and threads (1 Dec 2026); until it says so, the phone hides them.
  return c.json({ ready: true, job: w.job, name: w.name, shiftDay: d.shiftDay ?? w.shiftDay, threads: d.threads === true, ...out });
});

staffProofRoutes.get('/serve/proof/search', async (c) => {
  const w = await who(c, 'desk');
  const q = (c.req.query('q') ?? '').trim().slice(0, 60);
  if (q.length < 2) return c.json({ groups: [] });
  const b = bookr(c, w, '/search', { q });
  if (!b) return c.json({ groups: [] });
  return c.json(await relay(await fetch(b.url, { headers: b.headers })));
});

/**
 * One screenshot for the ticked items: b:<billId>, r:<paymentId> for UPI, cb:<billId>, cr:<paymentId> for a card slip
 * (1 Dec 2026; Bookr sends each item's key), or a:<advanceId> (booking team). UPI and card never go on one photo.
 */
staffProofRoutes.post('/serve/proof/uploads', async (c) => {
  const items = (c.req.query('items') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!items.length || items.length > 40) fail(400, 'Tick what this payment covers.');
  // An advance is proved from Booking advances; bills and receipts from Payment proof.
  const w = await who(c, items.some((x) => x.startsWith('a:')) ? 'booking' : 'desk');
  // Several bookings on one screenshot (owner, 4 Dec 2026), as bills on Payment proof; Bookr decides what it takes.
  const ok = w.job === 'booking' ? items.every((x) => /^a:[\w-]{8,64}$/.test(x)) : items.every((x) => /^c?[br]:[\w-]{8,64}$/.test(x));
  if (!ok) fail(400, 'Only listed items can be ticked.');
  if (w.job === 'desk' && new Set(items.map((x) => x.startsWith('c'))).size > 1) fail(400, 'Tick UPI and card apart.');
  const how = c.req.query('how') === 'camera' ? 'camera' : 'upload';
  const type = (c.req.header('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'application/pdf'].includes(type)) fail(400, 'Send a photo (JPEG or PNG) or a PDF.');
  const bytes = await c.req.arrayBuffer();
  if (!bytes.byteLength) fail(400, 'The photo is empty.');
  if (bytes.byteLength > MAX_UPLOAD) fail(400, 'The photo is over 10 MB.');
  const b = bookr(c, w, '/uploads', { items: items.join(','), how });
  if (!b) fail(409, notReady.message);
  return c.json(await relay(await fetch(b!.url, { method: 'POST', headers: { ...b!.headers, 'Content-Type': type }, body: bytes })), 201);
});

/**
 * Another screenshot for the same payment (owner, 1 Dec 2026): a bill or receipt paid by two UPI payments (or two card
 * slips). Bookr reads each and adds them up against what was ticked; the same screenshot (UTR) never counts twice.
 */
staffProofRoutes.post('/serve/proof/uploads/:id/shots', async (c) => {
  // From Payment proof or Booking advances (owner, 4 Dec 2026).
  const w = await who(c, c.req.query('job') === 'booking' ? 'booking' : 'desk');
  const id = c.req.param('id');
  if (!/^[\w-]{8,64}$/.test(id)) fail(404, 'Not found.');
  const how = c.req.query('how') === 'camera' ? 'camera' : 'upload';
  const type = (c.req.header('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'application/pdf'].includes(type)) fail(400, 'Send a photo (JPEG or PNG) or a PDF.');
  const bytes = await c.req.arrayBuffer();
  if (!bytes.byteLength) fail(400, 'The photo is empty.');
  if (bytes.byteLength > MAX_UPLOAD) fail(400, 'The photo is over 10 MB.');
  const b = bookr(c, w, `/uploads/${id}/shots`, { how });
  if (!b) fail(409, notReady.message);
  const res = await fetch(b!.url, { method: 'POST', headers: { ...b!.headers, 'Content-Type': type }, body: bytes });
  if (res.status === 404 || res.status === 405) fail(409, 'Bookr does not take a second screenshot yet. Upload this one on its own receipt for now.');
  return c.json(await relay(res), 201);
});

staffProofRoutes.get('/serve/proof/uploads/:id/file', async (c) => {
  const w = await who(c);
  const id = c.req.param('id');
  if (!/^[\w-]{8,64}$/.test(id)) fail(404, 'Not found.');
  // Which screenshot of several (?n=2); the first without it.
  const n: Record<string, string> = /^[1-9]$/.test(c.req.query('n') ?? '') ? { n: c.req.query('n')! } : {};
  const b = bookr(c, w, `/uploads/${id}/file`, n);
  if (!b) fail(404, 'Not found.');
  const res = await fetch(b!.url, { headers: b!.headers });
  if (!res.ok) fail(404, 'Not found.');
  return new Response(res.body, { headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/octet-stream', 'Cache-Control': 'private, no-store' } });
});

// A bill or receipt from Payment proof, to look at (owner, 3 Dec 2026): read only, only for staff ticked for Payment proof,
// only this business's, and no phone numbers. Loaded only when tapped.
staffProofRoutes.get('/serve/proof/bill', async (c) => {
  const w = await who(c, 'desk');
  const no = (c.req.query('no') ?? '').trim();
  if (!/^[\w/.-]{3,40}$/.test(no)) fail(400, 'Which bill?');
  const db = c.env.DB;
  const b = await one<{ id: string; billNo: string; place: string | null; guest: string | null; at: number; totalPaise: number; discountPaise: number; status: string }>(db,
    `SELECT b.id, b.bill_no AS billNo, o.place, coalesce(b.guest_name, o.guest_name) AS guest, b.printed_at AS at, b.total_paise AS totalPaise, b.discount_paise AS discountPaise, b.status
     FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.business_id = ? AND b.bill_no = ?`, w.businessId, no);
  if (b) {
    const [items, pays] = await Promise.all([
      all<{ name: string; qty: number; amountPaise: number }>(db, 'SELECT name, qty, amount_paise AS amountPaise FROM bill_lines WHERE bill_id = ? ORDER BY rowid', b.id),
      all<{ mode: string; amountPaise: number; account: string | null; at: number }>(db, `SELECT p.mode, a.amount_paise AS amountPaise, coalesce(pa.name, d.name) AS account, p.at
        FROM allocations a JOIN payments p ON p.id = a.payment_id LEFT JOIN pay_accounts pa ON pa.id = p.pay_account_id LEFT JOIN debtor_accounts d ON d.id = p.debtor_account_id
        WHERE a.bill_id = ? ORDER BY p.at`, b.id),
    ]);
    return c.json({ kind: 'bill', ...b, items, payments: pays });
  }
  const r = await one<{ id: string; receiptNo: string; at: number; kind: string; account: string | null }>(db,
    `SELECT s.id, s.receipt_no AS receiptNo, s.at, s.kind, (SELECT d.name FROM debtor_entries e JOIN debtor_accounts d ON d.id = e.account_id JOIN payments p ON p.id = e.payment_id
       WHERE p.settlement_id = s.id LIMIT 1) AS account FROM settlements s WHERE s.business_id = ? AND s.receipt_no = ?`, w.businessId, no);
  if (!r) fail(404, `${no} not found.`);
  const pays = await all<{ mode: string; amountPaise: number; account: string | null; at: number }>(db, `SELECT p.mode, p.amount_paise AS amountPaise, pa.name AS account, p.at
    FROM payments p LEFT JOIN pay_accounts pa ON pa.id = p.pay_account_id WHERE p.settlement_id = ? ORDER BY p.at`, r.id);
  return c.json({ kind: 'receipt', receiptNo: r.receiptNo, at: r.at, account: r.account, totalPaise: pays.reduce((t, p) => t + p.amountPaise, 0), payments: pays,
    cancelled: !!(await one(db, 'SELECT 1 FROM receipt_cancels WHERE settlement_id = ?', r.id)) });
});

staffProofRoutes.post('/serve/proof/uploads/:id/reason', async (c) => {
  const w = await who(c);
  const id = c.req.param('id');
  if (!/^[\w-]{8,64}$/.test(id)) fail(404, 'Not found.');
  const data = await body(c);
  const reason = typeof data.reason === 'string' && REASONS.includes(data.reason) ? data.reason : fail(400, 'Choose why.');
  const remark = noteOf(data.remark);
  // Bookr refuses any other reason on an advance's screenshot; someone with only Booking advances can only say "wrong".
  if (!w.jobs.includes('desk') && reason !== 'wrong') fail(400, 'For an advance, only "Wrong screenshot".');
  const b = bookr(c, w, `/uploads/${id}/reason`);
  if (!b) fail(409, notReady.message);
  return c.json(await relay(await fetch(b!.url, { method: 'POST', headers: { ...b!.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ reason, ...(remark ? { remark } : {}) }) })));
});

// ---------- notes and threads (owner, 1 Dec 2026). Bookr keeps them; the phone only passes them on.
// A note on an upload (just after it is sent), a remark with a reason, and a thread on each upload or advance: text, a
// photo, or both, between everyone with the job on the phone and the owner or accountant in Bookr.
const MAX_NOTE = 200;
const noteOf = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, MAX_NOTE) : '');
const okId = (id: string) => (/^[\w-]{8,64}$/.test(id) ? id : fail(404, 'Not found.'));
const THREAD_OF = { uploads: 'desk', advances: 'booking' } as const;
type On = keyof typeof THREAD_OF;
/** The person may use this thread: an upload's for anyone with either job (Bookr checks it is theirs to see), an advance's for the booking team. */
async function threadWho(c: Context<AppEnv>, on: On) { return who(c, on === 'advances' ? 'booking' : undefined); }

staffProofRoutes.post('/serve/proof/uploads/:id/note', async (c) => {
  const w = await who(c);
  const id = okId(c.req.param('id'));
  const note = noteOf((await body(c)).note);
  const b = bookr(c, w, `/uploads/${id}/note`);
  if (!b) fail(409, notReady.message);
  return c.json(await relay(await fetch(b!.url, { method: 'POST', headers: { ...b!.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ note }) })));
});

for (const on of Object.keys(THREAD_OF) as On[]) {
  staffProofRoutes.get(`/serve/proof/${on}/:id/thread`, async (c) => {
    const w = await threadWho(c, on);
    const b = bookr(c, w, `/${on}/${okId(c.req.param('id'))}/thread`);
    if (!b) fail(409, notReady.message);
    return c.json(await relay(await fetch(b!.url, { headers: b!.headers })));
  });
  // A message: JSON { text }, or a photo as the body (JPEG or PNG) with ?text= for words with it.
  staffProofRoutes.post(`/serve/proof/${on}/:id/thread`, async (c) => {
    const w = await threadWho(c, on);
    const id = okId(c.req.param('id'));
    const type = (c.req.header('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    if (type === 'application/json') {
      const text = noteOf((await body(c)).text);
      if (!text) fail(400, 'Write something first.');
      const b = bookr(c, w, `/${on}/${id}/thread`);
      if (!b) fail(409, notReady.message);
      return c.json(await relay(await fetch(b!.url, { method: 'POST', headers: { ...b!.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })), 201);
    }
    if (!['image/jpeg', 'image/png'].includes(type)) fail(400, 'Send a photo (JPEG or PNG) or a message.');
    const bytes = await c.req.arrayBuffer();
    if (!bytes.byteLength) fail(400, 'The photo is empty.');
    if (bytes.byteLength > MAX_UPLOAD) fail(400, 'The photo is over 10 MB.');
    const text = noteOf(c.req.query('text'));
    const b = bookr(c, w, `/${on}/${id}/thread`, text ? { text } : {});
    if (!b) fail(409, notReady.message);
    return c.json(await relay(await fetch(b!.url, { method: 'POST', headers: { ...b!.headers, 'Content-Type': type }, body: bytes })), 201);
  });
  staffProofRoutes.get(`/serve/proof/${on}/:id/thread/:mid/photo`, async (c) => {
    const w = await threadWho(c, on);
    const b = bookr(c, w, `/${on}/${okId(c.req.param('id'))}/thread/${okId(c.req.param('mid'))}/photo`);
    if (!b) fail(404, 'Not found.');
    const res = await fetch(b!.url, { headers: b!.headers });
    if (!res.ok) fail(404, 'Not found.');
    return new Response(res.body, { headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/octet-stream', 'Cache-Control': 'private, no-store' } });
  });
}
