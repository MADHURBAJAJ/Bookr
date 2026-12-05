import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from './types';
import { authRoutes } from './routes/auth';
import { settingsRoutes } from './routes/settings';
import { orderRoutes } from './routes/orders';
import { settleRoutes } from './routes/settle';
import { shiftRoutes } from './routes/shifts';
import { drawerRoutes } from './routes/drawers';
import { cashBookRoutes } from './routes/cashbook';
import { reportRoutes } from './routes/reports';
import { ownerReportRoutes } from './routes/owner-report';
import { creditRoutes } from './routes/credit';
import { stockRoutes } from './routes/stock';
import { stockCountRoutes } from './routes/stock-counts';
import { attentionRoutes } from './routes/attention';
import { receiptCancelRoutes } from './routes/receipt-cancels';
import { menuUploadRoutes } from './routes/menu-upload';
import { stationRoutes } from './routes/station';
import { adminRoutes } from './routes/admin';
import { eventRoutes } from './routes/events';
import { inventoryRoutes } from './routes/inventory';
import { bookingRoutes } from './routes/bookings';
import { frontDeskRoutes } from './routes/frontdesk';
import { roomDeskRoutes } from './routes/roomdesk';
import { proofRoutes } from './routes/proof';
import { historyRoutes } from './routes/history';
import { guestHistoryRoutes } from './routes/guest-history';
import { stayPeopleRoutes } from './routes/stay-people';
import { offlineRoutes } from './routes/offline';
import { printFailureRoutes } from './routes/print-failures';
import { whatsappRoutes } from './routes/whatsapp';
import { serveRoutes } from './routes/serve';
import { countAppRoutes } from './routes/count-app';
import { barPurchaseRoutes } from './routes/bar-purchase';
import { staffProofRoutes } from './routes/staff-proof';
import { staffReportRoutes } from './routes/staff-reports';

export const app = new Hono<AppEnv>().basePath('/api');

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  // Changes must be same-origin JSON: a cross-site form cannot send application/json without a preflight.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('Origin');
    if (origin && origin !== new URL(c.req.url).origin) throw new HTTPException(403, { message: 'Cross-site request refused.' });
    // JSON, or a raw photo body for a supplier bill. Neither can be sent cross-site without a preflight.
    const type = (c.req.header('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    // A supplier bill: from the PC's Stock › Receive, or the Staff app's bar Purchase (3 Dec 2026).
    const photo = c.req.method === 'POST' && (/^\/api\/businesses\/[^/]+\/stock\/bills$/.test(c.req.path) || c.req.path === '/api/serve/purchase/bills');
    const menuPage = c.req.method === 'POST' && /^\/api\/businesses\/[^/]+\/menu\/upload\/read$/.test(c.req.path);
    // A served photo from a server's phone (28 Nov 2026).
    const servedPhoto = c.req.method === 'POST' && /^\/api\/serve\/photo\/[^/]+$/.test(c.req.path);
    // A payment screenshot from the Staff app (30 Nov 2026), passed on to Bookr.
    // More screenshots for the same payment (owner, 1 Dec 2026: one bill paid by two UPI payments).
    const proofPhoto = c.req.method === 'POST' && /^\/api\/serve\/proof\/uploads(\/[^/]+\/shots)?$/.test(c.req.path);
    // A photo in a payment proof's thread (1 Dec 2026), passed on to Bookr.
    const threadPhoto = c.req.method === 'POST' && /^\/api\/serve\/proof\/(uploads|advances)\/[^/]+\/thread$/.test(c.req.path);
    if (type !== 'application/json' && !(photo && ['image/jpeg', 'image/png'].includes(type))
      && !(menuPage && ['image/jpeg', 'image/png', 'application/pdf'].includes(type)) && !(servedPhoto && type === 'image/jpeg')
      && !(proofPhoto && ['image/jpeg', 'image/png', 'application/pdf'].includes(type))
      && !(threadPhoto && ['image/jpeg', 'image/png'].includes(type))) throw new HTTPException(415, { message: 'Send JSON.' });
  }
  const t0 = performance.now();
  await next();
  // The server's own time on this request, for the counter's slow-taps log (30 Nov 2026).
  try { c.res.headers.set('Server-Timing', `app;dur=${Math.round(performance.now() - t0)}`); } catch { /* a passed-through response keeps its own headers */ }
});

/** The short name under the B on the Staff app's icon: the business name's first word, in capitals (XOXO Hostel → XOXO). */
export const staffLabel = (name: string) => (name.trim().split(/\s+/)[0] ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6) || 'STAFF';
/** Icons drawn for a label (B over the short name); any other business keeps the plain Bookr icon until one is drawn. */
const STAFF_ICONS: Record<string, string> = { XOXO: '/staff-xoxo' };
export const staffIcon = (label: string) => STAFF_ICONS[label] ?? '/icon';

// The Staff app (28 Nov 2026): one phone app for every job (Serve, Bar count, later Housekeeping), named after the business
// ("XOXO Staff") with B over its short name as the icon. The older Serve and Bar Count addresses give the same name and
// icon but keep their own id, so a phone that added one of them updates its icon in place and keeps opening it.
// Open to anyone: it holds only the id and the business's short name.
for (const kind of ['staff', 'serve', 'count']) app.get(`/${kind}-manifest/:bid`, async (c) => {
  const bid = c.req.param('bid');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bid)) return c.json({ error: 'Not found.' }, 404);
  const b = await c.env.DB.prepare("SELECT name FROM businesses WHERE id = ? AND status = 'active'").bind(bid.toLowerCase()).first<{ name: string }>();
  if (!b) return c.json({ error: 'Not found.' }, 404);
  const label = staffLabel(b.name); const icon = staffIcon(label); const path = `/${kind}/${bid.toLowerCase()}`;
  return new Response(JSON.stringify({
    name: `${label} Staff`, short_name: `${label} Staff`, description: 'Serve food and count stock.', id: path, start_url: path, scope: path,
    display: 'standalone', background_color: '#f2efea', theme_color: '#0f4f4f',
    icons: [{ src: `${icon}-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: `${icon}-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
  }), { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' } });
});

// The Bookr POS Windows app's installer and its update files (22 Nov 2026), kept under desktop/ in the R2 bucket and open
// to anyone: they hold no password or key. Also the WhatsApp listener's code as a .zip (27 Nov 2026), without .env or its
// WhatsApp login. Only plain file names; nothing else in the bucket is reachable from here.
app.get('/desktop/:file', async (c) => {
  const file = c.req.param('file');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(file) || !/\.(exe|yml|blockmap|zip)$/.test(file) || !c.env.BILLS) return c.json({ error: 'Not found.' }, 404);
  const obj = await c.env.BILLS.get(`desktop/${file}`);
  if (!obj) return c.json({ error: 'Not found.' }, 404);
  const type = file.endsWith('.yml') ? 'text/yaml; charset=utf-8' : file.endsWith('.zip') ? 'application/zip' : 'application/octet-stream';
  return new Response(obj.body, { headers: { 'Content-Type': type, 'Content-Length': String(obj.size), 'Cache-Control': file.endsWith('.yml') ? 'no-store' : 'public, max-age=86400',
    ...(/\.(exe|zip)$/.test(file) ? { 'Content-Disposition': `attachment; filename="${file}"` } : {}) } });
});

app.route('/', authRoutes);
app.route('/', settingsRoutes);
app.route('/', orderRoutes);
app.route('/', settleRoutes);
app.route('/', shiftRoutes);
app.route('/', drawerRoutes);
app.route('/', cashBookRoutes);
app.route('/', reportRoutes);
app.route('/', ownerReportRoutes);
app.route('/', creditRoutes);
app.route('/', stockRoutes);
app.route('/', stockCountRoutes);
app.route('/', receiptCancelRoutes);
app.route('/', attentionRoutes);
app.route('/', menuUploadRoutes);
app.route('/', stationRoutes);
app.route('/', printFailureRoutes);
app.route('/', eventRoutes);
app.route('/', inventoryRoutes);
app.route('/', bookingRoutes);
app.route('/', frontDeskRoutes);
app.route('/', roomDeskRoutes);
app.route('/', proofRoutes);
app.route('/', historyRoutes);
app.route('/', guestHistoryRoutes);
app.route('/', stayPeopleRoutes);
app.route('/', whatsappRoutes);
app.route('/', offlineRoutes);
app.route('/', serveRoutes);
app.route('/', countAppRoutes);
app.route('/', barPurchaseRoutes);
app.route('/', staffProofRoutes);
app.route('/', staffReportRoutes);
app.route('/', adminRoutes);

app.notFound((c) => c.json({ error: 'Not found.' }, 404));

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    // A refusal may carry a code and other short facts for the screen (e.g. the name a phone is saved under).
    const extra = Object.fromEntries(Object.entries((err.cause ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'string'));
    return c.json({ error: err.message, ...extra }, err.status);
  }
  console.error(err);
  return c.json({ error: 'Something went wrong.' }, 500);
});
