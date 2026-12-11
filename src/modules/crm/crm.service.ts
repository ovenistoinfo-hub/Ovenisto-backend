/**
 * CRM data: a branch's group rules, every customer's group, and the overview numbers.
 * Groups come from `customer.stats.ts` (the one customer dedup) and `crm.helpers.ts` (the pure rules).
 */
import { prisma } from '../../config/database.js';
import { dedupeCustomers, getCustomerStatsMap, pickCustomerStat, type CustomerStat } from '../customer/customer.stats.js';
import { DEFAULT_CRM_CONFIG, isOverdue, pktDaysBetween, readCrmConfig, segmentOf, type CallRow, type CrmConfig, type Segment, type SegmentStats } from './crm.helpers.js';

const PKT_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** The group rules of one branch. "All branches" (no scope) uses the defaults. */
export async function loadCrmConfig(scope: string | null): Promise<CrmConfig> {
  if (!scope) return { ...DEFAULT_CRM_CONFIG };
  const row = await prisma.settings.findFirst({ where: { outletId: scope }, select: { crmConfig: true } });
  return readCrmConfig(row?.crmConfig);
}

export interface SegmentedCustomer {
  id: string;
  name: string;
  phone: string | null;
  stat: CustomerStat | null;
  segment: Segment | null;
}

/** Every customer of the branch (or of all branches) once, with their group. */
export async function loadSegmentedCustomers(scope: string | null, config: CrmConfig, now: Date): Promise<SegmentedCustomer[]> {
  const [customers, stats] = await Promise.all([
    prisma.customer.findMany({ select: { id: true, name: true, phone: true, email: true, address: true, outletId: true } }),
    getCustomerStatsMap(undefined, undefined, scope),
  ]);
  let list = dedupeCustomers(customers);
  if (scope) list = list.filter((c) => c.outletId === scope || pickCustomerStat(c, stats));
  return list.map((c) => {
    const stat = pickCustomerStat(c, stats);
    return { id: c.id, name: c.name, phone: c.phone, stat, segment: segmentOf(stat, now, config) };
  });
}

/** What a customer's stats looked like at an earlier instant. */
function statAsOf(stat: CustomerStat, at: Date): SegmentStats | null {
  const t = at.getTime();
  let count = 0;
  let spent = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const e of stat.completedEvents) {
    if (e.t > t) continue;
    count += 1;
    spent += e.amt;
    if (e.t < first) first = e.t;
    if (e.t > last) last = e.t;
  }
  if (count === 0) return null;
  return { completedOrders: count, completedSpent: spent, firstCompletedAt: new Date(first), lastCompletedAt: new Date(last) };
}

type Counts = Record<Segment | 'all', number>;
const emptyCounts = (): Counts => ({ all: 0, vip: 0, new: 0, atRisk: 0, regular: 0, lost: 0 });

/** Group counts today, and 7 samples over the last 30 days (oldest first) for the tile sparklines. */
export function segmentSummary(customers: SegmentedCustomer[], config: CrmConfig, now: Date) {
  const counts = emptyCounts();
  for (const c of customers) {
    if (!c.segment) continue;
    counts.all += 1;
    counts[c.segment] += 1;
  }

  const keys = Object.keys(counts) as (Segment | 'all')[];
  const trend: Record<Segment | 'all', number[]> = { all: [], vip: [], new: [], atRisk: [], regular: [], lost: [] };
  for (let i = 0; i <= 6; i++) {
    let sample = counts; // the last sample is today
    if (i < 6) {
      const at = new Date(now.getTime() - (30 - i * 5) * DAY_MS);
      sample = emptyCounts();
      for (const c of customers) {
        const seg = c.stat ? segmentOf(statAsOf(c.stat, at), at, config) : null;
        if (!seg) continue;
        sample.all += 1;
        sample[seg] += 1;
      }
    }
    for (const k of keys) trend[k].push(sample[k]);
  }
  const delta = Object.fromEntries(keys.map((k) => [k, counts[k] - trend[k][0]])) as Counts;
  return { counts, trend, delta };
}

/** The biggest spenders who have gone quiet: the people worth a phone call. */
export function whoToCall(customers: SegmentedCustomer[], now: Date, limit = 5): CallRow[] {
  return customers
    .filter((c) => (c.segment === 'atRisk' || c.segment === 'lost') && c.stat?.lastCompletedAt)
    .sort((a, b) => (b.stat?.totalSpent ?? 0) - (a.stat?.totalSpent ?? 0))
    .slice(0, limit)
    .map((c) => ({
      customerId: c.id,
      name: c.name,
      phone: c.phone,
      segment: c.segment as Segment,
      daysQuiet: pktDaysBetween(now, c.stat!.lastCompletedAt!),
      totalSpent: Math.round(c.stat!.totalSpent), // the same figure the Customers list shows
      followUp: null,
    }));
}

/** Every open planned call of the branch, with the customer's group and spend where we know it. */
export async function plannedCalls(scope: string | null, customers: SegmentedCustomer[], now: Date): Promise<CallRow[]> {
  const open = await prisma.customerFollowUp.findMany({
    where: { status: 'open', ...(scope ? { outletId: scope } : {}) },
    include: { customer: { select: { id: true, name: true, phone: true } } },
    orderBy: { dueDate: 'asc' },
    take: 100,
  });
  const byId = new Map(customers.map((c) => [c.id, c]));
  const today = new Date(now.getTime() + PKT_MS).toISOString().slice(0, 10);
  return open.map((f) => {
    const known = byId.get(f.customerId);
    const dueDate = f.dueDate.toISOString().slice(0, 10);
    return {
      customerId: f.customerId,
      name: f.customer.name,
      phone: f.customer.phone,
      segment: known?.segment ?? null,
      daysQuiet: known?.stat?.lastCompletedAt ? pktDaysBetween(now, known.stat.lastCompletedAt) : null,
      totalSpent: Math.round(known?.stat?.totalSpent ?? 0),
      followUp: { id: f.id, reason: f.reason, dueDate, overdue: isOverdue(dueDate, today), assignedTo: f.createdByName },
    };
  });
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hour12 = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;

/** Index and share (%) of the biggest bucket, or null when everything is empty. */
function topBucket(buckets: number[]): { index: number; pct: number } | null {
  const total = buckets.reduce((s, n) => s + n, 0);
  if (total === 0) return null;
  let index = 0;
  for (let i = 1; i < buckets.length; i++) if (buckets[i] > buckets[index]) index = i;
  return { index, pct: Math.round((buckets[index] / total) * 100) };
}

/** Busiest weekday, busiest 2-hour band and favourite category over completed orders in `[gte, lte]` (PKT days). */
export async function customerHabits(scope: string | null, gte: Date, lte: Date) {
  const orders = await prisma.order.findMany({
    where: { ...(scope ? { outletId: scope } : {}), status: 'COMPLETED' as never, cashApproved: true, createdAt: { gte, lte } },
    select: {
      createdAt: true,
      items: { where: { status: 'active' }, select: { price: true, qty: true, menuItem: { select: { category: { select: { name: true } } } } } },
    },
  });

  const days = new Array(7).fill(0) as number[];
  const bands = new Array(12).fill(0) as number[]; // 2-hour bands, 0 = midnight to 2 AM
  const sales = new Map<string, number>();
  for (const o of orders) {
    const pkt = new Date(o.createdAt.getTime() + PKT_MS);
    days[pkt.getUTCDay()] += 1;
    bands[Math.floor(pkt.getUTCHours() / 2)] += 1;
    for (const it of o.items) {
      const name = it.menuItem?.category?.name ?? 'Uncategorised';
      sales.set(name, (sales.get(name) ?? 0) + Number(it.price) * it.qty);
    }
  }

  const day = topBucket(days);
  const band = topBucket(bands);
  const salesTotal = [...sales.values()].reduce((s, n) => s + n, 0);
  const topCat = [...sales.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    busiestDay: day ? { label: WEEKDAYS[day.index], pct: day.pct } : null,
    busiestTime: band ? { label: `${hour12(band.index * 2)} to ${hour12((band.index * 2 + 2) % 24)}`, pct: band.pct } : null,
    favouriteCategory: topCat && salesTotal > 0 ? { label: topCat[0], pct: Math.round((topCat[1] / salesTotal) * 100) } : null,
  };
}
