/**
 * User Controller
 * Handles user CRUD operations (Admin+ only)
 */

import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import type { CreateUserInput, UpdateUserInput, UserQueryInput } from '../auth/auth.schema.js';
import { UserRole } from '@prisma/client';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { userAccessError } from './user.access.js';

// Map frontend role string to Prisma enum
function toPrismaRole(role: string): UserRole {
  const map: Record<string, UserRole> = {
    'Super Admin': UserRole.SUPER_ADMIN,
    'Admin': UserRole.ADMIN,
    'Manager': UserRole.MANAGER,
    'Cashier': UserRole.CASHIER,
    'Waiter': UserRole.WAITER,
    'Kitchen Staff': UserRole.KITCHEN,
    'Kitchen Manager': UserRole.KITCHEN_MANAGER,
    'Floor Manager': UserRole.FLOOR_MANAGER,
    'Delivery Manager': UserRole.DELIVERY_MANAGER,
    'Store Manager': UserRole.STORE_MANAGER,
    'Accountant': UserRole.ACCOUNTANT,
    'Rider': UserRole.RIDER,
    'Customer Screen': UserRole.CUSTOMER_SCREEN,
  };
  return map[role] || UserRole.CASHIER;
}

// Map Prisma enum to frontend string
function toFrontendRole(role: string): string {
  const map: Record<string, string> = {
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
  return map[role] || role;
}

// Map user for frontend response (strip passwordHash, convert role, convert Decimals)
function mapUser(user: any) {
  const { passwordHash, ...rest } = user;
  return {
    ...rest,
    role: toFrontendRole(rest.role),
  };
}

/**
 * GET /api/users
 */
export const getUsers = asyncHandler(async (req: Request, res: Response) => {
  const { page, limit, search, role, status, outletId } = req.query as unknown as UserQueryInput;
  const skip = (page - 1) * limit;

  const where: any = {};

  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { email: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search } },
    ];
  }

  if (role) {
    where.role = toPrismaRole(role);
  }

  if (status) {
    where.status = status;
  }

  const scope = resolveOutletScope(req);
  if (scope) {
    where.outletId = scope;
  } else if (outletId) {
    where.outletId = outletId;
  }

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        branch: true,
        outletId: true,
        avatar: true,
        status: true,
        lastLogin: true,
        createdAt: true,
        outlet: { select: { id: true, name: true, code: true } },
      },
    }),
    prisma.user.count({ where }),
  ]);

  const mappedUsers = users.map(mapUser);
  res.json(ApiResponse.paginated(mappedUsers, page, limit, total));
});

/**
 * GET /api/users/staff-picker
 * Minimal, broadly-accessible user list (id/name/role only) for dropdowns that any
 * POS-facing role needs to populate (e.g. cancellation-request approver/responsible
 * person pickers) — unlike GET /users (Manager+ only), every role that can initiate a
 * cancellation can call this.
 */
export const getStaffPicker = asyncHandler(async (req: Request, res: Response) => {
  const { roles, outletId } = req.query as { roles?: string; outletId?: string };
  const where: any = { status: 'active' };

  if (roles) {
    const requested = roles.split(',').map((r) => toPrismaRole(r.trim()));
    where.role = { in: requested };
  }

  // Same pattern as getUsers: resolveOutletScope wins for non-Super-Admin (pinned to
  // their own outlet) and for Super Admin on a specific outlet. When Super Admin is on
  // "All Outlets" (scope === null), an explicit outletId lets a caller still scope this
  // to one branch (e.g. the order's own outlet for a cancellation-request picker).
  const scope = resolveOutletScope(req);
  if (scope) {
    where.outletId = scope;
  } else if (outletId) {
    where.outletId = outletId;
  }

  const users = await prisma.user.findMany({
    where,
    select: { id: true, name: true, role: true },
    orderBy: { name: 'asc' },
  });

  res.json(ApiResponse.success(users.map((u) => ({ ...u, role: toFrontendRole(u.role) }))));
});

/**
 * GET /api/users/:id
 */
export const getUser = asyncHandler(async (req: Request, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.params.id },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      branch: true,
      outletId: true,
      avatar: true,
      status: true,
      lastLogin: true,
      createdAt: true,
      outlet: { select: { id: true, name: true, code: true } },
    },
  });

  if (!user) {
    throw ApiError.notFound('User not found');
  }
  const denied = userAccessError({
    actorRole: req.user?.role ?? '',
    scope: resolveOutletScope(req),
    target: { role: toFrontendRole(user.role), outletId: user.outletId },
  });
  if (denied) throw ApiError.notFound('User not found');

  res.json(ApiResponse.success(mapUser(user)));
});

/**
 * POST /api/users
 */
export const createUser = asyncHandler(async (req: Request, res: Response) => {
  const input = req.body as CreateUserInput;

  // Only an Admin/Super Admin actor may create another owner-role (Super Admin/Admin)
  // account — Manager is authorized on this route but must not be able to escalate.
  const actorRole = req.user?.role;
  if (['Super Admin', 'Admin'].includes(input.role) && !['Super Admin', 'Admin'].includes(actorRole ?? '')) {
    throw ApiError.forbidden('Only an Admin or Super Admin can create an owner account');
  }
  // Only a Super Admin gives the Super Admin role, and a branch user creates only in their own branch.
  const createScope = resolveOutletScope(req);
  const createDenied = userAccessError({ actorRole: actorRole ?? '', scope: createScope, newRole: input.role, newOutletId: input.outletId });
  if (createDenied) throw ApiError.forbidden(createDenied);
  if (createScope && !input.outletId) input.outletId = createScope;

  // Check if email already exists
  const existing = await prisma.user.findUnique({ where: { email: input.email.toLowerCase() } });
  if (existing) {
    throw ApiError.conflict('A user with this email already exists');
  }

  const employeeId = (req.body as any).employeeId as string | undefined | null;

  // Validate the linked employee BEFORE creating anything, so a bad employeeId fails
  // fast with a clear error instead of surfacing as a generic transaction rollback.
  if (employeeId) {
    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) {
      throw ApiError.notFound('Employee not found');
    }
    if (employee.userId !== null) {
      throw ApiError.conflict('This employee already has a login account');
    }
    const scope = resolveOutletScope(req);
    if (scope && employee.outletId !== scope) {
      throw ApiError.notFound('Employee not found');
    }
  }

  // Hash password
  const passwordHash = await bcrypt.hash(input.password, 10);

  // Create the User and claim the Employee row atomically. The claim uses a
  // conditional updateMany + affected-count check (same race-safety pattern as
  // cash-settlement.service.ts's createSettlement) so that if two requests try to
  // link the same employee at once, the loser's whole transaction — including the
  // User row it just created — rolls back instead of leaving an orphaned login or
  // double-linking the employee.
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        name: input.name,
        email: input.email.toLowerCase(),
        passwordHash,
        phone: input.phone ?? null,
        role: toPrismaRole(input.role),
        branch: input.branch ?? null,
        outletId: input.outletId ?? null,
        avatar: input.avatar ?? null,
        status: input.status ?? 'active',
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        branch: true,
        outletId: true,
        avatar: true,
        status: true,
        createdAt: true,
        outlet: { select: { id: true, name: true, code: true } },
      },
    });

    if (employeeId) {
      const claimed = await tx.employee.updateMany({
        where: { id: employeeId, userId: null },
        data: { userId: created.id },
      });
      if (claimed.count !== 1) {
        throw ApiError.conflict('This employee was just linked to another login. Please refresh and try again.');
      }
    }

    return created;
  });

  // Auto-create DeliveryRider profile for Rider role
  if (input.role === 'Rider') {
    await prisma.deliveryRider.upsert({
      where: { userId: user.id },
      update: { name: user.name, phone: user.phone ?? null },
      create: { userId: user.id, name: user.name, phone: user.phone ?? null, status: 'available' },
    });
  }

  res.status(201).json(ApiResponse.created(mapUser(user), 'User created successfully'));
});

/**
 * GET /api/users/unlinked-employees
 * Returns employees that have no portal user account yet (userId is null)
 */
export const getUnlinkedEmployees = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const where: any = { userId: null, status: 'active' };
  if (scope) where.outletId = scope;

  const employees = await prisma.employee.findMany({
    where,
    orderBy: { firstName: 'asc' },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      designation: true,
      outletId: true,
      outlet: { select: { id: true, name: true } },
    },
  });
  res.json(ApiResponse.success(employees));
});

/**
 * PUT /api/users/:id
 */
export const updateUser = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const input = req.body as UpdateUserInput;

  // Check user exists
  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) {
    throw ApiError.notFound('User not found');
  }
  // Before anything else: who may edit this account, and may they set this role / branch.
  const editDenied = userAccessError({
    actorRole: req.user?.role ?? '',
    scope: resolveOutletScope(req),
    target: { role: toFrontendRole(existing.role), outletId: existing.outletId },
    newRole: input.role,
    newOutletId: input.outletId,
  });
  if (editDenied === 'User not found') throw ApiError.notFound(editDenied);
  if (editDenied) throw ApiError.forbidden(editDenied);

  // If email is being changed, check it's not taken
  if (input.email && input.email.toLowerCase() !== existing.email) {
    const emailTaken = await prisma.user.findUnique({
      where: { email: input.email.toLowerCase() },
    });
    if (emailTaken) {
      throw ApiError.conflict('A user with this email already exists');
    }
  }

  // Build update data
  const updateData: any = {};
  if (input.name !== undefined) updateData.name = input.name;
  if (input.email !== undefined) updateData.email = input.email.toLowerCase();
  if (input.phone !== undefined) updateData.phone = input.phone;
  if (input.role !== undefined) updateData.role = toPrismaRole(input.role);
  if (input.branch !== undefined) updateData.branch = input.branch;
  if (input.outletId !== undefined) updateData.outletId = input.outletId;
  if (input.avatar !== undefined) updateData.avatar = input.avatar;
  if (input.status !== undefined) updateData.status = input.status;

  // Hash new password if provided
  if (input.password) {
    updateData.passwordHash = await bcrypt.hash(input.password, 10);
  }

  const user = await prisma.user.update({
    where: { id },
    data: updateData,
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      branch: true,
      outletId: true,
      avatar: true,
      status: true,
      lastLogin: true,
      createdAt: true,
      outlet: { select: { id: true, name: true, code: true } },
    },
  });

  // Sync DeliveryRider profile: create if role became Rider, update name/phone if already Rider
  const newRole = updateData.role ?? existing.role;
  if (newRole === 'RIDER') {
    await prisma.deliveryRider.upsert({
      where: { userId: id },
      update: {
        ...(updateData.name  !== undefined && { name:  updateData.name }),
        ...(updateData.phone !== undefined && { phone: updateData.phone }),
      },
      create: { userId: id, name: user.name, phone: user.phone ?? null, status: 'available' },
    });
  }

  res.json(ApiResponse.success(mapUser(user), 'User updated successfully'));
});

/**
 * DELETE /api/users/:id
 * Permanently deletes the user from database (unlinks linked Employee account)
 */
export const deleteUser = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  // Prevent self-deletion
  if (req.user!.id === id) {
    throw ApiError.badRequest('You cannot delete your own account');
  }

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) {
    throw ApiError.notFound('User not found');
  }

  const deleteDenied = userAccessError({
    actorRole: req.user?.role ?? '',
    scope: resolveOutletScope(req),
    target: { role: toFrontendRole(user.role), outletId: user.outletId },
  });
  if (deleteDenied === 'User not found') throw ApiError.notFound(deleteDenied);
  if (deleteDenied) throw ApiError.forbidden(deleteDenied);

  await prisma.$transaction(async (tx) => {
    // 1. Unlink linked Employee (sets userId to null so Employee profile remains intact)
    await tx.employee.updateMany({
      where: { userId: id },
      data: { userId: null },
    });

    // 2. Delete linked DeliveryRider profile if present
    await tx.deliveryRider.deleteMany({ where: { userId: id } });

    // 3. Delete user attendance, schedules, leaves, penalties if any
    await tx.attendanceRecord.deleteMany({ where: { userId: id } });
    await tx.leaveRequest.deleteMany({ where: { OR: [{ userId: id }, { reviewedById: id }] } });
    await tx.leaveBalance.deleteMany({ where: { userId: id } });
    await tx.staffSchedule.deleteMany({ where: { userId: id } });
    await tx.staffPenalty.deleteMany({ where: { userId: id } });

    // 4. Clear User FK references on operational logs so historical logs remain intact
    await tx.order.updateMany({ where: { staffId: id }, data: { staffId: null } });
    await tx.order.updateMany({ where: { acceptedById: id }, data: { acceptedById: null } });
    await tx.shift.updateMany({ where: { cashierId: id }, data: { cashierId: null } });
    await tx.stockAdjustment.updateMany({ where: { adjustedById: id }, data: { adjustedById: null } });
    await tx.warehouse.updateMany({ where: { managerId: id }, data: { managerId: null } });
    await tx.purchaseRequest.deleteMany({ where: { requestedById: id } });
    await tx.purchaseRequest.updateMany({ where: { approvedById: id }, data: { approvedById: null } });
    await tx.purchase.updateMany({ where: { createdById: id }, data: { createdById: null } });

    // 5. Permanently delete User row from Database
    await tx.user.delete({ where: { id } });
  }, { timeout: 60000 });

  res.json(ApiResponse.success(null, 'User permanently deleted from database'));
});
