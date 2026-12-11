import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIERS, maxRedeemablePoints, pointsForOrder, readTiers, rupeesForPoints, tierFor, validateTiers,
} from '../loyalty.helpers.js';

describe('tierFor', () => {
  it('picks the highest tier reached, boundaries inclusive', () => {
    expect(tierFor(0, DEFAULT_TIERS).name).toBe('Bronze');
    expect(tierFor(499, DEFAULT_TIERS).name).toBe('Bronze');
    expect(tierFor(500, DEFAULT_TIERS).name).toBe('Silver');
    expect(tierFor(1999, DEFAULT_TIERS).name).toBe('Gold');
    expect(tierFor(2000, DEFAULT_TIERS).name).toBe('Platinum');
  });
});

describe('readTiers / validateTiers', () => {
  it('falls back to defaults for junk and sorts good input', () => {
    expect(readTiers('x')).toEqual(DEFAULT_TIERS);
    expect(readTiers([])).toEqual(DEFAULT_TIERS);
    expect(readTiers([{ name: 'B', minPoints: 10 }, { name: 'A', minPoints: 0 }]).map((t) => t.name)).toEqual(['A', 'B']);
  });
  it('rejects bad lists', () => {
    expect(validateTiers([{ name: 'A', minPoints: 5 }])).toMatch(/start at 0/);
    expect(validateTiers([{ name: 'A', minPoints: 0 }, { name: 'a', minPoints: 9 }])).toMatch(/called/);
    expect(validateTiers([{ name: 'A', minPoints: 0 }, { name: 'B', minPoints: 0 }])).toMatch(/same points/);
    expect(validateTiers(DEFAULT_TIERS)).toBeNull();
  });
});

describe('pointsForOrder', () => {
  const cfg = { pointsPerAmount: 1, amountPerPoint: 100 };
  it('gives whole blocks and ignores the delivery fee', () => {
    expect(pointsForOrder(1250, 0, cfg)).toBe(12);
    expect(pointsForOrder(1250, 150, cfg)).toBe(11);
    expect(pointsForOrder(99, 0, cfg)).toBe(0);
    expect(pointsForOrder(100, 150, cfg)).toBe(0);
  });
});

describe('redeem', () => {
  const cfg = { redeemRupeesPer100: 10, minRedeemPoints: 100, maxRedeemPercent: 50 };
  it('converts points to rupees', () => expect(rupeesForPoints(250, 10)).toBe(25));
  it('caps by balance, bill share and 100s', () => {
    expect(maxRedeemablePoints(50, 1000, cfg)).toBe(0); // below minimum
    expect(maxRedeemablePoints(1000, 1000, cfg)).toBe(1000); // bill allows 5000 pts, balance caps it
  });
  it('limits by bill share', () => {
    // bill 200 -> max Rs.100 -> 1000 points; balance 5000 -> 1000
    expect(maxRedeemablePoints(5000, 200, cfg)).toBe(1000);
    // bill 100 -> max Rs.50 -> 500 points
    expect(maxRedeemablePoints(5000, 100, cfg)).toBe(500);
    // balance 350 -> rounded to 300
    expect(maxRedeemablePoints(350, 10000, cfg)).toBe(300);
  });
});
