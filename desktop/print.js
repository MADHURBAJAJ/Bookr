// Silent printing for the Bookr POS Windows app: one slip (a bill or a KOT) rendered in a hidden window at the roll's
// width, then sent straight to a named Windows printer, the page as long as the slip so no paper is wasted.
const { BrowserWindow } = require('electron');

/**
 * A slip that has not printed in 20 seconds fails (4 Dec 2026): a printer that never answered left its hidden window open
 * for ever, so the POS waited and the windows piled up. The window is closed and the POS shows Print again.
 */
const LIMIT_MS = 20_000;
function withinLimit(work) {
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The printer did not answer in 20 seconds. It may still print: check before Print again.')), LIMIT_MS); })])
    .finally(() => clearTimeout(timer));
}

/**
 * The slip's look on the roll: the same as the POS's own receipt. Thermal printers print from the left edge across 72 mm
 * (80 mm roll) or 48 mm (58 mm roll), so the slip starts at the left and stays 2 mm inside that (23 Nov 2026: with a
 * 4 mm left gap, the last characters fell off the right edge).
 */
function slipDocument(body, paperMm, title = 'Bookr POS slip') {
  const printMm = paperMm === 58 ? 46 : 70;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${escapeHtml(title)}</title>
<style>
  @page { margin: 0; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  .receipt { width: ${printMm}mm; padding: 0 0 3mm 0.5mm; font-family: Consolas, "Courier New", monospace; font-size: 12px;
    display: flex; flex-direction: column; gap: 3px; box-sizing: content-box; }
  .receipt .c { text-align: center; }
  .receipt .hd { font-weight: 700; font-size: 15px; text-align: center; }
  .receipt .rl { display: flex; justify-content: space-between; gap: 8px; }
  .receipt hr { border: 0; border-top: 1px dashed #000; margin: 3px 0; width: 100%; }
</style></head><body>${body}</body></html>`;
}

/** Prints `body` (the POS's slip HTML) on `printer`; resolves when Windows has it, rejects with the reason if not. */
async function printSlip(body, printer, { paperMm = 80, copies = 1, title } = {}) {
  // Never focusable (26 Nov 2026): on Windows a hidden print window took the keyboard from the POS window, and typing
  // stopped working until the app was switched away from and back.
  const w = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true, width: Math.round((paperMm / 25.4) * 96), height: 200,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true },
  });
  try {
    await withinLimit((async () => {
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(slipDocument(body, paperMm, title))}`);
    // The slip's own height (not the window's), so the page ends where the slip does.
    const px = await w.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().height)');
    // As long as the slip, with no extra blank paper (23 Nov 2026: a 40 mm least length left blank space on short KOTs).
    const heightMicrons = Math.max(15_000, Math.ceil((px * 25_400) / 96) + 2_000);
    await new Promise((resolve, reject) => {
      w.webContents.print({
        silent: true, deviceName: printer, copies, printBackground: false, margins: { marginType: 'none' },
        pageSize: { width: paperMm * 1000, height: heightMicrons },
      }, (ok, why) => (ok ? resolve() : reject(new Error(why || 'The printer did not take it.'))));
    });
    })());
  } finally {
    w.destroy();
  }
}

/**
 * Prints a whole A4 page (28 Nov 2026: the stock count sheet) on `printer`, portrait, with no print box. `doc` is a full
 * HTML document with its own styles, made by the POS. Windows' print box from the app window did not send the job on.
 */
async function printPage(doc, printer) {
  const w = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true, width: 794, height: 1123,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  try {
    await withinLimit((async () => {
    const safe = doc.replace(/<script[\s\S]*?<\/script>/gi, '');
    const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(safe.replace(/<head>/i, `<head>${csp}`))}`);
    await new Promise((resolve, reject) => {
      w.webContents.print({ silent: true, deviceName: printer, copies: 1, printBackground: true, landscape: false, pageSize: 'A4', margins: { marginType: 'default' } },
        (ok, why) => (ok ? resolve() : reject(new Error(why || 'The printer did not take it.'))));
    });
    })());
  } finally {
    w.destroy();
  }
}

// The slip's name in the Windows print queue (4 Dec 2026, print audit): "KOT 520 · XXIV · Kitchen", not the page's address.
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/**
 * What Windows says about a printer (4 Dec 2026, print audit): a printer in error, out of paper, jammed, with its door open
 * or paused takes the slip into its queue and prints nothing, and the POS used to count it as printed. Windows' printer
 * status flags; "offline" is left out on purpose, as USB receipt printers often show it while printing fine.
 */
const FAULTS = [[0x2, 'shows an error'], [0x8, 'has a paper jam'], [0x10, 'is out of paper'], [0x40, 'has a paper problem'], [0x400000, 'has its cover open'],
  [0x1000, 'is not available'], [0x100000, 'needs attention'], [0x1, 'is paused']];
function printerFault(info) {
  const st = Number(info?.status);
  if (!Number.isFinite(st) || st <= 0) return null;
  const f = FAULTS.find(([bit]) => (st & bit) !== 0);
  return f ? f[1] : null;
}

/** One slip at a time (4 Dec 2026): each waits for the one before, printed or failed, so prints never pile up at once. */
let line = Promise.resolve();
function oneAtATime(job) {
  const run = line.then(job, job);
  line = run.catch(() => {});
  return run;
}

module.exports = { printSlip, printPage, slipDocument, oneAtATime, withinLimit, printerFault };
