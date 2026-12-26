/**
 * User Controller
 * Handles user CRUD operations (Admin+ only)
 */

import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { needsOwnPassword } from '../auth/auth.password.js';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import type { CreateUserInput, UpdateUserInput, UserQueryInput } from '../auth/auth.schema.js';
import { UserRole } from '@prisma/client';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { userAccessError } from './user.access.js';
import { suspendUnusedAccounts } from './user.unused.js';
import { getIO, onlineUserIds } from '../../socket.js';
import { accountChangeSummary, approvalDecisionError, approvalNeeded } from './user.approval.js';
import { activityWhere, logActivity } from './user.activity.js';
import { clearTwoFactor } from '../auth/auth.twofactor.js';

// Several writes per account change; Prisma's 5 s default hit P2028 over the public DB proxy.
const TX_OPTIONS = { timeout: 20000 };

const userCreateSelect = {
  id: true, name: true, email: true, phone: true, role: true, branch: true, outletId: true,
  avatar: true, status: true, createdAt: true,
  outlet: { select: { id: true, name: true, code: true } },
} as const;

/** A Rider account needs a delivery profile once it is live. */
async function ensureRiderProfile(user: { id: string; name: string; phone: string | null }) {
  await prisma.deliveryRider.upsert({
    where: { userId: user.id },
    update: { name: user.name, phone: user.phone ?? null },
    create: { userId: user.id, name: user.name, phone: user.phone ?? null, status: 'available' },
  });
}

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
export function toFrontendRole(role: string): string {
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

  await suspendUnusedAccounts();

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
        twoFactor: { select: { enabledAt: true } },
        outlet: { select: { id: true, name: true, code: true } },
      },
    }),
    prisma.user.count({ where }),
  ]);

  const mappedUsers = users.map(({ twoFactor, ...u }) => ({ ...mapUser(u), twoFactorOn: !!twoFactor }));
  res.json(ApiResponse.paginated(mappedUsers, page, limit, total));
});

/**
 * GET /api/users/online
 * Ids of the staff whose app is connected right now. Read from the open sockets, never stored.
 * shortcut: sees only this process's sockets, use io.fetchSockets() with an adapter if the backend ever runs on several instances.
 */
export const getOnlineUsers = asyncHandler(async (req: Request, res: Response) => {
  const sockets = [...(getIO()?.sockets.sockets.values() ?? [])].map((s) => s.data);
  res.json(ApiResponse.success(onlineUserIds(sockets, resolveOutletScope(req))));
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

  const actorRole = req.user?.role;
  // Only a role below your own, and a branch user creates only in their own branch.
  const createScope = resolveOutletScope(req);
  const createDenied = userAccessError({ actorRole: actorRole ?? '', scope: createScope, newRole: input.role, newOutletId: input.outletId });
  if (createDenied) throw ApiError.forbidden(createDenied);
  if (createScope && !input.outletId) input.outletId = createScope;

  // Check if email already exists
  // A rejected request never became an account, so its email can be asked for again (the row is reused).
  const existing = await prisma.user.findUnique({ where: { email: input.email.toLowerCase() } });
  if (existing && existing.status !== 'rejected') {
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
  // Anyone but the owner (Super Admin) only requests the account; it can't sign in until approved.
  const needsApproval = approvalNeeded(actorRole ?? '', { create: true }) !== null;
  const actor = req.user!;
  const user = await prisma.$transaction(async (tx) => {
    const fields = {
        name: input.name,
        email: input.email.toLowerCase(),
        passwordHash,
        mustChangePassword: needsOwnPassword(input.role),
        passwordChangedAt: null,
        phone: input.phone ?? null,
        role: toPrismaRole(input.role),
        branch: input.branch ?? null,
        outletId: input.outletId ?? null,
        avatar: input.avatar ?? null,
        status: needsApproval ? 'pending' : input.status ?? 'active',
        lastSeenAt: new Date(), // a reused rejected account starts a fresh 30-day unused clock
    };
    const created = await (existing
      ? tx.user.updateMany({ where: { id: existing.id, status: 'rejected' }, data: fields }).then(async (r) => {
          if (r.count !== 1) throw ApiError.conflict('A user with this email already exists');
          return tx.user.findUniqueOrThrow({ where: { id: existing.id }, select: userCreateSelect });
        })
      : tx.user.create({ data: fields, select: userCreateSelect }));

    if (employeeId) {
      const claimed = await tx.employee.updateMany({
        where: { id: employeeId, userId: null },
        data: { userId: created.id },
      });
      if (claimed.count !== 1) {
        throw ApiError.conflict('This employee was just linked to another login. Please refresh and try again.');
      }
    }

    if (needsApproval) {
      await tx.accountApproval.create({
        data: {
          type: 'new_account', targetUserId: created.id, targetName: created.name, outletId: created.outletId,
          requestedById: actor.id, requestedByName: actor.name, newRole: input.role,
        },
      });
    }
    await logActivity(tx, {
      outletId: created.outletId, actorId: actor.id, actorName: actor.name,
      action: needsApproval ? 'account_requested' : 'account_created',
      targetUserId: created.id, targetName: created.name,
      summary: `${needsApproval ? 'Requested' : 'Created'} a ${input.role} account`,
    });

    return created;
  }, TX_OPTIONS);

  // A pending Rider gets the profile when the owner approves, so it never shows in the rider list before.
  if (input.role === 'Rider' && !needsApproval) await ensureRiderProfile(user);

  res.status(201).json(ApiResponse.created(
    { ...mapUser(user), pendingApproval: needsApproval ? 'new_account' : null },
    needsApproval ? 'Account sent for approval' : 'User created successfully',
  ));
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
  const actor = req.user!;
  const roleChange = input.role !== undefined && toPrismaRole(input.role) !== existing.role;
  const reactivate = input.status === 'active' && existing.status === 'inactive';

  // Before anything else: who may edit this account, and may they set this role / branch.
  const editDenied = userAccessError({
    actorRole: actor.role,
    scope: resolveOutletScope(req),
    actorId: actor.id,
    target: { id: existing.id, role: toFrontendRole(existing.role), outletId: existing.outletId },
    newRole: input.role,
    newOutletId: input.outletId,
    write: true,
  });
  if (editDenied === 'User not found') throw ApiError.notFound(editDenied);
  if (editDenied) throw ApiError.forbidden(editDenied);

  // A pending or rejected account is switched on only through its approval request.
  if (input.status !== undefined && input.status !== existing.status && (existing.status === 'pending' || existing.status === 'rejected')) {
    throw ApiError.badRequest('This account is decided on the Approvals list');
  }
  const request = approvalNeeded(actor.role, { roleChange, reactivate });
  if (request && roleChange && reactivate) {
    throw ApiError.badRequest('Ask to reactivate the account first, then change its role');
  }
  if (request) {
    const open = await prisma.accountApproval.findFirst({ where: { targetUserId: id, type: request, status: 'pending' } });
    if (open) throw ApiError.conflict('A request for this account is already waiting for approval');
  }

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
  if (input.role !== undefined && !request) updateData.role = toPrismaRole(input.role);
  if (input.branch !== undefined) updateData.branch = input.branch;
  if (input.outletId !== undefined) updateData.outletId = input.outletId;
  if (input.avatar !== undefined) updateData.avatar = input.avatar;
  if (input.status !== undefined && request !== 'reactivate') updateData.status = input.status;
  if (updateData.status === 'active' && reactivate) updateData.lastSeenAt = new Date(); // restarts the 30-day unused clock

  // Hash new password if provided
  if (input.password) {
    // A temporary one again: it ends their sessions, and they choose their own at the next sign-in.
    updateData.passwordHash = await bcrypt.hash(input.password, 10);
    updateData.mustChangePassword = needsOwnPassword(input.role ?? existing.role);
    updateData.passwordChangedAt = new Date();
  }

  // Branch names only for the activity line.
  const branchMoved = input.outletId !== undefined && input.outletId !== existing.outletId;
  const outletNames = branchMoved
    ? new Map((await prisma.outlet.findMany({
        where: { id: { in: [existing.outletId, input.outletId].filter((o): o is string => !!o) } },
        select: { id: true, name: true },
      })).map((o) => [o.id, o.name]))
    : null;
  const summary = accountChangeSummary(
    { name: existing.name, email: existing.email, role: toFrontendRole(existing.role), status: existing.status,
      outletName: outletNames && existing.outletId ? outletNames.get(existing.outletId) ?? null : null },
    { name: input.name, email: input.email, role: updateData.role ? toFrontendRole(updateData.role) : undefined,
      status: updateData.status, password: !!input.password,
      outletName: outletNames ? (input.outletId ? outletNames.get(input.outletId) ?? null : null) : undefined },
  );

  const user = await prisma.$transaction(async (tx) => {
    if (request) {
      // Lock the account row so two clicks at once can't both open the same request.
      await tx.$queryRaw`SELECT 1 FROM "users" WHERE id = ${id} FOR UPDATE`;
      const open = await tx.accountApproval.findFirst({ where: { targetUserId: id, type: request, status: 'pending' } });
      if (open) throw ApiError.conflict('A request for this account is already waiting for approval');
    }
   const updated = await tx.user.update({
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
    const who = { outletId: existing.outletId, actorId: actor.id, actorName: actor.name, targetUserId: id, targetName: updated.name };
    if (summary) {
      const action = updateData.status === 'inactive' ? 'account_suspended'
        : updateData.status === 'active' && existing.status === 'inactive' ? 'account_reactivated'
        : 'account_changed';
      await logActivity(tx, { ...who, action, summary });
    }
    if (request) {
      await tx.accountApproval.create({
        data: {
          type: request, targetUserId: id, targetName: updated.name, outletId: existing.outletId,
          requestedById: actor.id, requestedByName: actor.name,
          fromRole: toFrontendRole(existing.role), newRole: request === 'role_change' ? input.role : null,
        },
      });
      await logActivity(tx, {
        ...who,
        action: request === 'role_change' ? 'role_change_requested' : 'reactivation_requested',
        summary: request === 'role_change'
          ? `Asked the owner to change role ${toFrontendRole(existing.role)} to ${input.role}`
          : 'Asked the owner to reactivate the account',
      });
    }
    return updated;
  }, TX_OPTIONS);

  // Suspending signs the person out at once: HTTP calls already re-check status, this drops open sockets.
  if (updateData.status === 'inactive' || input.password) getIO()?.in(`user:${id}`).disconnectSockets(true);

  // Sync DeliveryRider profile: create if role became Rider, update name/phone if already Rider
  const newRole = updateData.role ?? existing.role;
  if (newRole === 'RIDER' && (user.status === 'active' || user.status === 'inactive')) {
    await prisma.deliveryRider.upsert({
      where: { userId: id },
      update: {
        ...(updateData.name  !== undefined && { name:  updateData.name }),
        ...(updateData.phone !== undefined && { phone: updateData.phone }),
      },
      create: { userId: id, name: user.name, phone: user.phone ?? null, status: 'available' },
    });
  }

  res.json(ApiResponse.success(
    { ...mapUser(user), pendingApproval: request },
    request ? 'Saved. The owner must approve the ' + (request === 'role_change' ? 'role change' : 'reactivation') : 'User updated successfully',
  ));
});

const APPROVAL_LABEL: Record<string, string> = { new_account: 'new account', role_change: 'role change', reactivate: 'reactivation' };

/**
 * GET /api/users/approvals?status=pending|decided&page=&limit=
 * Owner approval requests. Super Admin sees every branch; Admin and Manager see their own branch.
 * `employeeLinked` tells the owner whether Approve is possible for a new account.
 */
export const listApprovals = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const decided = req.query.status === 'decided';
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const where: any = { status: decided ? { in: ['approved', 'rejected'] } : 'pending' };
  if (scope) where.outletId = scope;
  const [rows, total] = await Promise.all([
    prisma.accountApproval.findMany({ where, orderBy: { createdAt: decided ? 'desc' : 'asc' }, skip: (page - 1) * limit, take: limit }),
    prisma.accountApproval.count({ where }),
  ]);
  const targetIds = [...new Set(rows.map((r) => r.targetUserId))];
  const [linked, targets] = await Promise.all([
    prisma.employee.findMany({ where: { userId: { in: targetIds }, status: 'active' }, select: { userId: true } }),
    prisma.user.findMany({ where: { id: { in: targetIds } }, select: { id: true, role: true, status: true, email: true } }),
  ]);
  const linkedSet = new Set(linked.map((e) => e.userId));
  const targetMap = new Map(targets.map((t) => [t.id, t]));
  const data = rows.map((r) => {
    const t = targetMap.get(r.targetUserId);
    return {
      ...r,
      targetRole: t ? toFrontendRole(t.role) : null,
      targetStatus: t?.status ?? null,
      targetEmail: t?.email ?? null,
      employeeLinked: linkedSet.has(r.targetUserId),
    };
  });
  res.json(ApiResponse.paginated(data, page, limit, total));
});

/**
 * POST /api/users/approvals/:id/decide  { decision: 'approve' | 'reject', note? }
 * Super Admin, or a branch Admin for their own branch. The request is claimed with a guarded update, so two clicks decide once.
 */
export const decideApproval = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { decision, note } = req.body as { decision: 'approve' | 'reject'; note?: string };
  const actor = req.user!;
  const request = await prisma.accountApproval.findUnique({ where: { id } });
  if (!request) throw ApiError.notFound('Request not found');
  const target = await prisma.user.findUnique({ where: { id: request.targetUserId } });
  if (!target) throw ApiError.notFound('Account not found');
  const employeeLinked = (await prisma.employee.count({ where: { userId: target.id, status: 'active' } })) > 0;

  const denied = approvalDecisionError({
    decision,
    decider: { id: actor.id, role: actor.role, outletId: actor.outletId ?? null },
    request: { status: request.status, type: request.type, requestedById: request.requestedById, outletId: request.outletId, newRole: request.newRole },
    target: { id: target.id, role: toFrontendRole(target.role), status: target.status, outletId: target.outletId, employeeLinked },
  });
  if (denied === 'Request not found') throw ApiError.notFound(denied);
  if (denied) throw ApiError.badRequest(denied);

  const approve = decision === 'approve';
  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.accountApproval.updateMany({
      where: { id, status: 'pending' },
      data: { status: approve ? 'approved' : 'rejected', decidedById: actor.id, decidedByName: actor.name, decidedAt: new Date(), note: note?.trim() || null },
    });
    if (claimed.count !== 1) throw ApiError.conflict('This request was already decided');

    let user = target;
    if (request.type === 'new_account') {
      user = await tx.user.update({ where: { id: target.id }, data: { status: approve ? 'active' : 'rejected', lastSeenAt: new Date() } });
      // A rejected account frees its employee record so a correct account can be requested.
      if (!approve) await tx.employee.updateMany({ where: { userId: target.id }, data: { userId: null } });
    } else if (approve && request.type === 'role_change' && request.newRole) {
      user = await tx.user.update({ where: { id: target.id }, data: { role: toPrismaRole(request.newRole) } });
    } else if (approve && request.type === 'reactivate') {
      user = await tx.user.update({ where: { id: target.id }, data: { status: 'active', lastSeenAt: new Date() } });
    }

    const what = request.type === 'role_change'
      ? `role change ${request.fromRole ?? ''} to ${request.newRole ?? ''}`.replace('  ', ' ')
      : APPROVAL_LABEL[request.type] ?? request.type;
    await logActivity(tx, {
      outletId: request.outletId, actorId: actor.id, actorName: actor.name,
      action: approve ? 'approval_approved' : 'approval_rejected',
      targetUserId: target.id, targetName: target.name,
      summary: `${approve ? 'Approved' : 'Rejected'} ${what} asked by ${request.requestedByName}${note?.trim() ? `: ${note.trim()}` : ''}`,
    });
    return user;
  }, TX_OPTIONS);

  if (approve && updated.role === 'RIDER' && updated.status === 'active') await ensureRiderProfile(updated);

  res.json(ApiResponse.success({ id, status: approve ? 'approved' : 'rejected' }, approve ? 'Approved' : 'Rejected'));
});

/**
 * GET /api/users/activity?page=&limit=&userId=
 * Account activity, newest first. Super Admin: every branch (or the X-Outlet-Id one); Admin: own branch.
 */
export const listActivity = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const where: any = activityWhere(req.query);
  if (scope) where.outletId = scope;
  if (typeof req.query.userId === 'string' && req.query.userId) where.targetUserId = req.query.userId;
  const [rows, total] = await Promise.all([
    prisma.activityLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.activityLog.count({ where }),
  ]);
  res.json(ApiResponse.paginated(rows, page, limit, total));
});

/**
 * POST /api/users/:id/two-factor/reset
 * For an Admin who lost the phone and the backup codes. Their next sign-in shows a new QR code.
 */
export const resetTwoFactor = asyncHandler(async (req: Request, res: Response) => {
  const target = await prisma.user.findUnique({
    where: { id: req.params.id as string }, select: { id: true, name: true, role: true, outletId: true },
  });
  if (!target) throw ApiError.notFound('User not found');
  const denied = userAccessError({
    actorId: req.user!.id, actorRole: req.user!.role, scope: resolveOutletScope(req), write: true,
    target: { id: target.id, role: toFrontendRole(target.role), outletId: target.outletId },
  });
  if (denied === 'User not found') throw ApiError.notFound(denied);
  if (denied) throw ApiError.forbidden(denied);
  if (!(await clearTwoFactor(target, req.user!))) throw ApiError.badRequest('This account has no authenticator app set up');
  res.json(ApiResponse.success(null, 'Authenticator reset'));
});
