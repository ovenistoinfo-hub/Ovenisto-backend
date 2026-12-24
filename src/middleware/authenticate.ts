/**
 * JWT Authentication Middleware
 * Verifies JWT tokens and attaches user to request
 */

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ApiError } from '../utils/ApiError.js';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import type { JwtPayload } from '../types/index.js';
import { callerAddress, openAnywhere } from '../modules/network/network.rules.js';
import { issuedAfter } from '../modules/auth/auth.password.js';
import { isOffNetwork, offNetworkError } from '../modules/network/network.service.js';

// Map Prisma UserRole enum to frontend-friendly string
const ROLE_MAP: Record<string, string> = {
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

const SEEN_EVERY_MS = 60 * 60 * 1000;

// Extend Express Request type to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        name: string;
        email: string;
        role: string;
        outletId?: string | null;
        /** Away from the branch Wi-Fi: only the person's own schedule and leave are open. */
        offNetwork?: boolean;
      };
    }
  }
}

/**
 * Middleware to verify JWT token and attach user to request
 */
export const authenticate = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw ApiError.unauthorized('No token provided');
    }

    const token = authHeader.split(' ')[1];

    if (!token) {
      throw ApiError.unauthorized('Invalid token format');
    }

    // Verify JWT token
    let decoded: JwtPayload;
    try {
      decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayload;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw ApiError.unauthorized('Token expired');
      }
      throw ApiError.unauthorized('Invalid token');
    }

    // Find user from database
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        outletId: true,
        status: true,
        lastSeenAt: true,
        passwordChangedAt: true,
      },
    });

    if (!user) {
      throw ApiError.unauthorized('User not found');
    }

    if (user.status !== 'active') {
      throw ApiError.unauthorized('Account is deactivated');
    }

    if (!issuedAfter(decoded.iat, user.passwordChangedAt)) {
      throw ApiError.unauthorized('Password changed. Please sign in again.');
    }

    const role = ROLE_MAP[user.role] || user.role;
    const offNetwork = await isOffNetwork({ role, outletId: user.outletId }, callerAddress(req.headers, req.ip), token);
    if (offNetwork && !openAnywhere(req.method, req.originalUrl)) throw offNetworkError();

    // Keeps the 30-day unused rule off anyone who uses the app without signing in again. At most one write an hour,
    // not awaited: a failed write must not fail the request.
    if (Date.now() - user.lastSeenAt.getTime() > SEEN_EVERY_MS) {
      prisma.user.update({ where: { id: user.id }, data: { lastSeenAt: new Date() } }).catch((err) => console.error('lastSeenAt', err));
    }

    // Attach user to request (map Prisma enum role to frontend string)
    req.user = {
      id: user.id,
      name: user.name,
      email: user.email,
      role,
      outletId: user.outletId,
      offNetwork,
    };

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Optional authentication - attaches user if token exists, but doesn't require it
 */
export const optionalAuth = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      return next();
    }

    try {
      const decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayload;
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          outletId: true,
          status: true,
          passwordChangedAt: true,
        },
      });

      if (user && user.status === 'active' && issuedAfter(decoded.iat, user.passwordChangedAt)) {
        const role = ROLE_MAP[user.role] || user.role;
        // An error, not "no user": a dropped user reads as an expired session and signs the person out.
        const offNetwork = await isOffNetwork({ role, outletId: user.outletId }, callerAddress(req.headers, req.ip), token);
        if (offNetwork && !openAnywhere(req.method, req.originalUrl)) return next(offNetworkError());
        req.user = {
          id: user.id,
          name: user.name,
          email: user.email,
          role,
          outletId: user.outletId,
          offNetwork,
        };
      }
    } catch {
      // Token invalid, continue without user
    }

    next();
  } catch {
    next();
  }
};
