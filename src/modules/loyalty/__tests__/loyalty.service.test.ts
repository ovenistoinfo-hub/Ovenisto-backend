import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  order: { findUnique: vi.fn() },
  loyaltyMember: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  loyaltyTransaction: { create: vi.fn() },
  loyaltySettings: { findFirst: vi.fn() },
  foodMenuItem: { findMany: vi.fn() },
}));
vi.mock('../../../config/database.js', () => ({ prisma: db }));

import { readRewards, rewardBlock } from '../loyalty.helpers.js';
import { planRedemption, planReward, refundPointsForOrder, takePoints } from '../loyalty.service.js';

const settings = { enabled: true, pointsPerAmount: 1, amountPerPoint: 100, redeemRupeesPer100: 10, minRedeemPoints: 100, maxRedeemPercent: 50, tiers: [] };

beforeEach(() => {
  vi.clearAllMocks();
  db.loyaltySettings.findFirst.mockResolvedValue(settings);
});

describe('refundPointsForOrder', () => {
  const order = (over: object) => ({ id: 'o1', orderNumber: 'ORD-1', customerId: 'c1', loyaltyPointsRedeemed: 200, status: 'CANCELLED', ...over });

  it('gives the spent points back once for a cancelled order', async () => {
    db.order.findUnique.mockResolvedValue(order({}));
    db.loyaltyMember.findUnique.mockResolvedValue({ id: 'm1' });
    await refundPointsForOrder('o1');
    expect(db.loyaltyTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ memberId: 'm1', type: 'refund', points: 200, orderId: 'o1' }) });
    expect(db.loyaltyMember.update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { availablePoints: { increment: 200 } } });
  });

  it('does nothing when the order is not cancelled, spent no points or has no customer', async () => {
    for (const o of [order({ status: 'PENDING' }), order({ loyaltyPointsRedeemed: 0 }), order({ customerId: null })]) {
      db.order.findUnique.mockResolvedValue(o);
      await refundPointsForOrder('o1');
    }
    expect(db.loyaltyTransaction.create).not.toHaveBeenCalled();
    expect(db.loyaltyMember.update).not.toHaveBeenCalled();
  });

  it('a second refund for the same order (unique orderId+type) changes nothing', async () => {
    db.order.findUnique.mockResolvedValue(order({}));
    db.loyaltyMember.findUnique.mockResolvedValue({ id: 'm1' });
    db.loyaltyTransaction.create.mockRejectedValue({ code: 'P2002' });
    await refundPointsForOrder('o1');
    expect(db.loyaltyMember.update).not.toHaveBeenCalled();
  });

  it('never throws, so a cancel is never blocked by loyalty', async () => {
    db.order.findUnique.mockRejectedValue(new Error('db down'));
    await expect(refundPointsForOrder('o1')).resolves.toBeUndefined();
  });
});

describe('takePoints', () => {
  it('takes points only while the balance covers them (guarded update)', async () => {
    db.loyaltyMember.findUnique.mockResolvedValue({ id: 'm1' });
    db.loyaltyMember.updateMany.mockResolvedValue({ count: 1 });
    expect(await takePoints('c1', 300)).toBe('m1');
    expect(db.loyaltyMember.updateMany).toHaveBeenCalledWith({ where: { id: 'm1', availablePoints: { gte: 300 } }, data: { availablePoints: { decrement: 300 } } });
  });
  it('returns null when two spends race and the balance is gone', async () => {
    db.loyaltyMember.findUnique.mockResolvedValue({ id: 'm1' });
    db.loyaltyMember.updateMany.mockResolvedValue({ count: 0 });
    expect(await takePoints('c1', 300)).toBeNull();
  });
  it('returns null for a customer with no points account', async () => {
    db.loyaltyMember.findUnique.mockResolvedValue(null);
    expect(await takePoints('c1', 100)).toBeNull();
  });
});

describe('planRedemption', () => {
  const balance = (n: number) => db.loyaltyMember.findUnique.mockResolvedValue({ availablePoints: n });

  it('prices whole hundreds in rupees', async () => {
    balance(1000);
    expect(await planRedemption('c1', 'o', 200, 1000)).toEqual({ points: 200, rupees: 20 });
  });
  it.each([[150, /hundreds/], [0, /hundreds/], [-100, /hundreds/]])('refuses %i points', async (pts, msg) => {
    balance(1000);
    await expect(planRedemption('c1', 'o', pts, 1000)).rejects.toThrow(msg);
  });
  it('refuses more than the balance', async () => {
    balance(300);
    await expect(planRedemption('c1', 'o', 500, 1000)).rejects.toThrow(/300 points/);
  });
  it('refuses more than the bill allows and says the limit', async () => {
    balance(5000);
    await expect(planRedemption('c1', 'o', 1000, 100)).rejects.toThrow(/At most 500/);
  });
  it('refuses when the branch has points off', async () => {
    db.loyaltySettings.findFirst.mockResolvedValue({ ...settings, enabled: false });
    balance(1000);
    await expect(planRedemption('c1', 'o', 100, 1000)).rejects.toThrow(/not switched on/);
  });
});

describe('free item for points', () => {
  const rewards = [{ id: 'r1', menuItemId: 'pizza', variantId: 'm', points: 500 }, { id: 'r2', menuItemId: 'cola', variantId: null, points: 100 }];
  beforeEach(() => {
    db.loyaltySettings.findFirst.mockResolvedValue({ ...settings, rewards });
    db.foodMenuItem.findMany.mockResolvedValue([{ id: 'pizza', name: 'Pizza', image: null, variants: [{ id: 'm', name: 'Medium' }] }]);
  });

  it('gives the dish and size at Rs. 0 when the customer has the points', async () => {
    db.loyaltyMember.findUnique.mockResolvedValue({ availablePoints: 500 });
    expect(await planReward('c1', 'o', 'r1')).toEqual({
      points: 500, line: { menuItemId: 'pizza', variantId: 'm', name: 'Pizza (Medium) (Free reward)', price: 0, qty: 1, discount: 0 },
    });
  });

  it('refuses too few points, an unknown reward, a dish off the menu and a branch with points off', async () => {
    db.loyaltyMember.findUnique.mockResolvedValue({ availablePoints: 499 });
    await expect(planReward('c1', 'o', 'r1')).rejects.toThrow('needs 500 points');
    await expect(planReward('c1', 'o', 'nope')).rejects.toThrow('no longer available');
    await expect(planReward('c1', 'o', 'r2')).rejects.toThrow('no longer available');
    db.loyaltySettings.findFirst.mockResolvedValue({ ...settings, rewards, enabled: false });
    await expect(planReward('c1', 'o', 'r1')).rejects.toThrow('not switched on');
  });

  it('is the only discount on an order that has something to pay for', () => {
    const plain = { paidItems: 1000, hasDeal: false, hasCode: false, pointsUsed: 0, discount: 0 };
    expect(rewardBlock(plain)).toBeNull();
    for (const other of [{ hasDeal: true }, { hasCode: true }, { pointsUsed: 100 }, { discount: 1 }]) expect(rewardBlock({ ...plain, ...other })).toContain('cannot be combined');
    expect(rewardBlock({ ...plain, paidItems: 0 })).toContain('paid item');
  });

  it('drops broken stored rows and sorts by points', () => {
    expect(readRewards([...rewards, { id: 'x' }, null]).map((r) => r.id)).toEqual(['r2', 'r1']);
    expect(readRewards(undefined)).toEqual([]);
  });
});
