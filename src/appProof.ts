// The POS Payments screen from Staff app proof only (owner, 1 Dec 2026; mock "Payments: app proof only"). Each bill and
// receipt of the shift is checked against the UPI screenshot or card slip staff added for it in the Staff app
// (src/proof.ts); the Guest payment WhatsApp group is kept for exceptional cases that people look at themselves, and is
// not matched. The answer keeps the shape the POS already reads (src/posProof.ts ProofList): rows, an empty extras list
// (an app photo is always ticked against a bill), and the shift's round-offs.
// - Matched: the photo read the same, or within ₹50 (round-off, shown as a note).
// - Difference ("To check"): Bookr could not read it, it differs by more than ₹50 and staff have not said why, or staff
//   gave a reason the accountant has not closed yet.
// - Settled, no proof: no photo added in the app for that part (a photo still being read counts here, briefly).
// Cash, room, credit and comp parts need no proof. A bill paid part UPI, part card needs both.

import { all, now, type DB } from './db';
import { REASONS, type ProofMode } from './proof';
import { ROUND_OFF_SHIFT_FLAG_PAISE, type Evidence, type ProofBill, type ProofList, type ProofRow, type RoundOff } from './posProof';

/** One photo as the Payments screen shows it, besides the usual proof fields. */
export interface AppEvidence extends Evidence {
  uploadId: string;
  by: string | null;          // the Staff app user who added it
  status: string;             // matched, roundoff, needs, pending, explained, closed, reading
}

type Link = { upload_id: string; target_kind: string; target_key: string; mode: ProofMode; status: string; read_status: string; amount_paise: number | null;
  diff_paise: number | null; ticked_paise: number; reason: string | null; read_note: string | null; staff_name: string | null; created_at: number; doc_at: number | null };

const rs = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const NAME: Record<ProofMode, [string, string]> = { upi: ['UPI', 'UPI screenshot'], card: ['Card', 'card slip'] };

export async function appProofAnswer(db: DB, bid: string, day: string, bills: ProofBill[]) {
  // A receipt row's key is the POS settlement id, but the Staff app links a receipt by its payment ids (2 Dec 2026 fix).
  const idsOf = (b: ProofBill) => (b.kind === 'receipt' ? [...new Set([b.key, ...b.tenders.map((t) => t.paymentId)])] : [b.key]);
  const keys = [...new Set(bills.flatMap(idsOf))];
  // A booking advance's receipt: its proof is linked to the advance, not to the receipt.
  const advanceOf = new Map<string, string>();
  const links: Link[] = [];
  for (let k = 0; k < keys.length; k += 40) {
    const part = keys.slice(k, k + 40);
    const q = part.map(() => '?').join(',');
    for (const r of await all<{ payment_id: string; advance_id: string }>(db,
      `SELECT payment_id, advance_id FROM pos_payment_lines WHERE business_id = ? AND advance_id IS NOT NULL AND payment_id IN (${q})`, bid, ...part)) {
      advanceOf.set(r.payment_id, r.advance_id);
    }
  }
  const targets = [...new Set([...keys, ...advanceOf.values()])];
  for (let k = 0; k < targets.length; k += 40) {
    const part = targets.slice(k, k + 40);
    links.push(...await all<Link>(db,
      `SELECT l.upload_id, l.target_kind, l.target_key, l.mode, u.status, u.read_status, u.amount_paise, u.diff_paise, u.ticked_paise, u.reason, u.read_note,
         u.staff_name, u.created_at, u.doc_at
       FROM proof_links l JOIN proof_uploads u ON u.id = l.upload_id
       WHERE l.business_id = ? AND u.status <> 'removed' AND l.target_key IN (${part.map(() => '?').join(',')}) ORDER BY u.created_at`, bid, ...part));
  }
  const linksOf = (b: ProofBill, mode: ProofMode) => {
    const ids = idsOf(b);
    const advances = new Set(ids.map((k) => advanceOf.get(k)).filter(Boolean));
    return links.filter((l) => l.mode === mode && (b.kind === 'bill'
      ? l.target_kind === 'bill' && l.target_key === b.key
      : (l.target_kind === 'receipt' && ids.includes(l.target_key)) || (l.target_kind === 'advance' && advances.has(l.target_key))));
  };

  const seenRound = new Set<string>();
  const round = { shortPaise: 0, overPaise: 0, count: 0 };
  const rows: ProofRow[] = bills.filter((b) => !b.context).map((b) => {
    const modes = new Map<string, number>();
    for (const t of b.tenders) modes.set(t.mode, (modes.get(t.mode) ?? 0) + t.amountPaise);
    const row: ProofRow = { key: b.key, billNo: b.billNo, receiptNo: b.receiptNo ?? null, kind: b.kind, state: b.state, totalPaise: b.totalPaise, at: b.at, label: b.label,
      modes: [...modes].map(([mode, amountPaise]) => ({ mode: mode as ProofRow['modes'][number]['mode'], amountPaise })),
      status: 'matched', proof: [], differences: [], missing: [], issues: [], roundOff: [] };
    if (b.state === 'printed') { row.status = 'waiting'; return row; }
    const needs = (['upi', 'card'] as ProofMode[]).filter((m) => (modes.get(m) ?? 0) > 0);
    if (!needs.length) { row.status = 'not_needed'; return row; }
    for (const mode of needs) {
      const [short, long] = NAME[mode];
      const got = linksOf(b, mode);
      const ev = new Map<string, AppEvidence>();
      for (const l of got) {
        if (ev.has(l.upload_id)) continue;
        ev.set(l.upload_id, { itemId: l.upload_id, uploadId: l.upload_id, kind: mode, amountPaise: l.amount_paise, sentAt: l.created_at, docAt: l.doc_at, caption: null,
          how: 'app', by: l.staff_name, status: l.read_status === 'read' ? l.status : 'reading' });
      }
      row.proof.push(...ev.values());
      const live = [...ev.values()];
      if (!live.length) { row.missing.push(`No ${long}`); row.issues.push({ type: 'missing', mode }); continue; }
      if (live.every((e) => e.status === 'reading')) { row.missing.push(`${long[0].toUpperCase()}${long.slice(1)} being read`); continue; }
      for (const l of got.filter((x) => x.read_status === 'read')) {
        if (l.status === 'roundoff' && l.diff_paise) {
          const o: RoundOff = { mode, diffPaise: l.diff_paise, key: l.upload_id };
          row.roundOff.push(o);
          if (!seenRound.has(l.upload_id)) {
            seenRound.add(l.upload_id);
            round.count += 1;
            if (l.diff_paise < 0) round.shortPaise += -l.diff_paise; else round.overPaise += l.diff_paise;
          }
        } else if (l.status === 'needs' || l.status === 'pending') {
          row.differences.push(l.amount_paise == null ? (l.read_note ?? `Bookr could not read the ${long}.`) + ' Staff to retake it or give a reason.'
            : `${short} ${rs(l.amount_paise)} for ${rs(l.ticked_paise)} (${rs(Math.abs(l.diff_paise ?? 0))} ${(l.diff_paise ?? 0) < 0 ? 'less' : 'more'}). Staff to give a reason.`);
        } else if (l.status === 'explained') {
          row.differences.push(`Staff: ${REASONS[l.reason as keyof typeof REASONS] ?? l.reason ?? 'reason given'}. The accountant closes it.`);
        }
        // matched, and closed by the accountant: nothing to show.
      }
    }
    row.status = row.differences.length ? 'difference' : row.missing.length ? 'missing' : 'matched';
    return row;
  });
  const reading = rows.reduce((n, r) => n + r.proof.filter((e) => (e as AppEvidence).status === 'reading').length, 0);
  const list: Omit<ProofList, 'others'> = { rows, extras: [], earlier: [],
    roundOff: { ...round, flag: round.shortPaise > ROUND_OFF_SHIFT_FLAG_PAISE } };
  const t = now();
  // WhatsApp is not read for proof any more; lastSeenAt is now so a POS screen from before 1 Dec does not warn about it.
  return { day, source: 'app' as const, ...list, reading, listener: { lastSeenAt: t, state: 'not used' }, at: t };
}
