import { describe, expect, it } from 'vitest';
import { dealInsights } from '../deal.insights.js';

const order = (day: number, total: number, usedDeal: boolean, phone: string | null = null) =>
  ({ total, usedDeal, phone, customerId: null, createdAt: new Date(2026, 0, day) });

describe('dealInsights', () => {
  it('compares deal orders with the rest and splits new from returning', () => {
    const r = dealInsights([
      order(1, 1000, false, '0300-1111111'),
      order(2, 1500, true, '03001111111'),
      order(3, 2500, true, '0300-2222222'),
      order(4, 2000, true),
    ]);
    expect(r).toMatchObject({ totalOrders: 4, dealOrders: 3, sharePct: 75, dealAverage: 2000, dealSales: 6000, totalSales: 7000, otherAverage: 1000, upliftPct: 100, newCustomers: 1, returning: 1, walkIns: 1 });
  });

  it('has nothing to compare when there are no orders', () => {
    expect(dealInsights([])).toMatchObject({ sharePct: 0, dealAverage: null, upliftPct: null });
  });
});
