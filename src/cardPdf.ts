// ICICI's card report as a PDF (owner, 5 Dec 2026, "build"): since about 27 Nov the Merchant Payment Report comes as a
// zip holding a PDF instead of the Excel sheet. Claude reads the payment table (page 2 on); Bookr checks the rows against
// the table's own Grand Total (amount, charges, GST, net) and against each row's amount less charges and GST. Any
// difference fails the whole report: nothing is read in.
//
// The PDF has no transaction time and no transaction ID. Each payment is kept with txn_id 'pdf:<RRN>' and the payment
// date at noon (India time), so it lands on the right day but is never matched to a bill on its own (runCardAuto skips
// 'pdf:' rows); a person matches it. When the Excel for the same payment comes later, its row takes the real ID and time.

import { z } from 'zod';
import { OcrError, readWithClaude } from './claude';
import { dayOfReport, paiseOfReport, type CardLine } from './cardsettlement';
import { istToMs } from './time';
import type { Env } from './types';

const Amount = z.string().describe('As printed, with its sign, e.g. "314.00" or "-1.26"');
const Row = z.object({
  merchantId: z.string(), terminalId: z.string().describe('TID'), txnDate: z.string().describe('TXN DATE as printed, e.g. 03-DEC-26'),
  batchNo: z.string().nullable(), rrn: z.string().describe('RRN, digits only'), payMode: z.string().nullable().describe('MODE OF PAYMENT'),
  scheme: z.string().nullable().describe('SCHEME NAME'), cardCategory: z.string().nullable().describe('CARD CATEGORY'),
  amount: Amount.describe('TXN AMOUNT'), charges: Amount.describe('TXN CHARGES'), gst: Amount.describe('GST'), net: Amount.describe('NET SETTLEMENT AMOUNT'),
  txnType: z.string().describe('TXN TYPE, e.g. PURCHASE or REFUND'), cardNumber: z.string().nullable().describe('CARD NUMBER as printed, e.g. ***7056'),
});
export const CardPdfReading = z.object({
  isMerchantPaymentReport: z.boolean(),
  mprDate: z.string().nullable().describe('MPR Date at the top of page 1, as printed (DD-MM-YYYY)'),
  rows: z.array(Row).describe('Every payment row of the table, all pages. Not the TID Total, MID Total or Grand Total rows.'),
  grandTotal: z.object({ amount: Amount, charges: Amount, gst: Amount, net: Amount }).nullable().describe('The Grand Total row of the payment table'),
});
export type CardPdfReading = z.infer<typeof CardPdfReading>;

export const CARD_PDF_INSTRUCTIONS = `This is ICICI Bank's Merchant Payment Report (MPR) for a card machine.
Copy, exactly as printed, the MPR Date from the top of page 1, every payment row of the table that has the columns
MID, TRADING NAME, TID, TXN DATE, BATCH NO, RRN, MODE OF PAYMENT, SCHEME NAME, CARD CATEGORY, TXN AMOUNT, TXN CHARGES, GST,
NET SETTLEMENT AMOUNT, TXN TYPE, CARD NUMBER (on every page), and that table's Grand Total row.
Do not include the TID Total or MID Total rows as payments. Keep the minus signs. Do not add up or correct anything.
If this is not such a report, set isMerchantPaymentReport to false and leave rows empty.`;

/** Reads the PDF report. Lines only when every check passes; else problems. */
export async function readCardPdf(env: Pick<Env, 'ANTHROPIC_API_KEY' | 'CLAUDE_OCR_MODEL'>, bytes: Uint8Array): Promise<{ lines: CardLine[]; problems: string[] }> {
  let r: CardPdfReading;
  try { r = (await readWithClaude(env, { bytes, mediaType: 'application/pdf' }, CARD_PDF_INSTRUCTIONS, CardPdfReading)).data; }
  catch (e) { if (e instanceof OcrError) return { lines: [], problems: [`The PDF report could not be read: ${e.message}`] }; throw e; }
  return cardPdfLines(r);
}

/** The checks and the payment lines from what Claude read (kept apart so tests run without the API). */
export function cardPdfLines(r: CardPdfReading): { lines: CardLine[]; problems: string[] } {
  if (!r.isMerchantPaymentReport) return { lines: [], problems: ['This PDF is not a Merchant Payment Report.'] };
  const settledOn = r.mprDate ? dayOfReport(r.mprDate) : null;
  if (!settledOn) return { lines: [], problems: ['The MPR Date could not be read.'] };
  if (!r.grandTotal) return { lines: [], problems: ['The Grand Total row could not be read.'] };
  const problems: string[] = [];
  const lines: CardLine[] = [];
  r.rows.forEach((x, i) => {
    const day = dayOfReport(x.txnDate);
    const [amount, charges, gst, net] = [x.amount, x.charges, x.gst, x.net].map(paiseOfReport);
    const rrn = x.rrn.replace(/\D/g, '');
    if (!day || amount == null || charges == null || gst == null || net == null || rrn.length < 6) { problems.push(`Row ${i + 1} could not be read.`); return; }
    const [fee, g] = [Math.abs(charges), Math.abs(gst)];
    if (amount - fee - g !== net) problems.push(`Row ${i + 1} (RRN ${rrn}): amount less charges and GST is not the net amount.`);
    const [y, m, d] = day.split('-').map(Number);
    lines.push({
      settledOn, merchantId: x.merchantId.trim(), terminalId: x.terminalId.trim(), batchNo: x.batchNo?.trim() || null, rrn, txnId: `pdf:${rrn}`,
      paidAt: istToMs(y, m, d, 12, 0), txnType: x.txnType.trim().toUpperCase() || 'PURCHASE', amountPaise: amount, feePaise: fee, gstPaise: g, netPaise: net,
      scheme: x.scheme?.trim() || null, cardType: x.cardCategory?.trim() || null, cardLast4: /(\d{4})\s*$/.exec(x.cardNumber ?? '')?.[1] ?? null, authCode: null,
      payMode: x.payMode?.trim() || null,
    });
  });
  const g = r.grandTotal;
  const sum = (k: 'amountPaise' | 'feePaise' | 'gstPaise' | 'netPaise') => lines.reduce((t, l) => t + l[k], 0);
  const want = { amountPaise: paiseOfReport(g.amount), feePaise: paiseOfReport(g.charges), gstPaise: paiseOfReport(g.gst), netPaise: paiseOfReport(g.net) };
  for (const [k, label] of [['amountPaise', 'amount'], ['feePaise', 'charges'], ['gstPaise', 'GST'], ['netPaise', 'net amount']] as const) {
    const w = want[k];
    if (w == null || Math.abs(w) !== sum(k)) problems.push(`The payments do not add up to the Grand Total ${label}.`);
  }
  if (new Set(lines.map((l) => l.rrn)).size !== lines.length) problems.push('Two payments have the same RRN.');
  if (!lines.length && !problems.length) problems.push('The report has no card payments.');
  // Any problem: nothing is read in, so a misread never reaches the books.
  return problems.length ? { lines: [], problems } : { lines, problems };
}
