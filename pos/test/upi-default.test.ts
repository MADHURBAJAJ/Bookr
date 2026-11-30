// The default UPI account of each billing name (30 Nov 2026): set in Settings by the owner or a manager, read by every
// payment screen to pick "QR paid into" by itself. Names are invented.
import { afterAll, describe, expect, it } from 'vitest';
import { dispose, setupBusiness } from './helpers';

afterAll(dispose);

describe('default UPI account per billing name', () => {
  it('marks one account of a name as its default; only managers set it; an unused account cannot be', async () => {
    const s = await setupBusiness();
    const { B, owner, counter, ok, company } = s;
    const second = (await ok(owner.post(`${B}/pay-accounts`, { name: 'Sample Company QR 2', entityId: company }))).id;
    const list = async () => (await ok(counter.get(`${B}/pay-accounts`))).accounts;
    expect((await list()).filter((a: any) => a.isDefault)).toEqual([]);
    expect((await list()).find((a: any) => a.id === s.upiCompany).entityMain).toBeTruthy();   // the main billing name's

    expect((await counter.post(`${B}/pay-accounts/${second}/default`, {})).status).toBe(403);
    await ok(owner.post(`${B}/pay-accounts/${second}/default`, {}));
    expect((await list()).filter((a: any) => a.isDefault).map((a: any) => a.id)).toEqual([second]);
    // Another default for the same name replaces it.
    await ok(owner.post(`${B}/pay-accounts/${s.upiCompany}/default`, {}));
    expect((await list()).filter((a: any) => a.isDefault).map((a: any) => a.id)).toEqual([s.upiCompany]);

    await ok(owner.call('PUT', `${B}/pay-accounts/${second}`, { name: 'Sample Company QR 2', entityId: company, active: false }));
    expect((await owner.post(`${B}/pay-accounts/${second}/default`, {})).json.error).toMatch(/active/);
    expect((await owner.post(`${B}/pay-accounts/${crypto.randomUUID()}/default`, {})).status).toBe(404);
  });
});
