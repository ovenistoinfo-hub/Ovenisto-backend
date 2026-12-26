import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import {
  getSalesReport,
  getPnlReport,
  getItemsReport,
  getStockReport,
  getDashboard,
  getSalesByChannel,
  getSalesByCategory,
  getSalesByPaymentMethod,
  getTopItems,
  getNetProfit,
  getOverview,
  getDealsPerformance,
  getDealInsights,
  getSalesByStaff,
  getSalesByOutlet,
  getCancellationRequestsReport,
  getPurchasesBySupplier,
  getExpensesBreakdown,
  getWasteBreakdown,
  getAttendanceAnalytics,
  getReservationAnalytics,
  getDeliveryPerformance,
  getCashSettlementTrends,
  getCustomerAnalytics,
  getSalesTiming,
} from './reports.controller.js';

const reportRoles = ['Super Admin', 'Admin', 'Manager', 'Accountant'];
// The summary tiles on Stock Adjustments and Purchases; the people who open those pages need them.
const wasteReportRoles = [...reportRoles, 'Store Manager', 'Kitchen Manager'];
const purchaseReportRoles = [...reportRoles, 'Store Manager'];

export const reportsRouter = Router();

reportsRouter.get('/sales',            authenticate, authorize(reportRoles), getSalesReport);
reportsRouter.get('/pnl',              authenticate, authorize(reportRoles), getPnlReport);
reportsRouter.get('/items',            authenticate, authorize(reportRoles), getItemsReport);
reportsRouter.get('/stock',            authenticate, authorize(reportRoles), getStockReport);
reportsRouter.get('/dashboard',        authenticate, authorize(reportRoles), getDashboard);
reportsRouter.get('/sales-by-channel', authenticate, authorize(reportRoles), getSalesByChannel);
reportsRouter.get('/sales-by-category', authenticate, authorize(reportRoles), getSalesByCategory);
reportsRouter.get('/sales-by-payment-method', authenticate, authorize(reportRoles), getSalesByPaymentMethod);
reportsRouter.get('/top-items', authenticate, authorize(reportRoles), getTopItems);
reportsRouter.get('/net-profit', authenticate, authorize(reportRoles), getNetProfit);
reportsRouter.get('/overview', authenticate, authorize(reportRoles), getOverview);
reportsRouter.get('/deals-performance', authenticate, authorize(reportRoles), getDealsPerformance);
reportsRouter.get('/deal-insights', authenticate, authorize(reportRoles), getDealInsights);
reportsRouter.get('/sales-by-staff', authenticate, authorize(reportRoles), getSalesByStaff);
reportsRouter.get('/sales-by-outlet', authenticate, authorize(reportRoles), getSalesByOutlet);
reportsRouter.get('/cancellation-requests', authenticate, authorize(reportRoles), getCancellationRequestsReport);
reportsRouter.get('/purchases-by-supplier', authenticate, authorize(purchaseReportRoles), getPurchasesBySupplier);
reportsRouter.get('/expenses-breakdown', authenticate, authorize(reportRoles), getExpensesBreakdown);
reportsRouter.get('/waste-breakdown', authenticate, authorize(wasteReportRoles), getWasteBreakdown);
reportsRouter.get('/attendance', authenticate, authorize(reportRoles), getAttendanceAnalytics);
reportsRouter.get('/reservations', authenticate, authorize(reportRoles), getReservationAnalytics);
reportsRouter.get('/delivery', authenticate, authorize(reportRoles), getDeliveryPerformance);
reportsRouter.get('/cash-settlements', authenticate, authorize(reportRoles), getCashSettlementTrends);
reportsRouter.get('/customer-analytics', authenticate, authorize(reportRoles), getCustomerAnalytics);
reportsRouter.get('/sales-timing', authenticate, authorize(reportRoles), getSalesTiming);
