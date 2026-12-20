import { describe, expect, it } from 'vitest';
import { dealUseBlock, isKnownBuyer, periodStart, phoneKey } from '../deal.limits.js';
import { capDiscount, computeOrderDiscount } from '../deal.pricing.js';

/** A database holding `uses` earlier whole-order redemptions by one phone. */
const db = (uses: number, phone = '0300-1234567') => ({
  order: { findMany: async () => Array.from({ length: uses }, (_, i) => ({ id: `o${i}`, customerId: null, customerUid: null, phone })) },
  orderItem: { findMany: async () => [] },
});
const deal = { id: 'd', name: 'D' };

describe('phoneKey', () => {
  it('matches the same number in any format', () => {
    expect(phoneKey('0300-1234567')).toBe(phoneKey('+92 300 1234567'));
    expect(phoneKey('123')).toBeNull();
    expect(isKnownBuyer({ phone: '' })).toBe(false);
  });
});

describe('periodStart', () => {
  // 2026-12-20 01:00 PKT is still 19 December in UTC.
  const now = new Date('2026-12-19T20:00:00Z');
  it('starts the day and the month at Pakistan midnight', () => {
    expect(periodStart('day', now)?.toISOString()).toBe('2026-12-19T19:00:00.000Z');
    expect(periodStart('month', now)?.toISOString()).toBe('2026-11-30T19:00:00.000Z');
    expect(periodStart(null, now)).toBeNull();
  });
});

describe('dealUseBlock', () => {
  it('stops at the total limit', async () => {
    expect(await dealUseBlock(db(2), { ...deal, maxUses: 3 }, {})).toBeNull();
    expect(await dealUseBlock(db(3), { ...deal, maxUses: 3 }, {})).toBe('This deal has been fully used');
  });

  it('counts only this customer for the per-customer limit', async () => {
    const limited = { ...deal, maxUsesPerCustomer: 1 };
    expect(await dealUseBlock(db(1), limited, { buyer: { phone: '03001234567' } })).toContain('already used');
    expect(await dealUseBlock(db(1), limited, { buyer: { phone: '03009999999' } })).toBeNull();
  });

  it('asks a walk-in for a phone, except on a preview', async () => {
    const limited = { ...deal, maxUsesPerCustomer: 1 };
    expect(await dealUseBlock(db(0), limited, {})).toContain('phone');
    expect(await dealUseBlock(db(0), limited, { preview: true })).toBeNull();
  });
});

describe('discount cap', () => {
  const tenPercent: any = { id: 'x', type: 'MIN_SPEND', discountPercent: 10, maxDiscount: 100 };
  it('limits a percentage', () => {
    expect(computeOrderDiscount(tenPercent, 'Dine In', 5000).amount).toBe(100);
    expect(computeOrderDiscount(tenPercent, 'Dine In', 500).amount).toBe(50);
    expect(capDiscount({ ...tenPercent, maxDiscount: null }, 900)).toBe(900);
  });
  it('works on the part of the order that is not excluded', () => {
    expect(computeOrderDiscount(tenPercent, 'Dine In', 1000, 400).amount).toBe(40);
  });
});
