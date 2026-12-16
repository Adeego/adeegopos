const {
  getSaleNetAmount,
  getSaleNetCost,
  getSalePaymentBreakdown,
  shouldIncludeSaleInMetrics,
  shouldIncludeTransactionInMetrics,
  toNumber,
} = require('./postingService');

const SALES_HISTORY_INDEX = ['sales-history', 'sales-history-index'];
const dashboardIndexPromises = new WeakMap();

async function ensureStoreHistoryIndex(db) {
  if (typeof db?.createIndex !== 'function') return false;
  if (!dashboardIndexPromises.has(db)) {
    const promise = db.createIndex({
      index: { fields: ['storeNo', 'type', 'state', 'createdAt'] },
      ddoc: SALES_HISTORY_INDEX[0],
      name: SALES_HISTORY_INDEX[1],
    }).then(() => true).catch(() => {
      dashboardIndexPromises.delete(db);
      return false;
    });
    dashboardIndexPromises.set(db, promise);
  }
  return dashboardIndexPromises.get(db);
}

async function queryTypedRange(db, type, startIso, endIso, storeNo) {
  const canUseIndex = Boolean(storeNo) && await ensureStoreHistoryIndex(db);
  return db.find({
    selector: {
      ...(storeNo ? { storeNo } : {}),
      type,
      state: 'Active',
      createdAt: {
        $gte: startIso,
        $lte: endIso,
      },
    },
    ...(canUseIndex ? { use_index: SALES_HISTORY_INDEX } : {}),
    limit: 100000,
  });
}

// Function to get today's sales metrics including revenue, number of sales, and profit
async function getTodaysSalesMetrics(db, storeNo) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const endOfDay = new Date();
  endOfDay.setHours(23, 59, 59, 999);

  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayIso = today.toISOString();

  const calculateMetrics = (docs) => {
    let totalRevenue = 0;
    let totalCost = 0;
    let customerCredit = 0;
    let numberOfSales = 0;

    docs.forEach(sale => {
      if (!shouldIncludeSaleInMetrics(sale)) {
        return;
      }

      numberOfSales += 1;
      totalRevenue += getSaleNetAmount(sale);

      const sign = getSaleNetAmount(sale) < 0 ? -1 : 1;
      getSalePaymentBreakdown(sale).forEach((payment) => {
        if (payment.method === 'CREDIT') {
          customerCredit += (Math.abs(toNumber(payment.amount)) * sign);
        }
      });

      totalCost += getSaleNetCost(sale);
    });

    const profit = totalRevenue - totalCost;

    return {
      revenue: Number(totalRevenue.toFixed(2)),
      numberOfSales,
      profit: Number(profit.toFixed(2)),
      customerCredit: Number(customerCredit.toFixed(2))
    };
  };

  try {
    const result = await queryTypedRange(db, 'sale', yesterday.toISOString(), endOfDay.toISOString(), storeNo);
    const todayDocs = [];
    const yesterdayDocs = [];

    for (const doc of result.docs || []) {
      if (String(doc.createdAt || '') >= todayIso) {
        todayDocs.push(doc);
      } else {
        yesterdayDocs.push(doc);
      }
    }

    return {
      success: true,
      data: {
        today: calculateMetrics(todayDocs),
        yesterday: calculateMetrics(yesterdayDocs)
      }
    };
  } catch (error) {
    console.error('Error getting sales metrics:', error);
    return { success: false, error: error.message };
  }
}

// Function to get today's total expenses
async function getTodaysExpenses(db, storeNo) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const endOfDay = new Date();
  endOfDay.setHours(23, 59, 59, 999);

  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayIso = today.toISOString();

  const calculateTotalExpenses = (docs) => {
    return Number(docs.reduce((total, expense) =>
      total + (Number(expense.amount) || 0), 0).toFixed(2));
  };

  try {
    const result = await queryTypedRange(db, 'expense', yesterday.toISOString(), endOfDay.toISOString(), storeNo);
    const todayDocs = [];
    const yesterdayDocs = [];

    for (const doc of result.docs || []) {
      if (String(doc.createdAt || '') >= todayIso) {
        todayDocs.push(doc);
      } else {
        yesterdayDocs.push(doc);
      }
    }

    return {
      success: true,
      data: {
        today: {
          totalExpenses: calculateTotalExpenses(todayDocs)
        },
        yesterday: {
          totalExpenses: calculateTotalExpenses(yesterdayDocs)
        }
      }
    };
  } catch (error) {
    console.error('Error getting expenses:', error);
    return { success: false, error: error.message };
  }
}

// Function to get hourly sales data for the line chart
async function getHourlySalesData(db, storeNo) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const endOfDay = new Date();
  endOfDay.setHours(23, 59, 59, 999);

  try {
    const result = await queryTypedRange(db, 'sale', today.toISOString(), endOfDay.toISOString(), storeNo);
    const hourlyData = [];
    for (let hour = 7; hour <= 22; hour++) {
      hourlyData.push({
        hour: hour < 12 ? `${hour}AM` : hour === 12 ? "12PM" : `${hour - 12}PM`,
        sales: 0
      });
    }

    for (const sale of result.docs || []) {
      if (!shouldIncludeSaleInMetrics(sale)) {
        continue;
      }

      const saleHour = new Date(sale.createdAt).getHours();
      const hourIndex = saleHour - 7;
      if (hourIndex >= 0 && hourIndex < hourlyData.length) {
        hourlyData[hourIndex].sales += getSaleNetAmount(sale);
      }
    }

    return {
      success: true,
      data: hourlyData
    };
  } catch (error) {
    console.error('Error getting hourly sales data:', error);
    return { success: false, error: error.message };
  }
}

const getAccountMethod = (account) => {
  const accountNumber = account?.accountNumber || '';
  if (accountNumber.endsWith('001')) {
    return 'cash';
  }
  if (accountNumber.endsWith('002')) {
    return 'mpesa';
  }
  return null;
};

// Function to get transaction metrics including customer credits and supplier payments
async function transactionMetrics(db, storeNo) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const endOfDay = new Date();
  endOfDay.setHours(23, 59, 59, 999);

  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayIso = today.toISOString();

  const accountSelector = {
    type: "account",
    state: "Active",
    ...(storeNo ? { storeNo } : {}),
  };

  const transactionsPromise = queryTypedRange(db, 'transaction', yesterday.toISOString(), endOfDay.toISOString(), storeNo);
  const accountsPromise = db.find({
    selector: accountSelector,
    limit: 9999
  });

  // Function to calculate transaction metrics from documents
  const calculateMetrics = (docs, accountsById) => {
    let customerCredits = 0;
    let customerCreditsCash = 0;
    let customerCreditsMpesa = 0;
    let customerCreditsNet = 0;
    let customerCreditsCashNet = 0;
    let customerCreditsMpesaNet = 0;
    let supplierPayments = 0;
    let transactionCostsCash = 0;
    let transactionCostsMpesa = 0;
    let transactionCostsTotal = 0;

    docs.forEach(transaction => {
      if (!shouldIncludeTransactionInMetrics(transaction)) {
        return;
      }

      const amount = toNumber(transaction.amount);
      const transactionCost = toNumber(transaction.transactionCost);
      const destinationMethod = transaction.destination === 'account'
        ? getAccountMethod(accountsById[transaction.to])
        : null;

      // Calculate customer credits
      if (transaction.source === 'customer') {
        customerCredits += amount;

        const netAmount = amount - transactionCost;
        customerCreditsNet += netAmount;

        if (destinationMethod === 'cash') {
          customerCreditsCash += amount;
          customerCreditsCashNet += netAmount;
          transactionCostsCash += transactionCost;
        } else if (destinationMethod === 'mpesa') {
          customerCreditsMpesa += amount;
          customerCreditsMpesaNet += netAmount;
          transactionCostsMpesa += transactionCost;
        } else {
          // Default to cash if unknown
          customerCreditsCash += amount;
          customerCreditsCashNet += netAmount;
          transactionCostsCash += transactionCost;
        }

        transactionCostsTotal += transactionCost;
      }
      // Calculate supplier payments
      if (transaction.destination === 'supplier') {
        supplierPayments += amount;
      }
    });

    return {
        customerCredits: Number(customerCredits.toFixed(2)),
        customerCreditsCash: Number(customerCreditsCash.toFixed(2)),
        customerCreditsMpesa: Number(customerCreditsMpesa.toFixed(2)),
        customerCreditsNet: Number(customerCreditsNet.toFixed(2)),
        customerCreditsCashNet: Number(customerCreditsCashNet.toFixed(2)),
        customerCreditsMpesaNet: Number(customerCreditsMpesaNet.toFixed(2)),
        supplierPayments: Number(supplierPayments.toFixed(2)),
        transactionCostsCash: Number(transactionCostsCash.toFixed(2)),
        transactionCostsMpesa: Number(transactionCostsMpesa.toFixed(2)),
        transactionCostsTotal: Number(transactionCostsTotal.toFixed(2))
    };
  };

  // Execute range + accounts concurrently (single range scan for both days)
  return Promise.all([transactionsPromise, accountsPromise])
    .then(([transactionsResult, accountsResult]) => {
      const accountsById = (accountsResult.docs || []).reduce((acc, account) => {
        acc[account._id] = account;
        return acc;
      }, {});
      const todayDocs = [];
      const yesterdayDocs = [];

      for (const doc of transactionsResult.docs || []) {
        if (String(doc.createdAt || '') >= todayIso) {
          todayDocs.push(doc);
        } else {
          yesterdayDocs.push(doc);
        }
      }

      return {
        success: true,
        data: {
          today: calculateMetrics(todayDocs, accountsById),
          yesterday: calculateMetrics(yesterdayDocs, accountsById)
        }
      };
    })
    .catch(error => {
      console.error('Error getting transaction metrics:', error);
      return { success: false, error: error.message };
    });
}

module.exports = {
  getTodaysSalesMetrics,
  getTodaysExpenses,
  getHourlySalesData,
  transactionMetrics,
};
