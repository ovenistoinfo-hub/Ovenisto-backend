import { describe, expect, it } from 'vitest';
import { breakEven, EXPENSE_CATEGORIES, netProfitFigures, splitExpenses } from '../profit.rules.js';

const month = { grossSales: 1160000, tax: 160000, cogs: 350000, foodLoss: 20000, stockMissing: 20000, cashShort: 10000, claims: 0, expenses: 200000, perOrderCosts: 0, salaries: 250000 };

describe('splitExpenses', () => {
  const rows = [
    { category: 'Rent', amount: 100 }, { category: 'Packaging', amount: 20 }, { category: 'Delivery', amount: 5 },
    { category: 'Customer claims', amount: 7 }, { category: null, amount: 3 },
  ];
  it('puts claims with the losses and counts every rupee once', () => {
    expect(splitExpenses(rows)).toEqual({ claims: 7, expenses: 128, perOrderCosts: 25 });
  });
  it('knows its own names', () => {
    for (const name of ['Packaging', 'Delivery', 'Customer claims']) expect(EXPENSE_CATEGORIES).toContain(name);
  });
});

describe('netProfitFigures', () => {
  it('takes GST and every cost off', () => {
    expect(netProfitFigures(month)).toMatchObject({ revenue: 1000000, grossProfit: 650000, netProfit: 150000, grossMarginPct: 65, netMarginPct: 15 });
  });
  it('gives extra stock and extra cash back', () => {
    expect(netProfitFigures({ ...month, stockMissing: -5000, cashShort: -1000 }).netProfit).toBe(186000);
  });
  it('customer claims are a loss, wherever they were written down', () => {
    const p = netProfitFigures({ ...month, claims: 30000, expenses: 170000 });
    expect(p).toMatchObject({ losses: 80000, netProfit: netProfitFigures(month).netProfit });
  });
  it('shows a loss without sales, and no percentage', () => {
    expect(netProfitFigures({ ...month, grossSales: 0, tax: 0, cogs: 0 })).toMatchObject({ netProfit: -500000, netMarginPct: 0 });
  });
  it('lines add up after rounding', () => {
    const p = netProfitFigures({ grossSales: 100.5, tax: 13.5, cogs: 20.5, foodLoss: 0.5, stockMissing: 0.5, cashShort: 0.4, claims: 0.5, expenses: 1.5, perOrderCosts: 0, salaries: 1.5 });
    expect(p.netProfit).toBe(p.grossSales - p.tax - p.cogs - p.foodLoss - p.stockMissing - p.cashShort - p.claims - p.expenses - p.salaries);
  });
});

describe('breakEven', () => {
  it('needs fixed costs divided by what is kept of each rupee', () => {
    // keeps 60%: 450,000 / 0.6 = 750,000 in 30 days
    expect(breakEven(netProfitFigures(month), 1000, 30)).toMatchObject({ reason: null, keptPct: 60, neededSalesPerDay: 25000, neededOrdersPerDay: 25, salesPerDay: 33333 });
  });
  it('selling exactly that leaves zero profit', () => {
    const at = netProfitFigures({ grossSales: 750000, tax: 0, cogs: 300000, foodLoss: 0, stockMissing: 0, cashShort: 0, claims: 0, expenses: 200000, perOrderCosts: 0, salaries: 250000 });
    expect(at.netProfit).toBe(0);
    expect(breakEven(at, 750, 30)).toMatchObject({ neededSalesPerDay: 25000, salesPerDay: 25000 });
  });
  it('packaging grows with sales, so it is not a fixed cost', () => {
    // keeps 55% (60% less 50,000 packaging on 1,000,000): 400,000 / 0.55 / 30
    const p = netProfitFigures({ ...month, perOrderCosts: 50000 });
    expect(breakEven(p, 1000, 30)).toMatchObject({ fixedCosts: 400000, keptPct: 55, neededSalesPerDay: 24243 });
  });
  it('says why there is no answer', () => {
    expect(breakEven(netProfitFigures({ ...month, grossSales: 0, tax: 0 }), 0, 30)).toMatchObject({ reason: 'no-sales', neededSalesPerDay: null });
    expect(breakEven(netProfitFigures({ ...month, expenses: 0, salaries: 0 }), 10, 30).reason).toBe('no-costs');
    expect(breakEven(netProfitFigures({ ...month, cogs: 1200000 }), 10, 30).reason).toBe('sold-at-a-loss');
  });
});
