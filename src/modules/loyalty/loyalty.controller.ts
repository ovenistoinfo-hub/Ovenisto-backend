import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { validateTiers } from './loyalty.helpers.js';
import { getCustomerLoyalty, loadLoyaltyConfig } from './loyalty.service.js';

export const loyaltySettingsSchema = z.object({
  enabled: z.boolean(),
  pointsPerAmount: z.number().int().min(1).max(100),
  amountPerPoint: z.number().min(1).max(100000),
  redeemRupeesPer100: z.number().int().min(1).max(10000),
  minRedeemPoints: z.number().int().min(100).max(100000),
  maxRedeemPercent: z.number().int().min(1).max(100),
  tiers: z.array(z.object({
    name: z.string().trim().min(1).max(30),
    minPoints: z.number().int().min(0).max(1_000_000),
    dealId: z.string().max(60).nullable().optional(),
  })),
});

/** The caller's own branch. Super Admin has no branch settings (same rule as /settings). */
function branchOutletId(req: Request): string {
  const user = req.user;
  if (!user?.outletId || user.role === 'Super Admin') {
    throw ApiError.forbidden('Loyalty settings are per branch — sign in as that branch\'s Admin');
  }
  return user.outletId;
}

export const getLoyaltySettings = asyncHandler(async (req: Request, res: Response) => {
  res.json(ApiResponse.success(await loadLoyaltyConfig(branchOutletId(req))));
});

export const updateLoyaltySettings = asyncHandler(async (req: Request, res: Response) => {
  const outletId = branchOutletId(req);
  const body = req.body as z.infer<typeof loyaltySettingsSchema>;
  const tiers = body.tiers.map((t) => ({ name: t.name, minPoints: t.minPoints, dealId: t.dealId || null }));
  const problem = validateTiers(tiers);
  if (problem) throw ApiError.badRequest(problem);
  const data = {
    enabled: body.enabled,
    pointsPerAmount: body.pointsPerAmount,
    amountPerPoint: body.amountPerPoint,
    redeemRupeesPer100: body.redeemRupeesPer100,
    minRedeemPoints: body.minRedeemPoints,
    maxRedeemPercent: body.maxRedeemPercent,
    tiers,
  };
  const existing = await prisma.loyaltySettings.findFirst({ where: { outletId }, select: { id: true } });
  if (existing) await prisma.loyaltySettings.update({ where: { id: existing.id }, data });
  else await prisma.loyaltySettings.create({ data: { ...data, outletId } });
  res.json(ApiResponse.success(await loadLoyaltyConfig(outletId)));
});

/** A customer's points and tier, with the caller's branch rules (Super Admin: the picked branch, else defaults). */
export const getCustomerPoints = asyncHandler(async (req: Request, res: Response) => {
  const customer = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!customer) throw ApiError.notFound('Customer not found');
  res.json(ApiResponse.success(await getCustomerLoyalty(customer.id, resolveOutletScope(req))));
});
