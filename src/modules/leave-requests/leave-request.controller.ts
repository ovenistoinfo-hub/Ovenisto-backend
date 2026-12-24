import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import type { Prisma } from '@prisma/client';
import { resolveOutletScope, resolveCreateOutlet } from '../../middleware/outletScope.js';
import { leaveDaysByYear, leaveSchema } from './leave.rules.js';

const adminRoles = ['Super Admin', 'Admin', 'Manager'];

function currentYear(): number {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).getFullYear();
}

function todayStr(): string {
  // Use PKT (UTC+5) so midnight shifts stamp the correct local date
  const pkt = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return pkt.toISOString().split('T')[0];
}

export const getMyBalance = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const year = currentYear();

  const balance = await prisma.leaveBalance.upsert({
    where: { userId_year: { userId, year } },
    update: {},
    create: { userId, year },
  });

  return res.json(ApiResponse.success(balance));
});

export const getAllBalances = asyncHandler(async (req: Request, res: Response) => {
  const year = currentYear();
  const scope = resolveOutletScope(req);

  const where: any = { year };
  if (scope) where.user = { outletId: scope };

  const balances = await prisma.leaveBalance.findMany({
    where,
    include: { user: { select: { id: true, name: true, role: true, outletId: true } } },
    orderBy: { user: { name: 'asc' } },
  });

  return res.json(ApiResponse.success(balances));
});

export const updateBalance = asyncHandler(async (req: Request, res: Response) => {
  const { userId } = req.params;
  const year = currentYear();
  const { annual, sick, casual, halfday } = req.body;
  for (const v of [annual, sick, casual, halfday]) {
    if (v != null && (!Number.isFinite(Number(v)) || Number(v) < 0)) {
      throw new ApiError('Leave balances must be zero or more', 400);
    }
  }

  const balance = await prisma.leaveBalance.upsert({
    where: { userId_year: { userId, year } },
    update: {
      ...(annual != null ? { annual: Number(annual) } : {}),
      ...(sick   != null ? { sick:   Number(sick)   } : {}),
      ...(casual != null ? { casual: Number(casual) } : {}),
      ...(halfday != null ? { halfday: Number(halfday) } : {}),
    },
    create: {
      userId,
      year,
      annual: annual != null ? Number(annual) : 14,
      sick:   sick   != null ? Number(sick)   : 6,
      casual: casual != null ? Number(casual) : 6,
      halfday: halfday != null ? Number(halfday) : 10,
    },
  });

  return res.json(ApiResponse.success(balance, 'Balance updated'));
});

export const getLeaveRequests = asyncHandler(async (req: Request, res: Response) => {
  const { status, userId: filterUserId } = req.query as Record<string, string>;
  const role = req.user!.role;
  // Away from the branch a Manager sees only their own leave, not the team's.
  const isAdmin = adminRoles.includes(role) && !req.user!.offNetwork;

  const where: Record<string, unknown> = {};
  if (!isAdmin) {
    where.userId = req.user!.id;
  } else {
    if (filterUserId) where.userId = filterUserId;
    const scope = resolveOutletScope(req);
    if (scope) where.outletId = scope;
  }
  if (status) where.status = status;

  const data = await prisma.leaveRequest.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      user: { select: { id: true, name: true, role: true } },
      reviewedBy: { select: { id: true, name: true } },
    },
  });

  return res.json(ApiResponse.success(data));
});

type BalancedType = 'annual' | 'sick' | 'casual';
const TX = { timeout: 20000 };

/** Leave days of these dates per year, by the person's published schedule and weekly day off. */
async function daysFor(tx: Prisma.TransactionClient, userId: string, startDate: string, endDate: string) {
  const [emp, published] = await Promise.all([
    tx.employee.findFirst({ where: { userId }, select: { defaultOffDay: true } }),
    tx.staffSchedule.findMany({ where: { userId, status: 'published' }, select: { weekStart: true, shifts: true } }),
  ]);
  return leaveDaysByYear(startDate, endDate, published, emp?.defaultOffDay ?? 1);
}

const total = (days: Map<number, number>) => [...days.values()].reduce((a, b) => a + b, 0);

export const submitLeaveRequest = asyncHandler(async (req: Request, res: Response) => {
  const parsed = leaveSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(parsed.error.errors[0].message, 400);
  const { leaveType, startDate, endDate, reason } = parsed.data;
  const userId = req.user!.id;
  const outletId = resolveCreateOutlet(req);

  const request = await prisma.$transaction(async (tx) => {
    // One request at a time per person: two sent together must see each other.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

    // Dates are plain "YYYY-MM-DD" strings, so string comparison is date comparison.
    const overlapping = await tx.leaveRequest.findFirst({
      where: { userId, status: { in: ['pending', 'approved'] }, startDate: { lte: endDate }, endDate: { gte: startDate } },
      select: { startDate: true, endDate: true },
    });
    if (overlapping) {
      throw new ApiError(`You already have a leave request from ${overlapping.startDate} to ${overlapping.endDate} that overlaps these dates`, 400);
    }

    const days = await daysFor(tx, userId, startDate, endDate);
    if (leaveType !== 'emergency') {
      // Requests still waiting count too, or several small ones together pass the balance.
      const waiting = await tx.leaveRequest.findMany({ where: { userId, leaveType, status: 'pending' }, select: { startDate: true, endDate: true } });
      const waitingDays = await Promise.all(waiting.map((w) => daysFor(tx, userId, w.startDate, w.endDate)));
      for (const [year, asked] of days) {
        const balance = await tx.leaveBalance.upsert({ where: { userId_year: { userId, year } }, update: {}, create: { userId, year } });
        const pending = waitingDays.reduce((sum, w) => sum + (w.get(year) ?? 0), 0);
        const left = Math.max(0, balance[leaveType] - balance[`${leaveType}Used`] - pending);
        if (asked > left) {
          throw new ApiError(
            `Not enough ${leaveType} leave for ${year}: ${left} day${left === 1 ? '' : 's'} left${pending ? ` (${pending} waiting for approval)` : ''}, ${asked} asked for.`,
            400,
          );
        }
      }
    }

    return tx.leaveRequest.create({
      data: { userId, outletId, leaveType, startDate, endDate, totalDays: total(days), reason, appliedOn: todayStr() },
    });
  }, TX);

  return res.status(201).json(ApiResponse.created(request, 'Leave request submitted'));
});

export const cancelLeaveRequest = asyncHandler(async (req: Request, res: Response) => {
  const existing = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new ApiError('Leave request not found', 404);
  if (existing.userId !== req.user!.id) throw new ApiError('Leave request not found', 404);
  if (existing.status !== 'pending') throw new ApiError('Only pending requests can be cancelled', 400);

  // Only while still pending: an approval at the same moment wins.
  const gone = await prisma.leaveRequest.deleteMany({ where: { id: existing.id, status: 'pending' } });
  if (gone.count === 0) throw new ApiError('Only pending requests can be cancelled', 400);
  return res.json(ApiResponse.success(null, 'Leave request cancelled'));
});

export const reviewLeaveRequest = asyncHandler(async (req: Request, res: Response) => {
  const { action, reviewNote } = req.body;
  if (!action || !['approve', 'reject'].includes(action)) {
    throw new ApiError('action must be "approve" or "reject"', 400);
  }

  const existing = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new ApiError('Leave request not found', 404);

  const scope = resolveOutletScope(req);
  if (scope && existing.outletId !== scope) throw new ApiError('Leave request not found', 404);

  if (existing.userId === req.user!.id) throw new ApiError('You cannot review your own leave request', 403);
  if (existing.status !== 'pending') throw new ApiError('Only pending requests can be reviewed', 400);

  const newStatus = action === 'approve' ? 'approved' : 'rejected';

  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.leaveRequest.updateMany({
      where: { id: existing.id, status: 'pending' },
      data: {
        status: newStatus,
        reviewedById: req.user!.id,
        reviewedOn: todayStr(),
        reviewNote: reviewNote ? String(reviewNote).slice(0, 500) : null,
      },
    });
    if (claimed.count === 0) throw new ApiError('Only pending requests can be reviewed', 400);

    if (action === 'approve') {
      const { userId, startDate, endDate } = existing;
      const days = await daysFor(tx, userId, startDate, endDate);
      if (existing.leaveType !== 'emergency') {
        const type = existing.leaveType as BalancedType;
        for (const [year, count] of days) {
          const balance = await tx.leaveBalance.upsert({ where: { userId_year: { userId, year } }, update: {}, create: { userId, year } });
          const taken = await tx.leaveBalance.updateMany({
            where: { id: balance.id, [`${type}Used`]: { lte: balance[type] - count } },
            data: { [`${type}Used`]: { increment: count } },
          });
          if (taken.count === 0) {
            const left = Math.max(0, balance[type] - balance[`${type}Used`]);
            throw new ApiError(`Not enough ${type} leave for ${year}: ${left} left, ${count} needed. Reject it, or raise the balance under Manage Leaves first.`, 400);
          }
        }
      }
      // The schedule may have changed since it was asked for.
      await tx.leaveRequest.update({ where: { id: existing.id }, data: { totalDays: total(days) } });
      // Approved after the day was already marked absent (a sick day): the absence would still cost a penalty.
      await tx.attendanceRecord.deleteMany({ where: { userId, status: 'absent', clockIn: null, date: { gte: startDate, lte: endDate } } });
    }

    return tx.leaveRequest.findUniqueOrThrow({ where: { id: existing.id } });
  }, TX);

  return res.json(ApiResponse.success(updated, `Leave request ${newStatus}`));
});
