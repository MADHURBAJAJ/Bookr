// Card reports as a zipped PDF (5 Dec 2026, owner "build"). Claude is mocked; no test calls the API. Invented data only.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/claude', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/claude')>();
  return { ...real, readWithClaude: vi.fn() };
});

import { readWithClaude } from '../src/claude';
import { cardPdfLines, type CardPdfReading } from '../src/cardPdf';
import { readCardFile } from '../src/cardsettlement';
import { importCardLines, settlementCosts, type CardPayment } from '../src/cards';
import { fileCardReport } from '../src/cardPos';
import { syncCardFolder } from '../src/cardDrive';
import { Client } from './helpers';
import { istToMs } from '../src/time';
import { businessWithAllRoles, db, env, resetDb, sql } from './helpers';

const mocked = vi.mocked(readWithClaude);
vi.setConfig({ testTimeout: 60_000 });
afterAll(() => sql.end());
beforeEach(async () => { await resetDb(); mocked.mockReset(); });

const row = (rrn: string, amount: string, charges: string, net: string, date = '03-DEC-26') => ({ merchantId: '900000000000001', terminalId: 'TT000001', txnDate: date,
  batchNo: '000139', rrn, payMode: 'CARDS', scheme: 'VISA', cardCategory: 'DOM', amount, charges, gst: '0.00', net, txnType: 'PURCHASE', cardNumber: '***1111' });
const reading = (over: Partial<CardPdfReading> = {}): CardPdfReading => ({ isMerchantPaymentReport: true, mprDate: '04-12-2026',
  rows: [row('600000000001', '314.00', '-1.26', '312.74'), row('600000000002', '1,000.00', '-18.00', '982.00')],
  grandTotal: { amount: '1,314.00', charges: '-19.26', gst: '0.00', net: '1,294.74' }, ...over });

// A zip holding one file, stored (as ICICI's holds the PDF).
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip1(name: string, data: Uint8Array) {
  const n = new TextEncoder().encode(name), p: number[] = [], d: number[] = [], e: number[] = [];
  const u16 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const crc = crc32(data);
  u32(p, 0x04034b50); u16(p, 20); u16(p, 0); u16(p, 0); u16(p, 0); u16(p, 0); u32(p, crc); u32(p, data.length); u32(p, data.length); u16(p, n.length); u16(p, 0); p.push(...n, ...data);
  u32(d, 0x02014b50); u16(d, 20); u16(d, 20); u16(d, 0); u16(d, 0); u16(d, 0); u16(d, 0); u32(d, crc); u32(d, data.length); u32(d, data.length);
  u16(d, n.length); u16(d, 0); u16(d, 0); u16(d, 0); u16(d, 0); u32(d, 0); u32(d, 0); d.push(...n);
  u32(e, 0x06054b50); u16(e, 0); u16(e, 0); u16(e, 1); u16(e, 1); u32(e, d.length); u32(e, p.length); u16(e, 0);
  return new Uint8Array([...p, ...d, ...e]);
}
const PDF = new TextEncoder().encode('%PDF-1.4 invented');

describe('card report as a PDF', () => {
  it('checks every row and the Grand Total; any difference reads nothing in', () => {
    const ok = cardPdfLines(reading());
    expect(ok.problems).toEqual([]);
    expect(ok.lines[0]).toMatchObject({ settledOn: '2026-12-04', txnId: 'pdf:600000000001', rrn: '600000000001', amountPaise: 31400, feePaise: 126, netPaise: 31274,
      cardLast4: '1111', authCode: null, paidAt: istToMs(2026, 12, 3, 12, 0) });
    expect(ok.lines[1].amountPaise).toBe(100000);
    const off = cardPdfLines(reading({ grandTotal: { amount: '1,314.00', charges: '-19.26', gst: '0.00', net: '1,294.70' } }));
    expect([off.lines, off.problems]).toEqual([[], ['The payments do not add up to the Grand Total net amount.']]);
    const bad = cardPdfLines(reading({ rows: [row('600000000001', '314.00', '-1.26', '312.00')] }));
    expect(bad.lines).toEqual([]);
    expect(bad.problems[0]).toMatch(/not the net amount/);
    expect(cardPdfLines(reading({ isMerchantPaymentReport: false })).problems).toEqual(['This PDF is not a Merchant Payment Report.']);
  });

  it('charge rows (rental, service fee, settlement charge): no RRN, kept as charges, counted in the Grand Total; the Excel one later is the same charge', async () => {
    const charge = (txnType: string, amount: string, gst: string, net: string) => ({ ...row('', amount, '0.00', net, '01-DEC-26'),
      rrn: null, batchNo: null, payMode: null, scheme: null, cardCategory: null, cardNumber: null, gst, txnType });
    const r = cardPdfLines(reading({ mprDate: '01-12-2026', rows: [
      charge('EDC RENTAL', '-400.00', '-72.00', '-472.00'), charge('MONTHLY SERVICE FEE', '-40.00', '-7.20', '-47.20'),
      charge('SETTLEMEN T  CHARGE', '-20.00', '-3.60', '-23.60'),
      row('600000000011', '700.00', '-12.00', '688.00', '30-NOV-26'), row('600000000012', '900.00', '-16.00', '884.00', '30-NOV-26')],
      grandTotal: { amount: '1,140.00', charges: '-28.00', gst: '-82.80', net: '1,029.20' } }));
    expect(r.problems).toEqual([]);
    expect(r.lines.map((l) => [l.txnId, l.txnType, l.rrn, l.amountPaise, l.gstPaise, l.netPaise])).toEqual([
      ['pdfc:2026-12-01:TT000001:EDCRENTAL:-40000', 'EDC RENTAL', null, -40000, 7200, -47200],
      ['pdfc:2026-12-01:TT000001:MONTHLYSERVICEFEE:-4000', 'MONTHLY SERVICE FEE', null, -4000, 720, -4720],
      ['pdfc:2026-12-01:TT000001:SETTLEMENTCHARGE:-2000', 'SETTLEMEN T CHARGE', null, -2000, 360, -2360],
      ['pdf:600000000011', 'PURCHASE', '600000000011', 70000, 0, 68800], ['pdf:600000000012', 'PURCHASE', '600000000012', 90000, 0, 88400]]);
    // A row with no RRN that is not a charge still fails the report.
    expect(cardPdfLines(reading({ rows: [row('', '314.00', '-1.26', '312.74')], grandTotal: { amount: '314.00', charges: '-1.26', gst: '0.00', net: '312.74' } })).problems[0])
      .toBe('Row 1 could not be read.');

    const { bid } = await businessWithAllRoles();
    expect(await importCardLines(db, bid, 'r.zip', null, r.lines)).toMatchObject({ added: 5 });
    const stored = await sql`SELECT * FROM card_settlements WHERE business_id = ${bid}`;
    // What the settlement books: fee = MDR + the charges, GST on the charges; the gross is the card sales only.
    expect(settlementCosts(stored.map((x) => ({ ...x, amount_paise: Number(x.amount_paise), fee_paise: Number(x.fee_paise), gst_paise: Number(x.gst_paise) })) as unknown as CardPayment[]))
      .toEqual({ fee: 2800 + 46000, gst: 8280, gross: 160000 });
    // The Excel for the same day: its charge is the one already in (it takes the Excel's ID); nothing is added twice.
    const xl = { ...r.lines[1], txnId: 'TT000001_00077', txnType: 'MONTHLY SERVICE FEE' };
    expect(await importCardLines(db, bid, 'r.xlsx', null, [xl])).toMatchObject({ added: 0, timed: 1 });
    expect((await sql`SELECT count(*) AS n FROM card_settlements WHERE business_id = ${bid} AND txn_id = 'TT000001_00077'`)[0].n).toBe(1);
    expect(await importCardLines(db, bid, 'r.zip', null, r.lines)).toMatchObject({ added: 0, skipped: 5 });
  });

  it('opens the zip, reads the PDF inside, and an Excel row for the same RRN later gives it its time', async () => {
    mocked.mockResolvedValue({ data: reading(), model: 'test' });
    const r = await readCardFile(zip1('900000000000001_X_04122026_ICICI_POS_CD.pdf', PDF), env as never);
    expect(r.lines).toHaveLength(2);
    expect(mocked.mock.calls[0][1].mediaType).toBe('application/pdf');
    expect((await readCardFile(zip1('a.pdf', PDF))).problems[0]).toMatch(/read when the card reports are synced/);

    const { bid } = await businessWithAllRoles();
    expect(await importCardLines(db, bid, 'r.zip', null, r.lines)).toMatchObject({ added: 2, skipped: 0 });
    // The same PDF again: nothing new.
    expect(await importCardLines(db, bid, 'r.zip', null, r.lines)).toMatchObject({ added: 0, skipped: 2 });
    // The Excel line for the first payment: same RRN and amount, real ID and time.
    const xl = { ...r.lines[0], txnId: 'TT000001_00009', paidAt: istToMs(2026, 12, 3, 21, 40), authCode: 'A1' };
    expect(await importCardLines(db, bid, 'r.xlsx', null, [xl])).toMatchObject({ added: 0, timed: 1 });
    const rows = await sql`SELECT txn_id, paid_at, auth_code FROM card_settlements WHERE business_id = ${bid} ORDER BY rrn`;
    expect(rows.map((x) => [x.txn_id, Number(x.paid_at), x.auth_code])).toEqual([
      ['TT000001_00009', istToMs(2026, 12, 3, 21, 40), 'A1'], ['pdf:600000000002', istToMs(2026, 12, 3, 12, 0), null]]);
  });

  it('card_report from the POS: kept once, read (PDF by Claude), a resend is a duplicate; a file not read yet is read at sync', async () => {
    mocked.mockResolvedValue({ data: reading(), model: 'test' });
    const { bid, clients } = await businessWithAllRoles();
    const key = (await clients.owner.post(`/businesses/${bid}/pos/link`)).json.key;
    const send = async (body: unknown) => (await new Client().call('POST', '/pos/messages', { businessId: bid, messages: [{ id: crypto.randomUUID(), kind: 'card_report', body }] },
      { Authorization: `Bearer ${key}` })).json.results[0];
    const name = '900000000000001_X_04122026_ICICI_POS_CD.zip';
    const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const body = { v: 1, ref: 'mail-1@icici', receivedAt: istToMs(2026, 12, 4, 9, 17), subject: 'MerchantStatement-04-DEC-2026', mailId: 'g1',
      files: [{ name, contentType: 'application/zip', base64: b64(zip1(name.replace('.zip', '.pdf'), PDF)) }] };
    expect(await send(body)).toMatchObject({ result: 'stored' });
    const m = await sql`SELECT status, note, from_addr FROM inbound_mails WHERE business_id = ${bid}`;
    expect(m[0]).toMatchObject({ status: 'read', from_addr: 'POS (xoxohostel mail)' });
    expect(m[0].note).toMatch(/2 new payments/);
    expect((await sql`SELECT count(*) AS n FROM card_settlements WHERE business_id = ${bid}`)[0].n).toBe(2);
    expect(await send(body)).toMatchObject({ result: 'duplicate' });
    expect(await send({ ...body, ref: 'mail-2', files: [{ name: 'FIRA_Report.pdf', base64: b64(PDF) }] })).toMatchObject({ result: 'rejected' });

    // Kept but not read (as if the reading after the answer stopped): the next sync reads it.
    mocked.mockResolvedValue({ data: reading({ mprDate: '05-12-2026', rows: [row('600000000003', '500.00', '-9.00', '491.00', '04-DEC-26')],
      grandTotal: { amount: '500.00', charges: '-9.00', gst: '0.00', net: '491.00' } }), model: 'test' });
    const f = await fileCardReport(env as never, bid, { ...body, ref: 'mail-3' }, Date.now());
    expect(f).toMatchObject({ ok: true, duplicate: false });
    expect(await syncCardFolder(env as never, bid)).toMatchObject({ files: 1, added: 1 });
    expect((await sql`SELECT count(*) AS n FROM inbound_mails WHERE business_id = ${bid} AND status = 'read'`)[0].n).toBe(2);
  });
});
