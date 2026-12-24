import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope, resolveCreateOutlet } from '../../middleware/outletScope.js';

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

export const submitLeaveRequest = asyncHandler(async (req: Request, res: Response) => {
  const { leaveType, startDate, endDate, reason } = req.body;
  if (!leaveType || !startDate || !endDate || !reason) {
    throw new ApiError('leaveType, startDate, endDate, reason are required', 400);
  }

  const validTypes = ['casual', 'sick', 'annual', 'emergency'];
  if (!validTypes.includes(leaveType)) throw new ApiError('Invalid leave type', 400);

  const start = new Date(startDate + 'T00:00:00Z');
  const end   = new Date(endDate + 'T00:00:00Z');
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new ApiError('startDate and endDate must be valid YYYY-MM-DD dates', 400);
  }
  if (end < start) throw new ApiError('endDate must be >= startDate', 400);

  const userId = req.user!.id;

  // Dates are plain "YYYY-MM-DD" strings, so string comparison is date comparison.
  const overlapping = await prisma.leaveRequest.findFirst({
    where: { userId, status: { in: ['pending', 'approved'] }, startDate: { lte: endDate }, endDate: { gte: startDate } },
    select: { startDate: true, endDate: true },
  });
  if (overlapping) {
    throw new ApiError(`You already have a leave request from ${overlapping.startDate} to ${overlapping.endDate} that overlaps these dates`, 400);
  }

  // 1. Fetch user's HR profile defaultOffDay (0=Sun..6=Sat, default: 1 = Monday)
  const emp = await prisma.employee.findFirst({ where: { userId } });
  const userDefaultOff = emp?.defaultOffDay ?? 1;

  // 2. Fetch all published schedules for this user that cover the leave period
  const userSchedules = await prisma.staffSchedule.findMany({
    where: { userId, status: 'published' },
    include: { shifts: true },
  });

  let totalDays = 0;
  let curMs = start.getTime();
  const endMs = end.getTime();

  while (curMs <= endMs) {
    const curDate = new Date(curMs);
    const jsDay = curDate.getUTCDay(); // 0=Sun..6=Sat

    // Calculate weekStart (Monday) for curDate
    const diff = jsDay === 0 ? -6 : 1 - jsDay;
    const mondayMs = curMs + diff * 86_400_000;
    const weekStartStr = new Date(mondayMs).toISOString().split('T')[0];
    const dayIndex = jsDay === 0 ? 6 : jsDay - 1; // 0=Mon..6=Sun

    const matchingSched = userSchedules.find(s => s.weekStart === weekStartStr);

    let isOffDay = false;
    if (matchingSched) {
      const shift = matchingSched.shifts.find(s => s.dayIndex === dayIndex);
      if (shift?.shiftType === 'off') {
        isOffDay = true;
      }
    } else {
      if (jsDay === userDefaultOff) {
        isOffDay = true;
      }
    }

    if (!isOffDay) {
      totalDays++;
    }

    curMs += 86_400_000;
  }

  if (totalDays === 0) totalDays = 1;
  if (leaveType !== 'emergency') {
    const balance = await prisma.leaveBalance.upsert({
      where: { userId_year: { userId, year: currentYear() } },
      update: {},
      create: { userId, year: currentYear() },
    });
    const usedField = `${leaveType}Used` as 'annualUsed' | 'sickUsed' | 'casualUsed';
    const totalField = leaveType as 'annual' | 'sick' | 'casual';
    if (usedField in { annualUsed: 1, sickUsed: 1, casualUsed: 1 }) {
      const used = balance[usedField] as number;
      const total = balance[totalField] as number;
      const remaining = Math.max(0, total - used);
      if (remaining <= 0) {
        throw new ApiError(
          `You have exhausted your ${leaveType} leave balance (0 days left).`,
          400,
        );
      }
      if (totalDays > remaining) {
        throw new ApiError(
          `Insufficient ${leaveType} leave balance (only ${remaining} day${remaining === 1 ? '' : 's'} left, but requested ${totalDays} days).`,
          400,
        );
      }
    }
  }

  const outletId = resolveCreateOutlet(req);

  const request = await prisma.leaveRequest.create({
    data: {
      userId,
      outletId,
      leaveType,
      startDate,
      endDate,
      totalDays,
      reason,
      appliedOn: todayStr(),
    },
  });

  return res.status(201).json(ApiResponse.created(request, 'Leave request submitted'));
});

export const cancelLeaveRequest = asyncHandler(async (req: Request, res: Response) => {
  const existing = await prisma.leaveRequest.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new ApiError('Leave request not found', 404);
  if (existing.userId !== req.user!.id) throw new ApiError('Leave request not found', 404);
  if (existing.status !== 'pending') throw new ApiError('Only pending requests can be cancelled', 400);

  await prisma.leaveRequest.delete({ where: { id: req.params.id } });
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

  if (existing.status !== 'pending') throw new ApiError('Only pending requests can be reviewed', 400);

  const newStatus = action === 'approve' ? 'approved' : 'rejected';

  const updated = await prisma.$transaction(async (tx) => {
    const updated_ = await tx.leaveRequest.update({
      where: { id: existing.id },
      data: {
        status: newStatus,
        reviewedById: req.user!.id,
        reviewedOn: todayStr(),
        reviewNote: reviewNote || null,
      },
    });

    if (action === 'approve') {
      const year = currentYear();
      const field = `${existing.leaveType}Used` as 'annualUsed' | 'sickUsed' | 'casualUsed';
      const totalField = existing.leaveType as 'annual' | 'sick' | 'casual';
      if (field in { annualUsed: 1, sickUsed: 1, casualUsed: 1 }) {
        const bal = await tx.leaveBalance.upsert({
          where: { userId_year: { userId: existing.userId, year } },
          update: {},
          create: { userId: existing.userId, year },
        });
        const currentUsed = bal[field] as number;
        const totalAllowed = bal[totalField] as number;
        const newUsed = Math.min(totalAllowed, currentUsed + existing.totalDays);
        await tx.leaveBalance.update({
          where: { id: bal.id },
          data: { [field]: newUsed },
        });
      }
    }

    return updated_;
  });

  return res.json(ApiResponse.success(updated, `Leave request ${newStatus}`));
});
