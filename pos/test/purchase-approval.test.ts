// Approve a purchase bill (owner, 3 Dec 2026): a received bill waits; an admin on the phone or the owner or a manager on
// the PC approves it, and Bookr is sent one 'purchase_bill' message. Un-approve sends the same billId as cancelled.
// Names and amounts are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { Client, dispose, q, setupBusiness } from './helpers';

afterAll(dispose);

async function phone(businessId: string, mobile: string, pin: string) {
  const p = new Client();
  const r = await p.call('POST', '/serve/signin', { businessId, phone: mobile, pin }, { 'CF-Connecting-IP': '203.0.113.61' });
  if (r.status !== 200) throw new Error(JSON.stringify(r.json));
  return p;
}
const messages = async (businessId: string) => (await q("SELECT body FROM outbox WHERE business_id = ? AND kind = 'purchase_bill' ORDER BY created_at, rowid", businessId))
  .map((r) => JSON.parse(r.body));

describe('purchase bill approval', () => {
  it('waits after receiving, is approved on the phone by an admin only, and goes to Bookr once', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const lager = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'case', packSize: 12 }))).id;
    const syrup = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Syrup', unit: 'ml', packName: 'bottle', packSize: 750 }))).id;
    // Typed in on the PC with no photo: it becomes a bill too.
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, vendor: 'Sample Traders 26-27', invoiceNo: 'ST-101', billDate: '2026-12-01',
      lines: [{ itemId: lager, packs: 3, costPerPack: '1500' }, { itemId: syrup, packs: 1, loose: 375, costPerPack: '333.33' }] }));
    const [pb] = await q(
      'SELECT id, status, bill_date, approval, photo_key FROM purchase_bills WHERE business_id = ?', businessId);
    expect(pb).toMatchObject({ status: 'received', bill_date: '2026-12-01', approval: null, photo_key: null });
    expect(await q("SELECT count(*) AS n FROM stock_moves WHERE bill_id = ? AND kind = 'purchase'", pb.id)).toEqual([{ n: 2 }]);

    await ok(owner.post(`${B}/servers`, { name: 'Sample Admin', phone: '9800066601', pin: '640213', access: ['admin'] }));
    await ok(owner.post(`${B}/servers`, { name: 'Sample Counter', phone: '9800066602', pin: '640214', access: ['bar_count', 'approve_counts'] }));
    const admin = await phone(businessId, '9800066601', '640213');
    const counterPhone = await phone(businessId, '9800066602', '640214');

    // Only admins see and approve; the cashier's PC cannot either.
    expect((await counterPhone.get('/serve/approve-purchases')).status).toBe(403);
    expect((await counterPhone.post(`/serve/approve-purchases/${pb.id}/approve`, {})).status).toBe(403);
    expect((await counter.post(`${B}/stock/bills/${pb.id}/approve`, {})).status).toBe(403);
    expect(await messages(businessId)).toEqual([]);

    const list = await ok(admin.get('/serve/approve-purchases'));
    expect(list.approved).toEqual([]);
    // 3 cases × ₹1,500 = ₹4,500; 1.5 bottles × ₹333.33 = ₹499.995 → ₹500.00 (to the paisa).
    expect(list.waiting).toEqual([expect.objectContaining({ id: pb.id, vendor: 'Sample Traders 26-27', invoiceNo: 'ST-101', billDate: '2026-12-01', store: 'Bar', lines: 2, totalPaise: 500000 })]);
    const d = await ok(admin.get(`/serve/approve-purchases/${pb.id}`));
    expect(d.lines).toEqual([
      expect.objectContaining({ description: 'Sample Lager', stockItemId: lager, packs: 3, amountPaise: 450000 }),
      expect.objectContaining({ description: 'Sample Syrup', stockItemId: syrup, packs: 1.5, amountPaise: 50000 }),
    ]);

    const a = await ok(admin.post(`/serve/approve-purchases/${pb.id}/approve`, {}));
    expect(a).toMatchObject({ approval: 'approved', approvedBy: 'Sample Admin' });
    expect((await admin.post(`/serve/approve-purchases/${pb.id}/approve`, {})).status).toBe(409);
    expect((await owner.post(`${B}/stock/bills/${pb.id}/approve`, {})).status).toBe(409);
    const [m] = await messages(businessId);
    // Bookr's lines: pieces one by one (36 bottles at ₹125), a liquid in packs (1.5 bottles at ₹333.33).
    expect(m).toEqual({ billId: pb.id, status: 'approved', vendor: 'Sample Traders 26-27', invoiceNo: 'ST-101', billDate: '2026-12-01', totalPaise: 500000,
      lines: [{ item: 'Sample Lager', qty: 36, ratePaise: 12500, amountPaise: 450000 }, { item: 'Sample Syrup', qty: 1.5, ratePaise: 33333, amountPaise: 50000 }],
      approvedBy: 'Sample Admin', approvedAt: a.approvedAt });
    expect((await ok(admin.get(`/serve/approve-purchases/${pb.id}`))).bookr).toEqual({ sent: 'approved', state: 'waiting', error: null });

    // Bookr rejects it: the admin sees why, on the phone and the PC.
    await q("UPDATE outbox SET sent_at = 1, last_error = 'Rejected by Bookr: billDate is in the future' WHERE business_id = ? AND kind = 'purchase_bill'", businessId);
    expect((await ok(admin.get(`/serve/approve-purchases/${pb.id}`))).bookr).toEqual({ sent: 'approved', state: 'rejected', error: 'billDate is in the future' });
    expect((await ok(admin.get('/serve/approve-purchases'))).approved[0].bookr).toMatchObject({ state: 'rejected' });
    expect(await messages(businessId)).toHaveLength(1);
    expect((await ok(admin.get('/serve/approve-purchases'))).approved).toEqual([expect.objectContaining({ id: pb.id, approvedBy: 'Sample Admin' })]);

    // The PC's purchase list shows who approved.
    const day = (await ok(owner.get('/me'))).business.shiftDay;
    expect((await ok(owner.get(`${B}/stock/purchases?from=${day}&to=${day}`))).receipts[0]).toMatchObject({ billId: pb.id, approval: 'approved', approvedBy: 'Sample Admin',
      bookr: { state: 'rejected', error: 'billDate is in the future' } });
  });

  it('un-approve on the PC sends cancelled with the same billId; approving again sends it again', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const lager = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'case', packSize: 12 }))).id;
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, vendor: 'Sample Traders', invoiceNo: 'ST-7', lines: [{ itemId: lager, packs: 2, costPerPack: '1200' }] }));
    const [{ id, day }] = await q("SELECT pb.id, m.shift_day AS day FROM purchase_bills pb JOIN stock_moves m ON m.bill_id = pb.id WHERE pb.business_id = ?", businessId);
    expect((await owner.post(`${B}/stock/bills/${id}/unapprove`, {})).status).toBe(409);
    await ok(owner.post(`${B}/stock/bills/${id}/approve`, {}));
    await ok(owner.post(`${B}/stock/bills/${id}/unapprove`, {}));
    expect((await ok(owner.get(`${B}/stock/approvals`))).waiting).toEqual([expect.objectContaining({ id, approval: 'cancelled' })]);
    await ok(owner.post(`${B}/stock/bills/${id}/approve`, {}));
    const ms = await messages(businessId);
    // No date on the bill: the day it was received.
    expect(ms.map((x) => [x.billId, x.status, x.totalPaise, x.billDate])).toEqual([[id, 'approved', 240000, day], [id, 'cancelled', 240000, day], [id, 'approved', 240000, day]]);
    expect(ms[1]).toMatchObject({ cancelledBy: expect.any(String), approvedAt: ms[0].approvedAt });
    expect(await q("SELECT action FROM audit_log WHERE business_id = ? AND action LIKE 'purchase.%' ORDER BY rowid", businessId))
      .toEqual([{ action: 'purchase.approve' }, { action: 'purchase.unapprove' }, { action: 'purchase.approve' }]);
  });

  it('a bill with no prices or no bill number: ₹0 cannot be approved; no number, none sent', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const lager = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'case', packSize: 12 }))).id;
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, vendor: 'Sample Free Goods', lines: [{ itemId: lager, packs: 1 }] }));
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, vendor: 'Sample Traders', lines: [{ itemId: lager, packs: 1, costPerPack: '1200' }] }));
    const bills = await q('SELECT id, vendor FROM purchase_bills WHERE business_id = ?', businessId);
    const free = bills.find((b) => b.vendor === 'Sample Free Goods')!.id;
    const paid = bills.find((b) => b.vendor === 'Sample Traders')!.id;
    const r = await owner.post(`${B}/stock/bills/${free}/approve`, {});
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.json)).toContain('₹0');
    await ok(owner.post(`${B}/stock/bills/${paid}/approve`, {}));
    const [m] = await messages(businessId);
    expect(m.billId).toBe(paid);
    expect('invoiceNo' in m).toBe(false);
    expect(m.lines).toEqual([{ item: 'Sample Lager', qty: 12, ratePaise: 10000, amountPaise: 120000 }]);
  });

  it('opening stock is not a bill and cannot be approved', async () => {
    const s = await setupBusiness();
    const { B, owner, ok, businessId } = s;
    const bar = (await ok(owner.post(`${B}/stock/stores`, { name: 'Bar', kind: 'bar' }))).id;
    const lager = (await ok(owner.post(`${B}/stock/items`, { name: 'Sample Lager', unit: 'pcs', packName: 'case', packSize: 12 }))).id;
    await ok(owner.post(`${B}/stock/purchases`, { storeId: bar, opening: true, lines: [{ itemId: lager, packs: 1, costPerPack: '1200' }] }));
    expect(await q('SELECT count(*) AS n FROM purchase_bills WHERE business_id = ?', businessId)).toEqual([{ n: 0 }]);
    expect((await ok(owner.get(`${B}/stock/approvals`))).waiting).toEqual([]);
  });
});
