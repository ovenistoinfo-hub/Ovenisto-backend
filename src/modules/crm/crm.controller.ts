/**
 * CRM Controller
 * GET /api/crm/overview?from&to — customer groups today, who to call, and the customer report for a date range.
 */
import type { Request, Response } from 'express';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { ApiError } from '../../utils/ApiError.js';
import { parseDateRange } from '../reports/reports.helpers.js';
import { buildCustomerAnalytics } from '../reports/reports.controller.js';
import { MAX_REPORT_DAYS, rangeTooLong } from './crm.helpers.js';
import { customerHabits, loadCrmConfig, loadSegmentedCustomers, segmentSummary, whoToCall } from './crm.service.js';

export const getOverview = asyncHandler(async (req: Request, res: Response) => {
  const from = req.query.from as string;
  const to = req.query.to as string;
  const { gte, lte } = parseDateRange(from, to);
  if (rangeTooLong(from, to)) throw ApiError.badRequest(`Pick a range of at most ${MAX_REPORT_DAYS} days`);
  const scope = resolveOutletScope(req);
  const now = new Date();

  const config = await loadCrmConfig(scope);
  const [customers, analytics, habits] = await Promise.all([
    loadSegmentedCustomers(scope, config, now),
    buildCustomerAnalytics(from, to, scope ?? undefined),
    customerHabits(scope, gte, lte),
  ]);

  const groupById = new Map(customers.map((c) => [c.id, c.segment]));
  const report = {
    ...analytics,
    ordersPerCustomer: analytics.totalCustomersActive > 0 ? Math.round((analytics.totalOrders / analytics.totalCustomersActive) * 10) / 10 : 0,
    topCustomers: analytics.topCustomers.slice(0, 5).map((t) => ({ ...t, segment: (t.customerId && groupById.get(t.customerId)) || null })),
    habits,
  };

  res.json(ApiResponse.success({
    config,
    segments: segmentSummary(customers, config, now),
    whoToCall: whoToCall(customers, now),
    report,
  }));
});
