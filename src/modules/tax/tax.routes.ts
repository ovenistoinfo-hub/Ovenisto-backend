/**
 * Sales tax authority (PRA), /api/tax
 * GET  /setup                - the branch's connection and how many bills are waiting (Super Admin ?outletId=, Admin own branch)
 * PUT  /setup                - save it
 * POST /test                 - send a made-up bill to the test system
 * POST /resend               - try the waiting and refused bills again
 * POST /bill/:orderNumber    - the tax number and check link a bill prints
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getTaxSetup, reportChangedBills, resendWaiting, saveTaxSetup, taxForPrint, testConnection } from './tax.service.js';

export const taxRouter = Router();

const admins = [authenticate, authorize(['Super Admin', 'Admin'])];
const branch = (req: Request) => {
  const id = resolveOutletScope(req);
  if (!id) throw ApiError.badRequest('Select a branch');
  return id;
};

taxRouter.get('/setup', admins, asyncHandler(async (req, res) => {
  res.json(ApiResponse.success(await getTaxSetup(branch(req))));
}));

const setupSchema = z.object({
  mode: z.enum(['off', 'test', 'live']),
  posId: z.string().trim().regex(/^\d{0,15}$/, 'The POS ID has only digits'),
  token: z.string().trim().min(8, 'That token is too short').max(500).optional(),
  pctCode: z.string().trim().regex(/^\d{8}$/, 'The service code has 8 digits'),
});
taxRouter.put('/setup', admins, validateRequest({ body: setupSchema }), asyncHandler(async (req, res) => {
  await saveTaxSetup(branch(req), req.body, req.user!);
  res.json(ApiResponse.success(await getTaxSetup(branch(req))));
}));

taxRouter.post('/test', admins, asyncHandler(async (req, res) => {
  res.json(ApiResponse.success(await testConnection(branch(req))));
}));

taxRouter.post('/resend', admins, asyncHandler(async (req, res) => {
  await resendWaiting(branch(req));
  res.json(ApiResponse.success(await getTaxSetup(branch(req))));
}));

taxRouter.post('/bill/:orderNumber', authenticate, asyncHandler(async (req, res) => {
  res.json(ApiResponse.success(await taxForPrint(req.params.orderNumber, resolveOutletScope(req))));
}));

// Everything that can pay, change or cancel an order. The bills to report are then worked out from the orders themselves.
const TOUCHES_ORDERS = /^\/(orders|delivery|self-order|website\/orders|payments|reservations|cancellation-requests|tables)(\/|$)/;

export function reportAfterOrderChange(req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'GET' && TOUCHES_ORDERS.test(req.path)) res.on('finish', () => { if (res.statusCode < 400) void reportChangedBills(); });
  next();
}
