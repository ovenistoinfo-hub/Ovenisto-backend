/**
 * Branch Wi-Fi rule, /api/branch-network
 * GET  /        - the branch's setup (Super Admin ?outletId=, Admin own branch)
 * PUT  /        - switch the rule on or off
 * POST /device  - make this computer the branch computer
 * POST /report  - the branch computer reporting its address. No sign-in: it must work on the login page too.
 */
import { Router, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { callerAddress } from './network.rules.js';
import { getNetwork, registerDevice, reportAddress, setEnabled } from './network.service.js';

export const networkRouter = Router();

const admins = [authenticate, authorize(['Super Admin', 'Admin'])];
const address = (req: Request) => callerAddress(req.headers, req.ip);
const branch = (req: Request) => {
  const id = resolveOutletScope(req);
  if (!id) throw ApiError.badRequest('Select a branch');
  return id;
};

networkRouter.get('/', admins, asyncHandler(async (req, res) => {
  res.json(ApiResponse.success(await getNetwork(branch(req), address(req))));
}));

networkRouter.put('/', admins, validateRequest({ body: z.object({ enabled: z.boolean() }) }), asyncHandler(async (req, res) => {
  await setEnabled(branch(req), req.body.enabled, req.user!);
  res.json(ApiResponse.success(await getNetwork(branch(req), address(req))));
}));

networkRouter.post('/device', admins, validateRequest({ body: z.object({ name: z.string().trim().min(1).max(100) }) }), asyncHandler(async (req, res) => {
  const deviceToken = await registerDevice(branch(req), req.body.name, address(req), req.user!);
  res.status(201).json(ApiResponse.created({ ...(await getNetwork(branch(req), address(req))), deviceToken }));
}));

const reportLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => address(req) ?? 'unknown',
  message: { success: false, error: 'Too many requests' },
});
networkRouter.post('/report', reportLimiter, validateRequest({ body: z.object({ deviceToken: z.string().length(64) }) }), asyncHandler(async (req, res) => {
  res.json(ApiResponse.success({ registered: await reportAddress(req.body.deviceToken, address(req)) }));
}));
