// Growth Analytics Service
// Tracking period starts from 13/9/2025

const {
  getSaleNetAmount,
  getSaleNetCost,
  shouldIncludeSaleInMetrics,
} = require('./postingService');
const { findAll } = require('./pouchQueryService');

const TRACKING_START_DATE = new Date('2025-09-13T00:00:00');
const SALES_HISTORY_INDEX = ['sales-history', 'sales-history-index'];
const growthIndexPromises = new WeakMap();

async function ensureGrowthSalesIndex(db) {
  if (typeof db?.createIndex !== 'function') {
    return false;
  }
  if (!growthIndexPromises.has(db)) {
    const promise = db.createIndex({
      index: { fields: ['storeNo', 'type', 'state', 'createdAt'] },
      ddoc: SALES_HISTORY_INDEX[0],
      name: SALES_HISTORY_INDEX[1],
    }).then(() => true).catch(() => {
      growthIndexPromises.delete(db);
      return false;
    });
    growthIndexPromises.set(db, promise);
  }
  return growthIndexPromises.get(db);
}

async function fetchSalesInRange(db, storeNo, startDate, endDate) {
  const fromIso = new Date(startDate).toISOString();
  const toIso = new Date(endDate).toISOString();
  const canUseIndex = Boolean(storeNo) && await ensureGrowthSalesIndex(db);
  return findAll(db, {
    selector: {
      storeNo,
      type: 'sale',
      state: 'Active',
      createdAt: { $gte: fromIso, $lte: toIso },
    },
    ...(canUseIndex ? { use_index: SALES_HISTORY_INDEX } : {}),
  });
}

function computeMonthlySalesData(docs) {
  const dailyData = {};

  docs.forEach(sale => {
    const date = new Date(sale.createdAt);
    const dayKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

    if (!dailyData[dayKey]) {
      dailyData[dayKey] = {
        date: dayKey,
        sales: 0,
        revenue: 0,
        numberOfSales: 0,
        isProjected: false
      };
    }

    dailyData[dayKey].sales += sale.totalAmount;
    dailyData[dayKey].revenue += sale.totalAmount;
    dailyData[dayKey].numberOfSales += 1;
  });

  const sortedData = Object.values(dailyData).sort((a, b) =>
    a.date.localeCompare(b.date)
  );

  if (sortedData.length >= 2) {
    const projectionData = calculateDailyProjections(sortedData, 7);
    sortedData.push(...projectionData);
  }

  return sortedData;
}

function computeWeeklySalesGrowth(docs) {
  const weeklyData = {};

  docs.forEach(sale => {
    const date = new Date(sale.createdAt);
    const weekKey = getWeekKey(date);

    if (!weeklyData[weekKey]) {
      weeklyData[weekKey] = {
        week: weekKey,
        numberOfSales: 0,
        revenue: 0,
        growth: 0
      };
    }

    weeklyData[weekKey].numberOfSales += 1;
    weeklyData[weekKey].revenue += sale.totalAmount;
  });

  const sortedData = Object.values(weeklyData).sort((a, b) =>
    a.week.localeCompare(b.week)
  );

  sortedData.forEach((week, index) => {
    if (index > 0) {
      const previousWeek = sortedData[index - 1];
      week.growth = previousWeek.numberOfSales > 0
        ? ((week.numberOfSales - previousWeek.numberOfSales) / previousWeek.numberOfSales) * 100
        : 0;
    }
  });

  const projection = calculateProjection(sortedData, 'numberOfSales');
  return { data: sortedData, projection };
}

function computeAverageOrderValue(docs) {
  const weeklyAOV = {};

  docs.forEach(sale => {
    const date = new Date(sale.createdAt);
    const weekKey = getWeekKey(date);

    if (!weeklyAOV[weekKey]) {
      weeklyAOV[weekKey] = {
        week: weekKey,
        totalRevenue: 0,
        numberOfSales: 0,
        averageOrderValue: 0
      };
    }

    weeklyAOV[weekKey].totalRevenue += sale.totalAmount;
    weeklyAOV[weekKey].numberOfSales += 1;
  });

  Object.values(weeklyAOV).forEach(week => {
    week.averageOrderValue = week.numberOfSales > 0
      ? week.totalRevenue / week.numberOfSales
      : 0;
  });

  return Object.values(weeklyAOV).sort((a, b) =>
    a.week.localeCompare(b.week)
  );
}

function computeWeeklySalesBarData(docs) {
  const weeklyData = {};

  docs.forEach(sale => {
    const date = new Date(sale.createdAt);
    const weekKey = getWeekKey(date);

    if (!weeklyData[weekKey]) {
      weeklyData[weekKey] = {
        week: weekKey,
        sales: 0,
        numberOfSales: 0
      };
    }

    weeklyData[weekKey].sales += sale.totalAmount;
    weeklyData[weekKey].numberOfSales += 1;
  });

  return Object.values(weeklyData).sort((a, b) =>
    a.week.localeCompare(b.week)
  );
}

function computeTopPerformingProducts(docs, limit = 50) {
  const productSales = {};

  docs.forEach(sale => {
    (sale.items || []).forEach(item => {
      const productId = item.productVariant?.product?._id || item.productId;
      const productName = item.productVariant?.product?.name || item.name;

      if (!productSales[productId]) {
        productSales[productId] = {
          productId,
          productName,
          quantitySold: 0,
          totalRevenue: 0,
          numberOfSales: 0
        };
      }

      productSales[productId].quantitySold += item.quantity;
      productSales[productId].totalRevenue += item.subtotal;
      productSales[productId].numberOfSales += 1;
    });
  });

  return Object.values(productSales)
    .sort((a, b) => b.totalRevenue - a.totalRevenue)
    .slice(0, limit);
}

function computeWeeklyGrossMargin(docs) {
  const weeklyMargin = {};

  docs.forEach(sale => {
    if (!shouldIncludeSaleInMetrics(sale)) {
      return;
    }

    const date = new Date(sale.createdAt);
    const weekKey = getWeekKey(date);

    if (!weeklyMargin[weekKey]) {
      weeklyMargin[weekKey] = {
        week: weekKey,
        totalRevenue: 0,
        totalCost: 0,
        grossMargin: 0,
        marginPercentage: 0
      };
    }

    weeklyMargin[weekKey].totalRevenue += getSaleNetAmount(sale);
    weeklyMargin[weekKey].totalCost += getSaleNetCost(sale);
  });

  Object.values(weeklyMargin).forEach(week => {
    week.grossMargin = week.totalRevenue - week.totalCost;
    week.marginPercentage = week.totalRevenue > 0
      ? (week.grossMargin / week.totalRevenue) * 100
      : 0;
  });

  return Object.values(weeklyMargin).sort((a, b) =>
    a.week.localeCompare(b.week)
  );
}

function computeWeeklyFulfillmentTypeData(docs) {
  const weeklyFulfillment = {};

  docs.forEach(sale => {
    const date = new Date(sale.createdAt);
    const weekKey = getWeekKey(date);
    const fulfillmentType = sale.fullfilmentType || 'WALK-IN-CLIENT';

    if (!weeklyFulfillment[weekKey]) {
      weeklyFulfillment[weekKey] = {
        week: weekKey,
        delivery: 0,
        walkIn: 0,
        deliveryRevenue: 0,
        walkInRevenue: 0
      };
    }

    if (fulfillmentType === 'DELIVERY') {
      weeklyFulfillment[weekKey].delivery += 1;
      weeklyFulfillment[weekKey].deliveryRevenue += sale.totalAmount;
    } else {
      weeklyFulfillment[weekKey].walkIn += 1;
      weeklyFulfillment[weekKey].walkInRevenue += sale.totalAmount;
    }
  });

  return Object.values(weeklyFulfillment).sort((a, b) =>
    a.week.localeCompare(b.week)
  );
}

// Get daily sales data for current month with 7-day projections
function getMonthlySalesData(db, storeNo, startDate, endDate) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => ({ success: true, data: computeMonthlySalesData(result.docs || []) }))
    .catch(error => {
      console.error('Error getting monthly sales data:', error);
      return { success: false, error: error.message };
    });
}

// Get weekly sales growth with projections
function getWeeklySalesGrowth(db, storeNo, startDate, endDate) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => {
      const { data, projection } = computeWeeklySalesGrowth(result.docs || []);
      return { success: true, data, projection };
    })
    .catch(error => {
      console.error('Error getting weekly sales growth:', error);
      return { success: false, error: error.message };
    });
}

// Get average order value over time
function getAverageOrderValue(db, storeNo, startDate, endDate) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => ({ success: true, data: computeAverageOrderValue(result.docs || []) }))
    .catch(error => {
      console.error('Error getting average order value:', error);
      return { success: false, error: error.message };
    });
}

// Get weekly sales bar graph data
function getWeeklySalesBarData(db, storeNo, startDate, endDate) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => ({ success: true, data: computeWeeklySalesBarData(result.docs || []) }))
    .catch(error => {
      console.error('Error getting weekly sales bar data:', error);
      return { success: false, error: error.message };
    });
}

// Get top 50 performing products
function getTopPerformingProducts(db, storeNo, startDate, endDate, limit = 50) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => ({ success: true, data: computeTopPerformingProducts(result.docs || [], limit) }))
    .catch(error => {
      console.error('Error getting top performing products:', error);
      return { success: false, error: error.message };
    });
}

// Get weekly average gross margin
function getWeeklyGrossMargin(db, storeNo, startDate, endDate) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => ({ success: true, data: computeWeeklyGrossMargin(result.docs || []) }))
    .catch(error => {
      console.error('Error getting weekly gross margin:', error);
      return { success: false, error: error.message };
    });
}

// Get weekly fulfillment type data (Delivery vs Walk-in)
function getWeeklyFulfillmentTypeData(db, storeNo, startDate, endDate) {
  return fetchSalesInRange(db, storeNo, startDate, endDate)
    .then(result => ({ success: true, data: computeWeeklyFulfillmentTypeData(result.docs || []) }))
    .catch(error => {
      console.error('Error getting weekly fulfillment type data:', error);
      return { success: false, error: error.message };
    });
}

// Helper function to get week key (year-week format) - Week starts on Saturday
function getWeekKey(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dayOfWeek = d.getDay();
  const daysSinceSaturday = (dayOfWeek + 1) % 7;

  const saturday = new Date(d);
  saturday.setDate(d.getDate() - daysSinceSaturday);

  const weekYear = saturday.getFullYear();
  const weekNumber = getWeekNumber(saturday);
  return `${weekYear}-W${String(weekNumber).padStart(2, '0')}`;
}

// Helper function to get week number (Saturday-Friday weeks)
function getWeekNumber(date) {
  // Clone the date to avoid modifying the original
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  
  // Get day of week (0 = Sunday, 6 = Saturday)
  const dayOfWeek = d.getDay();
  
  // Calculate days since last Saturday
  // If today is Saturday (6), daysSinceSaturday = 0
  // If today is Sunday (0), daysSinceSaturday = 1
  // If today is Friday (5), daysSinceSaturday = 6
  const daysSinceSaturday = (dayOfWeek + 1) % 7;
  
  // Get the Saturday of this week
  const saturday = new Date(d);
  saturday.setDate(d.getDate() - daysSinceSaturday);
  
  // Get the first Saturday of the year
  const yearStart = new Date(d.getFullYear(), 0, 1);
  const firstSaturday = new Date(yearStart);
  const daysUntilSaturday = (6 - yearStart.getDay() + 7) % 7;
  firstSaturday.setDate(yearStart.getDate() + daysUntilSaturday);
  
  // If current date is before first Saturday, it belongs to previous year's last week
  if (saturday < firstSaturday) {
    return getWeekNumber(new Date(d.getFullYear() - 1, 11, 31));
  }
  
  // Calculate week number
  const weekNo = Math.floor((saturday - firstSaturday) / (7 * 24 * 60 * 60 * 1000)) + 1;
  
  return weekNo;
}

// Helper function to calculate projection using simple linear regression
function calculateProjection(data, key) {
  if (data.length < 2) {
    return null;
  }
  
  const n = data.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  
  data.forEach((item, index) => {
    sumX += index;
    sumY += item[key];
    sumXY += index * item[key];
    sumX2 += index * index;
  });
  
  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;
  
  // Project next value
  const nextValue = slope * n + intercept;
  
  return {
    projectedValue: Math.max(0, nextValue),
    trend: slope > 0 ? 'up' : slope < 0 ? 'down' : 'stable',
    growthRate: data.length > 1 ? ((data[data.length - 1][key] - data[0][key]) / data[0][key]) * 100 : 0
  };
}

// Helper function to calculate daily projections for the next N days
function calculateDailyProjections(data, days) {
  if (data.length < 2) {
    return [];
  }
  
  const n = data.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  
  data.forEach((item, index) => {
    sumX += index;
    sumY += item.sales;
    sumXY += index * item.sales;
    sumX2 += index * index;
  });
  
  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;
  
  // Generate projections for next N days
  const projections = [];
  const lastDate = new Date(data[data.length - 1].date);
  
  for (let i = 1; i <= days; i++) {
    const projectedValue = Math.max(0, slope * (n + i - 1) + intercept);
    const nextDate = new Date(lastDate);
    nextDate.setDate(lastDate.getDate() + i);
    
    projections.push({
      date: `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}-${String(nextDate.getDate()).padStart(2, '0')}`,
      sales: projectedValue,
      revenue: projectedValue,
      numberOfSales: Math.round(projectedValue / (data.reduce((sum, d) => sum + d.sales, 0) / data.reduce((sum, d) => sum + d.numberOfSales, 0))),
      isProjected: true
    });
  }
  
  return projections;
}

function computeWeeklyStockoutRate(docs) {
  const weeklyData = {};

  docs.forEach(doc => {
    const date = new Date(doc.date);
    const weekKey = getWeekKey(date);

    if (!weeklyData[weekKey]) {
      weeklyData[weekKey] = {
        week: weekKey,
        totalRate: 0,
        totalStockouts: 0,
        totalTracked: 0,
        count: 0,
        avgStockoutRate: 0,
        avgCritical: 0,
        avgLow: 0,
        totalCritical: 0,
        totalLow: 0,
      };
    }

    weeklyData[weekKey].totalRate += doc.stockoutRate || 0;
    weeklyData[weekKey].totalStockouts += doc.stockoutCount || 0;
    weeklyData[weekKey].totalTracked += doc.totalTracked || 0;
    weeklyData[weekKey].totalCritical += doc.criticalCount || 0;
    weeklyData[weekKey].totalLow += doc.lowCount || 0;
    weeklyData[weekKey].count += 1;
  });

  Object.values(weeklyData).forEach(week => {
    week.avgStockoutRate = week.count > 0
      ? Math.round((week.totalRate / week.count) * 100) / 100
      : 0;
    week.avgCritical = week.count > 0
      ? Math.round((week.totalCritical / week.count) * 10) / 10
      : 0;
    week.avgLow = week.count > 0
      ? Math.round((week.totalLow / week.count) * 10) / 10
      : 0;
  });

  return Object.values(weeklyData).sort((a, b) =>
    a.week.localeCompare(b.week)
  );
}

function computeMonthlyStockoutRate(docs) {
  const monthlyData = {};

  docs.forEach(doc => {
    const date = new Date(doc.date);
    const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

    if (!monthlyData[monthKey]) {
      monthlyData[monthKey] = {
        month: monthKey,
        totalRate: 0,
        totalStockouts: 0,
        totalTracked: 0,
        count: 0,
        avgStockoutRate: 0,
        avgCritical: 0,
        avgLow: 0,
        totalCritical: 0,
        totalLow: 0,
      };
    }

    monthlyData[monthKey].totalRate += doc.stockoutRate || 0;
    monthlyData[monthKey].totalStockouts += doc.stockoutCount || 0;
    monthlyData[monthKey].totalTracked += doc.totalTracked || 0;
    monthlyData[monthKey].totalCritical += doc.criticalCount || 0;
    monthlyData[monthKey].totalLow += doc.lowCount || 0;
    monthlyData[monthKey].count += 1;
  });

  Object.values(monthlyData).forEach(month => {
    month.avgStockoutRate = month.count > 0
      ? Math.round((month.totalRate / month.count) * 100) / 100
      : 0;
    month.avgCritical = month.count > 0
      ? Math.round((month.totalCritical / month.count) * 10) / 10
      : 0;
    month.avgLow = month.count > 0
      ? Math.round((month.totalLow / month.count) * 10) / 10
      : 0;
  });

  return Object.values(monthlyData).sort((a, b) =>
    a.month.localeCompare(b.month)
  );
}

function fetchStockoutSnapshots(db, storeNo) {
  return db.find({
    selector: {
      type: 'stockout-snapshot',
      storeNo: storeNo,
      snapshotType: 'main',
    },
    limit: 9999
  });
}

// Get weekly stockout rate from snapshots
function getWeeklyStockoutRate(db, storeNo) {
  return fetchStockoutSnapshots(db, storeNo)
    .then(result => ({ success: true, data: computeWeeklyStockoutRate(result.docs || []) }))
    .catch(error => {
      console.error('Error getting weekly stockout rate:', error);
      return { success: false, error: error.message };
    });
}

// Get monthly stockout rate from snapshots
function getMonthlyStockoutRate(db, storeNo) {
  return fetchStockoutSnapshots(db, storeNo)
    .then(result => ({ success: true, data: computeMonthlyStockoutRate(result.docs || []) }))
    .catch(error => {
      console.error('Error getting monthly stockout rate:', error);
      return { success: false, error: error.message };
    });
}

// Get comprehensive growth metrics in 2 DB queries instead of 9 redundant scans
function getGrowthMetrics(db, storeNo) {
  const endDate = new Date();
  const startDate = new Date(Math.max(TRACKING_START_DATE.getTime(), endDate.getTime() - 90 * 24 * 60 * 60 * 1000));
  const topProductsStartIso = new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

  return Promise.all([
    fetchSalesInRange(db, storeNo, startDate, endDate),
    fetchStockoutSnapshots(db, storeNo).catch(() => ({ docs: [] })),
  ])
    .then(([salesResult, stockoutResult]) => {
      const salesDocs = salesResult.docs || [];
      const topProductDocs = salesDocs.filter((sale) => String(sale.createdAt || '') >= topProductsStartIso);
      const stockoutDocs = stockoutResult.docs || [];
      const weekly = computeWeeklySalesGrowth(salesDocs);

      return {
        success: true,
        data: {
          dailySales: computeMonthlySalesData(salesDocs),
          weeklySalesGrowth: weekly.data,
          weeklyProjection: weekly.projection,
          averageOrderValue: computeAverageOrderValue(salesDocs),
          weeklySales: computeWeeklySalesBarData(salesDocs),
          topProducts: computeTopPerformingProducts(topProductDocs),
          weeklyGrossMargin: computeWeeklyGrossMargin(salesDocs),
          weeklyFulfillmentType: computeWeeklyFulfillmentTypeData(salesDocs),
          weeklyStockoutRate: computeWeeklyStockoutRate(stockoutDocs),
          monthlyStockoutRate: computeMonthlyStockoutRate(stockoutDocs)
        }
      };
    })
    .catch(error => {
      console.error('Error getting growth metrics:', error);
      return { success: false, error: error.message };
    });
}

module.exports = {
  getMonthlySalesData,
  getWeeklySalesGrowth,
  getAverageOrderValue,
  getWeeklySalesBarData,
  getTopPerformingProducts,
  getWeeklyGrossMargin,
  getWeeklyFulfillmentTypeData,
  getWeeklyStockoutRate,
  getMonthlyStockoutRate,
  getGrowthMetrics
};
