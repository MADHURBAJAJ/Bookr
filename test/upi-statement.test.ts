import { describe, expect, it } from 'vitest';
import { reconcileUpi, type BankLine, type Shot, type Tender, type UpiInput } from '../src/upiStatement';

// Invented shift: 10:00 is the base time, amounts in paise.
const T0 = Date.UTC(2030, 0, 5, 4, 30); // 10:00 India time
const m = (min: number) => T0 + min * 60_000;
const tender = (pid: string, min: number, rs: number, bill?: string, kind = 'bill'): Tender =>
  ({ pid, kind, at: m(min), paise: rs * 100, account: 'Test Bank', bills: bill ? [bill] : [], keys: [`receipt:${pid}`, ...(bill ? [`bill:${bill}`] : [])] });
const shot = (id: string, min: number, rs: number, keys: string[], o: Partial<Shot> = {}): Shot =>
  ({ id, utr: null, paise: rs * 100, payee: 'testhotel@okbank', at: m(min), staff: 'Asha', keys, ...o });
const line = (id: string, min: number, rs: number, ref: string | null = null): BankLine =>
  ({ id, at: m(min), paise: rs * 100, ref, desc: `UPI/${ref ?? '000000000000'}/x`, account: 'Test Bank' });
const base = (o: Partial<UpiInput>): UpiInput => ({ day: '2030-01-05', from: m(-120), to: m(1320), tenders: [], shots: [], bank: [], elsewhere: [], settlements: [], accountNames: ['Test Bank Testhotel'], ...o });

describe('UPI statement of a shift', () => {
  it('matches by UTR, through the screenshot and by amount, and lists what is left', () => {
    const r = reconcileUpi(base({
      tenders: [tender('p1', 0, 500, 'B1'), tender('p2', 10, 300, 'B2'), tender('p3', 12, 200, 'B3'), tender('p4', 60, 250, 'B4'), tender('p5', 90, 120, 'B5')],
      shots: [shot('s1', 1, 500, ['bill:B1'], { utr: '111122223333' }), shot('s2', 13, 520, ['bill:B2', 'bill:B3']), shot('s4', 61, 250, ['bill:B4'])],
      bank: [line('k1', 5, 500, '111122223333'), line('k2', 11, 520), line('k4', 59, 250), line('k9', 200, 75)],
    }));
    expect(r.agrees).toBe(true);
    expect(r.pos.paise).toBe(137000);
    expect(r.notInBank.lines.map((l) => [l.paise, l.flag])).toEqual([[12000, 'no proof, not in the bank']]);
    expect(r.diffs.lines.map((l) => l.paise)).toEqual([2000]); // B2 + B3 paid 520 against 500
    expect(r.bankOnly.lines.map((l) => [l.paise, l.ref, l.side])).toEqual([[7500, null, 'dr']]);
  });

  it('flags an old payment shown again and a payment to a person', () => {
    const r = reconcileUpi(base({
      tenders: [tender('p1', 0, 500, undefined, 'receipt'), tender('p2', 30, 284, 'B2'), tender('p3', 40, 100, 'B3')],
      shots: [shot('s1', 1, 1200, ['receipt:p1'], { utr: '999988887777' }), shot('s2', 31, 284, ['bill:B2'], { payee: 'RAVI KUMAR' }), shot('s3', 41, 100, ['bill:B3'])],
      bank: [line('k3', 40, 100)],
      elsewhere: [{ ref: '999988887777', at: m(-900), account: 'Test Bank', usedBy: 'Ravi 2030-01-04' }],
    }));
    expect(r.agrees).toBe(true);
    expect(r.notInBank.lines.map((l) => l.flag)).toEqual(['old payment shown again', 'not paid to the hotel']);
    // The same UTR on no other screenshot: paid before this shift, to check.
    const r2 = reconcileUpi(base({ tenders: [tender('p1', 0, 500, undefined, 'receipt')], shots: [shot('s1', 1, 1200, ['receipt:p1'], { utr: '999988887777' })],
      elsewhere: [{ ref: '999988887777', at: m(-900), account: 'Test Bank', usedBy: null }] }));
    expect(r2.notInBank.lines.map((l) => [l.flag, l.level])).toEqual([['paid before this shift', 'check']]);
  });

  it('sends hotel payments missing from the bank to the next bulk QR settlement and checks the sum', () => {
    const inp = base({
      tenders: [tender('a1', 0, 1500, undefined, 'advance'), tender('a2', 50, 700, undefined, 'advance')],
      shots: [shot('s1', 1, 1500, ['receipt:a1'], { payee: 'yespay.biz123@yesbank' }), shot('s2', 51, 700, ['receipt:a2'], { payee: 'yespay.biz123@yesbank' })],
      accountNames: ['Test Bank Testhotel', 'Yes Bank Testhotel'],
    });
    expect(reconcileUpi({ ...inp, settlements: [{ id: 'q', day: '2030-01-06', paise: 220000, account: 'Yes Bank Testhotel' }] }).notInBank.lines.map((l) => l.flag))
      .toEqual(['in the settlement of 2030-01-06 ✓', 'in the settlement of 2030-01-06 ✓']);
    expect(reconcileUpi(inp).notInBank.lines[0].flag).toBe('expected in the next QR settlement');
  });

  it('joins a POS payment with no screenshot that one transfer also paid, and splits one screenshot over two bank lines', () => {
    const r = reconcileUpi(base({
      tenders: [tender('p1', 0, 351, 'B1'), tender('r1', 3, 88, undefined, 'receipt'), tender('p3', 100, 2000, 'B3')],
      shots: [shot('s1', 4, 439, ['receipt:r1']), shot('s3', 101, 2000, ['bill:B3'])],
      bank: [line('k1', 1, 439), line('k2', 95, 1000), line('k3', 96, 1000)],
    }));
    expect(r.agrees).toBe(true);
    expect(r.notInBank.lines).toEqual([]);
    expect(r.diffs.lines).toEqual([]);
    expect(r.look.map((l) => l.flag).sort()).toEqual(['one payment for two POS payments', 'one screenshot, two payments']);
  });
  describe('a booking advance whose money was booked from the bank on an earlier day', () => {
    const rec = (utr: string | null): Tender => ({ pid: 'r1', kind: 'receipt', at: m(0), paise: 400000, account: null, bills: [], keys: ['receipt:r1', 'advance:BK9'], booking: 'BK9' });
    const prior = [{ key: 'advance:BK9', bookingNo: 'BK9', ref: '111100002222', at: m(-1440), paise: 400000 }];
    const run = (utr: string, o: Partial<UpiInput> = {}) => reconcileUpi(base({ tenders: [rec(utr)], shots: [shot('s1', 1, 4000, ['advance:BK9'], { utr })], bookedAdvances: prior, ...o }));
    const one = (r: ReturnType<typeof reconcileUpi>) => { const l = r.notInBank.lines[0]; return [l.flag, l.level, l.ledgerKey]; };

    it('same UTR: matched late, Sure, back out of Advance from guests', () => {
      expect(one(run('111100002222'))).toEqual(['matched late ✓', 'sure', 'advances']);
    });
    it('another UTR that is its own bank line: two payments for one booking, Ask', () => {
      expect(one(run('333344445555', { elsewhere: [{ ref: '333344445555', at: m(-60), account: 'Test Bank', usedBy: null }] })))
        .toEqual(['two payments for one booking', 'ask', 'advances']);
    });
    it('another UTR already on another screenshot: old payment shown again, Ask', () => {
      expect(one(run('333344445555', { elsewhere: [{ ref: '333344445555', at: m(-3000), account: 'Test Bank', usedBy: 'Ravi 2030-01-02' }] })))
        .toEqual(['old payment shown again', 'ask', 'suspense']);
    });
    it('another UTR not in the bank: same amount, UTR differs, Check', () => {
      const r = run('666677778888');
      expect(one(r)).toEqual(['same amount, UTR differs', 'check', 'advances']);
      expect(r.agrees).toBe(true);
    });
  });

  it('suggests an open booking for a bank line with no POS payment, once per booking', () => {
    const r = reconcileUpi(base({
      bank: [line('k1', 30, 1340, '121212121212'), line('k2', 40, 1340, '343434343434'), line('k3', 50, 75)],
      openBookings: [{ key: 'advance:BK7', bookingNo: 'BK7', at: m(20), paise: 134000 }],
    }));
    expect(r.bankOnly.lines.map((l) => [l.paise, l.flag, l.ledgerKey ?? null])).toEqual([
      [134000, 'booking advance BK7?', 'advances'], [134000, 'which bill?', 'suspense'], [7500, 'which bill? marked cash?', 'cash_counter']]);
  });
});
