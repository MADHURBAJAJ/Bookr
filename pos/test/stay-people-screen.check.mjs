// Renders the room bill's people box and the extra bed forms with made-up data, outside a browser.
// Run: node pos/test/stay-people-screen.check.mjs
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const pick = (re) => { const m = src.match(re); if (!m) throw new Error(`not found: ${re}`); return m[0]; };
const helpers = [
  pick(/const esc = [^\n]+\n/), pick(/function html\(strings, \.\.\.values\) \{[\s\S]*?\n\}\n/), pick(/const asHtml = [^\n]+\n/),
  pick(/function rs\(p\) \{[\s\S]*?\n\}\n/), pick(/const rupees = [^\n]+\n/), pick(/function toPaise\(t\) \{[\s\S]*?\n\}\n/), pick(/const dateTime = [^\n]+\n/),
  pick(/const dayName = [^\n]+\n/), pick(/const addDays = [^\n]+\n/), pick(/const plural = [^\n]+\n/), pick(/const ID_TYPES = [^\n]+\n/),
].join('');
const xb = pick(/\/\/ ---------- more people in a room and the extra bed[\s\S]*?\nfunction roomBillPanel\(r\) \{/).replace(/function roomBillPanel\(r\) \{$/, '');
const run = new Function('bill', `
  const ui = {}; const actions = {};
  const me = { business: { shiftDay: '2026-12-05' } };
  ${helpers}
  ${xb}
  return { ui, peopleBox, personForm, xbedForm };
`);
const bill = {
  stay: { id: 's1', room: 'XIV', guestName: 'Mr. Test Guest', phone: '9800001111', checkIn: '2026-12-05', checkOutPlan: '2026-12-10', checkedOutAt: null },
  people: [{ id: 'p1', name: 'Mr. Extra Person', phoneLast4: null, idDocs: [{ type: 'Driving licence', last4: '4410' }], fromDay: '2026-12-05', extraBed: true, addedAt: Date.now(), leftAt: null }],
  extraBeds: [{ id: 'n1', personId: 'p1', night: '2026-12-05', pricePaise: 50000, posted: true }, { id: 'n2', personId: 'p1', night: '2026-12-06', pricePaise: 50000, posted: false },
    { id: 'n3', personId: 'p1', night: '2026-12-07', pricePaise: 70000, posted: false }],
};
const t = run(bill);
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok  ', m); };
const box = t.ui && (globalThis.__h = null, null);
const h = (x) => x.__html ?? String(x);
const pb = h(t.peopleBox(bill));
ok(!/\[object Object\]|undefined|NaN/.test(pb), 'people box: no broken values');
ok(pb.includes('People in this room · 2') && pb.includes('Mr. Extra Person') && pb.includes('Driving licence ••4410'), 'people listed with ID');
ok(pb.includes('extra bed') && pb.includes('to come'), 'extra bed nights shown, future ones marked');
ok(pb.includes('Stay now till 10 Dec') && pb.includes('keep it for the new nights'), 'extension asks to keep the extra bed (stay till 10 Dec, bed till 7 Dec)');
ok(pb.includes('Keep extra bed · ₹1,400'), 'the 2 new nights filled with the last price (₹700 × 2)');
t.ui.xbBed = true; t.ui.xbPrice = '500'; t.ui['xbP_2026-12-08'] = '800'; t.ui['xbOn_2026-12-09'] = false;
const pf = h(t.personForm(bill));
ok(!/\[object Object\]|undefined|NaN/.test(pf), 'add person form: no broken values');
ok(pf.includes('Add person · ₹2,300 for 4 nights'), 'per-night prices: 5 to 9 Dec at 500, 8 Dec at 800, 9 Dec unticked');
const xf = h(t.xbedForm(bill));
ok(xf.includes('Mr. Extra Person') && xf.includes('No one added'), 'extra bed form offers the people in the room');
process.exit(process.exitCode ?? 0);
