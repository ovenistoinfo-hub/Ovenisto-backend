/** Net profit and break-even arithmetic. Pure, so the figures can be tested without a database. */

/** The names the Expenses page offers. Keep in step with `categories` in the staff app's Expenses.tsx. */
export const EXPENSE_CATEGORIES = [
  'Utilities', 'Rent', 'Salary', 'Bonus', 'Maintenance', 'Marketing', 'Campaigns',
  'Packaging', 'Delivery', 'License & fees', 'Taxes', 'Customer claims', 'Misc',
];
/** Money given back to customers: a loss, not a running cost. */
const CLAIMS = 'Customer claims';
/** These grow with every order, unlike rent. */
const PER_ORDER = ['Packaging', 'Delivery'];

/** Splits recorded expenses for ProfitInputs. */
export function splitExpenses(rows: { category: string | null; amount: number }[]) {
  const sum = (keep: (category: string) => boolean) => rows.reduce((s, r) => (keep(r.category ?? '') ? s + r.amount : s), 0);
  return { claims: sum((c) => c === CLAIMS), expenses: sum((c) => c !== CLAIMS), perOrderCosts: sum((c) => PER_ORDER.includes(c)) };
}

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
  /** Refunds and claims recorded on the Expenses page. */
  claims: number;
  /** Everything else on the Expenses page. */
  expenses: number;
  /** The part of `expenses` that grows with sales. Used by the break-even only. */
  perOrderCosts: number;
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
  const losses = r.foodLoss + r.stockMissing + r.cashShort + r.claims;
  const netProfit = grossProfit - losses - r.expenses - r.salaries;
  return {
    ...r, revenue, grossProfit, losses, netProfit,
    grossMarginPct: pct(grossProfit, revenue),
    netMarginPct: pct(netProfit, revenue),
  };
}

/**
 * Sales needed to cover every cost. Rent, bills and salaries are owed however much is sold; food, losses,
 * packaging and delivery grow with sales. `reason` says why there is no answer.
 */
export function breakEven(p: ReturnType<typeof netProfitFigures>, orders: number, days: number) {
  const fixedCosts = p.expenses - p.perOrderCosts + p.salaries;
  const kept = p.revenue > 0 ? 1 - (p.cogs + p.losses + p.perOrderCosts) / p.revenue : 0;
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
