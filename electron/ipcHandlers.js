const { net } = require('electron');

function lazyService(modulePath) {
  let instance = null;
  return new Proxy({}, {
    get(_target, prop) {
      if (!instance) instance = require(modulePath);
      const value = instance[prop];
      return typeof value === 'function' ? value.bind(instance) : value;
    },
  });
}

// Keep core startup services lightweight; load feature modules on first IPC call
const staffService = require('./services/staffService');
const customerService = lazyService('./services/customerService');
const productService = lazyService('./services/productService');
const wholeSalerService = lazyService('./services/wholeSalerService');
const saleService = lazyService('./services/saleService');
const supplierService = lazyService('./services/supplierService');
const accountService = lazyService('./services/finance/accountService');
const expenseService = lazyService('./services/finance/expenseService');
const mpesaSmsService = lazyService('./services/finance/mpesaSmsService');
const transactionService = lazyService('./services/finance/transactionService');
const dashboardService = lazyService('./services/dashboardService');
const financeReport = lazyService('./services/finance/financeReportService');
const balanceSheet = lazyService('./services/finance/balanceSheetServices');
const reportService = lazyService('./services/reportService');
const message = lazyService('./services/messageService');
const expenseType = lazyService('./services/finance/expenseTypeService');
const aiAnalysis = lazyService('./services/aiAnalysisService');
const aiAssistant = lazyService('./services/aiAssistant');
const printerService = lazyService('./services/printerService');
const subscriptionService = lazyService('./services/subscriptionService');
const growthService = lazyService('./services/growthService');
const shawarmaService = lazyService('./services/shawarmaService');
const stockAuditService = lazyService('./services/stockAuditService');
const stockAgentService = lazyService('./services/stockAgentService');
const reconciliationService = lazyService('./services/reconciliationService');
const registerSessionService = lazyService('./services/registerSessionService');
const openaiAuth = lazyService('./services/openaiAuth');
const reminderService = lazyService('./services/reminderService');
const { acquireRegisterShift, recoverRegisterShift, runRegisterOperation, syncRegisterStoreFromCentral, getRegisterShiftControl, getSyncStatus, releaseRegisterShift, syncRegisterSessionFromCentral, takeOverRegisterShift, verifyRetainedStaffCredential } = require('./pouchSync')
const {
  can,
  getStaffRoles,
  isOperationAllowed,
  isMessageTaskAllowed,
} = require('../lib/rbac')

function checkNetworkConnection() {
  return new Promise((resolve) => {
    const request = net.request('https://www.google.com');
    request.on('response', () => {
      resolve(true);
    });
    request.on('error', () => {
      resolve(false);
    });
    request.end();
  });
}

function getApiBaseUrl() {
  return String(process.env.ADEEGO_API_URL || 'https://adeego.139-59-91-36.sslip.io').trim().replace(/\/+$/, '');
}

async function signInWholesalerOnline(name, passcode) {
  try {
    const response = await net.fetch(`${getApiBaseUrl()}/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: String(name || '').trim(),
        passcode: String(passcode || ''),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.wholesaler) {
      const detail = String(data.detail || data.message || 'Invalid credentials');
      return { success: false, error: detail || 'Invalid credentials' };
    }
    return {
      success: true,
      wholesaler: data.wholesaler,
      accessToken: data.access_token || null,
    };
  } catch (error) {
    return { success: false, error: 'Unable to contact the workspace authentication service.' };
  }
}

async function signInStaffOnline(phoneNumber, passcode, storeNo) {
  try {
    const response = await net.fetch(`${getApiBaseUrl()}/signin/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: String(phoneNumber || '').trim(),
        passcode: String(passcode || ''),
        storeNo: String(storeNo || '').trim(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.staff) {
      const detail = String(data.detail || data.message || 'Invalid credentials')
        .replace(/^An error occurred:\s*(?:401:\s*)?/i, '');
      return { success: false, error: detail || 'Invalid credentials' };
    }
    return {
      success: true,
      staff: data.staff,
      accessToken: data.access_token || null,
    };
  } catch (error) {
    return { success: false, error: 'Unable to contact the staff authentication service.' };
  }
}

function setupIpcHandlers(ipcMain, db, mainWindow) {
  let authContext = null;
  let apiAccessToken = null;

  const unauthorized = (scope) => ({
    success: false,
    error: `Unauthorized: your module access does not allow ${scope}.`
  });

  const getAuthenticatedStaff = async () => {
    if (!authContext?.staffId || !authContext?.storeNo) return null;
    const result = await staffService.getActiveStaffById(db, authContext.staffId, authContext.storeNo);
    if (!result.success) {
      authContext = null;
      return null;
    }
    return result.staff;
  };

  const canUseStore = (staff, storeNo) => Boolean(staff && String(staff.storeNo) === String(storeNo));

  const canUpdateOwnProfile = async (authenticatedStaff, nextStaff) => {
    if (!authenticatedStaff || !nextStaff || nextStaff._id !== authenticatedStaff._id) {
      return false;
    }

    try {
      const current = await db.get(nextStaff._id);
      const currentRoles = getStaffRoles(current).join(',');
      const nextRoles = getStaffRoles(nextStaff).join(',');
      const currentAccess = JSON.stringify(current.moduleAccess || {});
      const nextAccess = JSON.stringify(nextStaff.moduleAccess || {});

      return currentRoles === nextRoles
        && currentAccess === nextAccess
        && current.accessPreset === nextStaff.accessPreset
        && Boolean(current.isOwner) === Boolean(nextStaff.isOwner)
        && Number(current.salary || 0) === Number(nextStaff.salary || 0);
    } catch (error) {
      return false;
    }
  };

  ipcMain.handle('get-online-status', async () => {
    return checkNetworkConnection();
  });

  ipcMain.handle('get-sync-status', async () => {
    return getSyncStatus();
  });

  ipcMain.handle('openai-auth-status', async () => {
    return openaiAuth.getOpenAIAuthStatus();
  });

  ipcMain.handle('openai-auth-login', async () => {
    return openaiAuth.loginWithOpenAIOAuth();
  });

  ipcMain.handle('openai-auth-logout', async () => {
    openaiAuth.logoutOpenAI();
    return openaiAuth.getOpenAIAuthStatus();
  });

  ipcMain.handle('sign-in-wholesaler', async (event, name, passcode) => {
    const result = await signInWholesalerOnline(name, passcode);
    if (result.success && result.accessToken) {
      apiAccessToken = result.accessToken;
    }
    return result.success
      ? { success: true, wholesaler: result.wholesaler }
      : result;
  });

  ipcMain.handle('mpesa-stk-push', async (event, payload) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!can(authenticatedStaff, 'pos:sell')) {
      return unauthorized('M-Pesa STK push');
    }
    try {
      const response = await net.fetch(`${getApiBaseUrl()}/mpesa/stk-push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiAccessToken ? { Authorization: `Bearer ${apiAccessToken}` } : {}),
        },
        body: JSON.stringify(payload || {}),
      });
      const data = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      return { ok: false, status: 0, error: 'Network error contacting M-Pesa service.' };
    }
  });

  ipcMain.handle('mpesa-check-status', async (event, checkoutId) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!can(authenticatedStaff, 'pos:sell')) {
      return unauthorized('M-Pesa transaction status');
    }
    const safeId = encodeURIComponent(String(checkoutId || '').trim());
    if (!safeId) {
      return { ok: false, status: 400, error: 'Checkout request ID is required.' };
    }
    try {
      const response = await net.fetch(`${getApiBaseUrl()}/mpesa/transaction/${safeId}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...(apiAccessToken ? { Authorization: `Bearer ${apiAccessToken}` } : {}),
        },
      });
      const data = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      return { ok: false, status: 0, error: 'Network error checking M-Pesa transaction status.' };
    }
  });

  ipcMain.handle('set-authenticated-staff', async (event, staffOrId, requestedStoreNo) => {
    if (!staffOrId) {
      authContext = null;
      return { success: true };
    }
    const staffId = typeof staffOrId === 'string' ? staffOrId : staffOrId._id;
    const storeNo = requestedStoreNo || (typeof staffOrId === 'object' ? staffOrId.storeNo : '');
    if (!authContext || authContext.staffId !== staffId || String(authContext.storeNo) !== String(storeNo)) {
      return { success: false, error: 'Sign in is required to establish a staff session' };
    }
    const migration = await staffService.migrateStoreStaffAccess(db, storeNo);
    if (!migration.success) return migration;
    const result = await staffService.getActiveStaffById(db, staffId, storeNo);
    if (!result.success) {
      authContext = null;
      return result;
    }
    authContext = { staffId: result.staff._id, storeNo: result.staff.storeNo };
    return { success: true, staff: result.staff };
  });

  ipcMain.handle('sign-in-staff', async (event, phoneNumber, passcode, storeNo) => {
    let result = await staffService.signInStaff(db, phoneNumber, passcode, storeNo);
    if (result.success) {
      // Opportunistically obtain a fresh API bearer token in the background if online
      signInStaffOnline(phoneNumber, passcode, storeNo)
        .then((online) => {
          if (online.success && online.accessToken) apiAccessToken = online.accessToken;
        })
        .catch(() => null);
    } else {
      const online = await signInStaffOnline(phoneNumber, passcode, storeNo);
      if (online.success) {
        if (online.accessToken) apiAccessToken = online.accessToken;
        const remoteStoreNo = online.staff.storeNo || String(online.staff._id || '').split(':')[0];
        if (String(remoteStoreNo) !== String(storeNo)) {
          return { success: false, error: 'This staff account belongs to another store.' };
        }
        const migration = await staffService.migrateStoreStaffAccess(db, storeNo);
        if (!migration.success) return migration;
        const local = await staffService.getActiveStaffById(db, online.staff._id, storeNo);
        if (!local.success) {
          return { success: false, error: 'Login succeeded, but this staff account has not synced to this device yet.' };
        }
        result = { success: true, staff: local.staff, migration };
      } else {
        const retained = await verifyRetainedStaffCredential(storeNo, phoneNumber, passcode).catch(() => ({ success: false }));
        if (retained.success) {
          const restored = await staffService.restoreMissingStaffPasscode(db, retained.staffId, storeNo, passcode);
          result = restored.success
            ? await staffService.signInStaff(db, phoneNumber, passcode, storeNo)
            : restored;
        } else {
          result = online;
        }
      }
    }
    if (result.success && result.staff) {
      authContext = { staffId: result.staff._id, storeNo: result.staff.storeNo };
    }
    return result;
  });

  ipcMain.handle('search-customers', async (event, name, storeNo) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!canUseStore(authenticatedStaff, storeNo) || !can(authenticatedStaff, 'customer:read')) {
      return unauthorized('customer search');
    }
    return customerService.searchCustomers(db, name, storeNo);
  });

  ipcMain.handle('search-products', async (event, searchTerm, storeNo) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!canUseStore(authenticatedStaff, storeNo) || !can(authenticatedStaff, 'product:read')) {
      return unauthorized('product search');
    }
    return productService.searchProducts(db, searchTerm, storeNo);
  });

  ipcMain.handle('search-variants', async (event, searchTerm, storeNo) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!canUseStore(authenticatedStaff, storeNo) || !can(authenticatedStaff, 'product:read')) {
      return unauthorized('variant search');
    }
    return productService.searchVariants(db, searchTerm, storeNo);
  });

  ipcMain.handle('search-css', async (event, searchTerm, type, storeNo) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!canUseStore(authenticatedStaff, storeNo) || (!can(authenticatedStaff, 'finance:read') && !can(authenticatedStaff, 'customer:read'))) {
      return unauthorized('finance/customer search');
    }
    return transactionService.searchCSS(db, searchTerm, type, storeNo);
  });

  ipcMain.on('aiAnalysis-start', async (event, metrics) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!can(authenticatedStaff, 'report:read')) {
      event.reply('aiAnalysis-error', { error: 'Reports access is required for AI analysis' });
      return;
    }
    aiAnalysis.aiAnalysis(event, metrics, db)
      .then(() => {
        event.reply('aiAnalysis-data', { done: true });
      })
      .catch(error => {
        event.reply('aiAnalysis-error', error);
      });
  });

  // AI Assistant chat
  ipcMain.on('ai-assistant-chat', async (event, { sessionId, message, storeContext, settings }) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!can(authenticatedStaff, 'assistant:use')) {
      event.reply('ai-assistant-error', { error: 'Your module access does not include the AI assistant' });
      return;
    }
    const effectiveStoreNo = authenticatedStaff.storeNo;
    aiAssistant.chat(sessionId, message, db, effectiveStoreNo, 'in-app', {
      onChunk: (chunk) => event.reply('ai-assistant-chunk', { chunk }),
      onToolCall: (toolName) => event.reply('ai-assistant-tool', { toolName }),
      onComplete: () => event.reply('ai-assistant-done', { done: true }),
      onError: (error) => event.reply('ai-assistant-error', { error }),
    }, { ...(storeContext || {}), storeNo: effectiveStoreNo }, settings || {}).catch(error => {
      event.reply('ai-assistant-error', { error: error.message });
    });
  });

  ipcMain.handle('ai-assistant-clear', async (event, sessionId) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    if (!can(authenticatedStaff, 'assistant:use')) return unauthorized('AI assistant');
    return aiAssistant.clearConversation(sessionId);
  });

  ipcMain.handle('message', async(event, sms, ...args) => {
    const authenticatedStaff = await getAuthenticatedStaff();
    const requestedStoreNo = sms === 'getAllMessages' ? args[0] : args[0]?.storeNo;
    if ((requestedStoreNo && !canUseStore(authenticatedStaff, requestedStoreNo)) || !isMessageTaskAllowed(authenticatedStaff, sms)) {
      return unauthorized(`message task "${sms}"`);
    }
    switch (sms) {
      case 'getAllMessages':
        return message.getAllMessages(db, args[0]);
      case 'updateMessage':
        return message.updateMessage(db, args[0])
      default:
        throw new Error(`Unknown message sms: ${sms}`);
    }
  });

  ipcMain.handle('realm-operation', async (event, operation, ...args) => {
    console.log(`[IPC] realm-operation called: ${operation}`);
    let authenticatedStaff = await getAuthenticatedStaff();
    const isBootstrapOperation = !authenticatedStaff && (
      operation === 'createWholeSaler'
      || (operation === 'createStaff' && getStaffRoles(args[0]).includes('admin'))
    );

    if (!isBootstrapOperation && !isOperationAllowed(authenticatedStaff, operation)) {
      if (!(operation === 'updateStaff' && await canUpdateOwnProfile(authenticatedStaff, args[0]))) {
        return unauthorized(`operation "${operation}"`);
      }
    }
    const executeOperation = async () => {
    switch (operation) {
      case 'getShawarmaSettings':
      case 'getShawarmaDashboard':
      case 'saveShawarmaMenu':
      case 'saveShawarmaTargets': {
        const payload = args[0] || {};
        if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('accessing another store Shawarma section');
        return shawarmaService[operation](db, payload, authenticatedStaff);
      }
      case 'createCustomer':
        return customerService.createCustomer(db, args[0]);
      case 'updateCustomer':
        return customerService.updateCustomer(db, args[0]);
      case 'deleteCustomer':
        return customerService.deleteCustomer(db, args[0]);
      case 'getAllCustomers':
        return customerService.getAllCustomers(db, args[0]);
      case 'getCustomerCreditOverview':
        return customerService.getCustomerCreditOverview(db, args[0]);
      case 'getCustomerById':
        return customerService.getCustomerById(db, args[0]);
      case 'getTodayCreditSales':
        return customerService.getTodayCreditSales(db, args[0]);
      case 'getTodayCustomerTransactions':
        return customerService.getTodayCustomerTransactions(db, args[0]);
      case 'getCustomerLedger':
        return customerService.getCustomerLedger(db, args[0], args[1], args[2], args[3]);
      case 'getCustomerAging':
        return customerService.getCustomerAging(db, args[0], args[1]);
      case 'getAllProducts':
        return productService.getAllProducts(db, args[0]);
      case 'getAllVariants':
        return productService.getAllVariants(db, args[0]);
      case 'getSaleItemsByProductId':
        return productService.getSaleItemsByProductId(db, args[0], args[1]);
      case 'getProductById':
        return productService.getProductById(db, args[0]);
      case 'updateProduct':
        return productService.updateProduct(db, args[0]);
      case 'addNewVariant':
        return productService.addNewVariant(db, args[0], args[1])
      case 'updateVariant':
        return productService.updateVariant(db, args[0], args[1], args[2])
      case 'removeVariant':
        return productService.removeVariant(db, args[0], args[1])
      case 'addNewProduct':
        return productService.addNewProduct(db, args[0]);
      case 'archiveProduct':
        return productService.archiveProduct(db, args[0]);
      case 'getExpiringProducts':
        return productService.getExpiringProducts(db, args[0], args[1]);
      case 'getStockAgentReports':
        if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing another store stock-agent reports');
        return stockAgentService.getStockAgentReports(db, args[0], args[1]);
      case 'getStockAgentSetup':
        if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing another store stock-agent setup');
        return stockAgentService.getStockAgentSetup(db, args[0]);
      case 'removeBatch':
        return productService.removeBatch(db, args[0], args[1]);
      case 'reconcileProductBatches':
        return productService.reconcileProductBatches(db, args[0], args[1], authenticatedStaff);
      case 'restockProducts':
        {
          const payload = Array.isArray(args[0]) ? { products: args[0], storeNo: authenticatedStaff.storeNo } : args[0];
          if (!payload || String(payload.storeNo || authenticatedStaff.storeNo) !== String(authenticatedStaff.storeNo)) {
            return unauthorized('restocking products for another store');
          }
          return productService.restockProducts(db, payload.products || []);
        }
      case 'createSale':
        if (!canUseStore(authenticatedStaff, args[0]?.storeNo)) return unauthorized('creating a sale for another store');
        return saleService.createSale(db, args[0], mainWindow, authenticatedStaff);
      case 'previewReconciliation':
        return reconciliationService.previewReconciliation(db, args[0]);
      case 'createReconciliationCase':
        return reconciliationService.createReconciliationCase(db, { ...args[0], initiatedBy: authenticatedStaff });
      case 'approveReconciliationCase':
        return reconciliationService.approveReconciliationCase(db, args[0], authenticatedStaff, mainWindow);
      case 'rejectReconciliationCase':
        return reconciliationService.rejectReconciliationCase(db, args[0], authenticatedStaff, args[2] || args[1]);
      case 'getReconciliationCases':
        return reconciliationService.getReconciliationCases(db, args[0], args[1]);
      case 'getReconciliationBySource':
        return reconciliationService.getReconciliationBySource(db, args[0], args[1], args[2]);
      case 'archiveSale':
        return saleService.archiveSale(db, args[0]);
      case 'getCashierSales':
        return saleService.getCashierSales(db, args[0].storeNo, args[0].staffId);
      case 'getShiftSales':
        if (!canUseStore(authenticatedStaff, args[0]?.storeNo)) return unauthorized('viewing sales for another store');
        return saleService.getShiftSales(db, args[0].storeNo, args[0].registerSessionId);
      case 'getTodaySalesByPaidStatus':
        return saleService.getTodaySalesByPaidStatus(db, args[0].storeNo, args[0].paidStatus);
      case 'getUnpaidSalesBeforeToday':
        return saleService.getUnpaidSalesBeforeToday(db, args[0]);
      case 'getPendingSalesByMonth':
        if (!canUseStore(authenticatedStaff, args[0]?.storeNo)) return unauthorized('viewing pending sales for another store');
        return saleService.getPendingSalesByMonth(db, args[0].storeNo, args[0].referenceDate);
      case 'updateSalePaidStatus':
        return saleService.updateSalePaidStatus(db, args[0], authenticatedStaff);
      case 'createSupplier':
        return supplierService.createSupplier(db, args[0]);
      case 'createInvoice':
        return supplierService.createInvoice(db, args[0]);
      case 'getInvoices':
        return supplierService.getInvoices(db, args[0]);
      case 'getTodayInvoices':
        return supplierService.getTodayInvoices(db, args[0]);
      case 'getInvoiceById':
        return supplierService.getInvoiceById(db, args[0]);
      case 'getTodaySupplierTransactions':
        return supplierService.getTodaySupplierTransactions(db, args[0]);
      case 'getAllSuppliers':
        return supplierService.getAllSuppliers(db, args[0]);
      case 'getSupplierById':
        return supplierService.getSupplierById(db, args[0]);
      case 'getSupplierStatement':
        return supplierService.getSupplierStatement(db, args[0], args[1]);
      case 'updateSupplier':
        return supplierService.updateSupplier(db, args[0]);
      case 'archiveSupplier':
        return supplierService.archiveSupplier(db, args[0]);
      case 'createAccount':
        return accountService.createAccount(db, args[0]);
      case 'getAllAccounts':
        return accountService.getAllAccounts(db, args[0]);
      case 'getSalePaymentAccounts':
        if (!canUseStore(authenticatedStaff, args[0]?.storeNo)) return unauthorized('viewing payment methods for another store');
        return accountService.getSalePaymentAccounts(db, args[0]);
      case 'getAccountById':
        return accountService.getAccountById(db, args[0]);
      case 'updateAccount':
        return accountService.updateAccount(db, args[0]);
      case 'archiveAccount':
        return accountService.archiveAccount(db, args[0]);
      case 'createExpense':
        return expenseService.createExpense(db, { ...(args[0] || {}), storeNo: authenticatedStaff.storeNo }, authenticatedStaff);
      case 'getAllExpenses':
        return expenseService.getAllExpenses(db, args[0]);
      case 'getExpenseById':
        return expenseService.getExpenseById(db, args[0]);
      case 'updateExpense':
        return expenseService.updateExpense(db, args[0]);
      case 'archiveExpense':
        return expenseService.archiveExpense(db, args[0]);
      case 'getMpesaSmsLedger': {
        const targetStore = args[0];
        if (!canUseStore(authenticatedStaff, targetStore)) return unauthorized('viewing M-Pesa SMS ledger for another store');
        return mpesaSmsService.getMpesaSmsLedger(db, targetStore, args[1] || {});
      }
      case 'getMpesaSmsRules': {
        const targetStore = args[0];
        if (!canUseStore(authenticatedStaff, targetStore)) return unauthorized('viewing M-Pesa SMS rules for another store');
        return mpesaSmsService.getMpesaSmsRules(db, targetStore);
      }
      case 'updateMpesaSmsCategory': {
        const payload = args[0] || {};
        if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('categorizing M-Pesa SMS for another store');
        return mpesaSmsService.updateMpesaSmsCategory(db, authenticatedStaff.storeNo, payload, authenticatedStaff);
      }
      case 'postMpesaSmsAsExpense': {
        const payload = args[0] || {};
        if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('posting M-Pesa expense for another store');
        return mpesaSmsService.postMpesaSmsAsExpense(db, authenticatedStaff.storeNo, payload, authenticatedStaff);
      }
      case 'deleteMpesaSmsRule': {
        const payload = typeof args[0] === 'object' ? (args[0] || {}) : { storeNo: args[0], ruleId: args[1] };
        if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('deleting M-Pesa SMS rules for another store');
        return mpesaSmsService.deleteMpesaSmsRule(db, authenticatedStaff.storeNo, payload.ruleId);
      }
      case 'createTransaction':
        return transactionService.createTransaction(db, { ...(args[0] || {}), storeNo: authenticatedStaff.storeNo }, authenticatedStaff);
      case 'getAllTransactions':
        return transactionService.getAllTransactions(db, args[0]);
      case 'getTodayTransactions':
        return transactionService.getTodayTransactions(db, args[0]);
      case 'getTransactionById':
        return transactionService.getTransactionById(db, args[0]);
      case 'updateTransaction':
        return transactionService.updateTransaction(db, args[0]);
      case 'archiveTransaction':
        return transactionService.archiveTransaction(db, args[0]);
      case 'getCustomerSales':
        return customerService.getCustomerSales(db, args[0], args[1], args[2], args[3]);
      case 'getSaleProducts':
        return saleService.getSaleProducts(db, ...args).map(product => product.toJSON());
      case 'getSalesByPaymentMethod':
        return saleService.getSalesByPaymentMethod(db, args[0], args[1], args[2]);
      case 'getTotalSales':
        return saleService.getTotalSales(db, args[0], args[1], args[2]);
      case 'getAverageTransactionValue':
        return saleService.getAverageTransactionValue(db, args[0], args[1], args[2]);
      case 'getSalesByCategory':
        return saleService.getSalesByCategory(db, args[0], args[1], args[2]);
      case 'getTopSellingItems':
        return saleService.getTopSellingItems(db, args[0], args[1], args[2], args[3]);
      case 'getGrossProfitMargin':
        return saleService.getGrossProfitMargin(db, args[0], args[1], args[2]);
      case 'createWholeSaler':
        return wholeSalerService.createWholeSaler(db, args[0]);
      case 'updateWholeSaler':
        return wholeSalerService.updateWholeSaler(db, args[0]);
      case 'deleteWholeSaler':
        return wholeSalerService.deleteWholeSaler(db, args[0]);
      case 'getWholeSalerById':
        return wholeSalerService.getWholeSalerById(db, args[0]);
      case 'getAllWholeSalers':
        return wholeSalerService.getAllWholeSalers(db);
      case 'createStaff':
        {
          const result = await staffService.createStaff(
            db,
            isBootstrapOperation ? { ...args[0], isOwner: true, accessPreset: 'owner' } : args[0],
            authenticatedStaff
          );
          if (isBootstrapOperation && result.success) authContext = { staffId: result.staff._id, storeNo: result.staff.storeNo };
          return result;
        }
      case 'updateStaff':
        return staffService.updateStaff(db, args[0], authenticatedStaff);
      case 'archiveStaff':
        return staffService.archiveStaff(db, args[0], authenticatedStaff);
      case 'getStaffById':
        return staffService.getStaffById(db, args[0], authenticatedStaff.storeNo);
      case 'getAllStaff':
        return staffService.getAllStaff(db, authenticatedStaff.storeNo);
      case 'getTotalSalesRevenueAndProfit':
        return saleService.getTotalSalesRevenueAndProfit(db, args[0], args[1], args[2]);
      case 'getTopCustomers':
        return saleService.getTopCustomers(db, args[0], args[1], args[2], args[3]);
      case 'getAllSalesBetweenDates':
        return saleService.getAllSalesBetweenDates(db, args[0], args[1], args[2]);
      case 'getFailedSalesBetweenDates':
        return saleService.getFailedSalesBetweenDates(db, args[0], args[1], args[2]);
      case 'getSaleById':
        return saleService.getSaleById(db, args[0]);
      case 'getSalesMetricsReport':
        return reportService.getSalesMetricsReport(db, args[0], args[1], args[2] || authenticatedStaff?.storeNo);
      case 'getExpensesReport':
        return reportService.getExpensesReport(db, args[0], args[1], args[2] || authenticatedStaff?.storeNo);
      case 'getDailySalesReport':
        return reportService.getDailySalesReport(db, args[0], args[1], args[2] || authenticatedStaff?.storeNo);
      case 'getTransactionMetricsReport':
        return reportService.getTransactionMetricsReport(db, args[0], args[1], args[2] || authenticatedStaff?.storeNo);
      case 'getTodaysSalesMetrics':
        return dashboardService.getTodaysSalesMetrics(db, args[0]);
      case 'getTodaysExpenses':
        return dashboardService.getTodaysExpenses(db, args[0]);
      case 'getHourlySalesData':
        return dashboardService.getHourlySalesData(db, args[0]);
      case 'transactionMetrics':
        return dashboardService.transactionMetrics(db, args[0]);
      case 'getRegisterSession':
        {
          if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing a register shift for another store');
          const centralControl = await recoverRegisterShift(db, args[0]).catch(() => getRegisterShiftControl(args[0]).catch(() => null));
          if (centralControl?.sessionId) await syncRegisterSessionFromCentral(db, centralControl.sessionId).catch(() => null);
          const status = await registerSessionService.getRegisterSession(db, args[0], args[1], authenticatedStaff);
          return { ...status, centralControl };
        }
      case 'getRegisterSessionHistory':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('viewing shift history for another store');
          return registerSessionService.getRegisterSessionHistory(db, payload);
        }
      case 'openRegisterSession':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('opening a shift for another store');
          let lock;
          try {
            lock = await acquireRegisterShift(payload.storeNo, {
              id: authenticatedStaff._id,
              name: `${authenticatedStaff.firstName || ''} ${authenticatedStaff.lastName || ''}`.trim(),
            });
          } catch (error) {
            return { success: false, error: error.message };
          }
          if (!lock.success && lock.control?.sessionId) {
            let localSession = await db.get(lock.control.sessionId).catch(() => null);
            if (localSession?.status === 'closed') {
              await releaseRegisterShift(payload.storeNo, lock.control.sessionId, localSession.countedBalances).catch(() => null);
              lock = await acquireRegisterShift(payload.storeNo, { id: authenticatedStaff._id, name: `${authenticatedStaff.firstName || ''} ${authenticatedStaff.lastName || ''}`.trim() }).catch((error) => ({ success: false, error: error.message }));
            } else if (lock.control.cashier?.id === authenticatedStaff._id) {
              if (!localSession) {
                await syncRegisterSessionFromCentral(db, lock.control.sessionId).catch(() => null);
                localSession = await db.get(lock.control.sessionId).catch(() => null);
              }
              if (localSession?.status === 'open') {
                return registerSessionService.getRegisterSession(db, payload.storeNo, null, authenticatedStaff);
              }
              if (!localSession) {
                return registerSessionService.openRegisterSession(db, { ...payload, sessionId: lock.control.sessionId }, authenticatedStaff);
              }
            }
          }
          if (!lock.success) return lock;
          const opened = await registerSessionService.openRegisterSession(db, { ...payload, sessionId: lock.sessionId }, authenticatedStaff);
          if (!opened.success) {
            await releaseRegisterShift(payload.storeNo, lock.sessionId, null).catch(() => null);
          }
          return opened;
        }
      case 'takeOverRegisterSession':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('taking over a shift for another store');
          const reason = String(payload.reason || '').trim();
          if (!reason) return { success: false, error: 'An emergency takeover reason is required.' };
          try {
            await takeOverRegisterShift(payload.storeNo, payload.sessionId, {
              id: authenticatedStaff._id,
              name: `${authenticatedStaff.firstName || ''} ${authenticatedStaff.lastName || ''}`.trim(),
            }, reason);
          } catch (error) {
            return { success: false, error: error.message };
          }
          return registerSessionService.takeOverRegisterSession(db, payload, authenticatedStaff);
        }
      case 'previewRegisterClose':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('checking a shift for another store');
          return registerSessionService.previewRegisterClose(db, payload, authenticatedStaff);
        }
      case 'updateRegisterSettings':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('changing register settings for another store');
          return registerSessionService.updateRegisterSettings(db, payload, authenticatedStaff);
        }
      case 'closeRegisterSession':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('closing a shift for another store');
          return registerSessionService.closeRegisterSession(db, payload, authenticatedStaff);
        }
      case 'getPendingRegisterClosures':
        {
          const payload = args[0] || {};
          if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('reviewing another store');
          await syncRegisterStoreFromCentral(db, payload.storeNo);
          return registerSessionService.getPendingRegisterClosures(db, payload, await getAuthenticatedStaff());
        }
      case 'approveRegisterClose':
        return registerSessionService.approveRegisterClose(db, args[0], authenticatedStaff);
      case 'rejectRegisterClose':
        return registerSessionService.rejectRegisterClose(db, args[0], authenticatedStaff);
      case 'incomeStatement':
        return financeReport.incomeStatement(db, args[0], args[1], args[2]);
      case 'getMonthlyProfitLoss':
        return financeReport.getMonthlyProfitLoss(db, args[0]);
      case 'getAccountStatement':
        return financeReport.getAccountStatement(db, args[0], args[1], args[2]);
      case 'getBalanceSheet':
        return financeReport.getBalanceSheet(db, args[0], args[1]);
      case 'getChartOfAccounts':
        return financeReport.getChartOfAccounts(db, args[0], args[1]);
      case 'getTrialBalance':
        return financeReport.getTrialBalance(db, args[0], args[1], args[2]);
      case 'getGeneralLedger':
        return financeReport.getGeneralLedger(db, args[0]);
      case 'getFinanceLedgerHealth':
        return financeReport.getFinanceLedgerHealth(db, args[0]);
      case 'previewFinanceLedgerBackfill':
        return financeReport.previewFinanceLedgerBackfill(db, args[0]);
      case 'runFinanceLedgerBackfill':
        return financeReport.runFinanceLedgerBackfill(db, args[0]);
      case 'createBalanceSheetEntry':
        return balanceSheet.createBalanceSheetEntry(db, args[0]);
      case 'getAllBalanceSheets':
        return balanceSheet.getAllBalanceSheets(db, args[0]);
      case 'getBalanceSheetById':
        return balanceSheet.getBalanceSheetById(db, args[0]);
      case 'archiveBalanceSheet':
        return balanceSheet.archiveBalanceSheet(db, args[0]);
      case 'updateBalanceSheet':
        return balanceSheet.updateBalanceSheet(db, args[0]);
      case 'createExpenseType':
        return expenseType.createExpenseType(db, args[0]);
      case 'getAllExpenseTypes':
        return expenseType.getAllExpenseTypes(db, args[0]);
      case 'getExpenseTypeById':
        return expenseType.getExpenseTypeById(db, args[0]);
      case 'updateExpenseType':
        return expenseType.updateExpenseType(db, args[0]);
      case 'archiveExpenseType':
        return expenseType.archiveExpenseType(db, args[0]);
      case 'printReceipt':
        // args[0] should be the sale object to print
        return printerService.printReceipt(args[0]);

      // Adeego Plus Subscription Operations
      case 'getAllSubscriptions':
        return subscriptionService.getAllSubscriptions(db, args[0]);
      case 'addSubscription':
        return subscriptionService.addSubscription(db, args[0]);
      case 'updateSubscription':
        return subscriptionService.updateSubscription(db, args[0]);
      case 'deleteSubscription':
        return subscriptionService.deleteSubscription(db, args[0]);
      case 'getTodayDeliveries':
        return subscriptionService.getTodayDeliveries(db, args[0], args[1]);
      case 'updateDeliveryStatus':
        return subscriptionService.updateDeliveryStatus(db, args[0]);
      case 'getSubscriptionById':
        return subscriptionService.getSubscriptionById(db, args[0]);
      case 'getCustomerSubscriptions':
        return subscriptionService.getCustomerSubscriptions(db, args[0], args[1]);
      case 'getDeliveryHistory':
        return subscriptionService.getDeliveryHistory(db, args[0]);
      case 'getSubscriptionStats':
        return subscriptionService.getSubscriptionStats(db, args[0]);
      case 'searchSubscriptions':
        return subscriptionService.searchSubscriptions(db, args[0], args[1]);
      case 'searchCustomers':
        return customerService.searchCustomers(db, args[0], args[1]);
      
      // Growth Analytics Operations
      case 'getMonthlySalesData':
        return growthService.getMonthlySalesData(db, args[0], args[1], args[2]);
      case 'getWeeklySalesGrowth':
        return growthService.getWeeklySalesGrowth(db, args[0], args[1], args[2]);
      case 'getAverageOrderValue':
        return growthService.getAverageOrderValue(db, args[0], args[1], args[2]);
      case 'getWeeklySalesBarData':
        return growthService.getWeeklySalesBarData(db, args[0], args[1], args[2]);
      case 'getTopPerformingProducts':
        return growthService.getTopPerformingProducts(db, args[0], args[1], args[2], args[3]);
      case 'getWeeklyGrossMargin':
        return growthService.getWeeklyGrossMargin(db, args[0], args[1], args[2]);
      case 'getGrowthMetrics':
        return growthService.getGrowthMetrics(db, args[0]);
      case 'getWeeklyStockoutRate':
        return growthService.getWeeklyStockoutRate(db, args[0]);
      case 'getMonthlyStockoutRate':
        return growthService.getMonthlyStockoutRate(db, args[0]);

      // Stock Audit Operations
      case 'createAudit':
        return stockAuditService.createAudit(db, args[0], authenticatedStaff);
      case 'getDailyAudit':
        if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing an audit for another store');
        return stockAuditService.getDailyAudit(db, args[0]);
      case 'printAuditSheets':
        {
          const auditResult = await stockAuditService.getAudit(db, args[0]);
          if (!auditResult.success) return auditResult;
          if (String(auditResult.audit.storeNo) !== String(authenticatedStaff.storeNo)) {
            return unauthorized('printing an audit for another store');
          }
          const printResult = await printerService.printAuditSheets(auditResult.audit);
          if (!printResult.success) return printResult;
          const marked = await stockAuditService.markAuditPrinted(db, args[0]);
          return marked.success
            ? { ...printResult, audit: marked.audit }
            : { ...printResult, audit: auditResult.audit, warning: `Sheets printed, but print history was not updated: ${marked.error}` };
        }
      case 'submitAudit':
        return stockAuditService.submitAudit(db, args[0], args[1], authenticatedStaff);
      case 'approveAudit':
        return stockAuditService.approveAudit(db, args[0], authenticatedStaff);
      case 'rejectAudit':
        return stockAuditService.rejectAudit(db, args[0], args[1], authenticatedStaff);
      case 'getAudit':
        {
          const result = await stockAuditService.getAudit(db, args[0]);
          if (result.success && !canUseStore(authenticatedStaff, result.audit.storeNo)) return unauthorized('viewing an audit for another store');
          return result;
        }
      case 'getAuditHistory':
        if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing audit history for another store');
        return stockAuditService.getAuditHistory(db, args[0], args[1]);
      case 'getAuditSummary':
        if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing audit summaries for another store');
        return stockAuditService.getAuditSummary(db, args[0]);
      case 'getOpenAudits':
        if (!canUseStore(authenticatedStaff, args[0])) return unauthorized('viewing audits for another store');
        return stockAuditService.getOpenAudits(db, args[0]);

      // Personal Reminder Operations
      case 'createReminder':
        return reminderService.createReminder(db, args[0]);
      case 'getMyReminders':
        return reminderService.getMyReminders(db, args[0]);
      case 'updateReminder':
        return reminderService.updateReminder(db, args[0]);
      case 'completeReminder':
        return reminderService.completeReminder(db, args[0]);
      case 'archiveReminder':
        return reminderService.archiveReminder(db, args[0]);
      case 'snoozeReminder':
        return reminderService.snoozeReminder(db, args[0]);
      
      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
    };
    const executeSecuredOperation = async () => {
      // The lease pulls central revisions, including staff revocations, before executing.
      authenticatedStaff = await getAuthenticatedStaff();
      if (!authenticatedStaff || !isOperationAllowed(authenticatedStaff, operation)) return unauthorized(`operation "${operation}"`);
      return executeOperation();
    };
    try {
      const lifecycle = ['openRegisterSession', 'takeOverRegisterSession', 'previewRegisterClose', 'closeRegisterSession', 'approveRegisterClose', 'rejectRegisterClose', 'updateRegisterSettings'];
      if (lifecycle.includes(operation)) {
        const payload = args[0] || {};
        if (!canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('changing a shift for another store');
        const review = ['approveRegisterClose', 'rejectRegisterClose'].includes(operation);
        return await runRegisterOperation(db, {
          storeNo: payload.storeNo, sessionId: ['openRegisterSession', 'updateRegisterSettings'].includes(operation) ? undefined : payload.sessionId,
          actorId: authenticatedStaff._id,
          requireOwner: ['previewRegisterClose', 'closeRegisterSession'].includes(operation),
          statuses: operation === 'updateRegisterSettings' ? ['closed', 'open', 'pending_approval'] : review ? ['pending_approval'] : operation === 'openRegisterSession' ? ['closed', 'open'] : operation === 'closeRegisterSession' ? ['open', 'closing'] : ['open'],
        }, executeSecuredOperation);
      }
      // createSale runs local-first against local PouchDB and syncs in the background via live pouchSync.
      // Payment confirmation, cashier cash/M-Pesa mutations, and shift lifecycle remain centrally leased.
      const registerWrites = ['updateSalePaidStatus', 'archiveSale', 'createExpense', 'updateExpense', 'archiveExpense', 'postMpesaSmsAsExpense', 'createTransaction', 'updateTransaction', 'archiveTransaction', 'approveReconciliationCase', 'updateAccount', 'archiveAccount'];
      if (registerWrites.includes(operation)) {
        let payload = typeof args[0] === 'object' ? args[0] : {};
        const id = typeof args[0] === 'string' ? args[0] : payload.saleId || payload._id;
        const existing = id ? await db.get(id).catch((error) => error.status === 404 ? null : Promise.reject(error)) : null;
        if (existing && !canUseStore(authenticatedStaff, existing.storeNo)) return unauthorized('changing another store record');
        payload = { ...(existing || {}), ...payload };
        let touchesRegister = ['updateSalePaidStatus', 'archiveSale'].includes(operation);
        if (operation === 'postMpesaSmsAsExpense' && !payload.accountId) {
          const defaultMpesaAccount = await mpesaSmsService.resolveMpesaAccount(db, authenticatedStaff.storeNo);
          if (defaultMpesaAccount?._id) payload.accountId = defaultMpesaAccount._id;
        }
        if (operation === 'approveReconciliationCase') {
          touchesRegister = payload.sourceType === 'sale';
          const source = payload.sourceId ? await db.get(payload.sourceId) : {};
          payload = { ...source, ...(payload.payload?.replacement || {}), ...payload, accountIds: (payload.impactPreview?.accountDeltas || []).map((row) => row.accountId || row.entityId) };
        }
        const accountIds = [payload.accountId, payload.from, payload.to, existing?.accountId, existing?.from, existing?.to, ...(payload.accountIds || []), ...(payload.type === 'account' ? [payload._id] : [])].filter(Boolean);
        for (const accountId of accountIds) {
          const account = await db.get(accountId).catch((error) => error.status === 404 ? null : Promise.reject(error));
          if (account?.accountType === 'Cashier') touchesRegister = true;
        }
        if (touchesRegister) {
          if (payload.storeNo && !canUseStore(authenticatedStaff, payload.storeNo)) return unauthorized('changing another store register');
          return await runRegisterOperation(db, { storeNo: authenticatedStaff.storeNo, statuses: ['open'] }, executeSecuredOperation);
        }
      }
      return await executeOperation();
    } catch (error) {
      return { success: false, error: error.status === 409 ? 'Another register operation is in progress. Refresh and retry.' : error.message };
    }
  });
}

module.exports = setupIpcHandlers
