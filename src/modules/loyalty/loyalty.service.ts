import { prisma } from '../../config/database.js';
import {
  DEFAULT_LOYALTY_CONFIG, LoyaltyConfig, pointsForOrder, readTiers, tierFor,
} from './loyalty.helpers.js';

export async function loadLoyaltyConfig(outletId: string | null): Promise<LoyaltyConfig> {
  if (!outletId) return DEFAULT_LOYALTY_CONFIG;
  const row = await prisma.loyaltySettings.findFirst({ where: { outletId } });
  if (!row) return DEFAULT_LOYALTY_CONFIG;
  return {
    enabled: row.enabled,
    pointsPerAmount: row.pointsPerAmount,
    amountPerPoint: Number(row.amountPerPoint),
    redeemRupeesPer100: row.redeemRupeesPer100,
    minRedeemPoints: row.minRedeemPoints,
    maxRedeemPercent: row.maxRedeemPercent,
    tiers: readTiers(row.tiers),
  };
}

const twelveMonthsAgo = (): Date => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d;
};

/** Points earned in the last 12 months: what decides the tier (spending points never lowers it). */
export async function pointsEarnedLast12Months(memberId: string): Promise<number> {
  const agg = await prisma.loyaltyTransaction.aggregate({
    where: { memberId, type: 'earn', date: { gte: twelveMonthsAgo() } },
    _sum: { points: true },
  });
  return agg._sum.points ?? 0;
}

/**
 * Gives a completed order's points to its customer. Safe to call on every completion: it does nothing for
 * walk-ins, for a branch with points switched off, and a repeat call for the same order is a no-op
 * (LoyaltyTransaction has a unique [orderId, type]). Never throws: a loyalty problem must not block a sale.
 */
export async function awardPointsForOrder(orderId: string): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, orderNumber: true, customerId: true, outletId: true, total: true, deliveryFee: true, status: true },
    });
    if (!order || order.status !== 'COMPLETED' || !order.customerId) return;
    const cfg = await loadLoyaltyConfig(order.outletId);
    if (!cfg.enabled) return;
    const points = pointsForOrder(Number(order.total), Number(order.deliveryFee), cfg);
    if (points <= 0) return;

    const customer = await prisma.customer.findUnique({ where: { id: order.customerId }, select: { phone: true } });
    const already = await prisma.loyaltyTransaction.findFirst({ where: { orderId, type: 'earn' }, select: { id: true } });
    if (already) return;

    const member = await prisma.loyaltyMember.upsert({
      where: { customerId: order.customerId },
      create: { customerId: order.customerId, phone: customer?.phone ?? null },
      update: {},
    });
    try {
      await prisma.loyaltyTransaction.create({
        data: { memberId: member.id, type: 'earn', points, orderId, description: `Order ${order.orderNumber}` },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') return; // another completion path got there first
      throw e;
    }
    await prisma.loyaltyMember.update({
      where: { id: member.id },
      data: { totalPoints: { increment: points }, availablePoints: { increment: points } },
    });
    const earned = await pointsEarnedLast12Months(member.id);
    await prisma.loyaltyMember.update({ where: { id: member.id }, data: { tier: tierFor(earned, cfg.tiers).name } });
  } catch (e) {
    console.error('[loyalty] could not award points for order', orderId, e);
  }
}

/** A customer's points summary, read with the branch's rules. */
export async function getCustomerLoyalty(customerId: string, outletId: string | null) {
  const cfg = await loadLoyaltyConfig(outletId);
  const member = await prisma.loyaltyMember.findUnique({ where: { customerId } });
  const earned = member ? await pointsEarnedLast12Months(member.id) : 0;
  const sorted = [...cfg.tiers].sort((a, b) => a.minPoints - b.minPoints);
  const current = tierFor(earned, cfg.tiers);
  const next = sorted.find((t) => t.minPoints > current.minPoints) ?? null;
  return {
    enabled: cfg.enabled,
    availablePoints: member?.availablePoints ?? 0,
    totalPoints: member?.totalPoints ?? 0,
    earnedLast12Months: earned,
    tier: current.name,
    nextTier: next ? { name: next.name, pointsToGo: next.minPoints - earned } : null,
    redeemRupeesPer100: cfg.redeemRupeesPer100,
    minRedeemPoints: cfg.minRedeemPoints,
    maxRedeemPercent: cfg.maxRedeemPercent,
  };
}

/**
 * The tier name a customer trades under for deals at a branch, or null for a walk-in / a branch with points off.
 * A known customer with no points yet is in the lowest tier.
 */
export async function loadCustomerTier(customerId: string | null | undefined, outletId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const cfg = await loadLoyaltyConfig(outletId);
  if (!cfg.enabled) return null;
  const member = await prisma.loyaltyMember.findUnique({ where: { customerId }, select: { id: true } });
  const earned = member ? await pointsEarnedLast12Months(member.id) : 0;
  return tierFor(earned, cfg.tiers).name;
}
