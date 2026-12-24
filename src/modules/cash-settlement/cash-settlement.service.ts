import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { getConfiguredPaymentMethods } from '../settings/settings.service.js';
import { ApiError } from '../../utils/ApiError.js';
import { emitToOutlets } from '../../socket.js';
import { isOnlinePaid, ONLINE_PAYMENT_METHOD } from '../payments/payment.rules.js';

// Tag on each order in a staff balance identifying where the sale came from —
// shown in Cash Hub, and used by createSettlement to route each order to its
// correct settlement field per-order rather than guessing once for the whole batch.
const RIDER_CHANNEL = 'Delivery Rider (COD)';
// A booking's advance, on the balance of whoever took it (Reservation.advanceCollectedById).
export const RESERVATION_ADVANCE_CHANNEL = 'Reservation Advance';

export function getCashierPaymentMethodString(pmString: string | null | undefined): string {
  if (!pmString) return 'Cash';
  // Extract just the method name from "Advance (JazzCash): Rs.507" → "JazzCash"
  // Stops at ) or : or , to avoid including embedded amounts
  const match = pmString.match(/Advance\s*\(([^):,]+)/i);
  if (match) {
    return match[1].trim();
  }
  if (pmString.toLowerCase().includes('cash on delivery')) {
    return 'Cash';
  }
  return pmString;
}

export function getRiderPaymentMethodString(pmString: string | null | undefined): string {
  if (!pmString) return 'Cash';
  // Extract just the method name from "COD Balance (Cash): Rs.1000" → "Cash"
  const match = pmString.match(/COD Balance\s*\(([^):,]+)/i);
  if (match) {
    return match[1].trim();
  }
  return pmString;
}

export function parsePaymentMethodAmounts(
  pmString: string | null | undefined,
  totalAmount: number,
  configuredMethods: string[]
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const m of configuredMethods) {
    result[m] = 0;
  }

  if (!pmString || !pmString.trim()) {
    const cashKey = configuredMethods.find((m) => m.toLowerCase() === 'cash') || configuredMethods[0] || 'Cash';
    result[cashKey] = totalAmount;
    return result;
  }

  const raw = pmString.trim();
  const lowerRaw = raw.toLowerCase();

  // If order payment status is Pending or Unpaid, no money was collected yet
  if (lowerRaw === 'pending' || lowerRaw === 'unpaid') {
    return result;
  }

  // 1. Exact case-insensitive match against configured methods (single method)
  const exactMatch = configuredMethods.find((m) => m.toLowerCase() === lowerRaw);
  if (exactMatch) {
    result[exactMatch] = totalAmount;
    return result;
  }

  // 2. Split payment string parsing (e.g. "Cash: Rs.1000, EasyPaisa: Rs.333" or "Advance (Cash: Rs.500), COD Balance (JazzCash): Rs.1000")
  if (raw.includes(':') || raw.includes(',')) {
    const parts = raw.split(',');
    let parsedSum = 0;
    for (const part of parts) {
      let methodLabel = '';
      let valueStr = '';

      const advanceMatch = part.match(/Advance\s*\(([^)]+)\)/i);
      const codMatch = part.match(/COD Balance\s*\(([^)]+)\)/i);

      if (advanceMatch) {
        const inner = advanceMatch[1];
        if (inner.includes(':')) {
          const [m, v] = inner.split(':');
          methodLabel = m.trim();
          valueStr = v;
        } else {
          methodLabel = inner.trim();
          const colIdx = part.lastIndexOf(':');
          if (colIdx !== -1) valueStr = part.substring(colIdx + 1);
        }
      } else if (codMatch) {
        const inner = codMatch[1];
        if (inner.includes(':')) {
          const [m, v] = inner.split(':');
          methodLabel = m.trim();
          valueStr = v;
        } else {
          methodLabel = inner.trim();
          const colIdx = part.lastIndexOf(':');
          if (colIdx !== -1) valueStr = part.substring(colIdx + 1);
        }
      } else {
        const subParts = part.split(':');
        if (subParts.length >= 2) {
          methodLabel = subParts[0].trim();
          const parenMatch = methodLabel.match(/\(([^)]+)\)/);
          if (parenMatch) {
            methodLabel = parenMatch[1].trim();
          }
          valueStr = subParts[subParts.length - 1];
        }
      }

      if (methodLabel && valueStr) {
        const cleanedValueStr = valueStr.replace(/Rs\.?|PKR/gi, '').trim();
        const val = parseFloat(cleanedValueStr);
        if (!isNaN(val) && val > 0) {
          const lml = methodLabel.toLowerCase();
          const matchedMethod =
            configuredMethods.find((m) => m.toLowerCase() === lml) ||
            configuredMethods.find((m) => {
              const lm = m.toLowerCase();
              if (lm === 'cash' && (lml === 'cash' || lml.includes('cash'))) return true;
              if (lm.includes('card') && (lml.includes('card') || lml.includes('credit'))) return true;
              if (lm.includes('jazz') && lml.includes('jazz')) return true;
              if (lm.includes('easy') && lml.includes('easy')) return true;
              return false;
            }) ||
            methodLabel;

          result[matchedMethod] = (result[matchedMethod] || 0) + val;
          parsedSum += val;
        }
      }
    }
    if (parsedSum > 0) {
      return result;
    }
  }

  // 3. Direct single-method alias mapping (e.g., "card" -> "Credit Card", "cash" -> "Cash")
  for (const m of configuredMethods) {
    const lowerM = m.toLowerCase();
    if (
      lowerM === lowerRaw ||
      (lowerM.includes('card') && (lowerRaw === 'card' || lowerRaw === 'credit card' || lowerRaw === 'bank')) ||
      (lowerM === 'cash' && lowerRaw === 'cash') ||
      (lowerM.includes('jazz') && lowerRaw === 'jazzcash') ||
      (lowerM.includes('easy') && lowerRaw === 'easypaisa')
    ) {
      result[m] = totalAmount;
      return result;
    }
  }

  // 4. Substring match for single method
  for (const m of configuredMethods) {
    const lowerM = m.toLowerCase();
    if (lowerRaw === lowerM || (lowerM === 'cash' && lowerRaw.includes('cash') && !lowerRaw.includes('jazz') && !lowerRaw.includes('easy'))) {
      result[m] = totalAmount;
      return result;
    }
  }

  // Fallback: assign to raw string
  result[raw] = totalAmount;
  return result;
}

export function nonZeroMethods(amounts: Record<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [m, amt] of Object.entries(amounts)) {
    if (amt > 0) {
      result[m] = amt;
    }
  }
  return result;
}

// Shared select shape for a settlement's linked orders, reused across all
// three settlement FK relations (orders / cashierOrders / riderOrders) so a
// settlement-detail breakdown looks the same regardless of which FK an
// order was actually settled through.
const SETTLEMENT_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  customerName: true,
  total: true,
  subtotal: true,
  tax: true,
  discount: true,
  paymentMethod: true,
  status: true,
  type: true,
  createdAt: true,
  outletId: true,
} as const;

const SETTLEMENT_ADVANCE_SELECT = {
  id: true,
  customerName: true,
  advancePaid: true,
  paymentMethod: true,
  status: true,
  date: true,
  time: true,
  createdAt: true,
  advanceCollectedAt: true,
  outletId: true,
  advanceCollectedById: true,
} as const;

/** A booking's advance as a Cash Hub line, in the same shape as an order (`mapOrder`). */
export function mapReservationAdvance(r: any) {
  const day = r.date instanceof Date ? r.date.toISOString().split('T')[0] : String(r.date ?? '');
  return {
    id: r.id,
    orderNumber: `Booking ${day} ${r.time ?? ''}`.trim(),
    customerName: r.customerName || 'Walk-in',
    total: Number(r.advancePaid),
    subtotal: 0,
    tax: 0,
    discount: 0,
    paymentMethod: r.paymentMethod || 'Cash',
    status: r.status,
    type: RESERVATION_ADVANCE_CHANNEL,
    createdAt: r.advanceCollectedAt ?? r.createdAt,
    outletId: r.outletId,
    staffId: r.advanceCollectedById,
    riderId: null,
  };
}

export function mapOrder(o: any) {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    customerName: o.customerName || o.customer?.name || "Walk-in",
    total: Number(o.total),
    subtotal: Number(o.subtotal ?? 0),
    tax: Number(o.tax ?? 0),
    discount: Number(o.discount ?? 0),
    paymentMethod: o.paymentMethod,
    status: o.status,
    type: o.type,
    createdAt: o.createdAt,
    outletId: o.outletId,
    staffId: o.staffId,
    riderId: o.riderId,
  };
}

// Merges a settlement's three possible order relations (see
// SETTLEMENT_ORDER_SELECT above) into one flat, order-count-correct list —
// an order is only ever linked via exactly one of the three FKs, so no
// dedup is needed.
function settlementOrders(s: any) {
  if (s.orders == null && s.cashierOrders == null && s.riderOrders == null && s.reservationAdvances == null) {
    return undefined;
  }
  return [
    ...[
      ...(s.orders ?? []),
      ...(s.cashierOrders ?? []),
      ...(s.riderOrders ?? []),
    ].map(mapOrder),
    ...(s.reservationAdvances ?? []).map((r: any) => mapOrder(mapReservationAdvance(r))),
  ];
}

function settlementOrderCount(s: any) {
  const merged = settlementOrders(s);
  return merged ? merged.length : undefined;
}

export function mapSettlement(s: any) {
  return {
    id: s.id,
    settlementNo: s.settlementNo,
    outletId: s.outletId,
    staffId: s.staffId,
    staffName: s.staffName,
    staffRole: s.staffRole,
    settledById: s.settledById,
    settledByName: s.settledByName,
    expectedCash: Number(s.expectedCash),
    expectedCard: Number(s.expectedCard),
    expectedOnline: Number(s.expectedOnline),
    totalExpected: Number(s.totalExpected),
    actualCash: Number(s.actualCash),
    actualCard: Number(s.actualCard),
    actualOnline: Number(s.actualOnline),
    totalActual: Number(s.totalActual),
    cashDifference: Number(s.cashDifference),
    paymentBreakdown: s.paymentBreakdown ?? null,
    notes: s.notes ?? null,
    createdAt: s.createdAt,
    orderCount: settlementOrderCount(s),
    orders: settlementOrders(s),
    staff: s.staff ? { id: s.staff.id, name: s.staff.name, role: s.staff.role } : undefined,
    settledBy: s.settledBy ? { id: s.settledBy.id, name: s.settledBy.name, role: s.settledBy.role } : undefined,
  };
}

/** The "Net (method): Rs.X" parts of a payment string: what was collected at the counter after an advance. */
export function parseNetParts(pm: string | null | undefined): { method: string; amount: number }[] {
  const parts: { method: string; amount: number }[] = [];
  const re = /Net\s*\(([^)]+)\)\s*:\s*(?:Rs\.?|PKR)?\s*([\d,]+(?:\.\d+)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pm ?? '')) !== null) {
    const amount = parseFloat(m[2].replace(/,/g, ''));
    if (amount > 0) parts.push({ method: m[1].trim(), amount });
  }
  return parts;
}

const partsToPaymentString = (parts: { method: string; amount: number }[]) =>
  parts.length === 1 ? parts[0].method : parts.map((p) => `${p.method}: Rs.${p.amount}`).join(', ');

export interface CashOrderInput {
  total: unknown;
  paymentMethod: string | null;
  advancePayment: unknown;
  riderId: string | null;
  type: string;
  reservationId?: string | null;
}

export interface CashSplit {
  cashierAmount: number;
  cashierPm: string;
  riderAmount: number;
  riderPm: string;
}

/**
 * How much of an order's money the cashier (or waiter) and the rider each hold, and in which methods —
 * or null when nobody has been paid yet. A booking's tracked advance (`reservationId` set) is already on
 * its collector's balance as its own line, so it is never credited again here: the cashier gets
 * total − advance (the "Net (…)" parts of a POS "Advance (…), Net (…)" string).
 */
export function classifyOrderCash(order: CashOrderInput): CashSplit | null {
  const orderTotal = Number(order.total || 0);
  const pm = order.paymentMethod || '';
  // Paid online (Safepay): the money went to the business bank account, not to anyone's drawer.
  if (isOnlinePaid(pm)) return null;
  const pmLower = pm.toLowerCase().trim();
  const hasAdvanceInPM  = /advance\s*\(/i.test(pm);
  const hasCODBalanceInPM = /cod balance\s*\(/i.test(pm);
  const advanceAmount = Number(order.advancePayment || 0);
  const trackedAdvance = order.reservationId && advanceAmount > 0 ? Math.min(advanceAmount, orderTotal) : 0;

  const isCODPM = pmLower === 'cash on delivery' || pmLower === 'cod' || pmLower === 'cash-on-delivery' || hasCODBalanceInPM;
  // isPrepaid: advance covers entire order (advance >= total AND advance > 0), OR
  // paymentMethod is a direct paid string (e.g. "Cash", "JazzCash", "Credit Card", "Cash: Rs.1500") and NOT COD and NOT Advance.
  const isPrepaid = (advanceAmount > 0 && advanceAmount >= orderTotal) || (!isCODPM && !hasAdvanceInPM && pmLower !== 'pending' && pmLower !== 'unpaid' && pmLower !== '');

  // Pure COD orders not yet delivered: paymentMethod is still "Cash on Delivery" (or similar).
  // No money has been collected by anyone — skip this order entirely.
  if (!isPrepaid && !hasAdvanceInPM && (
    pmLower === 'cash on delivery' ||
    pmLower === 'cod' ||
    pmLower === 'cash-on-delivery' ||
    pmLower === 'pending' ||
    pmLower === 'unpaid'
  )) {
    return null;
  }

  let cashierAmount = 0;
  let cashierPm = '';
  let riderAmount = 0;
  let riderPm = '';

  if (isPrepaid) {
    // Full prepaid (Dine In, Takeaway, or Delivery Prepaid) — POS cashier/online collected full bill
    // (minus a tracked booking advance, which its collector holds).
    cashierAmount = orderTotal - trackedAdvance;
    cashierPm = pm;
  } else if (hasAdvanceInPM && hasCODBalanceInPM) {
    // Rider has delivered and updated payment method for split advance order:
    // "Advance (JazzCash: Rs.507), COD Balance (Cash): Rs.1000"
    // Cashier keeps the advance, rider gets the remaining COD
    cashierAmount = advanceAmount - trackedAdvance;
    cashierPm = getCashierPaymentMethodString(pm);  // → "JazzCash"
    riderAmount = Math.max(0, orderTotal - advanceAmount);
    riderPm = getRiderPaymentMethodString(pm);      // → "Cash"
  } else if (hasAdvanceInPM) {
    const net = parseNetParts(pm);
    if (net.length > 0) {
      // The advance was paid earlier and the rest at the counter: "Advance (Cash): Rs.500, Net (JazzCash): Rs.1008".
      // Untracked advance → the cashier holds both parts; tracked → only the net part.
      const netSum = net.reduce((sum, p) => sum + p.amount, 0);
      cashierAmount = (trackedAdvance > 0 ? 0 : advanceAmount) + netSum;
      cashierPm = trackedAdvance > 0 ? partsToPaymentString(net) : pm;
    } else {
      // Advance collected by cashier, but rider has NOT delivered yet (no COD Balance).
      // Only credit cashier with the advance; rider's COD is still outstanding.
      cashierAmount = advanceAmount - trackedAdvance;
      cashierPm = getCashierPaymentMethodString(pm);  // → "JazzCash"
    }
  } else if (hasCODBalanceInPM || ((order.riderId || (order.type as any) === 'Delivery' || (order.type as any) === 'DELIVERY') && isCODPM)) {
    // Delivered Full COD Delivery Order (no advance payment):
    // The Delivery Rider collected the entire order total at doorstep!
    // Rider gets orderTotal, Cashier gets 0.
    riderAmount = orderTotal;
    riderPm = getRiderPaymentMethodString(pm);
  } else {
    // Regular non-delivery payment (dine-in, takeaway) —
    // cashier collected the entire amount.
    cashierAmount = orderTotal - trackedAdvance;
    cashierPm = pm;
  }

  cashierAmount = Math.max(0, cashierAmount);
  if (cashierAmount <= 0 && riderAmount <= 0) return null;
  return { cashierAmount, cashierPm, riderAmount, riderPm };
}

export async function getActiveBalances(outletScope: string | null) {
  let configuredMethods = ['Cash', 'Credit Card', 'Account', 'JazzCash', 'EasyPaisa'];
  try {
    configuredMethods = await getConfiguredPaymentMethods(outletScope);
  } catch {}

  const where: Prisma.OrderWhereInput = {
    // Not legacy-settled (covers regular orders settled before this split-settlement feature)
    settlementId: null,
    status: { not: 'CANCELLED' },
    AND: [
      {
        paymentMethod: {
          // Online-paid website orders are in the bank, never in a drawer: don't even load them.
          // classifyOrderCash still skips them, as a second lock.
          notIn: ['Pending', 'Unpaid', 'pending', 'unpaid', 'PENDING', 'UNPAID', ONLINE_PAYMENT_METHOD],
        },
      },
      {
        paymentMethod: {
          not: null,
        },
      },
      {
        // Include only orders where at least one portion is still unsettled.
        // For split advance/COD orders: cashier and rider each have their own ID.
        // For regular orders: both are null, so OR is trivially true.
        OR: [
          { cashierSettlementId: null },
          { riderSettlementId: null },
        ],
      },
    ],
  };

  if (outletScope) {
    where.outletId = outletScope;
  }

  const orders = await prisma.order.findMany({
    where,
    include: {
      rider: {
        include: {
          user: true,
        },
      },
      staff: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  const staffMap = new Map<
    string,
    {
      staffId: string;
      staffName: string;
      staffRole: string;
      accountLinked: boolean;
      oldestOrderAt: Date;
      expectedCash: number;
      expectedCard: number;
      expectedOnline: number;
      byMethod: Record<string, number>;
      orders: any[];
    }
  >();

  const allocateToStaffGroup = (
    staffId: string,
    staffName: string,
    staffRole: string,
    accountLinked: boolean,
    pmString: string,
    amount: number,
    orderObj: any,
    channel: string
  ) => {
    if (amount <= 0) return;

    if (!staffMap.has(staffId)) {
      const initialByMethod: Record<string, number> = {};
      for (const m of configuredMethods) {
        initialByMethod[m] = 0;
      }
      staffMap.set(staffId, {
        staffId,
        staffName,
        staffRole,
        accountLinked,
        oldestOrderAt: orderObj.createdAt,
        expectedCash: 0,
        expectedCard: 0,
        expectedOnline: 0,
        byMethod: initialByMethod,
        orders: [],
      });
    }

    const group = staffMap.get(staffId)!;
    if (orderObj.createdAt < group.oldestOrderAt) group.oldestOrderAt = orderObj.createdAt;
    const parsedAmounts = parsePaymentMethodAmounts(pmString, amount, configuredMethods);

    let hasNonZero = false;
    for (const [method, parsedAmt] of Object.entries(parsedAmounts)) {
      if (parsedAmt > 0) hasNonZero = true;
      group.byMethod[method] = Number(((group.byMethod[method] || 0) + parsedAmt).toFixed(2));

      const lowerM = method.toLowerCase().trim();
      const isCash = lowerM === 'cash';
      // Bank belongs under "Online" per the cash-hub design spec — only genuine
      // card-network methods (Credit/Debit Card) count as "Card" here.
      const isCard = lowerM.includes('card');

      if (isCash) {
        group.expectedCash += parsedAmt;
      } else if (isCard) {
        group.expectedCard += parsedAmt;
      } else {
        group.expectedOnline += parsedAmt;
      }
    }

    if (hasNonZero) {
      if (!group.orders.some((o: any) => o.id === orderObj.id)) {
        // staffAmount = what this staff member is responsible for from this order
        // (e.g. advance amount for cashier, remaining COD for rider — not the full order total)
        // channel = where this sale came from (POS / Waiter Panel / Delivery Rider COD) —
        // shown in Cash Hub so a mixed-role login's sales stay distinguishable, and used
        // by createSettlement to route each order to its correct settlement field
        // per-order instead of guessing once for the whole batch.
        group.orders.push({
          ...mapOrder(orderObj),
          staffAmount: amount,
          channel,
          methods: nonZeroMethods(parsedAmounts),
        });
      }
    }
  };

  const getCashierChannel = (orderObj: any): string => {
    const src = (orderObj.orderSource || '').toLowerCase();
    if (src === 'waiter' || src === 'table') return 'Waiter Panel';
    if (src === 'self-order') return 'Self-Order (QR)';
    if (src === 'website' && orderObj.type === 'TAKE_AWAY') return 'Website Pickup';
    return 'POS Counter';
  };

  for (const order of orders) {
    const split = classifyOrderCash(order);
    if (!split) continue;
    const { cashierAmount, cashierPm, riderAmount, riderPm } = split;

    // Only allocate cashier portion if it hasn't been independently settled yet.
    // cashierSettlementId is null for regular orders (handled via legacy settlementId)
    // and for split orders not yet settled.
    if (cashierAmount > 0 && (order as any).cashierSettlementId === null) {
      let cashierStaffId: string;
      let cashierStaffName: string;
      let cashierStaffRole: string;
      // accountLinked = false means this staffId does NOT resolve to a real User row,
      // so it can never be written to CashSettlement.staffId (a required FK to User).
      // These orders still surface in Active Balances for visibility, but createSettlement
      // rejects settling them until a real account is linked — see the account guard there.
      let accountLinked = true;

      if (order.staffId && order.staff) {
        cashierStaffId = order.staff.id;
        cashierStaffName = order.staff.name;
        cashierStaffRole = order.staff.role;
      } else if (order.staffId) {
        cashierStaffId = order.staffId;
        cashierStaffName = order.staffName || 'Unknown Staff';
        cashierStaffRole = 'Staff';
      } else if (order.staffName) {
        cashierStaffId = order.staffName;
        cashierStaffName = order.staffName;
        cashierStaffRole = 'Staff';
        accountLinked = false;
      } else {
        cashierStaffId = 'unassigned';
        cashierStaffName = 'Unassigned';
        cashierStaffRole = 'Staff';
        accountLinked = false;
      }

      // Pass the clean method name (e.g. "JazzCash") so parsePaymentMethodAmounts
      // exact-matches it rather than re-parsing embedded amounts from the PM string.
      allocateToStaffGroup(
        cashierStaffId,
        cashierStaffName,
        cashierStaffRole,
        accountLinked,
        cashierPm,
        cashierAmount,
        order,
        getCashierChannel(order)
      );
    }

    // Rider only appears after they deliver and update paymentMethod with COD Balance.
    // Only allocate if riderSettlementId hasn't been independently settled yet.
    if (riderAmount > 0 && order.riderId && order.rider && (order as any).riderSettlementId === null) {
      const riderStaffId = order.rider.userId || order.rider.id;
      const riderStaffName = order.rider.user?.name || order.rider.name;
      const riderStaffRole = order.rider.user?.role || 'Rider';
      // DeliveryRider.userId is optional — a rider can be created without login access
      // (see delivery.controller.ts createRider). Their cash still needs to be visible
      // here, but it can't be settled (CashSettlement.staffId requires a real User) until
      // an admin links an account, so flag it rather than letting settlement crash.
      const accountLinked = !!order.rider.userId;

      allocateToStaffGroup(
        riderStaffId,
        riderStaffName,
        riderStaffRole,
        accountLinked,
        riderPm,  // clean method name, e.g. "Cash"
        riderAmount,
        order,
        RIDER_CHANNEL
      );
    }
  }

  // Booking advances: on whoever took them from the moment they were recorded (a no-show's too),
  // until settled — or until the booking is cancelled with the advance refunded.
  const advances = await prisma.reservation.findMany({
    where: {
      advancePaid: { gt: 0 },
      advanceCollectedById: { not: null },
      advanceSettlementId: null,
      advanceRefunded: false,
      ...(outletScope ? { outletId: outletScope } : {}),
    },
    include: { advanceCollectedBy: { select: { id: true, name: true, role: true } } },
    orderBy: { createdAt: 'desc' },
  });
  for (const r of advances) {
    allocateToStaffGroup(
      r.advanceCollectedById!,
      r.advanceCollectedBy?.name || r.advanceCollectedByName || 'Staff',
      r.advanceCollectedBy?.role || 'Staff',
      !!r.advanceCollectedBy,
      r.paymentMethod || 'Cash',
      Number(r.advancePaid),
      mapReservationAdvance(r),
      RESERVATION_ADVANCE_CHANNEL
    );
  }

  const result = Array.from(staffMap.values())
    .filter((g) => g.orders.length > 0)
    .map((g) => ({
      staffId: g.staffId,
      staffName: g.staffName,
      staffRole: g.staffRole,
      accountLinked: g.accountLinked,
      oldestOrderAt: g.oldestOrderAt,
      expectedCash: Number(g.expectedCash.toFixed(2)),
      expectedCard: Number(g.expectedCard.toFixed(2)),
      expectedOnline: Number(g.expectedOnline.toFixed(2)),
      byMethod: g.byMethod,
      totalExpected: Number(
        Object.values(g.byMethod).reduce((sum, v) => sum + v, 0).toFixed(2)
      ),
      orderCount: g.orders.length,
      orders: g.orders,
    }));

  return result;
}

export async function getStaffActiveBalance(staffId: string, outletScope: string | null) {
  const activeBalances = await getActiveBalances(outletScope);

  let riderUserId = staffId;
  let riderId = staffId;
  try {
    const rider = await prisma.deliveryRider.findFirst({
      where: { OR: [{ id: staffId }, { userId: staffId }] },
    });
    if (rider) {
      riderId = rider.id;
      if (rider.userId) riderUserId = rider.userId;
    }
  } catch {}

  const found = activeBalances.find((b) => b.staffId === staffId || b.staffId === riderUserId || b.staffId === riderId);

  if (found) {
    return found;
  }

  let staffName: string | undefined;
  let staffRole = 'Staff';

  try {
    const user = await prisma.user.findFirst({
      where: { OR: [{ id: staffId }, { name: staffId }] },
    });
    if (user) {
      staffName = user.name;
      staffRole = user.role;
    }
  } catch {}

  if (!staffName) {
    try {
      const rider = await prisma.deliveryRider.findFirst({
        where: { OR: [{ id: staffId }, { userId: staffId }, { name: staffId }] },
        include: { user: true },
      });
      if (rider) {
        staffName = rider.user?.name || rider.name;
        staffRole = rider.user?.role || 'Rider';
      }
    } catch {}
  }

  let configuredMethods = ['Cash', 'Credit Card', 'Account', 'JazzCash', 'EasyPaisa'];
  try {
    configuredMethods = await getConfiguredPaymentMethods(outletScope);
  } catch {}

  const initialByMethod: Record<string, number> = {};
  for (const m of configuredMethods) {
    initialByMethod[m] = 0;
  }

  return {
    staffId,
    staffName: staffName || 'Staff Member',
    staffRole,
    accountLinked: true,
    oldestOrderAt: null,
    expectedCash: 0,
    expectedCard: 0,
    expectedOnline: 0,
    byMethod: initialByMethod,
    totalExpected: 0,
    orderCount: 0,
    orders: [],
  };
}

export async function createSettlement(
  reqUser: { id: string; name?: string; email?: string; role?: string; outletId?: string | null },
  data: {
    staffId: string;
    actualCash?: number;
    actualCard?: number;
    actualOnline?: number;
    actualByMethod?: Record<string, number>;
    notes?: string;
    /** The total the manager was looking at. */
    totalExpected?: number;
  },
  outletScope: string | null
) {
  const activeBalances = await getActiveBalances(outletScope);
  const staffBalance = activeBalances.find((b) => b.staffId === data.staffId);

  if (!staffBalance || staffBalance.orders.length === 0) {
    throw ApiError.badRequest('No uncleared orders found for this staff member');
  }

  // A sale made while the manager was counting would be cleared without its cash, and read as a shortage.
  if (data.totalExpected != null && Math.abs(Number(data.totalExpected) - staffBalance.totalExpected) >= 0.01) {
    throw new ApiError(`${staffBalance.staffName}'s collections changed to Rs. ${staffBalance.totalExpected.toLocaleString()} while this was open. Check the new total and settle again.`, 409);
  }

  // CashSettlement.staffId is a required foreign key to User — a rider with no linked
  // login (DeliveryRider.userId is optional) or a legacy order missing staffId would
  // otherwise crash this insert with a raw FK constraint violation and leave the cash
  // permanently stuck as "uncleared". Reject with an actionable message instead.
  if (!staffBalance.accountLinked) {
    throw ApiError.badRequest(
      `${staffBalance.staffName} has no linked login account, so their cash cannot be settled yet. ` +
      `Ask an admin to link a user account for them (Delivery → Riders, or Users) and try again.`
    );
  }

  let staffName = staffBalance.staffName;
  let staffRole = staffBalance.staffRole;

  try {
    const staffUser = await prisma.user.findFirst({
      where: { OR: [{ id: data.staffId }, { name: data.staffId }] },
    });
    if (staffUser) {
      staffName = staffUser.name;
      staffRole = staffUser.role;
    }
  } catch {}

  const expectedCash = staffBalance.expectedCash;
  const expectedCard = staffBalance.expectedCard;
  const expectedOnline = staffBalance.expectedOnline;
  const totalExpected = staffBalance.totalExpected;

  const actualByMethod = data.actualByMethod || {};
  const received = [...Object.values(actualByMethod), data.actualCash, data.actualCard, data.actualOnline];
  if (received.some((v) => v != null && (!Number.isFinite(Number(v)) || Number(v) < 0))) {
    throw ApiError.badRequest('Received amounts cannot be negative');
  }
  let totalActualFromMethods = 0;

  for (const [m, val] of Object.entries(actualByMethod)) {
    totalActualFromMethods += Number(val || 0);
  }

  const actualCash = data.actualCash !== undefined ? Number(data.actualCash) : (actualByMethod['Cash'] ?? expectedCash);
  const actualCard = data.actualCard !== undefined ? Number(data.actualCard) : (actualByMethod['Credit Card'] ?? expectedCard);
  const actualOnline = data.actualOnline !== undefined ? Number(data.actualOnline) : (actualByMethod['JazzCash'] || 0) + (actualByMethod['EasyPaisa'] || 0);

  // Amounts given per method are the whole answer, all zeros included.
  const totalActual = Object.keys(actualByMethod).length > 0
    ? Number(totalActualFromMethods.toFixed(2))
    : Number((actualCash + actualCard + actualOnline).toFixed(2));

  const cashDifference = Number((totalActual - totalExpected).toFixed(2));

  const paymentBreakdown = {
    expectedByMethod: staffBalance.byMethod,
    actualByMethod: Object.keys(actualByMethod).length > 0 ? actualByMethod : staffBalance.byMethod,
  };

  const settlementNo = `STL-${Date.now()}`;
  const orderIds = staffBalance.orders.map((o) => o.id);
  const outletId = staffBalance.orders[0]?.outletId || outletScope || reqUser.outletId || null;

  // Route each order to its settlement field based on ITS OWN channel tag (set in
  // getActiveBalances) — not a single per-batch guess about the staff member. A staffId
  // can legitimately mix cashier/waiter sales with rider COD (e.g. one login used for
  // both roles); misclassifying even one order here means it can never be re-claimed by
  // a future settlement (the where-guards below only match orders still at null).
  const regularOrderIds: string[] = [];
  const cashierAdvanceOrderIds: string[] = [];
  const riderOrderIds: string[] = [];

  const reservationAdvanceIds: string[] = [];

  for (const o of staffBalance.orders as any[]) {
    if (o.channel === RESERVATION_ADVANCE_CHANNEL) {
      // A booking's advance — its id is the reservation's, settled on the reservation row.
      reservationAdvanceIds.push(o.id);
      continue;
    }
    if (o.channel === RIDER_CHANNEL) {
      // This specific order was collected via Delivery Rider COD
      riderOrderIds.push(o.id);
      continue;
    }
    // This specific order was a POS / Waiter Panel / Self-Order sale
    const pm = o.paymentMethod || '';
    const hasAdvance = /advance\s*\(/i.test(pm);
    const hasCODBalance = /cod balance\s*\(/i.test(pm);
    if (hasAdvance || hasCODBalance) {
      // Cashier's advance portion
      cashierAdvanceOrderIds.push(o.id);
    } else {
      // Regular non-split order
      regularOrderIds.push(o.id);
    }
  }

  const createdSettlement = await prisma.$transaction(async (tx) => {
    const settlement = await tx.cashSettlement.create({
      data: {
        settlementNo,
        outletId,
        staffId: data.staffId,
        staffName,
        staffRole,
        settledById: reqUser.id,
        settledByName: reqUser.name || reqUser.email || 'Manager',
        expectedCash,
        expectedCard,
        expectedOnline,
        totalExpected,
        actualCash,
        actualCard,
        actualOnline,
        totalActual,
        cashDifference,
        paymentBreakdown,
        notes: data.notes ? String(data.notes).slice(0, 255) : null,
      },
      include: {
        orders: true,
        staff: { select: { id: true, name: true, role: true } },
        settledBy: { select: { id: true, name: true, role: true } },
      },
    });

    // Guard against concurrent settlements — if any order was already settled
    // in the meantime, abort so we don't double-record cash.
    // Each order type uses its own field: regular → settlementId,
    // advance cashier portion → cashierSettlementId, rider COD → riderSettlementId.

    if (regularOrderIds.length > 0) {
      const claimed = await tx.order.updateMany({
        where: { id: { in: regularOrderIds }, settlementId: null },
        data: { settlementId: settlement.id },
      });
      if (claimed.count !== regularOrderIds.length) {
        throw ApiError.badRequest('Some orders were already settled by another request. Please refresh and try again.');
      }
    }

    if (cashierAdvanceOrderIds.length > 0) {
      const claimed = await tx.order.updateMany({
        where: { id: { in: cashierAdvanceOrderIds }, cashierSettlementId: null },
        data: { cashierSettlementId: settlement.id },
      });
      if (claimed.count !== cashierAdvanceOrderIds.length) {
        throw ApiError.badRequest('Some advance orders were already settled by another request. Please refresh and try again.');
      }
    }

    if (riderOrderIds.length > 0) {
      const claimed = await tx.order.updateMany({
        where: { id: { in: riderOrderIds }, riderSettlementId: null },
        data: { riderSettlementId: settlement.id },
      });
      if (claimed.count !== riderOrderIds.length) {
        throw ApiError.badRequest('Some COD orders were already settled by another request. Please refresh and try again.');
      }
    }

    if (reservationAdvanceIds.length > 0) {
      const claimed = await tx.reservation.updateMany({
        where: { id: { in: reservationAdvanceIds }, advanceSettlementId: null, advanceRefunded: false },
        data: { advanceSettlementId: settlement.id },
      });
      if (claimed.count !== reservationAdvanceIds.length) {
        throw ApiError.badRequest('Some booking advances were already settled or refunded. Please refresh and try again.');
      }
    }

    return settlement;
  });

  const formatted = mapSettlement(createdSettlement);

  emitToOutlets('cashSettlement:created', formatted, [outletId]);

  return formatted;
}

export async function getSettlementHistory(
  outletScope: string | null,
  params: {
    staffId?: string;
    role?: string;
    page?: number;
    limit?: number;
    date?: string;
    /** Date-range alternative to `date` (a single exact day) — added for the Dashboard's Cash
     *  Hub Settlement Trends drill-down. Unlike `date` (naive server-local midnight, a
     *  pre-existing quirk left as-is), this is PKT-shifted to match reports.helpers.ts's
     *  parseDateRange convention, since CashSettlement.createdAt is a real UTC timestamp like
     *  Order.createdAt. Takes priority over `date` when both are somehow given. */
    from?: string;
    to?: string;
  }
) {
  const page = Number(params.page) || 1;
  const limit = Number(params.limit) || 20;
  const skip = (page - 1) * limit;

  const where: Prisma.CashSettlementWhereInput = {};

  if (params.staffId) {
    const candidateStaffIds: string[] = [params.staffId];
    try {
      const rider = await prisma.deliveryRider.findFirst({
        where: { OR: [{ id: params.staffId }, { userId: params.staffId }] },
      });
      if (rider) {
        if (rider.id && !candidateStaffIds.includes(rider.id)) candidateStaffIds.push(rider.id);
        if (rider.userId && !candidateStaffIds.includes(rider.userId)) candidateStaffIds.push(rider.userId);
      }
    } catch {}
    try {
      const user = await prisma.user.findUnique({ where: { id: params.staffId } });
      if (user?.name && !candidateStaffIds.includes(user.name)) {
        candidateStaffIds.push(user.name);
      }
    } catch {}

    where.staffId = { in: candidateStaffIds };
  }
  // The branch rule holds for one person's history too.
  if (outletScope) {
    where.OR = [
      { outletId: outletScope },
      { outletId: null },
    ];
  }

  if (params.role) {
    where.staffRole = { equals: params.role, mode: 'insensitive' };
  }

  if (params.from || params.to) {
    const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
    const startStr = params.from ?? params.to!;
    const endStr = params.to ?? params.from!;
    const gte = new Date(new Date(`${startStr}T00:00:00.000Z`).getTime() - PKT_OFFSET_MS);
    const lte = new Date(new Date(`${endStr}T23:59:59.999Z`).getTime() - PKT_OFFSET_MS);
    where.createdAt = { gte, lte };
  } else if (params.date) {
    const startDate = new Date(params.date);
    startDate.setHours(0, 0, 0, 0);
    const endDate = new Date(params.date);
    endDate.setHours(23, 59, 59, 999);
    where.createdAt = { gte: startDate, lte: endDate };
  }

  const [settlements, total] = await Promise.all([
    prisma.cashSettlement.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        // A settlement's orders can be linked via any of three FKs depending
        // on which portion it settled (see the Cash Hub "three settlement
        // FKs" contract) — all three must be fetched or a rider's COD
        // settlement / a cashier's advance settlement shows an empty
        // breakdown even though real orders are linked.
        orders: { select: SETTLEMENT_ORDER_SELECT },
        cashierOrders: { select: SETTLEMENT_ORDER_SELECT },
        riderOrders: { select: SETTLEMENT_ORDER_SELECT },
        reservationAdvances: { select: SETTLEMENT_ADVANCE_SELECT },
        staff: { select: { id: true, name: true, role: true } },
        settledBy: { select: { id: true, name: true, role: true } },
      },
    }),
    prisma.cashSettlement.count({ where }),
  ]);

  return {
    data: settlements.map(mapSettlement),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}
