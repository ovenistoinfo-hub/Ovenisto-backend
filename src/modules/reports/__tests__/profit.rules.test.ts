import { describe, expect, it } from 'vitest';
import { breakEven, netProfitFigures, qtyInPricedUnit } from '../profit.rules.js';

const month = { grossSales: 1160000, tax: 160000, cogs: 350000, foodLoss: 20000, stockMissing: 20000, cashShort: 10000, expenses: 200000, salaries: 250000 };

describe('netProfitFigures', () => {
  it('takes GST and every cost off', () => {
    expect(netProfitFigures(month)).toMatchObject({ revenue: 1000000, grossProfit: 650000, netProfit: 150000, grossMarginPct: 65, netMarginPct: 15 });
  });
  it('gives extra stock and extra cash back', () => {
    expect(netProfitFigures({ ...month, stockMissing: -5000, cashShort: -1000 }).netProfit).toBe(186000);
  });
  it('shows a loss without sales, and no percentage', () => {
    expect(netProfitFigures({ ...month, grossSales: 0, tax: 0, cogs: 0 })).toMatchObject({ netProfit: -500000, netMarginPct: 0 });
  });
  it('lines add up after rounding', () => {
    const p = netProfitFigures({ grossSales: 100.5, tax: 13.5, cogs: 20.5, foodLoss: 0.5, stockMissing: 0.5, cashShort: 0.4, expenses: 1.5, salaries: 1.5 });
    expect(p.netProfit).toBe(p.grossSales - p.tax - p.cogs - p.foodLoss - p.stockMissing - p.cashShort - p.expenses - p.salaries);
  });
});

describe('breakEven', () => {
  it('needs fixed costs divided by what is kept of each rupee', () => {
    // keeps 60%: 450,000 / 0.6 = 750,000 in 30 days
    expect(breakEven(netProfitFigures(month), 1000, 30)).toMatchObject({ reason: null, keptPct: 60, neededSalesPerDay: 25000, neededOrdersPerDay: 25, salesPerDay: 33333 });
  });
  it('selling exactly that leaves zero profit', () => {
    const at = netProfitFigures({ grossSales: 750000, tax: 0, cogs: 300000, foodLoss: 0, stockMissing: 0, cashShort: 0, expenses: 200000, salaries: 250000 });
    expect(at.netProfit).toBe(0);
    expect(breakEven(at, 750, 30)).toMatchObject({ neededSalesPerDay: 25000, salesPerDay: 25000 });
  });
  it('says why there is no answer', () => {
    expect(breakEven(netProfitFigures({ ...month, grossSales: 0, tax: 0 }), 0, 30)).toMatchObject({ reason: 'no-sales', neededSalesPerDay: null });
    expect(breakEven(netProfitFigures({ ...month, expenses: 0, salaries: 0 }), 10, 30).reason).toBe('no-costs');
    expect(breakEven(netProfitFigures({ ...month, cogs: 1200000 }), 10, 30).reason).toBe('sold-at-a-loss');
  });
});

describe('qtyInPricedUnit', () => {
  const g = [{ toUnitId: 'kg', factor: 0.001 }];
  it('turns grams into kilograms, and leaves the same unit alone', () => {
    expect(qtyInPricedUnit(150, 'g', 'kg', g)).toBeCloseTo(0.15);
    expect(qtyInPricedUnit(0.15, 'kg', 'kg', [])).toBe(0.15);
    expect(qtyInPricedUnit(0.15, null, 'kg', [])).toBe(0.15);
  });
});
