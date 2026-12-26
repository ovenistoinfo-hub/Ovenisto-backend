/** Who hears about what. Pure, so the whole role table is tested without a database. */
export const ALERT_KINDS = [
  'cash_difference', 'refund_due', 'big_discount',
  'cancellation', 'website_order', 'kitchen_delay', 'delivery_returned', 'complaint',
  'low_stock', 'expiring', 'expired', 'purchase_request', 'demand',
  'booking', 'inquiry', 'leave', 'account_request', 'account_change',
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/**
 * An alert goes only to people who can do something about it, so requests follow each module's approve
 * rule. A Super Admin gets the chain's money, accounts and demands on the main warehouse, not every
 * branch's daily stock and kitchen noise. A role that isn't listed gets no bell.
 */
export const ROLE_ALERTS: Partial<Record<string, readonly AlertKind[]>> = {
  'Super Admin': ['cash_difference', 'refund_due', 'big_discount', 'delivery_returned', 'demand', 'leave', 'account_request', 'account_change'],
  Admin: ALERT_KINDS,
  Manager: [
    'cash_difference', 'refund_due', 'big_discount', 'cancellation', 'website_order', 'kitchen_delay', 'complaint', 'low_stock', 'demand', 'booking', 'inquiry',
  ],
  'Store Manager': ['low_stock', 'expiring', 'expired', 'demand'],
  'Kitchen Manager': ['kitchen_delay', 'expiring', 'expired'],
  'Delivery Manager': ['website_order', 'delivery_returned'],
};

export interface Alert {
  id: string;
  kind: AlertKind;
  title: string;
  detail: string;
  at: Date | null;
  /** What makes it new: one key per row behind it, so one more low ingredient counts, and a further sale doesn't. */
  keys: string[];
  outletId?: string | null;
}

const MINUTE = 60_000;
export const WEBSITE_WAIT_MS = 5 * MINUTE;
export const KITCHEN_DELAY_MS = 30 * MINUTE;
/** An order older than this is stuck data, not a dish running late. */
export const STALE_ORDER_MS = 24 * 60 * MINUTE;
const DATED_WARNING_MS = 48 * 60 * MINUTE;
const SHORT_LIFE_WARNING_MS = 60 * MINUTE;

export type BatchLife = { createdAt: Date; expiryDate?: Date | null; shelfLifeMinutes: number | null; shelfLifeHours: number | null };

/** null = keeps, or not close yet. A dated batch warns 2 days ahead, a short-life one (dough) in its last hour. */
export function batchWarning(b: BatchLife, now: Date): 'soon' | 'expired' | null {
  const minutes = b.shelfLifeMinutes ?? (b.shelfLifeHours != null ? b.shelfLifeHours * 60 : null);
  const at = b.expiryDate?.getTime() ?? (minutes != null ? b.createdAt.getTime() + minutes * MINUTE : null);
  if (at == null) return null;
  const left = at - now.getTime();
  if (left <= 0) return 'expired';
  return left <= (b.expiryDate ? DATED_WARNING_MS : SHORT_LIFE_WARNING_MS) ? 'soon' : null;
}

/** "Cheese, Flour, Oil and 4 more" */
export function nameList(names: string[], max = 3): string {
  const unique = [...new Set(names)];
  if (unique.length <= max) return unique.join(', ');
  return `${unique.slice(0, max).join(', ')} and ${unique.length - max} more`;
}

export function cashDifferenceText(diff: number): string {
  return `Rs. ${Math.abs(diff).toLocaleString('en-US')} ${diff < 0 ? 'short' : 'over'}`;
}

/**
 * What staff took off a bill by hand: rupees, and percent of the bill before it. A deal's own lines never count.
 * shortcut: reads the per-item "Disc" box only, the one place staff can type a discount; extend it if an order-level box is added.
 */
export function handDiscount(lines: { price: unknown; qty: number; discount: unknown; dealId: string | null }[]): { rupees: number; percent: number } {
  const gross = lines.reduce((s, l) => s + Number(l.price) * l.qty, 0);
  const rupees = lines.reduce((s, l) => s + (l.dealId ? 0 : Number(l.discount)), 0);
  return { rupees, percent: gross > 0 ? Math.round((rupees / gross) * 1000) / 10 : 0 };
}

/** One alert per warehouse, however many rows are behind it. */
export function groupByWarehouse<T extends { id: string; name: string; warehouse: { id: string; name: string; outletId: string | null } }>(
  rows: T[],
  build: (rows: T[], place: string) => Pick<Alert, 'kind' | 'title' | 'at'>,
): Alert[] {
  const groups = new Map<string, T[]>();
  for (const r of rows) groups.set(r.warehouse.id, [...(groups.get(r.warehouse.id) ?? []), r]);
  return [...groups].map(([id, list]) => {
    const a = build(list, list[0].warehouse.name);
    return { ...a, id: `${a.kind}:${id}`, detail: nameList(list.map((r) => r.name)), keys: list.map((r) => `${a.kind}:${r.id}`), outletId: list[0].warehouse.outletId };
  });
}
