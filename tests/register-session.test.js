const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
PouchDB.plugin(require('pouchdb-find'));

const saleService = require('../electron/services/saleService');
const expenseService = require('../electron/services/finance/expenseService');
const transactionService = require('../electron/services/finance/transactionService');
const registerSessionService = require('../electron/services/registerSessionService');

const cashier = { _id: 'S1:staff:cashier', firstName: 'Asha', lastName: 'Cashier', role: 'cashier', accessVersion: 2, moduleAccess: { pos: 'manage' }, storeNo: 'S1' };
const otherCashier = { _id: 'S1:staff:other', firstName: 'Other', lastName: 'Cashier', role: 'cashier', accessVersion: 2, moduleAccess: { pos: 'manage' }, storeNo: 'S1' };
const manager = { _id: 'S1:staff:manager', firstName: 'Musa', lastName: 'Manager', role: 'admin', storeNo: 'S1' };
const configuredManager = { ...manager, accessPreset: 'manager', moduleAccess: { pos: 'manage' }, accessVersion: 2 };

function dbName(name) { return path.join(os.tmpdir(), `adeego-register-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`); }
async function createDb(name) {
  const db = new PouchDB(dbName(name));
  await db.bulkDocs([
    { _id: 'S1:cash', type: 'account', state: 'Active', storeNo: 'S1', name: 'Cash Drawer', accountNumber: 'S1001', accountType: 'Cashier', balance: 75 },
    { _id: 'S1:mpesa', type: 'account', state: 'Active', storeNo: 'S1', name: 'M-Pesa Till', accountNumber: 'S1002', accountType: 'Cashier', balance: 10 },
    { _id: 'S1:bank', type: 'account', state: 'Active', storeNo: 'S1', name: 'Bank', accountNumber: 'S1003', accountType: 'Admin', balance: 0 },
    { _id: 'S1:customer:1', type: 'customer', state: 'Active', storeNo: 'S1', name: 'Credit Customer', balance: 0, credit: true },
    { _id: 'S1:expenseType:ops', type: 'expenseType', state: 'Active', storeNo: 'S1', name: 'Operations' },
    { _id: 'S1:product:tea', type: 'product', state: 'Active', storeNo: 'S1', name: 'Tea', stock: 100, restockThreshold: 0, batches: [{ batchId: 'b1', quantity: 100 }] },
  ]);
  return db;
}
function salePayload(overrides = {}) {
  const amount = overrides.amount ?? 50;
  return {
    _id: overrides._id || `S1:sale:${Math.random().toString(16).slice(2)}`, storeNo: 'S1',
    customerId: overrides.customerId || null, currentCustomerId: overrides.customerId || null,
    items: [{ _id: `${overrides._id || 'sale'}:line`, productId: 'S1:product:tea', name: 'Tea', buyPrice: 20, unitPrice: amount, quantity: 1, subtotal: amount, conversionFactor: 1 }],
    totalAmount: amount, totalItems: 1, paymentMethod: overrides.paymentMethod || 'Cash Drawer',
    paymentBreakdown: overrides.paymentBreakdown || [{ method: overrides.paymentMethod || 'Cash Drawer', accountId: overrides.accountId || 'S1:cash', amount }],
    saleType: overrides.saleType || 'NEW SALE', paid: overrides.paid ?? false,
    state: 'Active', status: 'posted', createdAt: overrides.createdAt || new Date().toISOString(),
  };
}

test('every sale and register-account movement requires an open shift', async () => {
  const db = await createDb('guards');
  try {
    assert.equal((await registerSessionService.getRegisterSession(db, 'S1')).activeSession, null);
    assert.match((await saleService.createSale(db, salePayload(), null, cashier)).error, /Open register first/);
    const credit = salePayload({ paymentMethod: 'CREDIT', customerId: 'S1:customer:1', paymentBreakdown: [{ method: 'CREDIT', amount: 50 }] });
    assert.match((await saleService.createSale(db, credit, null, cashier)).error, /Open register first/);
    const tx = await transactionService.createTransaction(db, { _id: 'S1:tx:no-shift', storeNo: 'S1', source: 'account', destination: 'account', from: 'S1:cash', to: 'S1:bank', transType: 'withdraw', amount: 1 });
    assert.match(tx.error, /Open register first/);
    await db.put({ _id: 'S2:cash', type: 'account', state: 'Active', storeNo: 'S2', name: 'Cash Drawer', accountNumber: 'S2001', accountType: 'Cashier', balance: 100 });
    const crossStore = await transactionService.createTransaction(db, { _id: 'S1:tx:cross-store', storeNo: 'S1', source: 'account', destination: 'account', from: 'S2:cash', to: 'S1:bank', transType: 'withdraw', amount: 1 }, cashier);
    assert.match(crossStore.error, /does not belong to your store/i);
  } finally { await db.destroy(); }
});

test('current shift remains discoverable when legacy sessions are still marked open', async () => {
  const db = await createDb('legacy-open-sessions');
  try {
    await db.bulkDocs(Array.from({ length: 6 }, (_, index) => ({
      _id: `S1:register-session:legacy-${index}`,
      type: 'register-session',
      state: 'Active',
      storeNo: 'S1',
      status: 'open',
      businessDate: `2026-0${index + 1}-01`,
    })));

    const opened = await registerSessionService.openRegisterSession(
      db,
      { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } },
      cashier
    );
    assert.equal(opened.success, true, opened.error);

    const status = await registerSessionService.getRegisterSession(db, 'S1', null, cashier);
    assert.equal(status.success, true, status.error);
    assert.equal(status.activeSession?._id, opened.activeSession._id);
    assert.equal(status.activeSession?.openedBy?.id, cashier._id);
  } finally { await db.destroy(); }
});

test('POS staff can create sales during the cashier shift but cannot confirm payment', async () => {
  const db = await createDb('shared-sale-entry');
  try {
    const opened = await registerSessionService.openRegisterSession(
      db,
      { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } },
      cashier
    );
    assert.equal(opened.success, true, opened.error);

    const created = await saleService.createSale(
      db,
      salePayload({ _id: 'S1:sale:created-by-operator' }),
      null,
      otherCashier
    );
    assert.equal(created.success, true, created.error);
    assert.equal(created.sale.servedBy, otherCashier._id);
    assert.equal(created.sale.registerSessionId, opened.activeSession._id);

    const unauthorizedConfirmation = await saleService.updateSalePaidStatus(
      db,
      { saleId: created.sale._id, paidStatus: true },
      otherCashier
    );
    assert.match(unauthorizedConfirmation.error, /another cashier/i);

    const cashierConfirmation = await saleService.updateSalePaidStatus(
      db,
      { saleId: created.sale._id, paidStatus: true },
      cashier
    );
    assert.equal(cashierConfirmation.success, true, cashierConfirmation.error);
    assert.equal(cashierConfirmation.sale.paidBy.id, cashier._id);
  } finally { await db.destroy(); }
});

test('paid-only shift movements, hybrid legs, self-service declarations and carry-forward are enforced', async () => {
  const db = await createDb('lifecycle');
  try {
    const opened = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 100, mpesa: 20 } }, cashier);
    assert.equal(opened.success, true, opened.error);
    const sessionId = opened.activeSession._id;
    const cashierView = await registerSessionService.getRegisterSession(db, 'S1', null, cashier);
    assert.equal(cashierView.activeSession.expectedBalances, null);
    assert.equal(cashierView.activeSession.movements, null);
    assert.equal(cashierView.activeSession.linkedAccounts.cash.balance, null);
    assert.equal(cashierView.activeSession.linkedAccounts.mpesa.balance, null);
    assert.equal((await db.get('S1:cash')).balance, 100);
    const unpaid = await saleService.createSale(db, salePayload({ _id: 'S1:sale:unpaid' }), null, cashier);
    assert.equal(unpaid.success, true, unpaid.error);
    assert.equal((await db.get('S1:cash')).balance, 100);
    let status = await registerSessionService.getRegisterSession(db, 'S1');
    assert.equal(status.activeSession.expectedBalances.cash, 100);
    assert.deepEqual(status.activeSession.unpaidDeclarations.map((entry) => entry.saleId), ['S1:sale:unpaid']);
    assert.equal((await saleService.updateSalePaidStatus(db, { saleId: unpaid.sale._id, paidStatus: true }, cashier)).success, true);

    const hybrid = await saleService.createSale(db, salePayload({
      _id: 'S1:sale:hybrid', amount: 60, paymentMethod: 'HYBRID', paid: true, customerId: 'S1:customer:1',
      paymentBreakdown: [{ method: 'Cash Drawer', accountId: 'S1:cash', amount: 20 }, { method: 'M-Pesa Till', accountId: 'S1:mpesa', amount: 30 }, { method: 'CREDIT', amount: 10 }],
    }), null, cashier);
    assert.equal(hybrid.success, true, hybrid.error);
    const hybridPaid = await saleService.updateSalePaidStatus(db, { saleId: hybrid.sale._id, paidStatus: true }, cashier);
    assert.equal(hybridPaid.success, true, hybridPaid.error);
    await expenseService.createExpense(db, { _id: 'S1:expense:cash', storeNo: 'S1', description: 'Ops', amount: 10, account: 'Cash Drawer', accountId: 'S1:cash', expenseType: 'Operations', expenseTypeId: 'S1:expenseType:ops' });
    await transactionService.createTransaction(db, { _id: 'S1:tx:mpesa-bank', storeNo: 'S1', description: 'Till transfer', source: 'account', destination: 'account', from: 'S1:mpesa', to: 'S1:bank', transType: 'withdraw', amount: 5, transactionCost: 1 });
    await saleService.createSale(db, salePayload({ _id: 'S1:sale:declared', amount: 25 }), null, cashier);
    status = await registerSessionService.getRegisterSession(db, 'S1');
    assert.equal(status.activeSession.expectedBalances.cash, 160);
    assert.equal(status.activeSession.expectedBalances.mpesa, 44);

    const declaration = [{ saleId: 'S1:sale:declared', reason: 'Customer left before payment confirmation' }];
    assert.match((await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId, countedBalances: { cash: 158, mpesa: 44 } }, cashier, manager)).error, /declaration reason/i);
    const closed = await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId, countedBalances: { cash: 158, mpesa: 44 }, unpaidDeclarations: declaration }, cashier, manager);
    assert.equal(closed.success, true, closed.error);
    assert.equal(closed.closedSession.transfer, null);
    assert.equal((await db.get('S1:cash')).balance, 158);
    const history = await registerSessionService.getRegisterSessionHistory(db, { storeNo: 'S1' });
    assert.equal(history.success, true, history.error);
    assert.equal(history.sessions.length, 1);
    assert.equal(history.sessions[0]._id, sessionId);
    assert.equal(history.sessions[0].variances.cash, -2);
    assert.equal(history.sessions[0].unpaidDeclarations[0].reason, declaration[0].reason);
    assert.equal(history.sessions[0].exceptionApprovedBy, null);
    const next = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 999, mpesa: 999 } }, cashier);
    assert.equal(next.activeSession.openingBalances.cash, 158);
    assert.equal(next.activeSession.openingBalances.mpesa, 44);
  } finally { await db.destroy(); }
});

test('emergency takeover changes the assigned cashier and keeps an audit trail', async () => {
  const db = await createDb('takeover');
  try {
    const opened = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    const result = await registerSessionService.takeOverRegisterSession(db, {
      storeNo: 'S1', sessionId: opened.activeSession._id, reason: 'Original cashier became unavailable',
    }, manager);
    assert.equal(result.success, true, result.error);
    assert.equal(result.activeSession.openedBy.id, manager._id);
    assert.equal(result.activeSession.originalOpenedBy.id, cashier._id);
    assert.equal(result.activeSession.takeoverHistory.length, 1);
    assert.equal(result.activeSession.expectedBalances, null);
    assert.equal((await saleService.createSale(db, salePayload({ _id: 'S1:sale:former-owner' }), null, cashier)).success, true);
    assert.equal((await saleService.createSale(db, salePayload({ _id: 'S1:sale:new-owner' }), null, manager)).success, true);
  } finally { await db.destroy(); }
});

test('late M-Pesa payments confirm without a reference and belong to the receiving shift', async () => {
  const db = await createDb('late-payment');
  try {
    const first = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 100, mpesa: 20 } }, cashier);
    const lateSale = await saleService.createSale(db, salePayload({ _id: 'S1:sale:late', amount: 40, paymentMethod: 'M-Pesa Till', accountId: 'S1:mpesa' }), null, cashier);
    const closed = await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId: first.activeSession._id, countedBalances: { cash: 100, mpesa: 20 }, unpaidDeclarations: [{ saleId: lateSale.sale._id, reason: 'M-Pesa confirmation pending' }] }, cashier, manager);
    assert.equal(closed.success, true, closed.error);
    const second = await registerSessionService.openRegisterSession(db, { storeNo: 'S1' }, cashier);
    const paid = await saleService.updateSalePaidStatus(db, { saleId: lateSale.sale._id, paidStatus: true }, cashier);
    assert.equal(paid.success, true, paid.error);
    assert.equal(paid.sale.paidRegisterSessionId, second.activeSession._id);
    const another = await saleService.createSale(db, salePayload({ _id: 'S1:sale:another', amount: 10, paymentMethod: 'M-Pesa Till', accountId: 'S1:mpesa' }), null, cashier);
    const anotherPaid = await saleService.updateSalePaidStatus(db, { saleId: another.sale._id, paidStatus: true }, cashier);
    assert.equal(anotherPaid.success, true, anotherPaid.error);
    assert.equal((await registerSessionService.getRegisterSession(db, 'S1')).activeSession.expectedBalances.mpesa, 70);
  } finally { await db.destroy(); }
});

test('closing preview carries reserves forward and releases them when the future sale is recorded', async () => {
  const db = await createDb('reserve-carry');
  try {
    const first = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    const firstPreview = await registerSessionService.previewRegisterClose(db, {
      storeNo: 'S1', sessionId: first.activeSession._id,
      declaredBalances: { cash: 125, mpesa: 10 }, reserveBalances: { cash: 50, mpesa: 0 },
    }, cashier);
    assert.equal(firstPreview.success, true, firstPreview.error);
    assert.equal(firstPreview.countedBalances.cash, 75);
    assert.equal(firstPreview.variances.total, 0);
    assert.equal(firstPreview.varianceStatus, 'balanced');

    const firstClosed = await registerSessionService.closeRegisterSession(db, {
      storeNo: 'S1', sessionId: first.activeSession._id,
      declaredBalances: { cash: 125, mpesa: 10 }, reserveBalances: { cash: 50, mpesa: 0 },
      previewFingerprint: firstPreview.previewFingerprint,
    }, cashier);
    assert.equal(firstClosed.success, true, firstClosed.error);
    assert.equal(firstClosed.closedSession.declaredBalances.cash, 125);
    assert.equal(firstClosed.closedSession.reserveBalances.cash, 50);
    assert.equal((await db.get('S1:cash')).balance, 75);

    const second = await registerSessionService.openRegisterSession(db, { storeNo: 'S1' }, cashier);
    assert.equal(second.activeSession.openingBalances.cash, 75);
    assert.equal(second.activeSession.openingReserves.cash, 50);
    const sale = await saleService.createSale(db, salePayload({ _id: 'S1:sale:reserved-release', amount: 50 }), null, cashier);
    assert.equal((await saleService.updateSalePaidStatus(db, { saleId: sale.sale._id, paidStatus: true }, cashier)).success, true);
    const secondPreview = await registerSessionService.previewRegisterClose(db, {
      storeNo: 'S1', sessionId: second.activeSession._id,
      declaredBalances: { cash: 125, mpesa: 10 }, reserveBalances: { cash: 0, mpesa: 0 },
    }, cashier);
    assert.equal(secondPreview.varianceStatus, 'balanced');
    assert.equal(secondPreview.expectedBalances.cash, 125);
    assert.equal(secondPreview.countedBalances.cash, 125);
  } finally { await db.destroy(); }
});

test('combined shortage tolerance is manager-configurable and audited on close', async () => {
  const db = await createDb('shortage-tolerance');
  try {
    const denied = await registerSessionService.updateRegisterSettings(db, { storeNo: 'S1', combinedShortageTolerance: 50 }, { ...cashier, accessPreset: 'cashier' });
    assert.equal(denied.success, false);
    const configured = await registerSessionService.updateRegisterSettings(db, { storeNo: 'S1', combinedShortageTolerance: 50 }, configuredManager);
    assert.equal(configured.success, true, configured.error);
    assert.equal(configured.settings.updatedBy.id, manager._id);
    assert.equal(configured.settings.changeHistory.length, 1);

    const opened = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    let preview = await registerSessionService.previewRegisterClose(db, {
      storeNo: 'S1', sessionId: opened.activeSession._id,
      declaredBalances: { cash: 15, mpesa: 10 }, reserveBalances: { cash: 0, mpesa: 0 },
    }, cashier);
    assert.equal(preview.variances.total, -60);
    assert.equal(preview.varianceStatus, 'approval_required');

    await registerSessionService.updateRegisterSettings(db, { storeNo: 'S1', combinedShortageTolerance: 100 }, configuredManager);
    const staleClose = await registerSessionService.closeRegisterSession(db, {
      storeNo: 'S1', sessionId: opened.activeSession._id,
      declaredBalances: { cash: 15, mpesa: 10 }, reserveBalances: { cash: 0, mpesa: 0 },
      previewFingerprint: preview.previewFingerprint,
    }, cashier);
    assert.equal(staleClose.recheckRequired, true);
    preview = await registerSessionService.previewRegisterClose(db, {
      storeNo: 'S1', sessionId: opened.activeSession._id,
      declaredBalances: { cash: 15, mpesa: 10 }, reserveBalances: { cash: 0, mpesa: 0 },
    }, cashier);
    assert.equal(preview.varianceStatus, 'within_tolerance');
    assert.equal(preview.approvalRequired, false);
    const closed = await registerSessionService.closeRegisterSession(db, {
      storeNo: 'S1', sessionId: opened.activeSession._id,
      declaredBalances: { cash: 15, mpesa: 10 }, reserveBalances: { cash: 0, mpesa: 0 },
      previewFingerprint: preview.previewFingerprint,
    }, cashier);
    assert.equal(closed.success, true, closed.error);
    assert.equal(closed.closedSession.varianceStatus, 'within_tolerance');
    assert.equal(closed.closedSession.combinedShortageToleranceApplied, 100);
    assert.equal(closed.closedSession.exceptionApprovedBy, null);
    assert.match(closed.closedSession.adjustments[0].reason, /within configured tolerance/i);
  } finally { await db.destroy(); }
});

async function checkedClose(db, balances, options = {}) {
  const status = await registerSessionService.getRegisterSession(db, 'S1');
  const payload = { storeNo: 'S1', sessionId: status.activeSession._id, declaredBalances: balances, reserveBalances: options.reserves || {} };
  const preview = await registerSessionService.previewRegisterClose(db, payload, cashier);
  assert.equal(preview.success, true, preview.error);
  return registerSessionService.closeRegisterSession(db, { ...payload, previewFingerprint: preview.previewFingerprint, unpaidDeclarations: options.declarations || [], ...options.payload }, cashier, manager);
}

const reviewPayload = (session, extra = {}) => ({ storeNo: 'S1', sessionId: session._id, revision: session._rev, ...extra });

test('credit-only legacy and normalized sales need no explanation; mixed declarations exclude credit', async () => {
  const db = await createDb('credit-declarations');
  try {
    const opened = await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    await saleService.createSale(db, salePayload({ _id: 'S1:sale:credit', customerId: 'S1:customer:1', paymentMethod: 'CREDIT', paymentBreakdown: [{ method: 'CREDIT', amount: 50 }] }), null, cashier);
    await db.put({ _id: 'S1:sale:legacy-credit', type: 'sale', state: 'Active', status: 'posted', storeNo: 'S1', paid: false, paymentMethod: 'credit', totalAmount: 90, registerSessionId: opened.activeSession._id, createdAt: new Date().toISOString() });
    let status = await registerSessionService.getRegisterSession(db, 'S1');
    assert.equal(status.activeSession.unpaidDeclarations.length, 0);
    const mixed = await saleService.createSale(db, salePayload({ _id: 'S1:sale:mixed-credit', customerId: 'S1:customer:1', paymentMethod: 'HYBRID', paymentBreakdown: [{ method: 'Cash Drawer', accountId: 'S1:cash', amount: 20 }, { method: 'credit', amount: 30 }] }), null, cashier);
    assert.equal(mixed.success, true, mixed.error);
    status = await registerSessionService.getRegisterSession(db, 'S1');
    assert.equal(status.activeSession.unpaidDeclarations.length, 1);
    assert.equal(status.activeSession.unpaidDeclarations[0].totalAmount, 20);
    assert.deepEqual(status.activeSession.unpaidDeclarations[0].paymentBreakdown.map((entry) => entry.amount), [20]);
    const missing = await checkedClose(db, { cash: 75, mpesa: 10 });
    assert.match(missing.error, /non-credit.*reason/);
    const closed = await checkedClose(db, { cash: 75, mpesa: 10 }, { declarations: [{ saleId: mixed.sale._id, reason: 'Cash payment pending' }] });
    assert.equal(closed.success, true, closed.error);
    assert.equal(closed.closedSession.exceptionApprovedBy, null);
    assert.equal(closed.closedSession.unpaidDeclarations[0].totalAmount, 20);
  } finally { await db.destroy(); }
});

test('out-of-tolerance closing submits an immutable snapshot and freezes the register until separate approval', async () => {
  const db = await createDb('pending-close');
  try {
    await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    const submitted = await checkedClose(db, { cash: 85, mpesa: 10 }, { payload: { managerPhone: 'ignored', managerPasscode: 'ignored' } });
    assert.equal(submitted.success, true, submitted.error);
    assert.equal(submitted.closedSession, undefined);
    assert.equal(submitted.pendingSession.status, 'pending_approval');
    assert.equal(submitted.pendingSession.variances.cash, 10);
    assert.equal((await db.get('S1:cash')).balance, 75);
    assert.equal((await db.find({ selector: { type: 'register-adjustment' } })).docs.length, 0);
    const status = await registerSessionService.getRegisterSession(db, 'S1', null, cashier);
    assert.equal(status.activeSession, null);
    assert.equal(status.pendingSession._id, submitted.pendingSession._id);
    assert.equal((await registerSessionService.getRegisterSessionHistory(db, { storeNo: 'S1' })).sessions.length, 0);
    assert.equal((await registerSessionService.openRegisterSession(db, { storeNo: 'S1' }, otherCashier)).success, false);
    assert.equal((await registerSessionService.takeOverRegisterSession(db, { storeNo: 'S1', sessionId: status.pendingSession._id, reason: 'Emergency' }, manager)).success, false);
    assert.equal((await saleService.createSale(db, salePayload(), null, cashier)).success, false);
    assert.equal((await transactionService.createTransaction(db, { storeNo: 'S1', source: 'account', destination: 'account', from: 'S1:cash', to: 'S1:bank', transType: 'withdraw', amount: 1 }, cashier)).success, false);
    assert.equal((await expenseService.createExpense(db, { _id: 'S1:blocked-expense', storeNo: 'S1', accountId: 'S1:cash', amount: 1 }, cashier)).success, false);
    assert.equal((await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId: status.pendingSession._id, countedBalances: { cash: 85, mpesa: 10 } }, cashier)).success, false);
    const queue = await registerSessionService.getPendingRegisterClosures(db, { storeNo: 'S1' }, manager);
    assert.equal(queue.sessions.length, 1);
    const closed = await registerSessionService.approveRegisterClose(db, reviewPayload(queue.sessions[0]), manager);
    assert.equal(closed.success, true, closed.error);
    assert.equal(closed.closedSession.exceptionApprovedBy.id, manager._id);
    assert.equal(closed.closedSession.closedBy.id, cashier._id);
    assert.equal(closed.closedSession.reviewHistory[0].action, 'approved');
    assert.equal((await db.get('S1:cash')).balance, 85);
    assert.equal((await registerSessionService.approveRegisterClose(db, reviewPayload(queue.sessions[0]), manager)).success, false);
    const next = await registerSessionService.openRegisterSession(db, { storeNo: 'S1' }, otherCashier);
    assert.equal(next.activeSession.openingBalances.cash, 85);
  } finally { await db.destroy(); }
});

test('cashiers, self-review, inactive reviewers, cross-store reviewers and stale decisions are rejected', async () => {
  const db = await createDb('review-permissions');
  try {
    await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    const submitted = await checkedClose(db, { cash: 85, mpesa: 10 });
    const payload = reviewPayload(submitted.pendingSession, { reason: 'Recount' });
    for (const reviewer of [otherCashier, { ...manager, _id: cashier._id }, { ...manager, state: 'Inactive' }, { ...manager, storeNo: 'S2' }]) {
      assert.equal((await registerSessionService.approveRegisterClose(db, payload, reviewer)).success, false);
      assert.equal((await registerSessionService.rejectRegisterClose(db, payload, reviewer)).success, false);
    }
    assert.equal((await registerSessionService.getPendingRegisterClosures(db, { storeNo: 'S1' }, cashier)).success, false);
    assert.equal((await registerSessionService.approveRegisterClose(db, { ...payload, revision: 'stale' }, manager)).success, false);
    assert.equal((await registerSessionService.rejectRegisterClose(db, { ...payload, reason: '' }, manager)).success, false);
    const owner = { ...otherCashier, isOwner: true };
    assert.equal((await registerSessionService.approveRegisterClose(db, payload, owner)).success, true);
  } finally { await db.destroy(); }
});

test('returning a shift preserves submissions and requires a new balance check before correction closes', async () => {
  const db = await createDb('review-return');
  try {
    await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    const submitted = await checkedClose(db, { cash: 85, mpesa: 10 });
    const returned = await registerSessionService.rejectRegisterClose(db, reviewPayload(submitted.pendingSession, { reason: 'Count cash again' }), manager);
    assert.equal(returned.success, true, returned.error);
    assert.equal(returned.activeSession.openedBy.id, cashier._id);
    assert.equal(returned.activeSession.submissionHistory[0].declaredBalances.cash, 85);
    assert.equal((await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId: returned.activeSession._id, declaredBalances: { cash: 85, mpesa: 10 }, previewFingerprint: submitted.pendingSession.previewFingerprint }, cashier)).recheckRequired, true);
    assert.equal((await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId: returned.activeSession._id, countedBalances: { cash: 75, mpesa: 10 } }, cashier)).recheckRequired, true);
    const closed = await checkedClose(db, { cash: 75, mpesa: 10 });
    assert.equal(closed.success, true, closed.error);
    assert.equal(closed.closedSession.submissionHistory.length, 2);
    assert.equal(closed.closedSession.reviewHistory[0].reason, 'Count cash again');
  } finally { await db.destroy(); }
});

test('changed activity or tolerance after submission requires return and recheck', async () => {
  for (const change of ['activity', 'settings']) {
    const db = await createDb(`review-stale-${change}`);
    try {
      await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
      const submitted = await checkedClose(db, { cash: 85, mpesa: 10 });
      if (change === 'settings') await registerSessionService.updateRegisterSettings(db, { storeNo: 'S1', combinedShortageTolerance: 0 }, configuredManager);
      else await db.put({ ...salePayload({ _id: 'S1:sale:late-sync' }), type: 'sale', registerSessionId: submitted.pendingSession._id });
      const result = await registerSessionService.approveRegisterClose(db, reviewPayload(submitted.pendingSession), manager);
      assert.equal(result.recheckRequired, true, result.error);
      assert.equal((await db.get('S1:cash')).balance, 75);
      assert.equal((await registerSessionService.rejectRegisterClose(db, reviewPayload(submitted.pendingSession, { reason: 'Activity changed' }), manager)).success, true);
    } finally { await db.destroy(); }
  }
});

test('concurrent manager approvals have one winner and one set of adjustments', async () => {
  const db = await createDb('review-concurrent');
  try {
    await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
    const submitted = await checkedClose(db, { cash: 85, mpesa: 20 });
    const results = await Promise.all([
      registerSessionService.approveRegisterClose(db, reviewPayload(submitted.pendingSession), manager),
      registerSessionService.approveRegisterClose(db, reviewPayload(submitted.pendingSession), { ...manager, _id: 'S1:staff:second-manager' }),
    ]);
    assert.equal(results.filter((result) => result.success).length, 1);
    assert.equal((await db.get('S1:cash')).balance, 85);
    assert.equal((await db.get('S1:mpesa')).balance, 20);
    assert.equal((await db.find({ selector: { type: 'register-adjustment' } })).docs.length, 2);
  } finally { await db.destroy(); }
});

test('partial approval posting failures resume without duplicate account, ledger or journal adjustments', async () => {
  for (const stage of ['ledger', 'journal', 'session']) {
    const db = await createDb(`review-retry-${stage}`);
    try {
      await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 75, mpesa: 10 } }, cashier);
      const submitted = await checkedClose(db, { cash: 85, mpesa: 20 });
      const put = db.put.bind(db);
      let failed = false;
      db.put = async (doc, ...rest) => {
        const match = stage === 'ledger' ? doc.type === 'ledger-entry' && doc.sourceDocType === 'register-adjustment' : stage === 'journal' ? doc.type === 'journal-entry' && doc.sourceDocType === 'register-adjustment' : doc.type === 'register-session' && doc.status === 'closed';
        if (!failed && match) { failed = true; throw new Error(`Injected ${stage} failure`); }
        return put(doc, ...rest);
      };
      const failedApproval = await registerSessionService.approveRegisterClose(db, reviewPayload(submitted.pendingSession), manager);
      assert.equal(failedApproval.retryRequired, true, failedApproval.error);
      assert.equal(failed, true);
      db.put = put;
      const partial = await db.get(submitted.pendingSession._id);
      assert.equal(partial.status, 'pending_approval');
      assert.equal((await registerSessionService.rejectRegisterClose(db, reviewPayload(partial, { reason: 'Reject' }), manager)).success, false);
      assert.equal((await registerSessionService.approveRegisterClose(db, reviewPayload(partial), { ...manager, _id: 'S1:staff:second-manager' })).success, false);
      const completed = await registerSessionService.approveRegisterClose(db, reviewPayload(partial), manager);
      assert.equal(completed.success, true, completed.error);
      assert.equal((await db.get('S1:cash')).balance, 85);
      assert.equal((await db.get('S1:mpesa')).balance, 20);
      assert.equal((await db.find({ selector: { type: 'register-adjustment' } })).docs.length, 2);
      assert.equal((await db.find({ selector: { type: 'ledger-entry', sourceDocType: 'register-adjustment' } })).docs.length, 2);
      assert.equal((await db.find({ selector: { type: 'journal-entry', sourceDocType: 'register-adjustment' } })).docs.length, 2);
    } finally { await db.destroy(); }
  }
});


test('shortages beyond the configured tolerance require review and within-tolerance close retries are safe', async () => {
  const db = await createDb('shortage-and-auto-retry');
  try {
    await registerSessionService.openRegisterSession(db, { storeNo: 'S1', openingBalances: { cash: 300, mpesa: 10 } }, cashier);
    const submitted = await checkedClose(db, { cash: 150, mpesa: 10 });
    assert.equal(submitted.pendingSession.varianceStatus, 'approval_required');
    assert.equal(submitted.pendingSession.variances.cash, -150);
    const returned = await registerSessionService.rejectRegisterClose(db, reviewPayload(submitted.pendingSession, { reason: 'Recount' }), manager);
    assert.equal(returned.success, true, returned.error);
    const put = db.put.bind(db);
    let failed = false;
    db.put = async (doc, ...rest) => {
      if (!failed && doc.type === 'ledger-entry' && doc.sourceDocType === 'register-adjustment') { failed = true; throw new Error('Injected automatic-close failure'); }
      return put(doc, ...rest);
    };
    const incomplete = await checkedClose(db, { cash: 290, mpesa: 10 });
    assert.equal(incomplete.success, false);
    db.put = put;
    const frozen = await db.get(submitted.pendingSession._id);
    assert.equal(frozen.status, 'closing');
    const complete = await registerSessionService.closeRegisterSession(db, { storeNo: 'S1', sessionId: frozen._id, declaredBalances: { cash: 999, mpesa: 999 } }, cashier);
    assert.equal(complete.success, true, complete.error);
    assert.equal(complete.closedSession.countedBalances.cash, 290);
    assert.equal((await db.get('S1:cash')).balance, 290);
    assert.equal((await db.find({ selector: { type: 'ledger-entry', sourceDocType: 'register-adjustment' } })).docs.filter((entry) => entry.sourceDocId.includes(':balance-adjustment:')).length, 1);
  } finally { await db.destroy(); }
});
