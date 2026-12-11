import { describe, expect, it } from 'vitest';
import { dealTierBlock } from '../deal.pricing.js';

describe('dealTierBlock', () => {
  it('lets everyone use an unrestricted deal, walk-ins included', () => {
    expect(dealTierBlock([], null)).toBeNull();
    expect(dealTierBlock(undefined, undefined)).toBeNull();
  });
  it('blocks a walk-in and a lower tier, allows a listed tier (case-insensitive)', () => {
    expect(dealTierBlock(['Gold', 'Platinum'], null)).toMatch(/add the customer/);
    expect(dealTierBlock(['Gold', 'Platinum'], 'Silver')).toMatch(/Gold \/ Platinum members/);
    expect(dealTierBlock(['Gold', 'Platinum'], 'gold')).toBeNull();
  });
});
