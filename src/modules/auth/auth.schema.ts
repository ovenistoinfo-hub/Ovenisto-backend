/**
 * Auth & User Zod Validation Schemas
 */

import { z } from 'zod';
import { newPassword } from './auth.password.js';

// ============================================
// Auth Schemas
// ============================================

export const loginSchema = z.object({
  email: z.string().email('Invalid email format'),
  password: z.string().min(1, 'Password is required'),
  rememberMe: z.boolean().optional().default(false),
  /** The client can show the "choose your own password" step. The rider app can't. */
  setPassword: z.boolean().optional(),
});

export const loginPasswordSchema = z.object({ challenge: z.string().min(1).max(2000), password: newPassword });
export const forgotSchema = z.object({ email: z.string().trim().email('Invalid email format').max(100) });
export const forgotResetSchema = z.object({
  challenge: z.string().min(1).max(2000),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  password: newPassword,
});

export const verifyLoginSchema = z.object({
  challenge: z.string().min(1).max(2000),
  code: z.string().trim().min(6, 'Enter the 6-digit code').max(20),
});

export const resetTwoFactorSchema = z.object({
  password: z.string().min(1, 'Password is required').max(100),
  code: z.string().trim().min(6, 'Enter the 6-digit code').max(20),
});

export const updateProfileSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100).optional(),
  phone: z.string().max(20).optional().nullable(),
  avatar: z.string().optional().nullable(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword,
});

export const setPinSchema = z.object({
  pin: z.string().regex(/^\d{4}$/, 'PIN must be exactly 4 digits'),
});

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

// ============================================
// User Schemas
// ============================================

const userRoleEnum = z.enum([
  'Super Admin',
  'Admin',
  'Manager',
  'Cashier',
  'Waiter',
  'Kitchen Staff',
  'Kitchen Manager',
  'Floor Manager',
  'Delivery Manager',
  'Store Manager',
  'Accountant',
  'Rider',
  'Customer Screen',
]);

// Roles that can be created without a linked Employee record: the two owner
// roles (not "staff" in the HR sense) plus Customer Screen (a shared kiosk
// display, not a person to onboard).
export const employeeLinkExemptRoles = ['Super Admin', 'Admin', 'Customer Screen'];

export const createUserSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(100),
    email: z.string().email('Invalid email format').max(100),
    password: newPassword,
    phone: z.string().max(20).optional().nullable(),
    role: userRoleEnum,
    branch: z.string().max(100).optional().nullable(),
    outletId: z.string().uuid().optional().nullable(),
    avatar: z.string().optional().nullable(),
    status: z.enum(['active', 'inactive']).optional().default('active'),
    employeeId: z.string().uuid().optional().nullable(),
  })
  .superRefine((data, ctx) => {
    if (!employeeLinkExemptRoles.includes(data.role) && !data.employeeId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['employeeId'],
        message: 'An onboarded Employee must be linked to create a login for this role',
      });
    }
  });

export const updateUserSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  email: z.string().email().max(100).optional(),
  password: newPassword.optional(),
  phone: z.string().max(20).optional().nullable(),
  role: userRoleEnum.optional(),
  branch: z.string().max(100).optional().nullable(),
  outletId: z.string().uuid().optional().nullable(),
  avatar: z.string().optional().nullable(),
  status: z.enum(['active', 'inactive']).optional(),
});

export const userQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(500).default(20),
  search: z.string().optional(),
  role: userRoleEnum.optional(),
  status: z.enum(['active', 'inactive']).optional(),
  outletId: z.string().uuid().optional(),
});

// Type exports
export type LoginInput = z.infer<typeof loginSchema>;
export type VerifyLoginInput = z.infer<typeof verifyLoginSchema>;
export type ResetTwoFactorInput = z.infer<typeof resetTwoFactorSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type SetPinInput = z.infer<typeof setPinSchema>;
export type CreateUserInput = z.infer<typeof createUserSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
export type UserQueryInput = z.infer<typeof userQuerySchema>;
