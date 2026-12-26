/**
 * Auth Routes
 * POST /api/auth/login      - Login
 * POST /api/auth/login/verify - Authenticator or backup code (Super Admin, Admin)
 * POST /api/auth/login/password - Choose your own password at the first sign-in
 * POST /api/auth/forgot, /forgot/reset - Forgotten password: a code by email, then a new one
 * POST /api/auth/two-factor/reset - Move your own authenticator to a new phone
 * POST /api/auth/logout     - Logout
 * GET  /api/auth/me         - Get current user profile
 * PUT  /api/auth/me         - Update own profile
 * PUT  /api/auth/change-password - Change own password
 * POST /api/auth/refresh    - Refresh JWT token
 */

import { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import {
  loginSchema,
  verifyLoginSchema,
  loginPasswordSchema,
  forgotSchema,
  forgotResetSchema,
  resetTwoFactorSchema,
  updateProfileSchema,
  changePasswordSchema,
  refreshTokenSchema,
  setPinSchema,
} from './auth.schema.js';
import { callerAddress } from '../network/network.rules.js';
import { challengeEmail } from '../website/website.passwordReset.js';
import { readChallenge } from './auth.twofactor.js';
import {
  login,
  verifyLogin,
  setFirstPassword,
  forgotPassword,
  resetForgotten,
  resetOwnTwoFactor,
  logout,
  getMe,
  updateMe,
  changePassword,
  refreshAccessToken,
  setPin,
} from './auth.controller.js';

const router = Router();
// Already one key per IPv6 network, so the limiters below need no ipKeyGenerator.
const from = (req: Request) => callerAddress(req.headers, req.ip);

// Public routes
// Wrong passwords only: 5 per 15 minutes for one email from one address. A whole restaurant shares one address, so
// the email is part of the key and a correct login never counts. callerAddress, not req.ip: on Railway that rotates.
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${from(req)}|${String(req.body?.email ?? '').trim().toLowerCase()}`,
  message: { success: false, error: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.' },
});
router.post('/login', loginLimiter, validateRequest({ body: loginSchema }), login);
// Wrong codes: 5 per 15 minutes for one account, from any address. A right password makes new challenges freely,
// so the account is the key, never the challenge.
const codeLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? readChallenge(req.body?.challenge)?.userId ?? ipKeyGenerator(req.ip ?? ''),
  message: { success: false, error: 'Too many wrong codes. Please wait 15 minutes and try again.' },
});
router.post('/login/verify', codeLimiter, validateRequest({ body: verifyLoginSchema }), verifyLogin);
router.post('/login/password', validateRequest({ body: loginPasswordSchema }), setFirstPassword);
// Asking for codes: 10 per 15 minutes from one address (and one a minute per email, in the handler).
const forgotLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `forgot|${from(req)}`,
  message: { success: false, error: 'Too many codes asked for. Please wait 15 minutes and try again.' },
});
// Wrong codes: 5 per 15 minutes for one email, whatever the address and however many codes were asked for.
const forgotResetLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 5, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `reset|${challengeEmail(String(req.body?.challenge ?? ''), Date.now()) ?? from(req)}`,
  message: { success: false, error: 'Too many wrong codes. Please wait 15 minutes and try again.' },
});
router.post('/forgot', forgotLimiter, validateRequest({ body: forgotSchema }), forgotPassword);
router.post('/forgot/reset', forgotResetLimiter, validateRequest({ body: forgotResetSchema }), resetForgotten);
router.post('/refresh', validateRequest({ body: refreshTokenSchema }), refreshAccessToken);

// Protected routes
router.post('/logout', authenticate, logout);
router.post('/two-factor/reset', authenticate, codeLimiter, validateRequest({ body: resetTwoFactorSchema }), resetOwnTwoFactor);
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
