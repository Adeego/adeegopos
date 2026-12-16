const test = require('node:test');
const assert = require('node:assert/strict');

const { findAll } = require('../electron/services/pouchQueryService');
const growthService = require('../electron/services/growthService');
const saleService = require('../electron/services/saleService');
const { setRegisterWriteRunner } = require('../electron/services/registerWriteGuard');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
PouchDB.plugin(require('pouchdb-find'));

test('findAll fetches local results in one pass and ignores placeholder nil bookmarks', async () => {
  const calls = [];
  const rows = Array.from({ length: 1200 }, (_, i) => ({ _id: `doc:${i}` }));
  const localDb = {
    adapter: 'leveldb',
    async find(query) {
      calls.push(query);
      const start = query.skip || 0;
      const limit = query.limit || 25;
      return { docs: rows.slice(start, start + limit), bookmark: 'nil' };
    },
  };

  const singlePass = await findAll(localDb, { selector: { type: 'sale' } });
  assert.equal(singlePass.docs.length, 1200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bookmark, undefined);

  // Even with an explicit small pageSize, placeholder "nil" bookmarks must never re-fetch page 1.
  calls.length = 0;
  const paged = await findAll(localDb, { selector: { type: 'sale' } }, 500);
  assert.equal(paged.docs.length, 1200);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((q) => q.skip || 0), [0, 500, 1000]);
  assert.equal(calls.every((q) => q.bookmark === undefined), true);
  assert.equal(new Set(paged.docs.map((d) => d._id)).size, 1200);
});

test('getGrowthMetrics reuses a single sales query and ISO string bounds instead of 9 scans', async () => {
  const queries = [];
  const mockDb = {
    adapter: 'leveldb',
    async find(query) {
      queries.push(query);
      if (query.selector?.type === 'sale') {
        return {
          docs: [
            {
              _id: 'S1:sale:1',
              type: 'sale',
              state: 'Active',
              status: 'posted',
              storeNo: 'S1',
              totalAmount: 500,
              createdAt: new Date().toISOString(),
              items: [{ productId: 'p1', name: 'Tea', quantity: 2, buyPrice: 150, subtotal: 500 }],
            },
          ],
        };
      }
      return { docs: [] };
    },
  };

  const result = await growthService.getGrowthMetrics(mockDb, 'S1');
  assert.equal(result.success, true, result.error);
  const saleQueries = queries.filter((q) => q.selector?.type === 'sale');
  const stockoutQueries = queries.filter((q) => q.selector?.type === 'stockout-snapshot');
  assert.equal(saleQueries.length, 1);
  assert.equal(stockoutQueries.length, 1);
  assert.equal(typeof saleQueries[0].selector.createdAt.$gte, 'string');
  assert.equal(typeof saleQueries[0].selector.createdAt.$lte, 'string');
});

test('saleService date-range reports push createdAt bounds into the query selector', async () => {
  const queries = [];
  const mockDb = {
    adapter: 'leveldb',
    async createIndex() {},
    async find(query) {
      queries.push(query);
      return { docs: [] };
    },
  };

  const from = '2026-08-01T00:00:00.000Z';
  const to = '2026-08-07T23:59:59.999Z';
  const res = await saleService.getTotalSales(mockDb, 'S1', from, to);
  assert.equal(res.success, true, res.error);
  assert.equal(queries.length, 1);
  assert.equal(queries[0].selector.createdAt.$gte, from);
  assert.equal(queries[0].selector.createdAt.$lte, to);

  queries.length = 0;
  const cashierRes = await saleService.getCashierSales(mockDb, 'S1', 'staff-1');
  assert.equal(cashierRes.success, true, cashierRes.error);
  assert.equal(queries.length, 1);
  assert.ok(queries[0].selector.createdAt.$gte.length > 0);
  assert.ok(queries[0].selector.createdAt.$lte.length > 0);
});

test('createSale posts local-first directly to local PouchDB without invoking remote register lease', async () => {
  const db = new PouchDB(path.join(os.tmpdir(), `adeego-local-first-sale-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  let remoteLeaseCalls = 0;
  try {
    await db.bulkDocs([
      { _id: 'S1:shift:1', type: 'register-session', state: 'Active', storeNo: 'S1', status: 'open', openedAt: new Date().toISOString() },
      { _id: 'S1:cash', type: 'account', state: 'Active', storeNo: 'S1', accountNumber: 'S1001', accountType: 'Cashier', name: 'Cash Drawer', balance: 0 },
      { _id: 'S1:prod:1', type: 'product', state: 'Active', storeNo: 'S1', name: 'Sugar 1kg', stock: 20, buyPrice: 100, batches: [{ batchId: 'b1', quantity: 20, expiryDate: null }] },
    ]);
    setRegisterWriteRunner(db, async () => {
      remoteLeaseCalls += 1;
      throw new Error('Network unreachable');
    });

    const result = await saleService.createSale(db, {
      _id: 'S1:sale:offline-fast',
      storeNo: 'S1',
      totalAmount: 150,
      paymentMethod: 'Cash Drawer',
      paymentBreakdown: [{ method: 'Cash Drawer', accountId: 'S1:cash', amount: 150 }],
      paid: false,
      items: [{ _id: 'line-1', productId: 'S1:prod:1', name: 'Sugar 1kg', quantity: 1, conversionFactor: 1, buyPrice: 100, unitPrice: 150, subtotal: 150 }],
    });

    assert.equal(result.success, true, result.error);
    assert.equal(remoteLeaseCalls, 0);
    assert.equal((await db.get('S1:sale:offline-fast')).registerSessionId, 'S1:shift:1');
    assert.equal((await db.get('S1:prod:1')).stock, 19);
  } finally {
    await db.destroy();
  }
});
