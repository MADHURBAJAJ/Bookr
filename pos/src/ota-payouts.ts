// MakeMyTrip payouts to Bookr (owner, 5 Dec 2026). MakeMyTrip's "Payment (Wire) Confirmation" mail lists each booking it
// paid and the net paid on it; the bank credit is one line. Gmail forwards the mail to the POS (BOOKING_MAIL_FROM "payout"),
// which keeps it like a booking mail and sends Bookr one ota_payout message per brand in it (MakeMyTrip, Goibibo), with the
// breakdown of each booking (gross, commission, GST on it, TCS, TDS) from that booking's host voucher mail, which the POS
// already keeps. A booking with no voucher here goes with its net only, marked breakdown: 'missing'. A deduction in the
// mail that is not for a booking goes as its own line with no booking id. The messages wait with the room messages until
// Bookr stores them (BOOKR_ROOMS = '1').
import PostalMime, { type Email } from 'postal-mime';
import { all, newId, now, stmt, type DB } from '../../src/db';
import { mailRows, paiseOf } from './booking-readers';
import type { Env } from './types';

export const PAYOUT_SUBJECT = /Payment\s*\(Wire\)\s*Confirmation/i;
export const isPayoutMail = (mail: Pick<Email, 'subject'>) => PAYOUT_SUBJECT.test(mail.subject ?? '');

export type Ota = 'MakeMyTrip' | 'Goibibo' | 'Cleartrip';
export interface PayoutRow { otaBookingId: string | null; label: string | null; pnr: string | null; guest: string | null; checkIn: string | null;
  checkOut: string | null; netPaise: number; ota: Ota }
export interface PayoutMail { payoutDay: string; utr: string; amountPaise: number; bankAccount: string | null; rows: PayoutRow[] }

const brandOf = (s: string | undefined): Ota => (/goibibo/i.test(s ?? '') ? 'Goibibo' : /cleartrip/i.test(s ?? '') ? 'Cleartrip' : 'MakeMyTrip');
/** "27/11/2026" → 2026-11-27. */
const dmy = (s: string | undefined) => { const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s ?? ''); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; };

/** What a payout mail says, or null when it is not one the POS can read. */
export function readPayout(mail: Pick<Email, 'html' | 'text' | 'subject'>): PayoutMail | null {
  const rows = mailRows(mail);
  const idx = (head: string[], re: RegExp) => head.findIndex((c) => re.test(c));
  const bankHead = rows.findIndex((r) => r.some((c) => /^Transaction No/i.test(c)) && r.some((c) => /Amount/i.test(c)));
  if (bankHead < 0 || !rows[bankHead + 1]) return null;
  const bh = rows[bankHead]; const bank = rows[bankHead + 1];
  const utr = bank[idx(bh, /^Transaction No/i)]?.trim();
  const amountPaise = paiseOf(bank[idx(bh, /Amount/i)]);
  const payoutDay = /Payment Date\s*:\s*(\d{4}-\d\d-\d\d)/i.exec(mail.subject ?? '')?.[1] ?? dmy(bank[idx(bh, /Date/i)]);
  if (!utr || amountPaise === undefined || !payoutDay) return null;
  const acc = idx(bh, /Account/i);
  const head = rows.findIndex((r) => r.some((c) => /^Booking ID$/i.test(c)) && r.some((c) => /^Payable$/i.test(c)));
  if (head < 0) return null;
  const h = rows[head];
  const col = { id: idx(h, /^Booking ID$/i), pnr: idx(h, /PNR/i), guest: idx(h, /Client/i), ci: idx(h, /^Check-?in$/i), co: idx(h, /^Check-?out$/i),
    pay: idx(h, /^Payable$/i), brand: idx(h, /^Brand$/i) };
  const out: PayoutRow[] = [];
  for (const r of rows.slice(head + 1)) {
    if (r.some((c) => /^Total\s*:/i.test(c)) || r.length < h.length - 1) { if (r.some((c) => /^Total\s*:/i.test(c))) break; continue; }
    const net = paiseOf(r[col.pay]);
    if (net === undefined) continue;
    const id = r[col.id]?.trim() ?? '';
    const isBooking = /^[A-Z]{2}\d{8,}$/.test(id);
    out.push({ otaBookingId: isBooking ? id : null, label: isBooking ? null : id || 'Other', pnr: r[col.pnr] ?? null, guest: r[col.guest] ?? null,
      checkIn: dmy(r[col.ci]), checkOut: dmy(r[col.co]), netPaise: net, ota: brandOf(r[col.brand]) });
  }
  if (!out.length) return null;
  return { payoutDay, utr, amountPaise, bankAccount: acc >= 0 ? bank[acc] ?? null : null, rows: out };
}

export interface Breakdown { grossPaise: number; commissionPaise: number; gstOnCommissionPaise: number; tcsPaise: number; tdsPaise: number; payablePaise: number | null }
/** The money part of a MakeMyTrip / Goibibo host voucher: "Property Gross Charges", "Go-MMT Commission", "GST on Commission",
 *  "TCS", "TDS", "Payable to Property". Null when the mail has no gross (a cancellation, say). */
export function readVoucherMoney(mail: Pick<Email, 'html' | 'text'>): Breakdown | null {
  const rows = mailRows(mail);
  const amt = (re: RegExp) => {
    for (let i = 0; i < rows.length; i++) {
      const k = rows[i].findIndex((c) => re.test(c));
      if (k < 0) continue;
      const rest = rows[i].slice(k + 1).find((c) => /₹|^-?\d[\d,]*(\.\d+)?$/.test(c));
      const v = paiseOf(rest ?? (rows[i + 1]?.length === 1 ? rows[i + 1][0] : undefined));
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const gross = amt(/^Property Gross Charges/i);
  if (gross === undefined) return null;
  return { grossPaise: gross, commissionPaise: amt(/^Go-?MMT Commission$/i) ?? 0, gstOnCommissionPaise: amt(/^GST on Commission/i) ?? 0,
    tcsPaise: amt(/^TCS\b/i) ?? 0, tdsPaise: amt(/^TDS\b/i) ?? 0, payablePaise: amt(/^Payable to Property/i) ?? null };
}

/** The newest voucher the POS keeps for an OTA booking that has the money part, read again from the kept mail. */
export async function voucherOf(env: Env, bid: string, otaBookingId: string): Promise<Breakdown | null> {
  if (!env.BILLS) return null;
  const mails = await all<{ r2_key: string; message_id: string }>(env.DB, `SELECT m.r2_key, m.message_id FROM bookings k
    JOIN booking_versions v ON v.booking_id = k.id JOIN inbound_mails m ON m.id = v.mail_id
    WHERE k.business_id = ? AND k.source = 'mmt' AND (k.ext_ref = ? OR k.ota_ref = ?) ORDER BY v.order_at DESC, v.received_at DESC`, bid, otaBookingId, otaBookingId);
  for (const m of mails) {
    const obj = await env.BILLS.get(m.r2_key);
    if (!obj) continue;
    let mail = await PostalMime.parse(new Uint8Array(await obj.arrayBuffer()));
    const att = m.message_id.startsWith('import:') ? mail.attachments?.find((a) => /message\/rfc822/i.test(a.mimeType)) : undefined;
    if (att) mail = await PostalMime.parse(typeof att.content === 'string' ? att.content : new Uint8Array(att.content as ArrayBuffer));
    const b = readVoucherMoney(mail);
    if (b) return b;
  }
  return null;
}

/** Reads a kept payout mail and queues its ota_payout messages (once per payout and brand). Returns the mail's note, and the
 *  payout day when something new was queued (the caller then rebuilds the opening, after writing the note). */
export async function queuePayout(env: Env, bid: string, mailId: string, mail: Email) {
  const p = readPayout(mail);
  if (!p) return { status: 'failed' as const, note: 'A payout mail the POS could not read.' };
  const brands = [...new Set(p.rows.map((r) => r.ota))];
  let queued = 0; let missing = 0;
  for (const ota of brands) {
    const mine = p.rows.filter((r) => r.ota === ota);
    const lines = [];
    for (const r of mine) {
      const b = r.otaBookingId ? await voucherOf(env, bid, r.otaBookingId) : null;
      if (r.otaBookingId && !b) missing++;
      lines.push({ otaBookingId: r.otaBookingId, ...(r.otaBookingId ? {} : { label: r.label }), pnr: r.pnr, guest: r.guest, checkIn: r.checkIn, checkOut: r.checkOut,
        grossPaise: b?.grossPaise ?? null, commissionPaise: b?.commissionPaise ?? null, gstOnCommissionPaise: b?.gstOnCommissionPaise ?? null,
        tcsPaise: b?.tcsPaise ?? null, tdsPaise: b?.tdsPaise ?? null, netPaise: r.netPaise, ...(r.otaBookingId && !b ? { breakdown: 'missing' } : {}) });
    }
    const body = { v: 1, ref: `payout:${p.utr}:${ota}`, ota, payoutDay: p.payoutDay, utr: p.utr,
      amountPaise: mine.reduce((s, r) => s + r.netPaise, 0), bankAmountPaise: p.amountPaise, bankAccount: p.bankAccount, mailId, lines };
    const r = await stmt(env.DB, `INSERT INTO outbox (id, business_id, kind, body, created_at) SELECT ?1, ?2, 'ota_payout', ?3, ?4
      WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE business_id = ?2 AND kind = 'ota_payout' AND json_extract(body, '$.ref') = json_extract(?3, '$.ref'))`,
      newId(), bid, JSON.stringify(body), now()).run();
    queued += r.meta.changes ?? 0;
  }
  const total = p.rows.reduce((s, r) => s + r.netPaise, 0);
  return { status: 'read' as const, payoutDay: queued ? p.payoutDay : null, note: `Payout ${p.utr} of ${p.payoutDay}: ${p.rows.length} lines${brands.length > 1 ? ` (${brands.join(', ')})` : ''}`
    + `${missing ? `, ${missing} with no voucher here` : ''}${total !== p.amountPaise ? `; lines add to ${total / 100}, the bank ${p.amountPaise / 100}` : ''}; ${queued} to Bookr.` };
}

/** What the OTAs paid out up to a day, per OTA booking, from the payout messages (for the opening). */
export async function paidOutBy(db: DB, bid: string, day: string) {
  const ms = await all<{ body: string }>(db, "SELECT body FROM outbox WHERE business_id = ? AND kind = 'ota_payout' AND json_extract(body, '$.payoutDay') <= ?", bid, day);
  const out = new Map<string, { payoutDay: string; grossPaise: number | null; netPaise: number; utr: string; pnrs?: string[] }>();
  for (const m of ms) {
    const b = JSON.parse(m.body);
    for (const l of b.lines) if (l.otaBookingId) out.set(l.otaBookingId, { payoutDay: b.payoutDay, grossPaise: l.grossPaise, netPaise: l.netPaise, utr: b.utr,
      pnrs: String(l.pnr ?? '').split(/[,\s]+/).filter(Boolean) });
  }
  return out;
}
