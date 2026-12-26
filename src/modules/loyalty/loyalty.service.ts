import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../utils/ApiError.js';
import {
  DEFAULT_LOYALTY_CONFIG, FREE_REWARD_SUFFIX, LoyaltyConfig, Reward, countByTier, maxRedeemablePoints, pointsForOrder, readRewards, readTiers, rupeesForPoints, tierFor,
} from './loyalty.helpers.js';

/** Transactions that add points a customer earned (they decide the tier); a refund only gives spent ones back. */
const EARNING = ['earn', 'feedback'];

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
    rewards: readRewards(row.rewards),
  };
}

export interface RewardView extends Reward {
  name: string;
  image: string | null;
}

/** Rewards with their dish names. A dish that was removed, switched off or lost that size is left out. */
export async function describeRewards(rewards: Reward[]): Promise<RewardView[]> {
  if (rewards.length === 0) return [];
  const dishes = await prisma.foodMenuItem.findMany({
    where: { id: { in: rewards.map((r) => r.menuItemId) }, available: true },
    select: { id: true, name: true, image: true, variants: { select: { id: true, name: true } } },
  });
  return rewards.flatMap((r) => {
    const dish = dishes.find((d) => d.id === r.menuItemId);
    const size = dish?.variants.find((v) => v.id === r.variantId);
    if (!dish || (dish.variants.length > 0 && !size)) return [];
    return [{ ...r, name: size ? `${dish.name} (${size.name})` : dish.name, image: dish.image }];
  });
}

/** Checks that the customer can have this reward and returns the points it costs and its Rs. 0 order line. Throws a 400 with the reason. */
export async function planReward(customerId: string, outletId: string | null, rewardId: string) {
  const cfg = await loadLoyaltyConfig(outletId);
  if (!cfg.enabled) throw ApiError.badRequest('Loyalty points are not switched on at this branch');
  const [reward] = await describeRewards(cfg.rewards.filter((r) => r.id === rewardId));
  if (!reward) throw ApiError.badRequest('This reward is no longer available');
  const member = await prisma.loyaltyMember.findUnique({ where: { customerId }, select: { availablePoints: true } });
  const available = member?.availablePoints ?? 0;
  if (reward.points > available) throw ApiError.badRequest(`"${reward.name}" needs ${reward.points} points. This customer has ${available}`);
  return {
    points: reward.points,
    line: { menuItemId: reward.menuItemId, variantId: reward.variantId, name: `${reward.name}${FREE_REWARD_SUFFIX}`, price: 0, qty: 1, discount: 0 },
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
    where: { memberId, type: { in: EARNING }, date: { gte: twelveMonthsAgo() } },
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

/**
 * Points for rating an order, once per order. Call inside the transaction that saves the feedback: the unique
 * [orderId, type] makes a repeat fail, and both are undone together.
 */
export async function giveFeedbackPoints(tx: Prisma.TransactionClient, order: { id: string; orderNumber: string; customerId: string }, points: number): Promise<void> {
  const customer = await tx.customer.findUnique({ where: { id: order.customerId }, select: { phone: true } });
  const member = await tx.loyaltyMember.upsert({
    where: { customerId: order.customerId },
    create: { customerId: order.customerId, phone: customer?.phone ?? null, totalPoints: points, availablePoints: points },
    update: { totalPoints: { increment: points }, availablePoints: { increment: points } },
  });
  await tx.loyaltyTransaction.create({ data: { memberId: member.id, type: 'feedback', points, orderId: order.id, description: `Feedback on order ${order.orderNumber}` } });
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
    rewards: cfg.enabled ? await describeRewards(cfg.rewards) : [],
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

/**
 * Checks a points redemption against the branch rules and the customer's balance, and says how many rupees it
 * takes off. `billBase` = what is left to pay for the food after every other discount. Throws a 400 with the reason.
 */
export async function planRedemption(customerId: string, outletId: string | null, points: number, billBase: number): Promise<{ points: number; rupees: number }> {
  const cfg = await loadLoyaltyConfig(outletId);
  if (!cfg.enabled) throw ApiError.badRequest('Loyalty points are not switched on at this branch');
  if (!Number.isInteger(points) || points <= 0 || points % 100 !== 0) throw ApiError.badRequest('Points are spent in whole hundreds');
  const member = await prisma.loyaltyMember.findUnique({ where: { customerId }, select: { availablePoints: true } });
  const available = member?.availablePoints ?? 0;
  if (points > available) throw ApiError.badRequest(`This customer has ${available} points`);
  const max = maxRedeemablePoints(available, billBase, cfg);
  if (points > max) {
    throw ApiError.badRequest(max === 0
      ? `Points can be used once the customer has ${cfg.minRedeemPoints} and the bill is big enough`
      : `At most ${max} points can be used on this bill`);
  }
  return { points, rupees: rupeesForPoints(points, cfg.redeemRupeesPer100) };
}

/** Takes points off the balance atomically (never below 0). Returns the member id, or null when the balance is too low. */
export async function takePoints(customerId: string, points: number): Promise<string | null> {
  const member = await prisma.loyaltyMember.findUnique({ where: { customerId }, select: { id: true } });
  if (!member) return null;
  const r = await prisma.loyaltyMember.updateMany({ where: { id: member.id, availablePoints: { gte: points } }, data: { availablePoints: { decrement: points } } });
  return r.count === 1 ? member.id : null;
}

/** Puts points back (an order failed to save, or an order using points was cancelled). */
export async function giveBackPoints(memberId: string, points: number): Promise<void> {
  await prisma.loyaltyMember.update({ where: { id: memberId }, data: { availablePoints: { increment: points } } });
}

export async function recordRedemption(memberId: string, orderId: string, orderNumber: string, points: number): Promise<void> {
  await prisma.loyaltyTransaction.create({ data: { memberId, type: 'redeem', points, orderId, description: `Spent on order ${orderNumber}` } });
}

/** A cancelled order gives its spent points back, once (LoyaltyTransaction unique [orderId, type]). Never throws. */
export async function refundPointsForOrder(orderId: string): Promise<void> {
  try {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, orderNumber: true, customerId: true, loyaltyPointsRedeemed: true, status: true } });
    if (!order?.customerId || order.loyaltyPointsRedeemed <= 0 || order.status !== 'CANCELLED') return;
    const member = await prisma.loyaltyMember.findUnique({ where: { customerId: order.customerId }, select: { id: true } });
    if (!member) return;
    try {
      await prisma.loyaltyTransaction.create({ data: { memberId: member.id, type: 'refund', points: order.loyaltyPointsRedeemed, orderId, description: `Order ${order.orderNumber} cancelled` } });
    } catch (e: any) {
      if (e?.code === 'P2002') return; // already refunded
      throw e;
    }
    await giveBackPoints(member.id, order.loyaltyPointsRedeemed);
  } catch (e) {
    console.error('[loyalty] could not refund points for order', orderId, e);
  }
}

/** Points each member earned in the last 12 months (what decides a tier), in one query. */
async function earnedLast12MonthsById(memberIds: string[]): Promise<Map<string, number>> {
  if (memberIds.length === 0) return new Map();
  const rows = await prisma.loyaltyTransaction.groupBy({
    by: ['memberId'],
    where: { memberId: { in: memberIds }, type: { in: EARNING }, date: { gte: twelveMonthsAgo() } },
    _sum: { points: true },
  });
  return new Map(rows.map((r) => [r.memberId, r._sum.points ?? 0]));
}

/** Tier + points shown beside a customer, for the branch. Empty when the branch has points off; customers with no member row get no entry. */
export async function loyaltyBadges(customerIds: string[], outletId: string | null): Promise<Map<string, { tier: string; points: number }>> {
  const out = new Map<string, { tier: string; points: number }>();
  if (customerIds.length === 0) return out;
  const cfg = await loadLoyaltyConfig(outletId);
  if (!cfg.enabled) return out;
  const members = await prisma.loyaltyMember.findMany({ where: { customerId: { in: customerIds } }, select: { id: true, customerId: true, availablePoints: true } });
  // The tier is worked out from the last 12 months, so it drops by itself when old points age out.
  const earned = await earnedLast12MonthsById(members.map((m) => m.id));
  for (const m of members) out.set(m.customerId, { tier: tierFor(earned.get(m.id) ?? 0, cfg.tiers).name, points: m.availablePoints });
  return out;
}

/** CRM overview block: customers per tier, and points earned / spent in the range. Null when the branch has points off. */
export async function loyaltyOverview(customerIds: string[], outletId: string | null, gte: Date, lte: Date) {
  const cfg = await loadLoyaltyConfig(outletId);
  if (!cfg.enabled) return null;
  const members = await prisma.loyaltyMember.findMany({ where: { customerId: { in: customerIds } }, select: { id: true, availablePoints: true } });
  const tiers = countByTier(members, await earnedLast12MonthsById(members.map((m) => m.id)), cfg.tiers);
  const txs = await prisma.loyaltyTransaction.groupBy({
    by: ['type'],
    where: { date: { gte, lte }, ...(outletId ? { order: { outletId } } : {}) },
    _sum: { points: true },
  });
  const sum = (t: string) => txs.find((x) => x.type === t)?._sum.points ?? 0;
  return { tiers, members: members.length, earned: EARNING.reduce((s, t) => s + sum(t), 0), spent: sum('redeem') - sum('refund') };
}
