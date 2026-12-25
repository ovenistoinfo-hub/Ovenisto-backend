/** Net profit and break-even arithmetic. Pure, so the figures can be tested without a database. */

export interface ProfitInputs {
  /** What customers paid, GST included. */
  grossSales: number;
  /** GST inside grossSales: owed to the government, never income. */
  tax: number;
  cogs: number;
  foodLoss: number;
  /** Stock counts: worth of what was missing. Negative when more was found than expected. */
  stockMissing: number;
  /** Cash Hub settlements: cash not handed over. Negative when more came in than expected. */
  cashShort: number;
  expenses: number;
  salaries: number;
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

export function netProfitFigures(input: ProfitInputs) {
  // Rounded first, so the lines on screen always add up to the totals.
  const r = Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, Math.round(v) + 0]),
  ) as unknown as ProfitInputs;
  const revenue = r.grossSales - r.tax;
  const grossProfit = revenue - r.cogs;
  const netProfit = grossProfit - r.foodLoss - r.stockMissing - r.cashShort - r.expenses - r.salaries;
  return {
    ...r, revenue, grossProfit, netProfit,
    grossMarginPct: pct(grossProfit, revenue),
    netMarginPct: pct(netProfit, revenue),
  };
}

/**
 * Sales needed to cover every cost. Expenses and salaries are owed however much is sold; food, waste and
 * shortages grow with sales. `reason` says why there is no answer.
 */
export function breakEven(p: ReturnType<typeof netProfitFigures>, orders: number, days: number) {
  const fixedCosts = p.expenses + p.salaries;
  const kept = p.revenue > 0 ? 1 - (p.cogs + p.foodLoss + p.stockMissing + p.cashShort) / p.revenue : 0;
  const reason = p.revenue <= 0 || orders === 0 ? 'no-sales' : fixedCosts <= 0 ? 'no-costs' : kept <= 0 ? 'sold-at-a-loss' : null;
  const perDay = reason ? null : fixedCosts / kept / days;
  return {
    days,
    reason: reason as 'no-sales' | 'no-costs' | 'sold-at-a-loss' | null,
    fixedCosts,
    keptPct: Math.round(kept * 100),
    salesPerDay: Math.round(p.revenue / days),
    ordersPerDay: Math.round((orders / days) * 10) / 10,
    neededSalesPerDay: perDay === null ? null : Math.ceil(perDay),
    neededOrdersPerDay: perDay === null ? null : Math.ceil(perDay / (p.revenue / orders)),
  };
}

/** A recipe can be written in grams while the ingredient is priced per kilogram. */
export function qtyInPricedUnit(
  qty: number, usageUnitId: string | null, pricedUnitId: string | null, conversions: { toUnitId: string; factor: number }[],
): number {
  if (!usageUnitId || usageUnitId === pricedUnitId) return qty;
  return qty * (conversions.find((c) => c.toUnitId === pricedUnitId)?.factor ?? 1);
}
