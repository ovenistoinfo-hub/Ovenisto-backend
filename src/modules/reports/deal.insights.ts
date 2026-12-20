/** How orders that used a deal compare with the rest. Pure, so it can be tested without a database. */
import { phoneKey } from '../deals/deal.limits.js';

export interface InsightOrder {
  total: number;
  customerId: string | null;
  phone: string | null;
  createdAt: Date;
  usedDeal: boolean;
}

export function dealInsights(orders: InsightOrder[]) {
  const sorted = [...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const seen = new Set<string>();
  let dealOrders = 0, dealSales = 0, otherSales = 0, newCustomers = 0, returning = 0, walkIns = 0;
  for (const o of sorted) {
    // An order can carry a customer id, a phone or both; either one marks the person as seen.
    const phone = phoneKey(o.phone);
    const keys = [o.customerId && `id:${o.customerId}`, phone && `ph:${phone}`].filter(Boolean) as string[];
    const before = keys.some((k) => seen.has(k));
    keys.forEach((k) => seen.add(k));
    if (!o.usedDeal) { otherSales += o.total; continue; }
    dealOrders += 1;
    dealSales += o.total;
    if (keys.length === 0) walkIns += 1;
    else if (before) returning += 1;
    else newCustomers += 1;
  }
  const others = sorted.length - dealOrders;
  const average = (sum: number, n: number) => (n > 0 ? Math.round(sum / n) : null);
  const dealAverage = average(dealSales, dealOrders);
  const otherAverage = average(otherSales, others);
  return {
    totalOrders: sorted.length,
    dealOrders,
    /** Sum of order totals: orders that used the deal, and every completed order. */
    dealSales: Math.round(dealSales),
    totalSales: Math.round(dealSales + otherSales),
    sharePct: sorted.length ? Math.round((dealOrders / sorted.length) * 1000) / 10 : 0,
    dealAverage,
    otherAverage,
    /** How much bigger (or smaller) a deal order is than any other order. */
    upliftPct: dealAverage != null && otherAverage ? Math.round(((dealAverage - otherAverage) / otherAverage) * 1000) / 10 : null,
    newCustomers,
    returning,
    walkIns,
  };
}
