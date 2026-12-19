const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
PouchDB.plugin(require('pouchdb-find'));

const customerService = require('../electron/services/customerService');
const saleService = require('../electron/services/saleService');

test('customer detail queries only the selected customer and preserves reassigned sales', async () => {
  const db = new PouchDB(path.join(
    os.tmpdir(),
    `adeego-customer-activity-${Date.now()}-${Math.random().toString(16).slice(2)}`
  ));
  const customerA = 'S1:customer:a';
  const customerB = 'S1:customer:b';
  const createdAt = '2026-08-20T10:00:00.000Z';

  try {
    await db.bulkDocs([
      { _id: customerA, type: 'customer', state: 'Active', storeNo: 'S1', balance: -50 },
      { _id: customerB, type: 'customer', state: 'Active', storeNo: 'S1', balance: 0 },
      { _id: 'S1:sale:legacy-a', type: 'sale', state: 'Active', status: 'posted', storeNo: 'S1', customerId: customerA, createdAt, totalAmount: 50, paymentMethod: 'CREDIT', paymentBreakdown: [{ method: 'CREDIT', amount: 50 }], items: [] },
      { _id: 'S1:sale:moved-to-b', type: 'sale', state: 'Active', status: 'posted', storeNo: 'S1', customerId: customerA, currentCustomerId: customerB, createdAt, totalAmount: 75, paymentMethod: 'CREDIT', paymentBreakdown: [{ method: 'CREDIT', amount: 75 }], items: [] },
      { _id: 'S1:transaction:from-a', type: 'transaction', state: 'Active', status: 'posted', storeNo: 'S1', from: customerA, to: 'S1:account:cash', createdAt, date: createdAt, amount: 20, transType: 'deposit', source: 'customer', destination: 'account' },
      { _id: 'S1:transaction:to-a', type: 'transaction', state: 'Active', status: 'posted', storeNo: 'S1', from: 'S1:account:cash', to: customerA, createdAt, date: createdAt, amount: 5, transType: 'withdraw', source: 'account', destination: 'customer' },
    ]);

    const from = '2026-08-01T00:00:00.000Z';
    const to = '2026-08-31T23:59:59.999Z';
    const salesA = await customerService.getCustomerSales(db, customerA, from, to, 'S1');
    const salesB = await customerService.getCustomerSales(db, customerB, from, to, 'S1');
    const ledgerA = await customerService.getCustomerLedger(db, customerA, from, to, 'S1');

    assert.equal(salesA.success, true, salesA.error);
    assert.deepEqual(salesA.sales.map((sale) => sale._id), ['S1:sale:legacy-a']);
    assert.equal(salesB.success, true, salesB.error);
    assert.deepEqual(salesB.sales.map((sale) => sale._id), ['S1:sale:moved-to-b']);
    assert.equal(ledgerA.success, true, ledgerA.error);
    assert.deepEqual(
      new Set(ledgerA.ledger.map((row) => row.sourceDocId)),
      new Set(['S1:sale:legacy-a', 'S1:transaction:from-a', 'S1:transaction:to-a'])
    );
  } finally {
    await db.destroy();
  }
});

test('customer ledger shows hybrid M-Pesa + Credit sales on cold start and after marking paid, and persists sale address', async () => {
  const db = new PouchDB(path.join(
    os.tmpdir(),
    `adeego-customer-hybrid-ledger-${Date.now()}-${Math.random().toString(16).slice(2)}`
  ));
  const storeNo = 'S1';
  const customerId = 'S1:customer:hybrid-1';
  const mpesaAccountId = 'S1:account:mpesa';
  const productId = 'S1:product:sugar';
  const shiftId = 'S1:register-session:open';
  const cashier = { _id: 'S1:staff:cashier', name: 'Cashier', role: 'cashier', storeNo };

  try {
    await db.bulkDocs([
      { _id: customerId, type: 'customer', state: 'Active', storeNo, name: 'Amina Ali', balance: 0, credit: true },
      { _id: mpesaAccountId, type: 'account', state: 'Active', storeNo, name: 'M-Pesa', accountType: 'Cashier', accountNumber: 'S1002', balance: 0 },
      { _id: productId, type: 'product', state: 'Active', storeNo, name: 'Sugar 1kg', stock: 10, buyPrice: 100, batches: [{ batchId: 'b1', quantity: 10 }] },
      { _id: shiftId, type: 'register-session', state: 'Active', status: 'open', storeNo, openedAt: new Date().toISOString(), openedBy: { id: cashier._id, name: cashier.name } },
      // Legacy hybrid sale without a ledger-entry document
      {
        _id: 'S1:sale:legacy-hybrid',
        type: 'sale',
        state: 'Active',
        status: 'posted',
        storeNo,
        customerId,
        currentCustomerId: customerId,
        createdAt: new Date(Date.now() - 3600 * 1000).toISOString(),
        totalAmount: 500,
        paymentMethod: 'HYBRID',
        paymentBreakdown: [
          { method: 'M-Pesa', accountId: mpesaAccountId, amount: 300 },
          { method: 'Credit', accountId: null, amount: 200 },
        ],
        items: [],
      },
    ]);

    const created = await saleService.createSale(db, {
      _id: 'S1:sale:posted-hybrid',
      customerId,
      address: '  Walk-in Buyer, South B Block C  ',
      items: [{ _id: 'line-1', productId, name: 'Sugar 1kg', buyPrice: 100, quantity: 2, unitPrice: 500, subtotal: 1000, discount: 0, conversionFactor: 1 }],
      totalAmount: 1000,
      totalItems: 1,
      totalDiscount: 0,
      servedBy: cashier.name,
      amountPaid: 1000,
      transactionCost: 0,
      change: 0,
      note: '',
      paymentMethod: 'HYBRID',
      paymentBreakdown: [
        { method: 'M-Pesa', accountId: mpesaAccountId, amount: 600, transactionCost: 0 },
        { method: 'CREDIT', accountId: null, amount: 400, transactionCost: 0 },
      ],
      saleType: 'NEW SALE',
      fullfilmentType: 'DELIVERY',
      paid: false,
      storeNo,
    }, null, cashier);

    assert.equal(created.success, true, created.error);
    assert.equal(created.sale.address, 'Walk-in Buyer, South B Block C');
    assert.equal((await db.get('S1:sale:posted-hybrid')).address, 'Walk-in Buyer, South B Block C');

    // Call getCustomerLedger directly on a cold database (before getCustomerSales creates indexes)
    const from = new Date(Date.now() - 86400 * 1000);
    const to = new Date(Date.now() + 86400 * 1000);
    const ledgerBeforePaid = await customerService.getCustomerLedger(db, customerId, from, to, storeNo);
    assert.equal(ledgerBeforePaid.success, true, ledgerBeforePaid.error);

    const postedRow = ledgerBeforePaid.ledger.find((row) => row.sourceDocId === 'S1:sale:posted-hybrid');
    const legacyRow = ledgerBeforePaid.ledger.find((row) => row.sourceDocId === 'S1:sale:legacy-hybrid');
    assert.ok(postedRow, 'Posted hybrid sale credit portion must appear on customer ledger');
    assert.equal(postedRow.entryType, 'DEBIT');
    assert.equal(postedRow.amount, 400);
    assert.equal(postedRow.delta, -400);
    assert.equal(postedRow.description, 'Hybrid sale (Credit)');
    assert.equal(postedRow.metadata?.paymentMethod, 'HYBRID');

    assert.ok(legacyRow, 'Legacy hybrid sale without ledger-entry must still appear on customer ledger');
    assert.equal(legacyRow.entryType, 'DEBIT');
    assert.equal(legacyRow.amount, 200);
    assert.equal(legacyRow.delta, -200);
    assert.equal(legacyRow.description, 'Hybrid sale (Credit)');

    // Confirm M-Pesa portion paid and ensure credit portion remains on customer ledger
    const confirmed = await saleService.updateSalePaidStatus(db, { saleId: 'S1:sale:posted-hybrid', paidStatus: true }, cashier);
    assert.equal(confirmed.success, true, confirmed.error);

    const ledgerAfterPaid = await customerService.getCustomerLedger(db, customerId, from, to, storeNo);
    assert.equal(ledgerAfterPaid.success, true, ledgerAfterPaid.error);
    const postedRowAfter = ledgerAfterPaid.ledger.find((row) => row.sourceDocId === 'S1:sale:posted-hybrid');
    assert.ok(postedRowAfter, 'Hybrid sale credit portion must stay on ledger after M-Pesa leg is marked paid');
    assert.equal(postedRowAfter.amount, 400);
  } finally {
    await db.destroy();
  }
});
