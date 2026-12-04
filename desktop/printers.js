// The Printers window: one row each for bills, every station seen (Kitchen, Bar, …) and "any other station".
let data = null;

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, attrs); for (const k of kids) e.append(k); return e; };

// "Don't print" for a station (4 Dec 2026, print audit): a station whose KOTs are not printed on this PC (the bar), so its
// KOTs no longer fill the counter's "Not printed" bar. Only on KOT rows.
const NO_PRINT = '__none__';
function printerSelect(value, noPrint) {
  const s = el('select');
  s.append(el('option', { value: '', textContent: '— Not chosen —' }));
  if (noPrint) s.append(el('option', { value: NO_PRINT, textContent: "Don't print (no KOT slip)", selected: value === NO_PRINT }));
  for (const p of data.printers) s.append(el('option', { value: p.name, textContent: p.name + (p.isDefault ? ' (Windows default)' : ''), selected: p.name === value }));
  if (value && value !== NO_PRINT && !data.printers.some((p) => p.name === value)) s.append(el('option', { value, textContent: `${value} (not found on this PC)`, selected: true }));
  return s;
}

function row(title, note, value, onChange, testLabel, noPrint = false) {
  const sel = printerSelect(value, noPrint);
  // Each choice is saved the moment it is picked (4 Dec 2026, print audit): a Test print used the new choice while the real
  // slips kept the old one until Save was pressed, and Save was easy to miss.
  sel.addEventListener('change', () => { onChange(sel.value); autoSave(msg); });
  const msg = el('div', { className: 'msg' });
  const test = el('button', { type: 'button', textContent: 'Test print' });
  test.addEventListener('click', async () => {
    msg.className = 'msg'; msg.textContent = 'Printing…';
    const r = await window.bookrSettings.test(sel.value, testLabel);
    msg.className = `msg ${r.ok && !r.warn ? 'ok' : 'bad'}`; msg.textContent = r.ok ? r.warn || 'Sent. Check the slip.' : r.error || 'Could not print.';
  });
  const left = el('div', {}, el('b', { textContent: title }), el('small', { textContent: note }));
  const mid = el('div', {}, sel, msg);
  return el('div', { className: 'row' }, left, mid, test);
}

function paint() {
  const s = data.settings;
  $('bill').replaceChildren(row('Bills', 'Bills, credit notes, statements', s.bill, (v) => { s.bill = v; }, 'Bills'));
  // A4 pages (28 Nov 2026): the stock count sheet, printed upright on A4 with no print box.
  $('report').replaceChildren(row('Reports (A4)', 'Stock count sheet, on A4 paper', s.report ?? '', (v) => { s.report = v; }, 'Reports (A4)'));
  // One row per station whatever its capitals ("Bar" and "bar" are the same station, 28 Nov 2026). A printer saved under
  // another spelling shows on that row, and saving keeps one spelling only.
  const names = [];
  for (const n of [...s.seenStations, ...Object.keys(s.stations)]) if (!names.some((x) => x.toLowerCase() === n.toLowerCase())) names.push(n);
  for (const n of names) {
    const other = Object.keys(s.stations).find((k) => k !== n && k.toLowerCase() === n.toLowerCase() && s.stations[k]);
    if (other && !s.stations[n]) s.stations[n] = s.stations[other];
    for (const k of Object.keys(s.stations)) if (k !== n && k.toLowerCase() === n.toLowerCase()) delete s.stations[k];
  }
  $('stations').replaceChildren(
    ...names.map((n) => row(n, `KOTs for ${n}`, s.stations[n] ?? '', (v) => { s.stations[n] = v; }, `${n} KOTs`, true)),
    row('Any other station', 'A station not listed above', s.otherKot, (v) => { s.otherKot = v; }, 'Other KOTs', true));
  for (const r of document.querySelectorAll('input[name=paper]')) r.checked = Number(r.value) === s.paperMm;
  $('startWin').checked = s.startWithWindows;
  $('ver').textContent = `Bookr POS ${data.version}`;
}

$('addStation').addEventListener('click', () => {
  const n = $('newStation').value.trim();
  if (!n) return;
  if (!data.settings.seenStations.some((x) => x.toLowerCase() === n.toLowerCase())) data.settings.seenStations.push(n);
  $('newStation').value = ''; paint();
});
/** Saves the choices now, quietly, and says so under the row that changed. */
async function autoSave(msg) {
  const s = data.settings;
  s.paperMm = Number(document.querySelector('input[name=paper]:checked')?.value ?? s.paperMm ?? 80);
  s.startWithWindows = $('startWin').checked;
  const r = await window.bookrSettings.save(s).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
  if (msg) { msg.className = `msg ${r?.ok ? 'ok' : 'bad'}`; msg.textContent = r?.ok ? 'Saved.' : r?.error ?? 'Could not save.'; }
  if (r?.ok) { s.stations = r.settings.stations; s.seenStations = r.settings.seenStations; }
}
for (const r of document.querySelectorAll('input[name=paper]')) r.addEventListener('change', () => autoSave(null));
$('startWin').addEventListener('change', () => autoSave(null));
$('save').addEventListener('click', async () => {
  const s = data.settings;
  s.paperMm = Number(document.querySelector('input[name=paper]:checked')?.value ?? 80);
  s.startWithWindows = $('startWin').checked;
  const r = await window.bookrSettings.save(s).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
  if (!r?.ok) { $('msg').className = 'msg bad'; $('msg').textContent = r?.error ?? 'Could not save.'; return; }
  data.settings = r.settings;
  $('msg').className = 'msg ok'; $('msg').textContent = 'Saved. Bills and KOTs print on these printers. Closing…';
  paint();
  setTimeout(() => window.bookrSettings.close(), 1500);
});

window.bookrSettings.load().then((d) => { data = d; paint(); });
