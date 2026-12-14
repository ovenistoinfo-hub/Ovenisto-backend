/**
 * Auth Routes
 * POST /api/auth/login      - Login
 * POST /api/auth/logout     - Logout
 * GET  /api/auth/me         - Get current user profile
 * PUT  /api/auth/me         - Update own profile
 * PUT  /api/auth/change-password - Change own password
 * POST /api/auth/refresh    - Refresh JWT token
 */

import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import {
  loginSchema,
  updateProfileSchema,
  changePasswordSchema,
  refreshTokenSchema,
  setPinSchema,
} from './auth.schema.js';
import {
  login,
  logout,
  getMe,
  updateMe,
  changePassword,
  refreshAccessToken,
  setPin,
} from './auth.controller.js';

const router = Router();

// Public routes
// Wrong passwords only: 5 per 15 minutes for one email from one address (staging lets about double
// through, see the 2026-12-13 QA report). A whole restaurant shares one
// address, so the email is part of the key and a correct login never counts.
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${String(req.body?.email ?? '').trim().toLowerCase()}`,
  message: { success: false, error: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.' },
});
router.post('/login', loginLimiter, validateRequest({ body: loginSchema }), login);
router.post('/refresh', validateRequest({ body: refreshTokenSchema }), refreshAccessToken);

// Protected routes
router.post('/logout', authenticate, logout);
router.get('/me', authenticate, getMe);
router.put('/me', authenticate, validateRequest({ body: updateProfileSchema }), updateMe);
router.put(
  '/change-password',
  authenticate,
  validateRequest({ body: changePasswordSchema }),
  changePassword
);

router.put(
  '/pin',
  authenticate,
  authorize(['Super Admin', 'Admin', 'Manager', 'Floor Manager']),
  validateRequest({ body: setPinSchema }),
  setPin
);

export default router;
