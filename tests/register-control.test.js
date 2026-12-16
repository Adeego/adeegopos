const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
PouchDB.plugin(require('pouchdb-find'));
const { runRegisterOperation, recoverRegisterControl } = require('../electron/services/registerControlService');

const sessionId = 'S1:register-session:test';
const options = { storeNo: 'S1', sessionId, actorId: 'cashier', requireOwner: true, statuses: ['open'] };
async function fixtures(name) {
  const dbs = ['remote', 'cashier', 'manager'].map((suffix) => new PouchDB(path.join(os.tmpdir(), `adeego-control-${name}-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}`)));
  const [remote, cashier, manager] = dbs;
  await remote.bulkDocs([
    { _id: 'S1:register-control', type: 'register-control', storeNo: 'S1', status: 'open', sessionId, cashier: { id: 'cashier' } },
    { _id: sessionId, type: 'register-session', state: 'Active', storeNo: 'S1', status: 'open', openedAt: new Date().toISOString() },
    { _id: 'S1:cash', type: 'account', state: 'Active', storeNo: 'S1', accountNumber: 'S1001', accountType: 'Cashier', name: 'Cash Drawer', balance: 75 },
  ]);
  await Promise.all([cashier.replicate.from(remote), manager.replicate.from(remote)]);
  return { remote, cashier, manager, destroy: () => Promise.all(dbs.map((db) => db.destroy())) };
}
async function setStatus(db, status) {
  const current = await db.get(sessionId);
  await db.put({ ...current, status, countedBalances: { cash: 85, mpesa: 10 }, closedAt: status === 'closed' ? new Date().toISOString() : null });
  return { success: true };
}

test('two devices see pending review centrally; stale activity and next-shift opening are blocked', async () => {
  const { remote, cashier, manager, destroy } = await fixtures('pending');
  try {
    const result = await runRegisterOperation(cashier, remote, options, () => setStatus(cashier, 'pending_approval'));
    assert.equal(result.success, true);
    assert.equal((await remote.get('S1:register-control')).status, 'pending_approval');
    assert.equal((await manager.get(sessionId)).status, 'open'); // Deliberately stale device.
    let invoked = false;
    await assert.rejects(runRegisterOperation(manager, remote, { ...options, requireOwner: false }, () => { invoked = true; }), /awaiting manager/);
    await assert.rejects(runRegisterOperation(manager, remote, { ...options, statuses: ['closed', 'open'], requireOwner: false, sessionId: undefined }, () => { invoked = true; }), /awaiting manager/);
    assert.equal(invoked, false);
    await runRegisterOperation(manager, remote, { ...options, requireOwner: false, statuses: ['pending_approval'] }, async () => {
      assert.equal((await manager.get(sessionId)).status, 'pending_approval');
      return setStatus(manager, 'closed');
    });
    const control = await remote.get('S1:register-control');
    assert.equal(control.status, 'closed');
    assert.equal(control.operationLock, null);
    assert.equal(control.closingBalances.cash, 85);
  } finally { await destroy(); }
});

test('returning for correction reopens the same central shift for its original cashier', async () => {
  const { remote, cashier, manager, destroy } = await fixtures('return');
  try {
    await runRegisterOperation(cashier, remote, options, () => setStatus(cashier, 'pending_approval'));
    await runRegisterOperation(manager, remote, { ...options, requireOwner: false, statuses: ['pending_approval'] }, () => setStatus(manager, 'open'));
    assert.equal((await remote.get('S1:register-control')).cashier.id, 'cashier');
    await runRegisterOperation(cashier, remote, options, async () => {
      assert.equal((await cashier.get(sessionId)).status, 'open');
      return { success: true };
    });
  } finally { await destroy(); }
});

test('central revision lease allows one register operation across concurrent devices', async () => {
  const { remote, cashier, manager, destroy } = await fixtures('concurrent');
  let unblock;
  let entered;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  try {
    const first = runRegisterOperation(cashier, remote, options, async () => { entered(); await gate; return { success: true }; });
    await started;
    await assert.rejects(runRegisterOperation(manager, remote, { ...options, requireOwner: false }, async () => ({ success: true })), /busy/);
    unblock();
    assert.equal((await first).success, true);
    assert.equal((await remote.get('S1:register-control')).operationLock, null);
  } finally { unblock(); await destroy(); }
});

test('sync failure retains the lock and original-device recovery publishes partial writes before review', async () => {
  const { remote, cashier, manager, destroy } = await fixtures('sync-failure');
  try {
    const replicateTo = cashier.replicate.to;
    cashier.replicate.to = async () => { throw new Error('Injected network failure'); };
    await assert.rejects(runRegisterOperation(cashier, remote, options, async () => {
      await setStatus(cashier, 'pending_approval');
      const account = await cashier.get('S1:cash');
      await cashier.put({ ...account, balance: 85 });
      return { success: true };
    }), /network failure/);
    assert.equal((await remote.get('S1:register-control')).operationLock.recoveryRequired, true);
    await assert.rejects(runRegisterOperation(manager, remote, { ...options, requireOwner: false }, () => setStatus(manager, 'closed')), /recovery/);
    cashier.replicate.to = replicateTo;
    // The cashier's Refresh action can recover a saved submission without resubmitting it.
    const recovered = await recoverRegisterControl(cashier, remote, 'S1');
    assert.equal(recovered.status, 'pending_approval');
    assert.equal(recovered.operationLock, null);
    await runRegisterOperation(cashier, remote, { ...options, requireOwner: false, statuses: ['pending_approval'] }, async () => {
      assert.equal((await remote.get('S1:cash')).balance, 85);
      return { success: true };
    });
    assert.equal((await remote.get('S1:register-control')).status, 'pending_approval');
    assert.equal((await remote.get('S1:register-control')).operationLock, null);
  } finally { await destroy(); }
});

test('sync conflicts block register operations before the service is invoked', async () => {
  const { remote, cashier, manager, destroy } = await fixtures('conflicts');
  try {
    await setStatus(cashier, 'pending_approval');
    await setStatus(manager, 'closing');
    await cashier.replicate.to(remote);
    await manager.replicate.to(remote);
    let invoked = false;
    await assert.rejects(runRegisterOperation(cashier, remote, options, async () => { invoked = true; }), /sync conflict/);
    assert.equal(invoked, false);
  } finally { await destroy(); }
});


test('assistant and other direct service expense writes check central state even with a stale local shift', async () => {
  const { remote, cashier, manager, destroy } = await fixtures('assistant-guard');
  const { setRegisterWriteRunner } = require('../electron/services/registerWriteGuard');
  const expenseService = require('../electron/services/finance/expenseService');
  const transactionService = require('../electron/services/finance/transactionService');
  const saleService = require('../electron/services/saleService');
  try {
    setRegisterWriteRunner(manager, (opts, write) => runRegisterOperation(manager, remote, opts, write));
    // Direct assistant expense recording uses the same lease and nested validation does not relock it.
    const recorded = await expenseService.createExpense(manager, { _id: 'S1:expense:assistant', storeNo: 'S1', accountId: 'S1:cash', account: 'Cash Drawer', amount: 1, description: 'Fixture expense' });
    assert.equal(recorded.success, true, recorded.error);
    assert.equal((await remote.get('S1:cash')).balance, 74);
    await runRegisterOperation(cashier, remote, options, () => setStatus(cashier, 'pending_approval'));
    assert.equal((await manager.get(sessionId)).status, 'open');
    const blockedExpense = await expenseService.createExpense(manager, { _id: 'S1:expense:blocked', storeNo: 'S1', accountId: 'S1:cash', amount: 2 });
    assert.equal(blockedExpense.success, false);
    assert.match(blockedExpense.error, /awaiting manager/);
    assert.equal((await manager.get('S1:cash')).balance, 74);
    await assert.rejects(manager.get('S1:expense:blocked'), (error) => error.status === 404);
    const blockedTransaction = await transactionService.createTransaction(manager, { storeNo: 'S1', source: 'account', destination: 'customer', from: 'S1:cash', to: 'S1:customer', transType: 'withdraw', amount: 1 });
    assert.equal(blockedTransaction.success, false);
    assert.match(blockedTransaction.error, /awaiting manager/);
    // Sale creation is local-first (does not block on remote shift locks while local shift is open),
    // while confirming payment into the register drawer still enforces the central shift lease.
    const localSale = await saleService.createSale(manager, {
      _id: 'S1:sale:local-first',
      storeNo: 'S1',
      totalAmount: 1,
      items: [],
      paymentMethod: 'CASH',
      paid: false,
      paymentBreakdown: [{ method: 'CASH', accountId: 'S1:cash', amount: 1 }],
    });
    assert.equal(localSale.success, true, localSale.error);
    assert.equal((await manager.get('S1:sale:local-first'))._id, 'S1:sale:local-first');
    const blockedPayment = await saleService.updateSalePaidStatus(manager, { saleId: 'S1:sale:local-first', paidStatus: true });
    assert.equal(blockedPayment.success, false);
    assert.match(blockedPayment.error, /awaiting manager/);
  } finally { await destroy(); }
});
