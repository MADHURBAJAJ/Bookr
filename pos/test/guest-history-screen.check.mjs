// Renders the Guest history page with made-up data, outside a browser. Run: node pos/test/guest-history-screen.check.mjs
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const pick = (re) => { const m = src.match(re); if (!m) throw new Error(`not found: ${re}`); return m[0]; };
const helpers = [
  pick(/const esc = [^\n]+\n/), pick(/function html\(strings, \.\.\.values\) \{[\s\S]*?\n\}\n/), pick(/const asHtml = [^\n]+\n/),
  pick(/function rs\(p\) \{[\s\S]*?\n\}\n/), pick(/const dateTime = [^\n]+\n/), pick(/const dayName = [^\n]+\n/), pick(/const plural = [^\n]+\n/),
  pick(/const MODE_NAME = [^\n]+\n/), pick(/const pageHead = [^\n]+\n/),
].join('');
const gh = pick(/const GH_KIND = [\s\S]*?actions\.ghPrint = \(\) => window\.print\(\);\n/);
let painted = '';
const fake = {
  guest: { name: 'Ms. Test Guest', phoneLast4: '1111', idLast4: '2222', from: 'Testville' },
  others: [{ stayId: 'o1', guestName: 'Other Person', n: 1 }],
  stays: [
    { id: 's2', room: 'IX C', beds: [], checkIn: '2026-12-05', arrivedAt: Date.parse('2026-12-05T06:00:00Z'), leftAt: null,
      bookings: [
        { id: 'k1', extRef: 'XOX0000104', source: 'djubo', channel: 'Direct', roomLabels: 'IX C', checkIn: '2026-12-05', checkOut: '2026-12-06', status: 'checked_in', amountPaise: 60000, enteredBy: 'Staff B', at: Date.parse('2026-12-05T06:04:00Z') },
        { id: 'k2', extRef: 'XOX0000118', source: 'djubo', channel: 'Direct', roomLabels: 'IX D', checkIn: '2026-12-06', checkOut: '2026-12-08', status: 'checked_in', amountPaise: 120000, enteredBy: 'Staff B', at: Date.parse('2026-12-06T04:30:00Z') },
        { id: 'k3', extRef: 'XOX0000121', source: 'djubo', channel: 'Direct', roomLabels: 'IX D', checkIn: '2026-12-08', checkOut: '2026-12-09', status: 'cancelled', amountPaise: 60000, enteredBy: 'Staff B', at: Date.parse('2026-12-07T13:10:00Z') }],
      lines: [
        { kind: 'room_rent', amountPaise: 60000, at: Date.parse('2026-12-05T06:05:00Z'), bookingRef: 'XOX0000104', room: 'IX C' },
        { kind: 'advance', amountPaise: -60000, at: Date.parse('2026-12-05T06:05:00Z'), mode: 'upi', byName: 'Staff A', receiptNo: 'RCPT/26-27/0216', settlementId: 'st1', room: 'IX C' },
        { kind: 'room_rent', amountPaise: 120000, at: Date.parse('2026-12-06T04:31:00Z'), bookingRef: 'XOX0000118', room: 'IX C' },
        { kind: 'receipt', amountPaise: -120000, at: Date.parse('2026-12-06T04:45:00Z'), mode: 'upi', byName: 'Staff A', receiptNo: 'RCPT/26-27/B009', settlementId: 'st2', offline: 1, room: 'IX C' }],
      moves: [{ at: Date.parse('2026-12-06T04:32:00Z'), action: 'stay.move', by: 'Staff A', before: { room: 'IX C' }, after: { room: 'IX D', reason: 'lower bed' } }],
      dropped: [], invoice: null },
    { id: 's1', room: 'I B', beds: [], checkIn: '2026-12-02', arrivedAt: Date.parse('2026-12-02T06:00:00Z'), leftAt: Date.parse('2026-12-03T06:00:00Z'),
      bookings: [{ id: 'k0', extRef: 'XOX0000090', source: 'djubo', channel: 'Direct', roomLabels: 'I A', checkIn: '2026-12-02', checkOut: '2026-12-03', status: 'checked_in', amountPaise: 50000, enteredBy: 'Staff B', at: Date.parse('2026-12-02T05:57:00Z') }],
      lines: [
        { kind: 'room_rent', amountPaise: 50000, at: Date.parse('2026-12-02T06:00:00Z'), bookingRef: 'XOX0000090', room: 'I B' },
        { kind: 'charge', amountPaise: 4200, at: Date.parse('2026-12-02T15:00:00Z'), billNo: 'C261202009', items: '1 × Masala Chai', room: 'I B' },
        { kind: 'receipt', amountPaise: -54200, at: Date.parse('2026-12-02T16:00:00Z'), mode: 'cash', byName: 'Staff C', receiptNo: 'RCPT/26-27/0123', settlementId: 'st0', room: 'I B' }],
      moves: [], dropped: [{ at: Date.parse('2026-12-02T15:40:00Z'), place: 'I B', items: '1 × Tea', voidBill: null }],
      invoice: { id: 'i1', invoiceNo: 'INV-0091', totalPaise: 50000, at: Date.parse('2026-12-03T06:00:00Z') } }],
};
const run = new Function('fake', 'out', `
  const ui = {}; const actions = {}; let rerender = null;
  const me = { business: { shiftDay: '2026-12-07' } };
  const B = () => '/businesses/x';
  const api = async () => fake;
  const shell = (_a, body) => body;
  const paint = (x) => { out.html = asHtml(x); };
  const downloadCsv = (name, rows) => { out.csv = rows; };
  ${helpers}
  ${gh}
  return guestScreen('s2').then(() => { out.actions = actions; out.ui = ui; out.rerender = rerender; });
`);
const out = {};
await run(fake, out);
const h = out.html;
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok  ', m); };
ok(!/\[object Object\]|undefined|NaN/.test(h), 'no broken values on the page');
ok(h.includes('Ms. Test Guest') && h.includes('Phone ••••1111'), 'guest name and phone');
ok(h.includes('Stay 2 · IX C → IX D from'), 'stay band shows the room move');
ok(h.includes('2 bookings, extended'), 'extension counted in the band');
ok(h.includes('<b>Extended</b>') && h.includes('joined this stay'), 'extension line');
ok(h.includes('Booking cancelled') && h.includes('line-through'), 'cancelled extension struck through');
ok(h.includes('taken offline on the billing PC'), 'offline receipt marked');
ok(h.includes('Other Person (1 stay)'), 'other name on the same phone offered');
ok(/Nights<\/span><strong[^>]*>4<\/strong>/.test(h), 'nights: 1 + 2 + 1, the cancelled extension not counted');
ok(/Paid<\/span><strong[^>]*>₹2,342<\/strong>/.test(h) && /Owes now<\/span><strong[^>]*>₹0<\/strong>/.test(h), 'paid ₹2,342 and owes ₹0');
ok(h.includes('Food order cancelled'), 'cancelled food order listed');
ok(h.includes('INV-0091'), 'invoice listed');
out.ui.ghF = 'pay'; out.rerender();
ok(!out.html.includes('Room rent') && out.html.includes('Payment'), 'Payments filter');
out.actions.ghCsv();
ok(out.csv.length > 5 && out.csv[1].length === 7, 'CSV rows');
process.exit(process.exitCode ?? 0);
