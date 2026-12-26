/** The Business overview page's groupings. Pure, so the figures can be tested without a database. */

/** How an order type is shown there. Self Order is the QR code on a dine-in table. */
export function overviewChannel(displayType: string): string {
  if (displayType === 'Dine In' || displayType === 'Self Order') return 'Dine in';
  if (displayType === 'Take Away') return 'Takeaway';
  if (displayType === 'Delivery' || displayType === 'Foodpanda') return displayType;
  return 'Other';
}

/** The day starts at 6 AM, so a branch open until 2 AM reads as one evening. Hours before the first and after the last sale are left out. */
export function salesByHour(orders: { createdAt: Date; sale: number }[]): { hour: number; orders: number; sale: number }[] {
  const hours = Array.from({ length: 24 }, (_, i) => ({ hour: (i + 6) % 24, orders: 0, sale: 0 }));
  for (const o of orders) {
    const slot = hours[(new Date(o.createdAt.getTime() + 5 * 3_600_000).getUTCHours() + 18) % 24];
    slot.orders += 1;
    slot.sale += o.sale;
  }
  const first = hours.findIndex((h) => h.orders > 0);
  if (first < 0) return [];
  const last = hours.length - 1 - [...hours].reverse().findIndex((h) => h.orders > 0);
  return hours.slice(first, last + 1).map((h) => ({ ...h, sale: Math.round(h.sale) }));
}

export interface GroupRow { name: string; qty: number; sale: number; cost: number }

/** Adds lines up under their key: largest sale first, with the share of all sales and the profit left of each 100. */
export function groupSales(lines: (GroupRow & { key: string })[]): (GroupRow & { key: string; sharePct: number; profitPct: number | null })[] {
  const groups = new Map<string, GroupRow & { key: string }>();
  for (const l of lines) {
    const g = groups.get(l.key);
    if (g) { g.qty += l.qty; g.sale += l.sale; g.cost += l.cost; } else groups.set(l.key, { ...l });
  }
  const total = lines.reduce((s, l) => s + l.sale, 0);
  return [...groups.values()].sort((a, b) => b.sale - a.sale).map((g) => ({
    ...g, sale: Math.round(g.sale), cost: Math.round(g.cost),
    sharePct: total > 0 ? Math.round((g.sale / total) * 100) : 0,
    profitPct: g.sale > 0 ? Math.round(((g.sale - g.cost) / g.sale) * 100) : null,
  }));
}

export type MenuGroup = 'star' | 'workhorse' | 'puzzle' | 'weak';

/**
 * Menu engineering (Kasavana and Smith): a dish sells well at 70% of an even share of the plates sold, and earns
 * well when one plate leaves at least the average profit of a plate.
 */
export function menuMatrix(dishes: GroupRow[]): { name: string; qty: number; plateProfit: number; group: MenuGroup }[] {
  const sold = dishes.filter((d) => d.qty > 0);
  const plates = sold.reduce((s, d) => s + d.qty, 0);
  if (plates === 0) return [];
  const averageProfit = sold.reduce((s, d) => s + d.sale - d.cost, 0) / plates;
  const enoughPlates = (0.7 * plates) / sold.length;
  return sold.map((d) => {
    const plateProfit = (d.sale - d.cost) / d.qty;
    const popular = d.qty >= enoughPlates;
    const earns = plateProfit >= averageProfit;
    const group: MenuGroup = popular ? (earns ? 'star' : 'workhorse') : earns ? 'puzzle' : 'weak';
    return { name: d.name, qty: d.qty, plateProfit: Math.round(plateProfit), group };
  }).sort((a, b) => b.qty - a.qty);
}
