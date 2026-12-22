import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ROLE_ALERTS } from './alert.rules.js';
import { loadAlerts } from './alert.service.js';

export const alertsRouter = Router();

/** GET /api/alerts - what needs this person's attention now. A role without alerts gets an empty list. */
alertsRouter.get('/', authenticate, asyncHandler(async (req, res) => {
  const { id, role } = req.user!;
  const scope = resolveOutletScope(req);
  const kinds = ROLE_ALERTS[role] ?? [];
  // A null scope means every branch, so staff without a branch must get nothing.
  const allowed = kinds.length > 0 && (role === 'Super Admin' || !!scope);
  res.json(ApiResponse.success(allowed ? await loadAlerts({ id, role, scope }, kinds) : []));
}));
