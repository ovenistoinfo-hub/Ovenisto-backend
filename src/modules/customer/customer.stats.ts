/**
 * Customer stats shared by Customers, the CRM and the customer-analytics report.
 *
 * ONE dedup rule for "who is this order's customer": customerId, else a usable phone (7+ digits, not a
 * placeholder), else the lower-cased name. Keep every caller on these functions: separate copies drifted before.
 */
import { prisma } from '../../config/database.js';

export interface CustomerStat {
  totalOrders: number; // every order except AWAITING_PAYMENT (what the Customers page always showed)
  totalSpent: number;
  outstandingDue: number;
  // Completed + cash-approved orders only (the same set every report counts); these drive the CRM groups.
  completedOrders: number;
  completedSpent: number;
  firstCompletedAt: Date | null;
  lastCompletedAt: Date | null;
  completedEvents: { t: number; amt: number }[]; // each completed order (ms, amount), for the CRM trend
}

const DUMMY_PHONES = new Set(['00000000000', '11111111111', '12345678901']);

/** Digits of a phone when it is a real one (7+ digits, not a placeholder), else ''. */
export function usablePhoneDigits(phone: string | null | undefined): string {
  const digits = phone ? phone.replace(/\D/g, '') : '';
  return digits && !DUMMY_PHONES.has(digits) && digits.length >= 7 ? digits : '';
}

interface OrderIdentity {
  customerId: string | null;
  customerName: string | null;
  phone: string | null;
}

/** The customer an order belongs to, or null for a walk-in / nameless order. */
export function orderCustomerKey(o: OrderIdentity): string | null {
  if (!o.customerName || o.customerName.toLowerCase() === 'walk-in') return null;
  if (o.customerId) return `id:${o.customerId}`;
  const phone = usablePhoneDigits(o.phone);
  return phone ? `phone:${phone}` : `name:${o.customerName.toLowerCase().trim()}`;
}

/**
 * `gte`/`lte` scope the stats to a window (not lifetime); `outletId` to one branch's orders.
 * The same stat object is stored under every key that identifies the customer (id and phone), so a lookup by
 * either finds it; do not iterate `Object.values` expecting one entry per customer.
 */
export async function getCustomerStatsMap(gte?: Date, lte?: Date, outletId?: string | null) {
  const orders = await prisma.order.findMany({
    where: {
      status: { not: 'AWAITING_PAYMENT' },
      ...(gte && lte ? { createdAt: { gte, lte } } : {}),
      ...(outletId ? { outletId } : {}),
    },
    select: {
      customerId: true,
      customerName: true,
      phone: true,
      total: true,
      status: true,
      paymentMethod: true,
      cashApproved: true,
      createdAt: true,
    },
  });

  const map: Record<string, CustomerStat> = {};
  for (const o of orders) {
    if (!o.customerName || o.customerName.toLowerCase() === 'walk-in') continue;

    const phone = usablePhoneDigits(o.phone);
    const phoneKey = phone ? `phone:${phone}` : null;
    const idKey = o.customerId ? `id:${o.customerId}` : null;
    const key = idKey || phoneKey || `name:${o.customerName.toLowerCase().trim()}`;

    if (!map[key]) {
      map[key] = { totalOrders: 0, totalSpent: 0, outstandingDue: 0, completedOrders: 0, completedSpent: 0, firstCompletedAt: null, lastCompletedAt: null, completedEvents: [] };
    }

    if (phoneKey && !map[phoneKey]) map[phoneKey] = map[key];
    if (idKey && !map[idKey]) map[idKey] = map[key];
    // No name alias: it pointed every same-named customer at whichever order came first.

    const stat = map[key];
    const amt = Number(o.total || 0);
    const status = String(o.status).toLowerCase();
    const isCancelled = status === 'cancelled';
    const isUnpaid = !o.paymentMethod || o.paymentMethod === 'Pending' || o.paymentMethod === 'Unpaid';

    stat.totalOrders += 1;
    if (!isCancelled) stat.totalSpent += amt;
    if (!isCancelled && isUnpaid) stat.outstandingDue += amt;

    if (status === 'completed' && o.cashApproved) {
      stat.completedOrders += 1;
      stat.completedSpent += amt;
      stat.completedEvents.push({ t: o.createdAt.getTime(), amt });
      if (!stat.firstCompletedAt || o.createdAt < stat.firstCompletedAt) stat.firstCompletedAt = o.createdAt;
      if (!stat.lastCompletedAt || o.createdAt > stat.lastCompletedAt) stat.lastCompletedAt = o.createdAt;
    }
  }

  return map;
}

/**
 * Which stats entry belongs to a customer: their own id, else their phone. The NAME key is only a last resort
 * for a customer with no usable phone, because two customers can share a name ("Awais" x4 on staging) and then
 * each would show the other's orders and Due.
 */
export function pickCustomerStat<T>(c: { id: string; name: string; phone?: string | null }, statsMap?: Record<string, T>): T | null {
  if (!statsMap) return null;
  const phone = usablePhoneDigits(c.phone);
  return (
    statsMap[`id:${c.id}`] ||
    (phone ? statsMap[`phone:${phone}`] : null) ||
    (phone ? null : statsMap[`name:${c.name.toLowerCase().trim()}`]) ||
    null
  );
}

/** One row per real person: customers sharing a usable phone (else a name) merge, the first row keeps the missing fields of the others. */
export function dedupeCustomers<C extends { name: string; phone: string | null; email: string | null; address: string | null }>(customers: C[]): C[] {
  const byKey = new Map<string, C>();
  for (const c of customers) {
    const phone = usablePhoneDigits(c.phone);
    const key = phone ? `phone:${phone}` : `name:${c.name.toLowerCase().trim()}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, c);
    } else {
      if (!existing.phone && c.phone) existing.phone = c.phone;
      if (!existing.email && c.email) existing.email = c.email;
      if (!existing.address && c.address) existing.address = c.address;
    }
  }
  return Array.from(byKey.values());
}
