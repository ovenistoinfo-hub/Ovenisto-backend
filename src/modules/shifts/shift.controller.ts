/**
 * Shift / Cash Register Controller
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope, resolveCreateOutlet } from '../../middleware/outletScope.js';

const money = z.coerce.number({ invalid_type_error: 'Enter an amount' }).finite().min(0, 'Amounts cannot be negative').max(99_999_999, 'That amount is too large');
const openSchema = z.object({ openingCash: money, notes: z.string().max(500).nullish() });
const count = z.coerce.number().int().min(0).default(0);
const closeSchema = z.object({
  closingCash: money,
  totalSales: money.default(0), totalCashSales: money.default(0), totalCardSales: money.default(0), totalOnlineSales: money.default(0),
  totalExpenses: money.default(0), orderCount: count, cancelledOrders: count, notes: z.string().max(500).nullish(),
});
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw ApiError.badRequest(r.error.errors[0].message);
  return r.data;
}

function mapShift(s: any) {
  if (!s) return s;
  return {
    ...s,
    openingCash:      Number(s.openingCash ?? 0),
    closingCash:      s.closingCash != null ? Number(s.closingCash) : null,
    totalSales:       Number(s.totalSales ?? 0),
    totalCashSales:   Number(s.totalCashSales ?? 0),
    totalCardSales:   Number(s.totalCardSales ?? 0),
    totalOnlineSales: Number(s.totalOnlineSales ?? 0),
    totalExpenses:    Number(s.totalExpenses ?? 0),
    expectedCash:     Number(s.expectedCash ?? 0),
    cashDifference:   s.cashDifference != null ? Number(s.cashDifference) : null,
  };
}

async function generateShiftNumber(): Promise<string> {
  const count = await prisma.shift.count();
  let n = count + 1;
  while (n <= 9999) {
    const candidate = `SH-${String(n).padStart(3, '0')}`;
    const exists = await prisma.shift.findUnique({ where: { shiftNumber: candidate } });
    if (!exists) return candidate;
    n++;
  }
  return `SH-${Date.now().toString().slice(-6)}`;
}

/** GET /api/shifts/active — public */
export const getActiveShift = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const shift = await prisma.shift.findFirst({ where: { status: 'open', ...(scope ? { outletId: scope } : {}) }, orderBy: { openedAt: 'desc' } });
  res.json(ApiResponse.success(shift ? mapShift(shift) : null));
});

/** GET /api/shifts */
export const getShifts = asyncHandler(async (req: Request, res: Response) => {
  const { status, page = '1', limit = '20' } = req.query as Record<string, string>;
  const skip = (Number(page) - 1) * Number(limit);
  const where: any = {};
  if (status) where.status = status;
  const scope = resolveOutletScope(req);
  if (scope) where.outletId = scope;

  const [shifts, total] = await Promise.all([
    prisma.shift.findMany({ where, skip, take: Number(limit), orderBy: { openedAt: 'desc' } }),
    prisma.shift.count({ where }),
  ]);
  res.json(ApiResponse.paginated(shifts.map(mapShift), Number(page), Number(limit), total));
});

/** POST /api/shifts — open new shift */
export const createShift = asyncHandler(async (req: Request, res: Response) => {
  // z.coerce reads null as 0, so an empty amount is refused first.
  if (req.body?.openingCash == null || req.body.openingCash === '') throw ApiError.badRequest('Opening cash is required');
  const { openingCash, notes } = parse(openSchema, req.body);

  const outletId = resolveCreateOutlet(req);
  const shift = await prisma.$transaction(async (tx) => {
  // One register opens at a time, so two taps (or two tills) can't both open one, or take the same number.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(727001)`;
  const existing = await tx.shift.findFirst({ where: { status: 'open', outletId } });
  if (existing) throw ApiError.badRequest('A shift is already open. Close it before opening a new one.');

  const shiftNumber = await generateShiftNumber();
  return tx.shift.create({
    data: {
      shiftNumber,
      cashierId:   req.user?.id || null,
      cashierName: req.user?.name || null,
      outletId,
      openedAt:    new Date(),
      openingCash,
      expectedCash: openingCash,
      status: 'open',
      notes: notes || null,
    },
  });
  }, { timeout: 20000 });
  res.status(201).json(ApiResponse.created(mapShift(shift), 'Register opened'));
});

/** PUT /api/shifts/:id/close */
export const closeShift = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  if (req.body?.closingCash == null || req.body.closingCash === '') throw ApiError.badRequest('Closing cash is required');
  const {
    closingCash, totalSales, totalCashSales, totalCardSales, totalOnlineSales, orderCount, cancelledOrders, totalExpenses, notes,
  } = parse(closeSchema, req.body);

  const shift = await prisma.shift.findUnique({ where: { id } });
  if (!shift) throw ApiError.notFound('Shift not found');
  const scope = resolveOutletScope(req);
  if (scope && shift.outletId !== scope) throw ApiError.notFound('Shift not found');
  if (shift.status === 'closed') throw ApiError.badRequest('Shift is already closed');

  const expectedCash = Number(shift.openingCash ?? 0) + Number(totalCashSales);
  const cashDifference = closingCash - expectedCash;

  // Only while still open: the second of two closings must not replace the first one's count.
  const closed = await prisma.shift.updateMany({
    where: { id, status: 'open' },
    data: {
      status: 'closed',
      closedAt:        new Date(),
      closingCash,
      totalSales,
      totalCashSales,
      totalCardSales,
      totalOnlineSales,
      orderCount,
      cancelledOrders,
      totalExpenses,
      expectedCash,
      cashDifference,
      notes: notes || null,
    },
  });
  if (closed.count === 0) throw ApiError.badRequest('Shift is already closed');
  res.json(ApiResponse.success(mapShift(await prisma.shift.findUnique({ where: { id } })), 'Register closed'));
});
