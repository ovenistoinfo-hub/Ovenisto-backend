/**
 * Auth Controller
 * Handles login, logout, profile, token refresh
 */

import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { prisma } from '../../config/database.js';
import { env } from '../../config/env.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import type { JwtPayload } from '../../types/index.js';
import { logActivity } from '../users/user.activity.js';
import { getIO } from '../../socket.js';
import { mailReady, sendResetCode } from '../../utils/mail.js';
import { challengeEmail, checkChallenge, createChallenge, makeResetCode, RESET_CODE_TTL_MS } from '../website/website.passwordReset.js';
import { isPasswordStep, issuedAfter, passwordStepUser, signPasswordStep } from './auth.password.js';
import { suspendUnusedAccounts, UNUSED_DAYS } from '../users/user.unused.js';
import type { Prisma } from '@prisma/client';
import { callerAddress } from '../network/network.rules.js';
import { isOffNetwork } from '../network/network.service.js';
import {
  clearTwoFactor, hashBackupCode, matchTotp, needsTwoFactor, newBackupCodes, newSecret, otpauthUrl, readChallenge,
  sealSecret, signChallenge, useCode,
} from './auth.twofactor.js';
import type {
  LoginInput, UpdateProfileInput, ChangePasswordInput, SetPinInput, VerifyLoginInput, ResetTwoFactorInput,
} from './auth.schema.js';

// Helper: map Prisma UserRole enum to frontend-friendly string
function mapRole(role: string): string {
  const roleMap: Record<string, string> = {
    SUPER_ADMIN: 'Super Admin',
    ADMIN: 'Admin',
    MANAGER: 'Manager',
    CASHIER: 'Cashier',
    WAITER: 'Waiter',
    KITCHEN: 'Kitchen Staff',
    KITCHEN_MANAGER: 'Kitchen Manager',
    FLOOR_MANAGER: 'Floor Manager',
    DELIVERY_MANAGER: 'Delivery Manager',
    STORE_MANAGER: 'Store Manager',
    ACCOUNTANT: 'Accountant',
    RIDER: 'Rider',
    CUSTOMER_SCREEN: 'Customer Screen',
  };
  return roleMap[role] || role;
}

// Helper: generate JWT access token
function generateAccessToken(userId: string, email: string, role: string, outletId?: string | null): string {
  const payload: JwtPayload = { userId, email, role, outletId: outletId ?? undefined };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN } as any);
}

// Helper: generate refresh token (longer-lived)
function generateRefreshToken(userId: string): string {
  return jwt.sign({ userId, type: 'refresh' }, env.JWT_SECRET, { expiresIn: '30d' });
}

/**
 * POST /api/auth/login
 */
export const login = asyncHandler(async (req: Request, res: Response) => {
  const { email, password } = req.body as LoginInput;

  // Find user by email
  const user = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
    include: { outlet: { select: { id: true, name: true, code: true } } },
  });

  if (!user) {
    throw ApiError.unauthorized('Invalid email or password');
  }

  // Password first, so the account's status is only revealed to someone who knows it.
  const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
  if (!isPasswordValid) {
    await logActivity(prisma, {
      outletId: user.outletId, actorId: null, actorName: 'Unknown', action: 'login_failed',
      targetUserId: user.id, targetName: user.name, summary: 'Sign-in with a wrong password',
    });
    throw ApiError.unauthorized('Invalid email or password');
  }

  if (user.status !== 'active') {
    await logActivity(prisma, {
      outletId: user.outletId, actorId: user.id, actorName: user.name, action: 'login_blocked',
      targetUserId: user.id, targetName: user.name, summary: `Sign-in refused: account ${user.status}`,
    });
    throw ApiError.unauthorized(user.status === 'pending'
      ? "This account is waiting for approval."
      : 'Account is deactivated. Contact your administrator.');
  }

  if (await suspendUnusedAccounts(user.id)) {
    throw ApiError.unauthorized(`This account was suspended because it was not used for ${UNUSED_DAYS} days. Ask an Admin to reactivate it.`);
  }

  if (user.mustChangePassword) {
    if (!req.body.setPassword) {
      throw ApiError.forbidden('Choose your own password first: sign in once to the Ovenisto staff website, then come back here.');
    }
    res.json(ApiResponse.success({ passwordStep: true, challenge: signPasswordStep(user) }));
    return;
  }
  await continueSignIn(req, res, user);
});

/** After the password: the authenticator step for Super Admin and Admin, a session for everyone else. */
async function continueSignIn(req: Request, res: Response, user: SessionUser) {
  if (needsTwoFactor(user.role)) {
    const enrolled = await prisma.userTwoFactor.findUnique({ where: { userId: user.id }, select: { userId: true } });
    if (enrolled) {
      res.json(ApiResponse.success({ twoFactor: 'code', challenge: signChallenge({ userId: user.id }) }));
      return;
    }
    const secret = newSecret();
    res.json(ApiResponse.success({
      twoFactor: 'setup', challenge: signChallenge({ userId: user.id, secret }), secret, otpauthUrl: otpauthUrl(secret, user.email),
    }));
    return;
  }

  // Away from the branch the sign-in works, but `authenticate` then opens only the person's own schedule and leave.
  const offNetwork = await isOffNetwork({ role: mapRole(user.role), outletId: user.outletId }, callerAddress(req.headers, req.ip));
  const session = await startSession(user, offNetwork ? 'Signed in away from the branch Wi-Fi (schedule and leave only)' : undefined);
  res.json(ApiResponse.success({ ...session, user: { ...session.user, offNetwork } }, 'Login successful'));
}

/** Everywhere the person is signed in, over: HTTP sessions by their age, open sockets now. */
const passwordSet = (hash: string) => ({ passwordHash: hash, mustChangePassword: false, passwordChangedAt: new Date() });
const dropSockets = (userId: string) => getIO()?.in(`user:${userId}`).disconnectSockets(true);

/**
 * POST /api/auth/login/password
 * First sign-in with the password an Admin gave: the person chooses their own, then the sign-in goes on.
 */
export const setFirstPassword = asyncHandler(async (req: Request, res: Response) => {
  const { challenge, password } = req.body as { challenge: string; password: string };
  const id = passwordStepUser(challenge);
  const user = id && await prisma.user.findUnique({ where: { id }, include: { outlet: { select: { id: true, name: true, code: true } } } });
  if (!user || user.status !== 'active' || !user.mustChangePassword || !isPasswordStep(challenge, user)) {
    throw ApiError.badRequest('This sign-in took too long. Enter your temporary password again.');
  }
  if (await bcrypt.compare(password, user.passwordHash)) throw ApiError.badRequest('Choose a password different from the one you were given');
  const data = passwordSet(await bcrypt.hash(password, 10));
  // Only while the temporary one still stands: a second tap, or an Admin giving a new one meanwhile, changes nothing.
  const { count } = await prisma.user.updateMany({ where: { id: user.id, passwordHash: user.passwordHash }, data });
  if (count === 0) throw ApiError.badRequest('This sign-in took too long. Enter your temporary password again.');
  await logActivity(prisma, {
    outletId: user.outletId, actorId: user.id, actorName: user.name, action: 'password_changed',
    targetUserId: user.id, targetName: user.name, summary: 'Chose their own password',
  });
  dropSockets(user.id);
  await continueSignIn(req, res, { ...user, ...data });
});

const staffReset = () => `${env.JWT_SECRET}:staff-password-reset`;
const WRONG_CODE = 'That code is wrong or has expired. Ask for a new one.';
// One code per email a minute; in memory is enough, it only slows down repeats.
const codeSentAt = new Map<string, number>();

/**
 * POST /api/auth/forgot
 * Emails a 6-digit code. The answer never tells whether the email has an account, so the email is not waited for either.
 */
export const forgotPassword = asyncHandler(async (req: Request, res: Response) => {
  const email = (req.body.email as string).toLowerCase();
  if (!mailReady() && env.NODE_ENV === 'production') {
    throw new ApiError('Password reset by email is not set up yet. Ask your Admin for a new password.', 503);
  }
  const now = Date.now();
  if (now - (codeSentAt.get(email) ?? 0) < 60_000) throw ApiError.tooManyRequests('Please wait a minute before asking for another code.');
  if (codeSentAt.size > 5000) codeSentAt.clear();
  codeSentAt.set(email, now);

  const user = await prisma.user.findUnique({ where: { email }, select: { status: true, passwordHash: true } });
  const active = user?.status === 'active';
  const code = makeResetCode();
  // The hash is part of the signature, so a used code stops working.
  const challenge = createChallenge(staffReset(), email, code, active ? user.passwordHash : '', now);
  if (active) sendResetCode(email, code, 'in the staff app').catch((err) => console.error('[password-reset] email failed:', err));
  res.json(ApiResponse.success({ challenge, expiresInMinutes: RESET_CODE_TTL_MS / 60000 }));
});

/** POST /api/auth/forgot/reset: the emailed code and a new password. */
export const resetForgotten = asyncHandler(async (req: Request, res: Response) => {
  const { challenge, code, password } = req.body as { challenge: string; code: string; password: string };
  const email = challengeEmail(challenge, Date.now());
  const user = email ? await prisma.user.findUnique({ where: { email } }) : null;
  if (!user || user.status !== 'active' || !checkChallenge(staffReset(), challenge, code, user.passwordHash, Date.now())) {
    throw ApiError.badRequest(WRONG_CODE);
  }
  const data = passwordSet(await bcrypt.hash(password, 10));
  const { count } = await prisma.user.updateMany({ where: { id: user.id, passwordHash: user.passwordHash }, data });
  if (count === 0) throw ApiError.badRequest(WRONG_CODE);
  await logActivity(prisma, {
    outletId: user.outletId, actorId: user.id, actorName: user.name, action: 'password_reset',
    targetUserId: user.id, targetName: user.name, summary: 'Reset a forgotten password by email',
  });
  dropSockets(user.id);
  res.json(ApiResponse.success({ reset: true }, 'Password changed. Sign in with the new one.'));
});

type SessionUser = Prisma.UserGetPayload<{ include: { outlet: { select: { id: true; name: true; code: true } } } }>;

/** The end of every sign-in: tokens, last login and the activity row. */
async function startSession(user: SessionUser, summary = 'Signed in') {
  const role = mapRole(user.role);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date(), lastSeenAt: new Date() } }),
    logActivity(prisma, {
      outletId: user.outletId, actorId: user.id, actorName: user.name, action: 'login',
      targetUserId: user.id, targetName: user.name, summary,
    }),
  ]);
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role,
      phone: user.phone,
      branch: user.branch,
      avatar: user.avatar,
      outletId: user.outletId,
      outlet: user.outlet,
    },
    accessToken: generateAccessToken(user.id, user.email, role, user.outletId),
    refreshToken: generateRefreshToken(user.id),
  };
}

/**
 * POST /api/auth/login/verify
 * Second step for Super Admin and Admin. The first right code of a setup stores the phone and returns the backup codes.
 */
export const verifyLogin = asyncHandler(async (req: Request, res: Response) => {
  const { challenge, code } = req.body as VerifyLoginInput;
  const c = readChallenge(challenge);
  if (!c) throw ApiError.unauthorized('This sign-in took too long. Enter your password again.');

  const user = await prisma.user.findUnique({
    where: { id: c.userId },
    include: { outlet: { select: { id: true, name: true, code: true } } },
  });
  if (!user || user.status !== 'active') throw ApiError.unauthorized('Account is deactivated. Contact your administrator.');

  const wrongCode = async () => {
    await logActivity(prisma, {
      outletId: user.outletId, actorId: null, actorName: 'Unknown', action: 'login_failed',
      targetUserId: user.id, targetName: user.name, summary: 'Sign-in with a wrong authenticator code',
    });
    return ApiError.unauthorized('That code is wrong or already used. Wait for the next one and try again.');
  };

  if (c.secret) {
    const step = matchTotp(c.secret, code, Date.now());
    if (step === null) throw await wrongCode();
    const backupCodes = newBackupCodes();
    try {
      // create, not upsert: an older setup challenge must never replace a phone that is already set up.
      await prisma.$transaction([
        prisma.userTwoFactor.create({
          data: { userId: user.id, secret: sealSecret(c.secret), backupCodes: backupCodes.map(hashBackupCode), lastStep: step },
        }),
        logActivity(prisma, {
          outletId: user.outletId, actorId: user.id, actorName: user.name, action: 'two_factor_on',
          targetUserId: user.id, targetName: user.name, summary: 'Set up the authenticator app',
        }),
      ]);
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        throw ApiError.unauthorized('An authenticator app is already set up for this account. Enter your password again.');
      }
      throw err;
    }
    res.json(ApiResponse.success({ ...(await startSession(user)), backupCodes }, 'Login successful'));
    return;
  }

  const used = await useCode(user.id, code);
  if (!used) throw await wrongCode();
  res.json(ApiResponse.success(
    await startSession(user, used === 'backup' ? 'Signed in with a backup code' : 'Signed in'),
    'Login successful',
  ));
});

/**
 * POST /api/auth/two-factor/reset
 * Moves your own authenticator to a new phone: the next sign-in shows a new QR code.
 * 400, never 401, for a wrong entry: the staff app signs out on a 401.
 */
export const resetOwnTwoFactor = asyncHandler(async (req: Request, res: Response) => {
  const { password, code } = req.body as ResetTwoFactorInput;
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (!(await bcrypt.compare(password, user.passwordHash))) throw ApiError.badRequest('Current password is incorrect');
  if (!(await useCode(user.id, code))) throw ApiError.badRequest('That code is wrong or already used');
  await clearTwoFactor(user, { id: user.id, name: user.name });
  res.json(ApiResponse.success(null, 'Authenticator removed. Sign in again to set up the new phone.'));
});

/**
 * POST /api/auth/logout
 */
export const logout = asyncHandler(async (_req: Request, res: Response) => {
  // With JWT, logout is handled client-side by removing the token
  // For extra security, you could add token blacklisting here
  res.json(ApiResponse.success(null, 'Logged out successfully'));
});

/**
 * GET /api/auth/me
 */
export const getMe = asyncHandler(async (req: Request, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      phone: true,
      branch: true,
      avatar: true,
      outletId: true,
      status: true,
      lastLogin: true,
      createdAt: true,
      outlet: { select: { id: true, name: true, code: true } },
    },
  });

  if (!user) {
    throw ApiError.notFound('User not found');
  }

  res.json(
    ApiResponse.success({
      ...user,
      role: mapRole(user.role),
      offNetwork: req.user!.offNetwork ?? false,
    })
  );
});

/**
 * PUT /api/auth/me
 */
export const updateMe = asyncHandler(async (req: Request, res: Response) => {
  const updates = req.body as UpdateProfileInput;

  const user = await prisma.user.update({
    where: { id: req.user!.id },
    data: updates,
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      phone: true,
      branch: true,
      avatar: true,
      outletId: true,
      status: true,
    },
  });

  res.json(
    ApiResponse.success(
      { ...user, role: mapRole(user.role) },
      'Profile updated successfully'
    )
  );
});

/**
 * PUT /api/auth/change-password
 */
export const changePassword = asyncHandler(async (req: Request, res: Response) => {
  const { currentPassword, newPassword } = req.body as ChangePasswordInput;

  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { id: true, name: true, email: true, role: true, outletId: true, passwordHash: true },
  });

  if (!user) {
    throw ApiError.notFound('User not found');
  }

  const isValid = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!isValid) {
    throw ApiError.badRequest('Current password is incorrect');
  }

  await prisma.user.update({ where: { id: user.id }, data: passwordSet(await bcrypt.hash(newPassword, 10)) });
  await logActivity(prisma, {
    outletId: user.outletId, actorId: user.id, actorName: user.name, action: 'password_changed',
    targetUserId: user.id, targetName: user.name, summary: 'Changed their password',
  });
  dropSockets(user.id);

  // Every other device is signed out; this one goes on with these.
  res.json(ApiResponse.success({
    accessToken: generateAccessToken(user.id, user.email, mapRole(user.role), user.outletId),
    refreshToken: generateRefreshToken(user.id),
  }, 'Password changed successfully'));
});

/**
 * PUT /api/auth/pin
 */
export const setPin = asyncHandler(async (req: Request, res: Response) => {
  const { pin } = req.body as SetPinInput;

  const pinHash = await bcrypt.hash(pin, 10);
  await prisma.user.update({
    where: { id: req.user!.id },
    data: { pinHash },
  });

  res.json(ApiResponse.success(null, 'PIN set successfully'));
});

/**
 * POST /api/auth/refresh
 */
export const refreshAccessToken = asyncHandler(async (req: Request, res: Response) => {
  const { refreshToken } = req.body;

  if (!refreshToken) {
    throw ApiError.badRequest('Refresh token is required');
  }

  let decoded: { userId: string; type: string; iat?: number };
  try {
    decoded = jwt.verify(refreshToken, env.JWT_SECRET) as { userId: string; type: string; iat?: number };
  } catch {
    throw ApiError.unauthorized('Invalid or expired refresh token');
  }

  if (decoded.type !== 'refresh') {
    throw ApiError.unauthorized('Invalid token type');
  }

  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    select: { id: true, email: true, role: true, outletId: true, status: true, passwordChangedAt: true },
  });

  if (!user || user.status !== 'active' || !issuedAfter(decoded.iat, user.passwordChangedAt)) {
    throw ApiError.unauthorized('User not found or deactivated');
  }

  const role = mapRole(user.role);
  const newAccessToken = generateAccessToken(user.id, user.email, role, user.outletId);
  const newRefreshToken = generateRefreshToken(user.id);

  res.json(
    ApiResponse.success({
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    })
  );
});
