const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ACCESS_VERSION,
  ACCESS_PRESETS,
  MODULE_IDS,
  MODULE_OPTIONS,
  can,
  canAccessRoute,
  canPerformOperation,
  getUiSections,
  hasModuleLevel,
  normalizeStaff,
} = require('../lib/rbac');

function staff(moduleAccess, extra = {}) {
  return normalizeStaff({
    _id: 'S1:staff:1',
    type: 'staff',
    state: 'Active',
    storeNo: 'S1',
    accessVersion: ACCESS_VERSION,
    accessPreset: 'custom',
    moduleAccess,
    ...extra,
  });
}

test('access levels enforce view, operate, and manage boundaries', () => {
  const seller = staff({ pos: 'operate' });
  assert.equal(hasModuleLevel(seller, MODULE_IDS.POS, 'view'), true);
  assert.equal(canPerformOperation(seller, 'createSale'), true);
  assert.equal(canPerformOperation(seller, 'getSalePaymentAccounts'), true);
  assert.equal(canPerformOperation(seller, 'getAllAccounts'), false);
  assert.equal(canPerformOperation(seller, 'updateSalePaidStatus'), false);
  assert.equal(canAccessRoute(seller, '/'), true);
  assert.equal(canAccessRoute(seller, '/cashier/sales'), false);

  const cashier = staff({ pos: 'manage' });
  assert.equal(canPerformOperation(cashier, 'updateSalePaidStatus'), true);
  assert.equal(canPerformOperation(cashier, 'getShiftSales'), true);
  assert.equal(canPerformOperation(cashier, 'getPendingSalesByMonth'), true);
  assert.equal(canPerformOperation(cashier, 'closeRegisterSession'), true);
  assert.equal(canPerformOperation(cashier, 'getRegisterSessionHistory'), true);
  assert.equal(canAccessRoute(cashier, '/cashier/shifts'), true);

  const approver = staff({ bookkeeping: 'manage' });
  assert.equal(canAccessRoute(approver, '/cashier/sales'), true);
  assert.equal(canPerformOperation(approver, 'getShiftSales'), true);
  assert.equal(canPerformOperation(approver, 'getPendingSalesByMonth'), true);
  assert.equal(canPerformOperation(approver, 'openRegisterSession'), false);

  const stockOperator = staff({ inventory: 'operate' });
  assert.equal(canAccessRoute(stockOperator, '/stock/agent'), true);
  assert.equal(canPerformOperation(stockOperator, 'getStockAgentReports'), true);
  assert.equal(canPerformOperation(stockOperator, 'getStockAgentSetup'), true);
  assert.equal(canPerformOperation(stockOperator, 'reconcileProductBatches'), false);
  assert.equal(canPerformOperation(stockOperator, 'printAuditSheets'), true);
  assert.equal(canPerformOperation(stockOperator, 'approveAudit'), false);
  const stockManager = staff({ inventory: 'manage' });
  assert.equal(canPerformOperation(stockManager, 'approveAudit'), true);
  assert.equal(canPerformOperation(stockManager, 'rejectAudit'), true);
  assert.equal(canPerformOperation(stockManager, 'reconcileProductBatches'), true);
});

test('embedded dependencies permit lookup but not module navigation or mutation', () => {
  const seller = staff({ pos: 'operate' });
  assert.equal(can(seller, 'product:read'), true);
  assert.equal(can(seller, 'customer:read'), true);
  assert.equal(canAccessRoute(seller, '/product'), false);
  assert.equal(canAccessRoute(seller, '/customers'), false);
  assert.equal(canPerformOperation(seller, 'addNewProduct'), false);
  assert.equal(canPerformOperation(seller, 'createCustomer'), false);
});

test('reports is read-only and unknown routes and operations fail closed', () => {
  const analyst = staff({ reports: 'view' });
  assert.equal(canAccessRoute(analyst, '/dashboard'), true);
  assert.equal(canPerformOperation(analyst, 'getSalesMetricsReport'), true);
  assert.equal(canPerformOperation(analyst, 'createExpense'), false);
  assert.equal(canAccessRoute(analyst, '/future-unregistered-page'), false);
  assert.equal(canPerformOperation(analyst, 'futureUnknownOperation'), false);
});

test('owner receives every module and protected settings regardless of stored grants', () => {
  const owner = staff({}, { isOwner: true, accessPreset: 'owner' });
  assert.equal(getUiSections(owner).length, MODULE_OPTIONS.length);
  assert.equal(canAccessRoute(owner, '/productStore'), true);
  assert.equal(canPerformOperation(owner, 'updateWholeSaler'), true);
  assert.deepEqual(owner.moduleAccess, ACCESS_PRESETS.owner.moduleAccess);
});

test('legacy roles receive conservative effective access during migration compatibility', () => {
  const legacy = normalizeStaff({ _id: 'legacy', state: 'Active', roles: ['seller', 'bookkeeper'] });
  assert.equal(hasModuleLevel(legacy, MODULE_IDS.POS, 'operate'), true);
  assert.equal(hasModuleLevel(legacy, MODULE_IDS.BOOKKEEPING, 'manage'), true);
  assert.equal(hasModuleLevel(legacy, MODULE_IDS.REPORTS, 'view'), true);
  assert.equal(canPerformOperation(legacy, 'approveReconciliationCase'), true);
});

test('register review requires manager Staff/Admin access and is independent of cashier privileges', () => {
  for (const actor of [staff({ pos: 'manage' }), staff({ bookkeeping: 'manage' }), staff({ inventory: 'manage' }), staff({ staff_admin: 'view' })]) {
    assert.equal(can(actor, 'register:review'), false);
    assert.equal(canPerformOperation(actor, 'getPendingRegisterClosures'), false);
    assert.equal(canPerformOperation(actor, 'approveRegisterClose'), false);
    assert.equal(canPerformOperation(actor, 'rejectRegisterClose'), false);
  }
  for (const actor of [staff({ staff_admin: 'operate' }), staff({ staff_admin: 'manage' }), staff({}, { isOwner: true })]) {
    assert.equal(can(actor, 'register:review'), true);
    assert.equal(canPerformOperation(actor, 'getPendingRegisterClosures'), true);
    assert.equal(canPerformOperation(actor, 'approveRegisterClose'), true);
    assert.equal(canPerformOperation(actor, 'rejectRegisterClose'), true);
    assert.equal(canPerformOperation(actor, 'getRegisterSessionHistory'), true);
    assert.equal(canAccessRoute(actor, '/cashier/shifts'), true);
    assert.ok(getUiSections(actor).some((section) => section.links.some((link) => link.pageLink === '/cashier/shifts')));
  }
});
