// Pure loyalty rules (no DB). Points are earned on completed orders; a tier goes by points
// earned in the last 12 months, so spending points never lowers it.

export interface Tier {
  name: string;
  minPoints: number;
  /** A Deal that only this tier (and above, if the deal lists them) may use. Set in Settings -> CRM. */
  dealId?: string | null;
}

export const DEFAULT_TIERS: Tier[] = [
  { name: 'Bronze', minPoints: 0 },
  { name: 'Silver', minPoints: 500 },
  { name: 'Gold', minPoints: 1000 },
  { name: 'Platinum', minPoints: 2000 },
];

/** A dish given free for points. Set in Settings -> CRM. */
export interface Reward {
  id: string;
  menuItemId: string;
  variantId: string | null;
  points: number;
}

export const MAX_REWARDS = 12;

/** The stored rewards, cleaned, cheapest first. */
export function readRewards(raw: unknown): Reward[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => typeof r?.id === 'string' && typeof r?.menuItemId === 'string' && Number.isInteger(r?.points) && r.points > 0)
    .map((r) => ({ id: r.id, menuItemId: r.menuItemId, variantId: typeof r.variantId === 'string' && r.variantId ? r.variantId : null, points: r.points }))
    .sort((a, b) => a.points - b.points);
}

export const FREE_REWARD_SUFFIX = ' (Free reward)';

/** One discount per order: why a free reward can't go on this order, or null when it can. */
export function rewardBlock(order: { paidItems: number; hasDeal: boolean; hasCode: boolean; pointsUsed: number; discount: number }): string | null {
  if (order.hasDeal || order.hasCode || order.pointsUsed > 0 || order.discount > 0) {
    return 'A free reward cannot be combined with a deal, promo code, points or another discount';
  }
  if (order.paidItems <= 0) return 'Add at least one paid item to use a free reward';
  return null;
}

export interface LoyaltyConfig {
  enabled: boolean;
  /** Points given per `amountPerPoint` rupees spent. */
  pointsPerAmount: number;
  amountPerPoint: number;
  redeemRupeesPer100: number;
  minRedeemPoints: number;
  maxRedeemPercent: number;
  tiers: Tier[];
  rewards: Reward[];
}

export const DEFAULT_LOYALTY_CONFIG: LoyaltyConfig = {
  enabled: false,
  pointsPerAmount: 1,
  amountPerPoint: 100,
  redeemRupeesPer100: 10,
  minRedeemPoints: 100,
  maxRedeemPercent: 50,
  tiers: DEFAULT_TIERS,
  rewards: [],
};

/** Tiers sorted by minPoints, cleaned; falls back to the defaults when the stored JSON is unusable. */
export function readTiers(raw: unknown): Tier[] {
  if (!Array.isArray(raw)) return DEFAULT_TIERS;
  const tiers: Tier[] = [];
  for (const t of raw) {
    const name = typeof t?.name === 'string' ? t.name.trim() : '';
    const minPoints = Number(t?.minPoints);
    if (!name || !Number.isFinite(minPoints) || minPoints < 0) continue;
    tiers.push({ name, minPoints: Math.floor(minPoints), dealId: typeof t?.dealId === 'string' && t.dealId ? t.dealId : null });
  }
  if (tiers.length === 0) return DEFAULT_TIERS;
  return tiers.sort((a, b) => a.minPoints - b.minPoints);
}

/** Returns an error message, or null when the tier list can be saved. */
export function validateTiers(tiers: Tier[]): string | null {
  if (tiers.length === 0) return 'Add at least one tier';
  if (tiers.length > 8) return 'At most 8 tiers';
  const sorted = [...tiers].sort((a, b) => a.minPoints - b.minPoints);
  if (sorted[0].minPoints !== 0) return 'The lowest tier must start at 0 points';
  const names = new Set<string>();
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i];
    if (names.has(t.name.toLowerCase())) return `Two tiers are called "${t.name}"`;
    names.add(t.name.toLowerCase());
    if (i > 0 && t.minPoints === sorted[i - 1].minPoints) return 'Two tiers start at the same points';
  }
  return null;
}

/** The highest tier whose minPoints the customer has reached. */
export function tierFor(pointsLast12Months: number, tiers: Tier[]): Tier {
  const sorted = [...tiers].sort((a, b) => a.minPoints - b.minPoints);
  let current = sorted[0];
  for (const t of sorted) if (pointsLast12Months >= t.minPoints) current = t;
  return current;
}

/** Points an order earns: whole `amountPerPoint` blocks of what the customer paid for food (delivery fee excluded). */
export function pointsForOrder(total: number, deliveryFee: number, cfg: Pick<LoyaltyConfig, 'pointsPerAmount' | 'amountPerPoint'>): number {
  const base = total - deliveryFee;
  if (!(base > 0) || !(cfg.amountPerPoint > 0) || !(cfg.pointsPerAmount > 0)) return 0;
  return Math.floor(base / cfg.amountPerPoint) * cfg.pointsPerAmount;
}

/** Rs. a points redemption takes off. */
export function rupeesForPoints(points: number, redeemRupeesPer100: number): number {
  return Math.floor((points / 100) * redeemRupeesPer100);
}

/**
 * The most points a customer can spend on a bill: limited by their balance, by maxRedeemPercent of the
 * bill, and rounded down to whole 100s. Below minRedeemPoints the answer is 0.
 */
export function maxRedeemablePoints(
  available: number,
  billTotal: number,
  cfg: Pick<LoyaltyConfig, 'redeemRupeesPer100' | 'minRedeemPoints' | 'maxRedeemPercent'>,
): number {
  if (cfg.redeemRupeesPer100 <= 0 || available < cfg.minRedeemPoints || billTotal <= 0) return 0;
  const maxRupees = Math.floor((billTotal * cfg.maxRedeemPercent) / 100);
  const byBill = Math.floor((maxRupees / cfg.redeemRupeesPer100) * 100);
  const points = Math.min(available, byBill);
  const rounded = points - (points % 100);
  return rounded >= cfg.minRedeemPoints ? rounded : 0;
}

/** Members per tier name (every tier listed, lowest first) from each member's points earned in the last 12 months, plus the points they hold. */
export function countByTier(
  members: { id: string; availablePoints: number }[],
  earnedById: Map<string, number>,
  tiers: Tier[],
): { name: string; customers: number; points: number }[] {
  const rows = [...tiers].sort((a, b) => a.minPoints - b.minPoints).map((t) => ({ name: t.name, customers: 0, points: 0 }));
  for (const m of members) {
    const row = rows.find((r) => r.name === tierFor(earnedById.get(m.id) ?? 0, tiers).name);
    if (row) { row.customers += 1; row.points += m.availablePoints; }
  }
  return rows;
}
