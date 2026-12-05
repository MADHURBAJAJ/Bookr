// Quick check of the counter's offline screens logic (made-up data). Run: node pos/test/offline-screens.check.mjs
const mem = new Map();
let full = false;
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { if (full && k.includes('/orders')) throw new Error('quota'); mem.set(k, String(v)); },
  removeItem: (k) => mem.delete(k),
  key: (i) => [...mem.keys()][i] ?? null,
  get length() { return mem.size; },
};
globalThis.window = { addEventListener() {} };
globalThis.fetch = async () => { throw new Error('offline'); };
const off = await import('../public/offline.js');
const BID = '11111111-1111-4111-8111-111111111111';
const B = `/businesses/${BID}`;
const ACC = '22222222-2222-4222-8222-222222222222';
const STAY = '33333333-3333-4333-8333-333333333333';
const me = { staff: { name: 'Test Cashier', role: 'cashier' }, actions: ['debtors.receive', 'orders.edit', 'bills.settle'], business: { id: BID, shift_start_hour: 8 } };
off.start(me);
off.setDevice({ device: { letter: 'Z' } });
off.remember(`${B}/stays`, { stays: [{ id: STAY, accountId: ACC, room: '101', guestName: 'Test Guest', balancePaise: 500000 }] });
off.remember(`${B}/frontdesk/today`, { inHouse: [{ id: STAY, accountId: ACC, room: '101', guestName: 'Test Guest', balancePaise: 500000, djuboPaise: 300000 }], leaving: [],
  djubo: { open: [{ stayId: STAY, amountPaise: 300000 }], lowered: [] }, alerts: {} });
off.remember(`${B}/pay-accounts`, { accounts: [] });
off.wentOffline();
const r = await off.local('POST', `${B}/debtors/${ACC}/receipts`, { kind: 'receipt', payments: [{ mode: 'cash', amount: '1225' }] });
const fd = await off.local('GET', `${B}/frontdesk/today`);
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok  ', m); };
ok(r.receipt.receiptNo.includes('/Z'), 'offline receipt gets the device letter');
ok(fd.inHouse[0].balancePaise === 500000 - 122500, 'Owes drops by the offline payment');
ok(fd.inHouse[0].djuboPaise === 300000 - 122500, 'Djubo money waiting drops by the offline payment');
ok(fd.offlinePaid.length === 1 && fd.offlinePaid[0].amountPaise === 122500 && fd.offlinePaid[0].room === '101', 'offline payment listed for Needs attention');
ok(typeof fd.savedAt === 'number' && off.savedAt(`${B}/frontdesk/today`) === fd.savedAt, 'saved time known');
ok(off.saveTrouble() === null, 'no save trouble yet');
full = true;
off.remember(`${B}/orders`, { orders: [] });
ok(off.saveTrouble()?.why === 'full' && off.saveTrouble().path === `${B}/orders`, 'a failed save is reported');
full = false;
off.remember(`${B}/orders`, { orders: [] });
ok(off.saveTrouble() === null, 'trouble clears after a good save');
process.exit(process.exitCode ?? 0);
