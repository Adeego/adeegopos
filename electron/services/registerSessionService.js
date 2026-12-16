const { v4: uuidv4 } = require('uuid');
const {
  buildActorReference,
  applyEntityBalanceDelta,
  getSaleMetricSign,
  getSalePaymentBreakdown,
  getTransactionImpactRows,
  recordLedgerEntry,
  shouldIncludeSaleInMetrics,
  shouldIncludeTransactionInMetrics,
  toNumber,
} = require('./postingService');
const { putJournalEntry } = require('./finance/journalService');
const { findAll } = require('./pouchQueryService');
const { can } = require('../../lib/rbac');

const REGISTER_ACCOUNTS_INDEX = ['register-accounts', 'register-accounts-index'];
const REGISTER_SESSIONS_INDEX = ['register-sessions', 'register-sessions-index'];
const REGISTER_SALES_INDEX = ['register-sales', 'register-sales-index'];
const REGISTER_PAID_SALES_INDEX = ['register-paid-sales', 'register-paid-sales-index'];
const REGISTER_DATED_SESSIONS_INDEX = ['register-closed-sessions', 'register-closed-sessions-index'];
const DEFAULT_COMBINED_SHORTAGE_TOLERANCE = 100;
const registerIndexPromises = new WeakMap();

function ensureRegisterIndexes(db) {
  if (!registerIndexPromises.has(db)) {
    registerIndexPromises.set(db, Promise.all([
      db.createIndex({ index: { fields: ['storeNo', 'type', 'state', 'accountType'] }, ddoc: REGISTER_ACCOUNTS_INDEX[0], name: REGISTER_ACCOUNTS_INDEX[1] }),
      db.createIndex({ index: { fields: ['storeNo', 'type', 'state', 'status'] }, ddoc: REGISTER_SESSIONS_INDEX[0], name: REGISTER_SESSIONS_INDEX[1] }),
      db.createIndex({ index: { fields: ['storeNo', 'type', 'state', 'status', 'openedAt'] }, ddoc: REGISTER_DATED_SESSIONS_INDEX[0], name: REGISTER_DATED_SESSIONS_INDEX[1] }),
      db.createIndex({ index: { fields: ['storeNo', 'type', 'state', 'registerSessionId'] }, ddoc: REGISTER_SALES_INDEX[0], name: REGISTER_SALES_INDEX[1] }),
      db.createIndex({ index: { fields: ['storeNo', 'type', 'state', 'paidRegisterSessionId'] }, ddoc: REGISTER_PAID_SALES_INDEX[0], name: REGISTER_PAID_SALES_INDEX[1] }),
    ]).catch((error) => {
      registerIndexPromises.delete(db);
      throw error;
    }));
  }
  return registerIndexPromises.get(db);
}

function roundCurrency(value) {
  return Number(toNumber(value).toFixed(2));
}

function normalizeStoreNo(input) {
  if (typeof input === 'string') {
    return input;
  }

  if (input && typeof input === 'object') {
    return input.storeNo || '';
  }

  return '';
}

function toDateValue(value) {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseBusinessDate(value) {
  if (value instanceof Date) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }

  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }

  const parsed = raw ? new Date(raw) : new Date();
  if (Number.isNaN(parsed.getTime())) {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth(), today.getDate());
  }

  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

function toBusinessDateString(value) {
  const date = parseBusinessDate(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function buildLegacyRegisterSessionId(storeNo, businessDate) {
  return `${storeNo}:register-session:${businessDate}`;
}

function normalizeCountedBalances(input = {}, fallback = {}) {
  const cash = roundCurrency(input.cash ?? fallback.cash ?? 0);
  const mpesa = roundCurrency(input.mpesa ?? fallback.mpesa ?? 0);

  return {
    cash,
    mpesa,
    total: roundCurrency(cash + mpesa),
  };
}

function subtractBalances(left = {}, right = {}) {
  return normalizeCountedBalances({
    cash: roundCurrency(toNumber(left.cash) - toNumber(right.cash)),
    mpesa: roundCurrency(toNumber(left.mpesa) - toNumber(right.mpesa)),
  });
}

function registerSettingsId(storeNo) {
  return `${storeNo}:register-settings`;
}

function normalizeRegisterSettings(settings = {}, storeNo = '') {
  const tolerance = Math.max(0, roundCurrency(
    settings.combinedShortageTolerance ?? DEFAULT_COMBINED_SHORTAGE_TOLERANCE,
  ));
  return {
    _id: settings._id || registerSettingsId(storeNo),
    type: 'register-settings',
    state: 'Active',
    storeNo: settings.storeNo || storeNo,
    combinedShortageTolerance: tolerance,
    updatedAt: settings.updatedAt || null,
    updatedBy: settings.updatedBy || null,
    changeHistory: Array.isArray(settings.changeHistory) ? settings.changeHistory : [],
  };
}

async function getRegisterSettings(db, storeNo) {
  const existing = await getIfExists(db, registerSettingsId(storeNo));
  return normalizeRegisterSettings(existing || {}, storeNo);
}

function canConfigureRegister(actor) {
  return Boolean(actor?.isOwner || actor?.accessPreset === 'manager');
}

function classifyVariance(variances, tolerance) {
  const hasVariance = Math.abs(variances.cash) > 0.009 || Math.abs(variances.mpesa) > 0.009;
  if (!hasVariance) return 'balanced';
  if (variances.total <= 0.009 && variances.total >= -Math.abs(tolerance) - 0.009) return 'within_tolerance';
  return 'approval_required';
}

function classifyStoredVariance(session, variances) {
  if (session.varianceStatus) return session.varianceStatus;
  if (session.combinedShortageToleranceApplied != null) {
    return classifyVariance(variances, session.combinedShortageToleranceApplied);
  }
  return Math.abs(variances.cash) > 0.009 || Math.abs(variances.mpesa) > 0.009
    ? 'approval_required'
    : 'balanced';
}

function buildClosePreviewFingerprint({ expectedBalances, declaredBalances, reserveBalances, tolerance, unresolved, activityFingerprint, sessionRevision }) {
  return JSON.stringify({
    expectedBalances: normalizeCountedBalances(expectedBalances),
    declaredBalances: normalizeCountedBalances(declaredBalances),
    reserveBalances: normalizeCountedBalances(reserveBalances),
    tolerance: roundCurrency(tolerance),
    unresolvedSales: (unresolved || []).map((entry) => ({ saleId: entry.saleId, totalAmount: entry.totalAmount, paymentBreakdown: entry.paymentBreakdown })).sort((a, b) => a.saleId.localeCompare(b.saleId)),
    activityFingerprint,
    sessionRevision,
  });
}

function buildClosingCalculation({ declaredBalances, reserveBalances, expectedBalances, tolerance }) {
  const declared = normalizeCountedBalances(declaredBalances);
  const reserves = normalizeCountedBalances(reserveBalances);
  if (declared.cash < 0 || declared.mpesa < 0) throw new Error('Closing balances cannot be negative.');
  if (reserves.cash < 0 || reserves.mpesa < 0) throw new Error('Reserve balances cannot be negative.');
  if (reserves.cash > declared.cash || reserves.mpesa > declared.mpesa) {
    throw new Error('A reserve cannot be greater than its physical closing balance.');
  }
  const countedBalances = subtractBalances(declared, reserves);
  const variances = buildVariances(countedBalances, expectedBalances);
  const varianceStatus = classifyVariance(variances, tolerance);
  return { declaredBalances: declared, reserveBalances: reserves, countedBalances, variances, varianceStatus };
}

function buildVariances(countedBalances, expectedBalances) {
  return {
    cash: roundCurrency(countedBalances.cash - expectedBalances.cash),
    mpesa: roundCurrency(countedBalances.mpesa - expectedBalances.mpesa),
    total: roundCurrency(countedBalances.total - expectedBalances.total),
  };
}

function buildExpectedBalances(openingBalances, movements) {
  const cash = roundCurrency((openingBalances?.cash || 0) + (movements?.cash || 0));
  const mpesa = roundCurrency((openingBalances?.mpesa || 0) + (movements?.mpesa || 0));

  return {
    cash,
    mpesa,
    total: roundCurrency(cash + mpesa),
  };
}

function toAccountSummary(account) {
  if (!account) {
    return null;
  }

  return {
    _id: account._id,
    name: account.name || '',
    accountNumber: account.accountNumber || '',
    accountType: account.accountType || '',
    balance: roundCurrency(account.balance),
    bank: account.bank || '',
  };
}

function getLinkedAccounts(accounts = [], storeNo) {
  const normalizeAccountText = (value) => String(value || '').trim().toLowerCase();
  const isCashierAccount = (account) => account?.accountType === 'Cashier';
  const looksLikeCash = (account) => {
    const text = `${account?.name || ''} ${account?.accountNumber || ''}`.toLowerCase();
    return isCashierAccount(account) && (text.includes('cash') || text.includes('drawer'));
  };
  const looksLikeMpesa = (account) => {
    const text = normalizeAccountText(`${account?.name || ''} ${account?.accountNumber || ''}`);
    return isCashierAccount(account) && (
      text.includes('mpesa') ||
      text.includes('m-pesa') ||
      text.includes('m pesa') ||
      text.includes('till')
    );
  };
  const findBySuffix = (suffix, fallbackMatcher) => {
    const exactNumber = `${storeNo}${suffix}`;
    return (
      accounts.find((account) => account.accountNumber === exactNumber) ||
      accounts.find((account) => String(account.accountNumber || '').endsWith(suffix)) ||
      accounts.find(fallbackMatcher) ||
      null
    );
  };

  const cashAccount = findBySuffix('001', looksLikeCash);
  const mpesaAccount = findBySuffix('002', looksLikeMpesa);

  return { cashAccount, mpesaAccount };
}

function normalizePaymentMethodLabel(value) {
  const method = String(value || '').trim();
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'M-PESA' || upperMethod === 'PHONE') {
    return 'MPESA';
  }
  return upperMethod;
}

function paymentMatchesAccount(payment = {}, account) {
  if (!account) {
    return false;
  }

  if (payment.accountId && payment.accountId === account._id) {
    return true;
  }

  const method = String(payment.method || payment.paymentMethod || '').trim();
  if (method && method.toLowerCase() === String(account.name || '').trim().toLowerCase()) {
    return true;
  }

  const normalizedMethod = normalizePaymentMethodLabel(method);
  const accountNumber = String(account.accountNumber || '');
  return (
    (normalizedMethod === 'CASH' && accountNumber.endsWith('001')) ||
    (normalizedMethod === 'MPESA' && accountNumber.endsWith('002'))
  );
}

function matchesExpenseAccount(expense = {}, account) {
  if (!account) {
    return false;
  }

  if (expense.accountId && expense.accountId === account._id) {
    return true;
  }

  return String(expense.account || '').trim().toLowerCase() === String(account.name || '').trim().toLowerCase();
}

function isPostedExpense(expense = {}) {
  return expense.state === 'Active' && (expense.status || 'posted') === 'posted' && !expense.reversalOfId;
}

function getSetupError(storeNo, cashAccount, mpesaAccount) {
  if (!cashAccount) return `Cash account ${storeNo}001 is required before you can open or close a shift.`;
  if (!mpesaAccount) return `M-Pesa account ${storeNo}002 is required before you can open or close a shift.`;
  return null;
}

async function getIfExists(db, docId) {
  try {
    return await db.get(docId);
  } catch (error) {
    if (error?.status === 404 || error?.name === 'not_found') {
      return null;
    }
    throw error;
  }
}

async function getActiveAccounts(db, storeNo) {
  const result = await db.find({
    selector: {
      type: 'account',
      state: 'Active',
      storeNo,
    },
    use_index: REGISTER_ACCOUNTS_INDEX,
    limit: 9999,
  });

  return result.docs || [];
}

async function getOpenSession(db, storeNo, statuses = ['open']) {
  const result = await db.find({
    selector: {
      type: 'register-session',
      state: 'Active',
      storeNo,
      status: { $in: statuses },
      openedAt: { $gte: '' },
    },
    use_index: REGISTER_DATED_SESSIONS_INDEX,
    limit: 2,
  });

  const openSessions = (result.docs || []).filter((session) => session.openedAt);
  if (openSessions.length > 1) {
    throw new Error('Multiple open register sessions were found. Close one before continuing.');
  }

  return openSessions[0] || null;
}

async function getPreviousClosedSession(db, storeNo) {
  const result = await db.find({
    selector: {
      type: 'register-session',
      state: 'Active',
      storeNo,
      status: 'closed',
      openedAt: { $gte: '' },
    },
    sort: [
      { storeNo: 'desc' },
      { type: 'desc' },
      { state: 'desc' },
      { status: 'desc' },
      { openedAt: 'desc' },
    ],
    use_index: REGISTER_DATED_SESSIONS_INDEX,
    limit: 1,
  });

  return result.docs?.[0] || null;
}

async function getRequestedSession(db, storeNo, ref) {
  if (!ref) {
    return null;
  }

  const rawRef = String(ref);
  const direct = await getIfExists(db, rawRef);
  if (direct?.type === 'register-session' && direct.storeNo === storeNo) {
    return direct;
  }

  const legacy = await getIfExists(db, buildLegacyRegisterSessionId(storeNo, toBusinessDateString(rawRef)));
  return legacy?.type === 'register-session' ? legacy : null;
}

function buildOpeningDefaults(previousClosedSession, linkedAccounts) {
  if (previousClosedSession) {
    const cash = previousClosedSession.closeSummary?.remainingDrawerCash
      ?? previousClosedSession.countedBalances?.cash
      ?? 0;
    const mpesa = previousClosedSession.closeSummary?.remainingMpesa
      ?? previousClosedSession.countedBalances?.mpesa
      ?? 0;

    return {
      cash: roundCurrency(cash),
      mpesa: roundCurrency(mpesa),
      total: roundCurrency(roundCurrency(cash) + roundCurrency(mpesa)),
    };
  }

  const cash = roundCurrency(linkedAccounts.cashAccount?.balance || 0);
  const mpesa = roundCurrency(linkedAccounts.mpesaAccount?.balance || 0);
  return {
    cash,
    mpesa,
    total: roundCurrency(cash + mpesa),
  };
}

function getMovementTimestamp(doc = {}) {
  return toDateValue(doc.paidAt || doc.createdAt || doc.date || doc.updatedAt);
}

function isSessionMovement(doc = {}, session = {}) {
  const sessionId = session._id;
  if (!sessionId) {
    return false;
  }

  const docSessionId = doc.paidRegisterSessionId || doc.registerSessionId || doc.metadata?.registerSessionId || null;
  if (docSessionId) {
    return docSessionId === sessionId;
  }

  const openedAt = toDateValue(session.openedAt || session.createdAt);
  if (!openedAt) {
    return false;
  }

  const movementAt = getMovementTimestamp(doc);
  if (!movementAt || movementAt < openedAt) {
    return false;
  }

  const closedAt = toDateValue(session.closedAt);
  if (closedAt && movementAt > closedAt) {
    return false;
  }

  return true;
}

async function getSessionAccountMovements(db, storeNo, session, linkedAccounts) {
  const sessionSelector = { storeNo, state: 'Active', registerSessionId: session._id };
  const [sessionSalesResult, receivedSalesResult, transactionsResult, expensesResult] = await Promise.all([
    findAll(db, {
      selector: { ...sessionSelector, type: 'sale' },
      use_index: REGISTER_SALES_INDEX,
    }),
    findAll(db, {
      selector: { type: 'sale', state: 'Active', storeNo, paidRegisterSessionId: session._id },
      use_index: REGISTER_PAID_SALES_INDEX,
    }),
    findAll(db, {
      selector: { ...sessionSelector, type: 'transaction' },
      use_index: REGISTER_SALES_INDEX,
    }),
    findAll(db, {
      selector: { ...sessionSelector, type: 'expense' },
      use_index: REGISTER_SALES_INDEX,
    }),
  ]);
  const sales = [...new Map([
    ...(sessionSalesResult.docs || []),
    ...(receivedSalesResult.docs || []),
  ].map((sale) => [sale._id, sale])).values()];

  let cash = 0;
  let mpesa = 0;

  for (const sale of sales) {
    if (!isSessionMovement(sale, session)) {
      continue;
    }

    if (!shouldIncludeSaleInMetrics(sale) || sale.paid !== true) {
      continue;
    }

    const sign = getSaleMetricSign(sale);
    for (const payment of getSalePaymentBreakdown(sale)) {
      const gross = Math.abs(toNumber(payment.amount));
      const fee = Math.abs(toNumber(payment.transactionCost));
      const amount = roundCurrency(sign < 0 ? -(gross + fee) : (gross - fee));

      if (paymentMatchesAccount(payment, linkedAccounts.cashAccount)) {
        cash = roundCurrency(cash + amount);
      }

      if (paymentMatchesAccount(payment, linkedAccounts.mpesaAccount)) {
        mpesa = roundCurrency(mpesa + amount);
      }
    }
  }

  for (const transaction of transactionsResult.docs || []) {
    if (!isSessionMovement(transaction, session)) {
      continue;
    }

    if (transaction.metadata?.registerClose || !shouldIncludeTransactionInMetrics(transaction)) {
      continue;
    }

    const rows = getTransactionImpactRows(transaction, { direction: 1 });
    for (const row of rows) {
      if (row.entityType !== 'account' || !row.entityId) {
        continue;
      }

      if (row.entityId === linkedAccounts.cashAccount?._id) {
        cash = roundCurrency(cash + row.delta);
      }

      if (row.entityId === linkedAccounts.mpesaAccount?._id) {
        mpesa = roundCurrency(mpesa + row.delta);
      }
    }
  }

  for (const expense of expensesResult.docs || []) {
    if (!isSessionMovement(expense, session)) {
      continue;
    }

    if (!isPostedExpense(expense)) {
      continue;
    }

    const amount = roundCurrency(Math.abs(toNumber(expense.amount)) + Math.abs(toNumber(expense.transactionCost)));
    if (matchesExpenseAccount(expense, linkedAccounts.cashAccount)) {
      cash = roundCurrency(cash - amount);
    }

    if (matchesExpenseAccount(expense, linkedAccounts.mpesaAccount)) {
      mpesa = roundCurrency(mpesa - amount);
    }
  }

  return {
    cash: roundCurrency(cash),
    mpesa: roundCurrency(mpesa),
    total: roundCurrency(cash + mpesa),
  };
}

async function getUnpaidDeclarations(db, storeNo, session) {
  const result = await findAll(db, {
    selector: { type: 'sale', state: 'Active', storeNo, registerSessionId: session._id },
    use_index: REGISTER_SALES_INDEX,
  });
  return (result.docs || [])
    .filter((sale) => {
      if (sale.paid === true || !isSessionMovement(sale, session) || !shouldIncludeSaleInMetrics(sale)) return false;
      return getSalePaymentBreakdown(sale).some((payment) => normalizePaymentMethodLabel(payment.method) !== 'CREDIT' && payment.amount > 0);
    })
    .map((sale) => ({
      saleId: sale._id,
      createdAt: sale.createdAt,
      customerId: sale.currentCustomerId || sale.customerId || null,
      servedBy: sale.servedBy || '',
      totalAmount: roundCurrency(getSalePaymentBreakdown(sale).filter((payment) => normalizePaymentMethodLabel(payment.method) !== 'CREDIT').reduce((sum, payment) => sum + payment.amount, 0)),
      paymentMethod: sale.paymentMethod,
      paymentBreakdown: getSalePaymentBreakdown(sale).filter((payment) => normalizePaymentMethodLabel(payment.method) !== 'CREDIT'),
    }))
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

async function loadRegisterContext(db, storeNoInput) {
  const storeNo = normalizeStoreNo(storeNoInput);
  if (!storeNo) {
    throw new Error('storeNo is required');
  }

  const [accounts, previousClosedSession, registerSettings] = await Promise.all([
    getActiveAccounts(db, storeNo),
    getPreviousClosedSession(db, storeNo),
    getRegisterSettings(db, storeNo),
  ]);
  const linkedAccounts = getLinkedAccounts(accounts, storeNo);

  return {
    storeNo,
    accounts,
    linkedAccounts,
    previousClosedSession,
    registerSettings,
    openingDefaults: buildOpeningDefaults(previousClosedSession, linkedAccounts),
    openingReserves: normalizeCountedBalances(previousClosedSession?.reserveBalances),
    setupError: getSetupError(storeNo, linkedAccounts.cashAccount, linkedAccounts.mpesaAccount),
  };
}

async function toSessionResponse(db, context, sessionDoc, options = {}) {
  if (!sessionDoc) {
    return null;
  }

  const frozen = ['closed', 'pending_approval', 'closing'].includes(sessionDoc.status);
  const blindActive = Boolean(options.blindActive && !frozen);
  const openingBalances = normalizeCountedBalances(sessionDoc.openingBalances, sessionDoc.openingBalances);
  const movements = blindActive
    ? null
    : frozen
    ? {
        cash: roundCurrency((sessionDoc.expectedBalances?.cash || 0) - openingBalances.cash),
        mpesa: roundCurrency((sessionDoc.expectedBalances?.mpesa || 0) - openingBalances.mpesa),
        total: roundCurrency((sessionDoc.expectedBalances?.total || 0) - openingBalances.total),
      }
    : await getSessionAccountMovements(db, context.storeNo, sessionDoc, context.linkedAccounts);

  const expectedBalances = blindActive
    ? null
    : frozen
    ? normalizeCountedBalances(sessionDoc.expectedBalances, sessionDoc.expectedBalances)
    : buildExpectedBalances(openingBalances, movements);
  const countedBalances = normalizeCountedBalances(sessionDoc.countedBalances, sessionDoc.countedBalances);
  const reserveBalances = normalizeCountedBalances(sessionDoc.reserveBalances);
  const openingReserves = normalizeCountedBalances(sessionDoc.openingReserves);
  const declaredBalances = sessionDoc.declaredBalances
    ? normalizeCountedBalances(sessionDoc.declaredBalances)
    : normalizeCountedBalances({
        cash: countedBalances.cash + reserveBalances.cash,
        mpesa: countedBalances.mpesa + reserveBalances.mpesa,
      });
  const variances = blindActive
    ? null
    : frozen && sessionDoc.variances
    ? normalizeCountedBalances(sessionDoc.variances, sessionDoc.variances)
    : buildVariances(countedBalances, expectedBalances);
  const unpaidDeclarations = frozen
    ? (sessionDoc.unpaidDeclarations || [])
    : await getUnpaidDeclarations(db, context.storeNo, sessionDoc);

  return {
    ...sessionDoc,
    adjustments: sessionDoc.adjustments || [],
    takeoverHistory: sessionDoc.takeoverHistory || [],
    reviewHistory: sessionDoc.reviewHistory || [],
    submissionHistory: sessionDoc.submissionHistory || [],
    businessDate: sessionDoc.businessDate || toBusinessDateString(sessionDoc.openedAt || sessionDoc.createdAt),
    linkedAccountIds: {
      cash: sessionDoc.linkedAccountIds?.cash || context.linkedAccounts.cashAccount?._id || null,
      mpesa: sessionDoc.linkedAccountIds?.mpesa || context.linkedAccounts.mpesaAccount?._id || null,
    },
    linkedAccounts: {
      cash: toAccountSummary(context.linkedAccounts.cashAccount),
      mpesa: toAccountSummary(context.linkedAccounts.mpesaAccount),
    },
    setupError: context.setupError,
    openingBalances,
    movements,
    expectedBalances,
    countedBalances,
    declaredBalances,
    reserveBalances,
    openingReserves,
    variances,
    varianceStatus: frozen ? classifyStoredVariance(sessionDoc, variances) : null,
    combinedShortageToleranceApplied: sessionDoc.combinedShortageToleranceApplied ?? null,
    unpaidDeclarations,
  };
}

function redactLiveBalances(session, actor) {
  if (!session || !actor || session.status !== 'open') return session;
  return {
    ...session,
    movements: null,
    expectedBalances: null,
    variances: null,
    linkedAccounts: {
      cash: session.linkedAccounts?.cash ? { ...session.linkedAccounts.cash, balance: null } : null,
      mpesa: session.linkedAccounts?.mpesa ? { ...session.linkedAccounts.mpesa, balance: null } : null,
    },
  };
}

async function buildRegisterStatus(db, context, activeSession, requestedSession = null, actor = null) {
  const responseOptions = { blindActive: Boolean(actor) };
  const [activeResponse, previousClosedSessionResponse, requestedResponse] = await Promise.all([
    toSessionResponse(db, context, activeSession, responseOptions),
    toSessionResponse(db, context, context.previousClosedSession),
    requestedSession && requestedSession._id !== activeSession?._id
      ? toSessionResponse(db, context, requestedSession, responseOptions)
      : Promise.resolve(null),
  ]);
  const activeSessionResponse = redactLiveBalances(activeResponse, actor);
  const requestedSessionResponse = requestedSession?._id === activeSession?._id
    ? activeSessionResponse
    : redactLiveBalances(requestedResponse, actor);

  return {
    success: true,
    activeSession: activeSessionResponse?.status === 'open' ? activeSessionResponse : null,
    pendingSession: activeSessionResponse && activeSessionResponse.status !== 'open' ? activeSessionResponse : null,
    session: requestedSessionResponse || activeSessionResponse,
    requestedSession: requestedSessionResponse,
    previousClosedSession: previousClosedSessionResponse,
    openingDefaults: context.openingDefaults,
    openingReserves: context.openingReserves,
    registerSettings: context.registerSettings,
    canConfigureRegister: canConfigureRegister(actor),
    setupError: context.setupError,
  };
}

async function getRegisterSession(db, storeNoInput, requestedRef = null, actor = null) {
  try {
    await ensureRegisterIndexes(db);
    const storeNo = normalizeStoreNo(storeNoInput);
    if (!storeNo) throw new Error('storeNo is required');
    const [context, activeSession, requestedSession] = await Promise.all([
      loadRegisterContext(db, storeNo),
      getOpenSession(db, storeNo, ['open', 'pending_approval', 'closing']),
      getRequestedSession(db, storeNo, requestedRef),
    ]);

    return buildRegisterStatus(db, context, activeSession, requestedSession, actor);
  } catch (error) {
    return { success: false, error: error.message };
  }
}

function toClosedSessionHistoryItem(session = {}) {
  const openingBalances = normalizeCountedBalances(session.openingBalances, session.openingBalances);
  const expectedBalances = normalizeCountedBalances(session.expectedBalances, session.expectedBalances);
  const countedBalances = normalizeCountedBalances(session.countedBalances, session.countedBalances);
  const reserveBalances = normalizeCountedBalances(session.reserveBalances);
  const openingReserves = normalizeCountedBalances(session.openingReserves);
  const declaredBalances = session.declaredBalances
    ? normalizeCountedBalances(session.declaredBalances)
    : normalizeCountedBalances({ cash: countedBalances.cash + reserveBalances.cash, mpesa: countedBalances.mpesa + reserveBalances.mpesa });
  const variances = session.variances
    ? normalizeCountedBalances(session.variances, session.variances)
    : buildVariances(countedBalances, expectedBalances);
  const movements = {
    cash: roundCurrency(expectedBalances.cash - openingBalances.cash),
    mpesa: roundCurrency(expectedBalances.mpesa - openingBalances.mpesa),
    total: roundCurrency(expectedBalances.total - openingBalances.total),
  };
  const openedAt = toDateValue(session.openedAt || session.createdAt);
  const closedAt = toDateValue(session.closedAt || session.updatedAt);

  return {
    _id: session._id,
    businessDate: session.businessDate || toBusinessDateString(session.openedAt || session.createdAt),
    status: session.status,
    openedAt: session.openedAt || session.createdAt || null,
    closedAt: session.closedAt || session.updatedAt || null,
    durationMinutes: openedAt && closedAt ? Math.max(0, Math.round((closedAt - openedAt) / 60000)) : null,
    openedBy: session.openedBy || null,
    originalOpenedBy: session.originalOpenedBy || null,
    closedBy: session.closedBy || null,
    exceptionApprovedBy: session.exceptionApprovedBy || null,
    submittedBy: session.submittedBy || null,
    submittedAt: session.submittedAt || null,
    reviewHistory: session.reviewHistory || [],
    submissionHistory: session.submissionHistory || [],
    openingBalances,
    movements,
    expectedBalances,
    countedBalances,
    declaredBalances,
    reserveBalances,
    openingReserves,
    variances,
    varianceStatus: classifyStoredVariance(session, variances),
    combinedShortageToleranceApplied: session.combinedShortageToleranceApplied ?? null,
    closeSummary: session.closeSummary || null,
    unpaidDeclarations: Array.isArray(session.unpaidDeclarations) ? session.unpaidDeclarations : [],
    takeoverHistory: Array.isArray(session.takeoverHistory) ? session.takeoverHistory : [],
    adjustments: Array.isArray(session.adjustments) ? session.adjustments : [],
    linkedAccountIds: session.linkedAccountIds || {},
    notes: session.notes || '',
  };
}

function closedSessionSortValue(session = {}) {
  const timestamp = toDateValue(
    session.closedAt || session.updatedAt || session.openedAt || session.createdAt,
  );
  return timestamp ? timestamp.getTime() : 0;
}

async function getRegisterSessionHistory(db, payload = {}) {
  try {
    const storeNo = normalizeStoreNo(payload.storeNo);
    if (!storeNo) throw new Error('storeNo is required');
    await ensureRegisterIndexes(db);
    const result = await findAll(db, {
      selector: { type: 'register-session', state: 'Active', storeNo, status: 'closed' },
      use_index: REGISTER_SESSIONS_INDEX,
    });
    const sessions = (result.docs || [])
      .sort((a, b) => closedSessionSortValue(b) - closedSessionSortValue(a))
      .slice(0, 1000)
      .map(toClosedSessionHistoryItem);
    return { success: true, sessions, total: sessions.length };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function setInitialRegisterBalance(db, { account, balance, sessionId, sourceKey, storeNo, actor, now }) {
  const delta = roundCurrency(balance - toNumber(account.balance));
  if (!delta) return null;
  const doc = {
    _id: `${sessionId}:initial-balance:${sourceKey}`,
    type: 'register-adjustment', state: 'Active', status: 'posted', storeNo,
    registerSessionId: sessionId, accountId: account._id, source: sourceKey,
    previousBalance: roundCurrency(account.balance), actualBalance: balance, delta,
    reason: 'Initial register balance established by manager', createdBy: buildActorReference(actor),
    createdAt: now, updatedAt: now,
  };
  await db.put(doc);
  await applyEntityBalanceDelta(db, 'account', account._id, delta);
  await recordLedgerEntry(db, {
    _id: `${doc._id}:ledger`, storeNo, entityType: 'account', entityId: account._id,
    bucket: 'account_balance', delta, description: doc.reason,
    sourceDocType: 'register-adjustment', sourceDocId: doc._id, date: now,
    metadata: { registerSessionId: sessionId, createdBy: doc.createdBy },
  });
  const amount = Math.abs(delta);
  await putJournalEntry(db, {
    storeNo, sourceDocType: 'register-adjustment', sourceDocId: doc._id, description: doc.reason, date: now,
    lines: [
      { accountCode: sourceKey === 'cash' ? '1110' : '1120', accountName: sourceKey === 'cash' ? 'Cash' : 'M-Pesa', debit: delta > 0 ? amount : 0, credit: delta < 0 ? amount : 0, entityType: 'account', entityId: account._id },
      { accountCode: '3999', accountName: 'Opening Balance Equity', debit: delta < 0 ? amount : 0, credit: delta > 0 ? amount : 0 },
    ],
  });
  return doc;
}

async function openRegisterSession(db, payload = {}, actor = null) {
  try {
    await ensureRegisterIndexes(db);
    const context = await loadRegisterContext(db, payload.storeNo);
    if (context.setupError) {
      return { success: false, error: context.setupError };
    }

    const existingOpenSession = await getOpenSession(db, context.storeNo, ['open', 'pending_approval', 'closing']);
    if (existingOpenSession) {
      return { success: false, error: 'A register session is already open or awaiting review for this store.' };
    }

    if (!actor?._id) {
      return { success: false, error: 'An authenticated cashier is required to open a shift.' };
    }

    if (!context.previousClosedSession && !can(actor, 'cashier:manage')) {
      return { success: false, error: 'A POS manager must establish the first shift opening balances.' };
    }
    const openingBalances = context.previousClosedSession
      ? normalizeCountedBalances(context.openingDefaults)
      : normalizeCountedBalances(payload.openingBalances);
    if (openingBalances.cash < 0 || openingBalances.mpesa < 0) {
      return { success: false, error: 'Opening balances cannot be negative.' };
    }

    const now = new Date().toISOString();
    const sessionId = payload.sessionId || `${context.storeNo}:register-session:${uuidv4()}`;
    if (!context.previousClosedSession) {
      await Promise.all([
        setInitialRegisterBalance(db, { account: context.linkedAccounts.cashAccount, balance: openingBalances.cash, sessionId, sourceKey: 'cash', storeNo: context.storeNo, actor, now }),
        setInitialRegisterBalance(db, { account: context.linkedAccounts.mpesaAccount, balance: openingBalances.mpesa, sessionId, sourceKey: 'mpesa', storeNo: context.storeNo, actor, now }),
      ]);
    }
    const sessionDoc = {
      _id: sessionId,
      type: 'register-session',
      state: 'Active',
      storeNo: context.storeNo,
      businessDate: toBusinessDateString(now),
      status: 'open',
      linkedAccountIds: {
        cash: context.linkedAccounts.cashAccount?._id || null,
        mpesa: context.linkedAccounts.mpesaAccount?._id || null,
      },
      openingBalances,
      openingReserves: normalizeCountedBalances(context.openingReserves),
      expectedBalances: openingBalances,
      countedBalances: normalizeCountedBalances(),
      declaredBalances: normalizeCountedBalances(),
      reserveBalances: normalizeCountedBalances(context.openingReserves),
      variances: buildVariances(normalizeCountedBalances(), openingBalances),
      varianceStatus: null,
      combinedShortageToleranceApplied: null,
      transfer: null,
      closeSummary: null,
      notes: payload.notes || '',
      openedAt: now,
      openedBy: buildActorReference(actor),
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      closedBy: null,
    };

    await db.put(sessionDoc);

    return buildRegisterStatus(db, context, sessionDoc, null, actor);
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function putSession(db, sessionDoc) {
  const current = await getIfExists(db, sessionDoc._id);
  const response = await db.put({
    ...sessionDoc,
    ...(current?._rev ? { _rev: current._rev } : {}),
  });

  return {
    ...sessionDoc,
    _rev: response.rev,
  };
}

function assertActiveSession(activeSession, requestedSessionId) {
  if (!activeSession) {
    return 'Open register first before saving or closing the register.';
  }

  if (requestedSessionId && requestedSessionId !== activeSession._id) {
    return 'This register session is no longer open. Refresh and try again.';
  }

  return null;
}

function getActorId(actor = {}) {
  return actor?._id || actor?.id || null;
}

async function reconcileRegisterAccount(db, { account, actualBalance, session, actor, approvedBy, sourceKey, now, reason }) {
  const id = `${session._id}:balance-adjustment:${sourceKey}`;
  let adjustment = await getIfExists(db, id);
  if (!adjustment) {
    const delta = roundCurrency(actualBalance - toNumber(account.balance));
    if (!delta) return null;
    adjustment = {
      _id: id, type: 'register-adjustment', state: 'Active', status: 'posting', storeNo: session.storeNo,
      registerSessionId: session._id, accountId: account._id, source: sourceKey,
      previousBalance: roundCurrency(account.balance), actualBalance, delta,
      reason, createdBy: buildActorReference(actor), approvedBy: buildActorReference(approvedBy),
      createdAt: now, updatedAt: now,
    };
    const saved = await db.put(adjustment);
    adjustment._rev = saved.rev;
  }
  if (adjustment.status === 'posted') return adjustment;
  const currentAccount = await db.get(account._id);
  if (currentAccount.lastRegisterAdjustmentId !== id) {
    if (roundCurrency(currentAccount.balance) !== adjustment.previousBalance) {
      throw new Error('Register account changed during closing. Retry after reconciliation.');
    }
    await db.put({ ...currentAccount, balance: adjustment.actualBalance, lastRegisterAdjustmentId: id, updatedAt: now });
  }
  if (!await getIfExists(db, `${id}:ledger`)) {
    await recordLedgerEntry(db, {
      _id: `${id}:ledger`, storeNo: session.storeNo, entityType: 'account', entityId: account._id,
      bucket: 'account_balance', delta: adjustment.delta, description: adjustment.reason,
      sourceDocType: 'register-adjustment', sourceDocId: id, date: adjustment.createdAt,
      metadata: { registerSessionId: session._id, approvedBy: adjustment.approvedBy },
    });
  }
  const delta = adjustment.delta;
  await putJournalEntry(db, {
    storeNo: session.storeNo, sourceDocType: 'register-adjustment', sourceDocId: id,
    description: adjustment.reason, date: adjustment.createdAt,
    lines: [
      { accountCode: sourceKey === 'cash' ? '1110' : '1120', accountName: sourceKey === 'cash' ? 'Cash' : 'M-Pesa', debit: delta > 0 ? delta : 0, credit: delta < 0 ? -delta : 0, entityType: 'account', entityId: account._id },
      { accountCode: '5295', accountName: 'Cash Over/Short', debit: delta < 0 ? -delta : 0, credit: delta > 0 ? delta : 0 },
    ],
    metadata: { registerSessionId: session._id, approvedBy: adjustment.approvedBy },
  });
  const saved = await db.put({ ...adjustment, status: 'posted', updatedAt: now });
  return { ...adjustment, status: 'posted', _rev: saved.rev };
}

async function getActivityFingerprint(db, storeNo, sessionId) {
  const docs = await findAll(db, {
    selector: { storeNo, type: { $in: ['sale', 'sale-payment', 'transaction', 'expense'] },
      $or: [{ registerSessionId: sessionId }, { paidRegisterSessionId: sessionId }] },
  });
  return JSON.stringify(docs.docs.map((doc) => [doc._id, doc._rev]).sort((a, b) => a[0].localeCompare(b[0])));
}

function closeFingerprint(calculation) {
  return buildClosePreviewFingerprint({ ...calculation, sessionRevision: calculation.activeSession?._rev || calculation.sourceRevision, tolerance: calculation.context.registerSettings.combinedShortageTolerance });
}

async function saveSessionRevision(db, session) {
  const saved = await db.put(session);
  return { ...session, _rev: saved.rev };
}

async function updateRegisterSettings(db, payload = {}, actor = null) {
  try {
    const storeNo = normalizeStoreNo(payload.storeNo);
    if (!storeNo || String(actor?.storeNo) !== String(storeNo)) {
      return { success: false, error: 'Register settings can only be changed for your store.' };
    }
    if (!canConfigureRegister(actor)) {
      return { success: false, error: 'Only a Manager or Owner can change register settings.' };
    }
    await ensureRegisterIndexes(db);
    const busySession = await getOpenSession(db, storeNo, ['pending_approval', 'closing']);
    if (busySession?.status === 'closing' || busySession?.approvalLock) return { success: false, error: 'Finish the closing or approval recovery before changing register tolerance.' };
    const rawTolerance = Number(payload.combinedShortageTolerance);
    if (!Number.isFinite(rawTolerance) || rawTolerance < 0) {
      return { success: false, error: 'Combined shortage tolerance must be a non-negative amount.' };
    }
    const id = registerSettingsId(storeNo);
    const current = await getIfExists(db, id);
    const now = new Date().toISOString();
    const settings = normalizeRegisterSettings({
      ...(current || {}),
      _id: id,
      storeNo,
      combinedShortageTolerance: rawTolerance,
      updatedAt: now,
      updatedBy: buildActorReference(actor),
      changeHistory: [
        ...(current?.changeHistory || []),
        {
          previousValue: current?.combinedShortageTolerance ?? DEFAULT_COMBINED_SHORTAGE_TOLERANCE,
          nextValue: roundCurrency(rawTolerance),
          changedAt: now,
          changedBy: buildActorReference(actor),
        },
      ],
    }, storeNo);
    const response = await db.put({ ...settings, ...(current?._rev ? { _rev: current._rev } : {}) });
    return { success: true, settings: { ...settings, _rev: response.rev } };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function calculateRegisterClose(db, payload = {}, actor = null) {
  await ensureRegisterIndexes(db);
  const context = await loadRegisterContext(db, payload.storeNo);
  if (context.setupError) throw new Error(context.setupError);
  const activeSession = await getOpenSession(db, context.storeNo);
  const activeSessionError = assertActiveSession(activeSession, payload.sessionId);
  if (activeSessionError) throw new Error(activeSessionError);
  if (!actor || getActorId(actor) !== getActorId(activeSession.openedBy)) {
    throw new Error('Only the assigned cashier can check or close this shift.');
  }
  if (!getActorId(actor) || actor.state === 'Inactive' || String(actor.storeNo) !== String(context.storeNo) || !can(actor, 'cashier:manage')) throw new Error('An authenticated cashier from this store is required.');
  const [movements, unresolved, activityFingerprint] = await Promise.all([
    getSessionAccountMovements(db, context.storeNo, activeSession, context.linkedAccounts),
    getUnpaidDeclarations(db, context.storeNo, activeSession),
    getActivityFingerprint(db, context.storeNo, activeSession._id),
  ]);
  const expectedBalances = buildExpectedBalances(activeSession.openingBalances, movements);
  const isLegacyRequest = !payload.declaredBalances;
  const declaredBalances = normalizeCountedBalances(payload.declaredBalances || payload.countedBalances, activeSession.countedBalances);
  const reserveBalances = normalizeCountedBalances(isLegacyRequest ? {} : payload.reserveBalances, activeSession.reserveBalances);
  const calculation = buildClosingCalculation({
    declaredBalances,
    reserveBalances,
    expectedBalances,
    tolerance: context.registerSettings.combinedShortageTolerance,
  });
  return { context, activeSession, movements, unresolved, expectedBalances, activityFingerprint, ...calculation };
}

async function previewRegisterClose(db, payload = {}, actor = null) {
  try {
    const result = await calculateRegisterClose(db, payload, actor);
    return {
      success: true,
      expectedBalances: result.expectedBalances,
      declaredBalances: result.declaredBalances,
      reserveBalances: result.reserveBalances,
      countedBalances: result.countedBalances,
      variances: result.variances,
      varianceStatus: result.varianceStatus,
      combinedShortageTolerance: result.context.registerSettings.combinedShortageTolerance,
      unpaidDeclarationCount: result.unresolved.length,
      approvalRequired: result.varianceStatus === 'approval_required',
      unpaidDeclarations: result.unresolved,
      previewFingerprint: closeFingerprint(result),
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function finishRegisterClose(db, context, session, reviewer = null) {
  const now = new Date().toISOString();
  const adjustments = [];
  // Sequential posting makes partial failures resumable without leaving an in-flight sibling write.
  for (const sourceKey of ['cash', 'mpesa']) {
    const adjustment = await reconcileRegisterAccount(db, {
      account: context.linkedAccounts[`${sourceKey}Account`], actualBalance: session.countedBalances[sourceKey],
      session, actor: session.submittedBy || session.openedBy, approvedBy: reviewer, sourceKey, now,
      reason: reviewer ? 'Approved shift closing variance reconciliation' : 'Automatic shift closing variance reconciliation within configured tolerance',
    });
    if (adjustment) adjustments.push(adjustment);
  }
  const closedSession = await saveSessionRevision(db, {
    ...session, status: 'closed', adjustments, closedAt: now, updatedAt: now,
    closedBy: session.submittedBy || session.openedBy,
    exceptionApprovedBy: reviewer ? buildActorReference(reviewer) : null,
    approvedAt: reviewer ? now : null, approvalLock: null,
    reviewHistory: reviewer ? [...(session.reviewHistory || []), { action: 'approved', actor: buildActorReference(reviewer), at: now }] : (session.reviewHistory || []),
    closeSummary: {
      remainingDrawerCash: session.countedBalances.cash, remainingMpesa: session.countedBalances.mpesa,
      physicalCash: session.declaredBalances.cash, physicalMpesa: session.declaredBalances.mpesa,
      reserveCash: session.reserveBalances.cash, reserveMpesa: session.reserveBalances.mpesa,
    },
  });
  const closedContext = { ...context, previousClosedSession: closedSession,
    openingDefaults: buildOpeningDefaults(closedSession, context.linkedAccounts),
    openingReserves: normalizeCountedBalances(closedSession.reserveBalances) };
  const status = await buildRegisterStatus(db, closedContext, null, closedSession);
  return { ...status, closedSession: status.session };
}

async function closeRegisterSession(db, payload = {}, actor = null) {
  try {
    // Recover an interrupted automatic close with its original immutable declaration.
    const existing = payload.sessionId ? await getIfExists(db, payload.sessionId) : null;
    if (existing?.status === 'closing' && getActorId(existing.submittedBy) === getActorId(actor)
      && actor?.state !== 'Inactive' && can(actor, 'cashier:manage') && String(actor.storeNo) === String(existing.storeNo)
      && String(payload.storeNo) === String(existing.storeNo)) {
      return await finishRegisterClose(db, await loadRegisterContext(db, existing.storeNo), existing);
    }
    const calculation = await calculateRegisterClose(db, payload, actor);
    const { context, activeSession, unresolved, expectedBalances, declaredBalances, reserveBalances, countedBalances, variances, varianceStatus } = calculation;
    const fingerprint = closeFingerprint(calculation);
    if ((payload.declaredBalances || activeSession.submissionHistory?.length) && payload.previewFingerprint !== fingerprint) {
      return { success: false, recheckRequired: true, error: 'Register activity changed after the balance check. Check balance again before closing.' };
    }
    const declarationsById = new Map((payload.unpaidDeclarations || []).map((entry) => [entry.saleId, String(entry.reason || '').trim()]));
    const unpaidDeclarations = unresolved.map((sale) => ({ ...sale, reason: declarationsById.get(sale.saleId) || '' }));
    if (unpaidDeclarations.some((entry) => !entry.reason)) return { success: false, error: 'Every unpaid non-credit sale requires a closing declaration reason.' };
    const now = new Date().toISOString();
    const snapshot = {
      expectedBalances, declaredBalances, reserveBalances, countedBalances, variances, varianceStatus,
      combinedShortageToleranceApplied: context.registerSettings.combinedShortageTolerance,
      unpaidDeclarations, notes: payload.notes ?? activeSession.notes ?? '',
      previewFingerprint: fingerprint, sourceRevision: activeSession._rev, submittedBy: buildActorReference(actor), submittedAt: now,
    };
    const pending = varianceStatus === 'approval_required';
    const session = await saveSessionRevision(db, {
      ...activeSession, ...snapshot, status: pending ? 'pending_approval' : 'closing', updatedAt: now,
      submissionHistory: [...(activeSession.submissionHistory || []), snapshot],
      approvalLock: null, exceptionApprovedBy: null, transfer: null, adjustments: [],
    });
    if (pending) {
      const status = await buildRegisterStatus(db, context, session);
      return { ...status, approvalRequired: true, pendingSession: status.pendingSession };
    }
    return await finishRegisterClose(db, context, session);
  } catch (error) {
    return { success: false, error: error.status === 409 ? 'Shift changed. Refresh before continuing.' : error.message };
  }
}

async function getPendingRegisterClosures(db, payload = {}, actor = null) {
  try {
    if (!getActorId(actor) || actor.state === 'Inactive' || !can(actor, 'register:review') || String(actor.storeNo) !== String(payload.storeNo)) throw new Error('Manager or Owner access is required to review this store.');
    await ensureRegisterIndexes(db);
    const context = await loadRegisterContext(db, payload.storeNo);
    const result = await findAll(db, { selector: { type: 'register-session', state: 'Active', storeNo: payload.storeNo, status: 'pending_approval' }, use_index: REGISTER_SESSIONS_INDEX });
    const sessions = await Promise.all(result.docs.map((session) => toSessionResponse(db, context, session)));
    return { success: true, sessions: sessions.sort((a, b) => String(a.submittedAt).localeCompare(String(b.submittedAt))) };
  } catch (error) { return { success: false, error: error.message }; }
}

async function validateReview(db, payload, actor) {
  if (!getActorId(actor) || actor.state === 'Inactive' || !can(actor, 'register:review')) throw new Error('Manager or Owner access is required to review a shift.');
  const session = await db.get(payload.sessionId);
  if (String(session.storeNo) !== String(actor.storeNo) || String(payload.storeNo) !== String(session.storeNo)) throw new Error('You cannot review a shift for another store.');
  if (getActorId(session.submittedBy) === getActorId(actor)) throw new Error('A different Manager or Owner must review this shift.');
  if (session.type !== 'register-session' || session.state !== 'Active' || session.status !== 'pending_approval') throw new Error('Only submitted shifts can be reviewed.');
  if (!payload.revision || payload.revision !== session._rev) throw new Error('Shift changed. Refresh the review queue before continuing.');
  return session;
}

async function approveRegisterClose(db, payload = {}, actor = null) {
  let claimed = null;
  try {
    const session = await validateReview(db, payload, actor);
    if (session.approvalLock && session.approvalLock.reviewer.id !== getActorId(actor)) throw new Error('Another manager has started approval. That manager must retry to finish.');
    const context = await loadRegisterContext(db, session.storeNo);
    const [movements, unresolved, activityFingerprint] = await Promise.all([
      getSessionAccountMovements(db, session.storeNo, session, context.linkedAccounts),
      getUnpaidDeclarations(db, session.storeNo, session), getActivityFingerprint(db, session.storeNo, session._id),
    ]);
    const fingerprint = closeFingerprint({ ...session, context, expectedBalances: buildExpectedBalances(session.openingBalances, movements), unresolved, activityFingerprint });
    if (fingerprint !== session.previewFingerprint) return { success: false, recheckRequired: true, error: 'Register activity or settings changed after submission. Return this shift for the cashier to check again.' };
    claimed = await saveSessionRevision(db, { ...session, approvalLock: session.approvalLock || { token: uuidv4(), reviewer: buildActorReference(actor), startedAt: new Date().toISOString() } });
    return await finishRegisterClose(db, context, claimed, actor);
  } catch (error) {
    return { success: false, retryRequired: Boolean(claimed), error: error.status === 409 ? 'Another review changed this shift. Refresh the queue.' : error.message };
  }
}

async function rejectRegisterClose(db, payload = {}, actor = null) {
  try {
    const reason = String(payload.reason || '').trim();
    if (!reason) throw new Error('A reason is required when returning a shift for correction.');
    const session = await validateReview(db, payload, actor);
    if (session.approvalLock) throw new Error('Approval posting has started. Retry approval to finish before making another decision.');
    const now = new Date().toISOString();
    const returned = await saveSessionRevision(db, {
      ...session, status: 'open', previewFingerprint: null, updatedAt: now,
      reviewHistory: [...(session.reviewHistory || []), { action: 'rejected', actor: buildActorReference(actor), reason, at: now }],
    });
    return { success: true, activeSession: returned };
  } catch (error) { return { success: false, error: error.status === 409 ? 'Another review changed this shift. Refresh the queue.' : error.message }; }
}

async function takeOverRegisterSession(db, payload = {}, actor = null) {
  try {
    await ensureRegisterIndexes(db);
    const reason = String(payload.reason || '').trim();
    if (!reason) return { success: false, error: 'An emergency takeover reason is required.' };
    if (!actor || !can(actor, 'cashier:manage') || String(actor.storeNo) !== String(payload.storeNo)) {
      return { success: false, error: 'POS Manage access is required for an emergency takeover.' };
    }
    const activeSession = await getOpenSession(db, payload.storeNo);
    const activeSessionError = assertActiveSession(activeSession, payload.sessionId);
    if (activeSessionError) return { success: false, error: activeSessionError };
    if (getActorId(actor) === getActorId(activeSession.openedBy)) return { success: false, error: 'You already own this shift.' };
    const now = new Date().toISOString();
    const takeover = { from: activeSession.openedBy, to: buildActorReference(actor), reason, at: now };
    const updated = await putSession(db, {
      ...activeSession,
      originalOpenedBy: activeSession.originalOpenedBy || activeSession.openedBy,
      openedBy: takeover.to,
      takeoverHistory: [...(activeSession.takeoverHistory || []), takeover],
      updatedAt: now,
    });
    const context = await loadRegisterContext(db, payload.storeNo);
    return buildRegisterStatus(db, context, updated, null, actor);
  } catch (error) {
    return { success: false, error: error.message };
  }
}

module.exports = {
  approveRegisterClose,
  rejectRegisterClose,
  getPendingRegisterClosures,
  closeRegisterSession,
  getRegisterSession,
  getRegisterSessionHistory,
  openRegisterSession,
  previewRegisterClose,
  takeOverRegisterSession,
  updateRegisterSettings,
};
