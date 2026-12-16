const {
  getSaleNetAmount,
  getSaleNetCost,
  getSalePaymentBreakdown,
  shouldIncludeSaleInMetrics,
  shouldIncludeTransactionInMetrics,
  toNumber,
} = require('./postingService');

const SALES_HISTORY_INDEX = ['sales-history', 'sales-history-index'];
const reportIndexPromises = new WeakMap();

async function ensureStoreHistoryIndex(db) {
  if (typeof db?.createIndex !== 'function') return false;
  if (!reportIndexPromises.has(db)) {
    const promise = db.createIndex({
      index: { fields: ['storeNo', 'type', 'state', 'createdAt'] },
      ddoc: SALES_HISTORY_INDEX[0],
      name: SALES_HISTORY_INDEX[1],
    }).then(() => true).catch(() => {
      reportIndexPromises.delete(db);
      return false;
    });
    reportIndexPromises.set(db, promise);
  }
  return reportIndexPromises.get(db);
}

async function queryReportRange(db, type, fromIso, toIso, storeNo) {
  const canUseIndex = Boolean(storeNo) && await ensureStoreHistoryIndex(db);
  return db.find({
    selector: {
      ...(storeNo ? { storeNo } : {}),
      type,
      state: 'Active',
      createdAt: {
        $gte: fromIso,
        $lte: toIso,
      },
    },
    ...(canUseIndex ? { use_index: SALES_HISTORY_INDEX } : {}),
    limit: 100000,
  });
}

// Function to get sales metrics for a specific date range
async function getSalesMetricsReport(db, fromDate, toDate, storeNo) {
  const start = new Date(fromDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(toDate);
  end.setHours(23, 59, 59, 999);

  const periodDuration = end.getTime() - start.getTime();
  const prevStart = new Date(start.getTime() - periodDuration);
  const startIso = start.toISOString();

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
    const result = await queryReportRange(db, 'sale', prevStart.toISOString(), end.toISOString(), storeNo);
    const currentDocs = [];
    const previousDocs = [];

    for (const doc of result.docs || []) {
      if (String(doc.createdAt || '') >= startIso) {
        currentDocs.push(doc);
      } else {
        previousDocs.push(doc);
      }
    }

    return {
      success: true,
      data: {
        currentPeriod: calculateMetrics(currentDocs),
        previousPeriod: calculateMetrics(previousDocs)
      }
    };
  } catch (error) {
    console.error('Error getting sales metrics:', error);
    return { success: false, error: error.message };
  }
}

// Function to get expenses for a specific date range
async function getExpensesReport(db, fromDate, toDate, storeNo) {
  const start = new Date(fromDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(toDate);
  end.setHours(23, 59, 59, 999);

  const periodDuration = end.getTime() - start.getTime();
  const prevStart = new Date(start.getTime() - periodDuration);
  const startIso = start.toISOString();

  const calculateTotalExpenses = (docs) => {
    return Number(docs.reduce((total, expense) =>
      total + (Number(expense.amount) || 0), 0).toFixed(2));
  };

  try {
    const result = await queryReportRange(db, 'expense', prevStart.toISOString(), end.toISOString(), storeNo);
    const currentDocs = [];
    const previousDocs = [];

    for (const doc of result.docs || []) {
      if (String(doc.createdAt || '') >= startIso) {
        currentDocs.push(doc);
      } else {
        previousDocs.push(doc);
      }
    }

    return {
      success: true,
      data: {
        currentPeriod: {
          totalExpenses: calculateTotalExpenses(currentDocs)
        },
        previousPeriod: {
          totalExpenses: calculateTotalExpenses(previousDocs)
        }
      }
    };
  } catch (error) {
    console.error('Error getting expenses:', error);
    return { success: false, error: error.message };
  }
}

// Function to get daily sales data for a specific date range
async function getDailySalesReport(db, fromDate, toDate, storeNo) {
  const start = new Date(fromDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(toDate);
  end.setHours(23, 59, 59, 999);

  try {
    const result = await queryReportRange(db, 'sale', start.toISOString(), end.toISOString(), storeNo);
    const dailyData = [];
    const dayMap = new Map();
    const currentDate = new Date(start);

    while (currentDate <= end) {
      const entry = {
        date: currentDate.toISOString().split('T')[0],
        sales: 0
      };
      dailyData.push(entry);
      dayMap.set(entry.date, entry);
      currentDate.setDate(currentDate.getDate() + 1);
    }

    for (const sale of result.docs || []) {
      if (!shouldIncludeSaleInMetrics(sale)) {
        continue;
      }

      const saleDate = new Date(sale.createdAt).toISOString().split('T')[0];
      const bucket = dayMap.get(saleDate);
      if (bucket) {
        bucket.sales += getSaleNetAmount(sale);
      }
    }

    return {
      success: true,
      data: dailyData
    };
  } catch (error) {
    console.error('Error getting daily sales data:', error);
    return { success: false, error: error.message };
  }
}

// Function to get transaction metrics for a specific date range
async function getTransactionMetricsReport(db, fromDate, toDate, storeNo) {
  const start = new Date(fromDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(toDate);
  end.setHours(23, 59, 59, 999);

  const periodDuration = end.getTime() - start.getTime();
  const prevStart = new Date(start.getTime() - periodDuration);
  const startIso = start.toISOString();

  const calculateMetrics = (docs) => {
    let customerCredits = 0;
    let supplierPayments = 0;

    docs.forEach(transaction => {
      if (!shouldIncludeTransactionInMetrics(transaction)) {
        return;
      }

      if (transaction.source === 'customer') {
        customerCredits += toNumber(transaction.amount);
      }
      if (transaction.destination === 'supplier') {
        supplierPayments += toNumber(transaction.amount);
      }
    });

    return {
      customerCredits: Number(customerCredits.toFixed(2)),
      supplierPayments: Number(supplierPayments.toFixed(2))
    };
  };

  try {
    const result = await queryReportRange(db, 'transaction', prevStart.toISOString(), end.toISOString(), storeNo);
    const currentDocs = [];
    const previousDocs = [];

    for (const doc of result.docs || []) {
      if (String(doc.createdAt || '') >= startIso) {
        currentDocs.push(doc);
      } else {
        previousDocs.push(doc);
      }
    }

    return {
      success: true,
      data: {
        currentPeriod: calculateMetrics(currentDocs),
        previousPeriod: calculateMetrics(previousDocs)
      }
    };
  } catch (error) {
    console.error('Error getting transaction metrics:', error);
    return { success: false, error: error.message };
  }
}

module.exports = {
  getSalesMetricsReport,
  getExpensesReport,
  getDailySalesReport,
  getTransactionMetricsReport,
};
