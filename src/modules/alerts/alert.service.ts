import { prisma } from '../../config/database.js';
import { AWAITING_ACCEPTANCE_WHERE } from '../order/order.acceptance.js';
import { reasonText } from '../feedback/feedback.rules.js';
import { readRefundsDue } from '../payments/payment.service.js';
import {
  KITCHEN_DELAY_MS, STALE_ORDER_MS, WEBSITE_WAIT_MS, batchWarning, cashDifferenceText, groupByWarehouse, handDiscount,
  type Alert, type AlertKind,
} from './alert.rules.js';

/** `scope` null = every branch, which only a Super Admin may ask for. */
export interface AlertViewer { id: string; role: string; scope: string | null }
interface Ctx { me: AlertViewer; now: Date; outlet: { outletId?: string }; since: Date }

/** Newest few of each kind, so one busy kind can't push the others off the list. */
const PER_KIND = 20;
const DAY_MS = 86_400_000;
const pktTime = (d: Date) => d.toLocaleTimeString('en-US', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit' });
const day = (d: Date) => d.toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const one = (kind: AlertKind, id: string, a: Omit<Alert, 'id' | 'kind' | 'keys'>): Alert => ({ ...a, id: `${kind}:${id}`, kind, keys: [`${kind}:${id}`] });
const warehouseSelect = { select: { id: true, name: true, outletId: true } };
const plural = (n: number, word: string, end = 's') => `${n} ${word}${n === 1 ? '' : end}`;

/** Read only: this feed is polled, so nothing here may write, expire stock or call Safepay. */
const SOURCES: Record<AlertKind, (c: Ctx) => Promise<Alert[]>> = {
  async cash_difference({ me, outlet, since }) {
    const [shifts, settlements] = await Promise.all([
      prisma.shift.findMany({
        where: { ...outlet, status: 'closed', closedAt: { gte: since }, OR: [{ cashDifference: { gte: 1 } }, { cashDifference: { lte: -1 } }] },
        orderBy: { closedAt: 'desc' }, take: PER_KIND,
      }),
      prisma.cashSettlement.findMany({
        where: { ...outlet, createdAt: { gte: since }, settledById: { not: me.id }, OR: [{ cashDifference: { gte: 1 } }, { cashDifference: { lte: -1 } }] },
        orderBy: { createdAt: 'desc' }, take: PER_KIND,
      }),
    ]);
    return [
      ...shifts.filter((s) => s.cashierId !== me.id).map((s) => one('cash_difference', s.id, {
        title: `Register closed ${cashDifferenceText(Number(s.cashDifference))}`,
        detail: `${s.cashierName ?? 'Cashier'}'s shift`, at: s.closedAt, outletId: s.outletId,
      })),
      ...settlements.map((s) => one('cash_difference', s.id, {
        title: `Cash handed over ${cashDifferenceText(Number(s.cashDifference))}`,
        detail: `${s.staffName} to ${s.settledByName}`, at: s.createdAt, outletId: s.outletId,
      })),
    ];
  },

  async refund_due({ me }) {
    return (await readRefundsDue(me.scope)).slice(0, PER_KIND).map((r) => one('refund_due', r.paymentId, {
      title: `Refund due: Rs. ${r.due.toLocaleString('en-US')}`,
      detail: `Order ${r.orderNumber}${r.customerName ? `, ${r.customerName}` : ''}. Paid online.`, at: r.paidAt, outletId: r.outletId,
    }));
  },

  async big_discount({ me, outlet, since }) {
    const limits = await prisma.settings.findMany({
      where: { outletId: me.scope ?? { not: null }, discountAlertPercent: { not: null } },
      select: { outletId: true, discountAlertPercent: true },
    });
    if (limits.length === 0) return [];
    const limitOf = new Map(limits.map((l) => [l.outletId, l.discountAlertPercent!]));
    const rows = await prisma.order.findMany({
      where: {
        ...outlet, createdAt: { gte: since }, status: { not: 'CANCELLED' },
        items: { some: { status: 'active', dealId: null, discount: { gt: 0 } } },
        OR: [{ staffId: null }, { staffId: { not: me.id } }],
      },
      select: {
        id: true, orderNumber: true, staffName: true, createdAt: true, outletId: true,
        items: { where: { status: 'active' }, select: { price: true, qty: true, discount: true, dealId: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.flatMap((o) => {
      const limit = limitOf.get(o.outletId);
      const { rupees, percent } = handDiscount(o.items);
      if (limit == null || percent <= limit) return [];
      return [one('big_discount', o.id, {
        title: `${percent}% discount on ${o.orderNumber}`,
        detail: `Rs. ${rupees.toLocaleString('en-US')} off, by ${o.staffName ?? 'staff'}. Your limit is ${limit}%.`, at: o.createdAt, outletId: o.outletId,
      })];
    }).slice(0, PER_KIND);
  },

  async cancellation({ me, outlet }) {
    const rows = await prisma.orderCancellationRequest.findMany({
      where: { ...outlet, status: 'pending', requestedById: { not: me.id } },
      include: { order: { select: { orderNumber: true } }, requestedBy: { select: { name: true } } },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((r) => one('cancellation', r.id, {
      title: `Cancel ${r.order.orderNumber}?`, detail: `${r.requestedBy.name}: ${r.reason}`, at: r.createdAt, outletId: r.outletId,
    }));
  },

  async website_order({ outlet, now }) {
    const rows = await prisma.order.findMany({
      where: {
        ...outlet, orderSource: 'website', status: 'PENDING', acceptedById: null,
        createdAt: { gte: new Date(+now - STALE_ORDER_MS), lte: new Date(+now - WEBSITE_WAIT_MS) },
      },
      select: { id: true, orderNumber: true, customerName: true, createdAt: true, outletId: true },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((o) => one('website_order', o.id, {
      title: `Website order ${o.orderNumber} is waiting`,
      detail: `${o.customerName ?? 'Customer'} ordered at ${pktTime(o.createdAt)}. Not approved yet.`,
      at: new Date(+o.createdAt + WEBSITE_WAIT_MS), outletId: o.outletId,
    }));
  },

  async kitchen_delay({ outlet, now }) {
    const rows = await prisma.order.findMany({
      where: {
        ...outlet, status: { in: ['PENDING', 'PREPARING'] }, isFutureSale: false, NOT: AWAITING_ACCEPTANCE_WHERE,
        createdAt: { gte: new Date(+now - STALE_ORDER_MS), lte: new Date(+now - KITCHEN_DELAY_MS) },
      },
      select: { id: true, orderNumber: true, createdAt: true, outletId: true, tableNumber: true },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((o) => one('kitchen_delay', o.id, {
      title: `Order ${o.orderNumber} is running late`,
      detail: `${o.tableNumber ? `Table ${o.tableNumber}. ` : ''}Placed at ${pktTime(o.createdAt)}, not ready yet.`,
      at: new Date(+o.createdAt + KITCHEN_DELAY_MS), outletId: o.outletId,
    }));
  },

  async delivery_returned({ outlet, since }) {
    const rows = await prisma.deliveryAssignment.findMany({
      where: { status: 'returned', assignedAt: { gte: since }, order: outlet },
      include: { order: { select: { orderNumber: true, outletId: true } }, rider: { select: { name: true } } },
      orderBy: { assignedAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((d) => one('delivery_returned', d.id, {
      title: `${d.order.orderNumber} came back`, detail: `${d.rider.name} could not deliver it.`,
      // No "returned at" is stored; the dispatch time is the closest.
      at: d.dispatchedAt ?? d.assignedAt, outletId: d.order.outletId,
    }));
  },

  async complaint({ me, outlet }) {
    // A Manager answers complaints; what they offer the customer waits for the Admin.
    const rows = await prisma.orderFeedback.findMany({
      where: { ...outlet, status: me.role === 'Manager' ? 'new' : { in: ['new', 'awaiting_approval'] } },
      include: { order: { select: { orderNumber: true, customerName: true } }, actions: { where: { decision: 'pending' }, take: 1 } },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((f) => {
      const ask = f.actions[0];
      // The state is part of the id, so a complaint that comes back for approval rings again.
      return one('complaint', `${f.id}:${ask?.id ?? f.status}`, {
        title: ask ? `Approve Rs. ${Number(ask.cost).toLocaleString('en-US')} for ${f.order.orderNumber}?` : `Complaint on ${f.order.orderNumber}`,
        detail: ask ? `${ask.byName}: ${ask.note}` : `${f.order.customerName ?? 'Customer'}, ${plural(f.overall, 'star')}. ${reasonText(f.reasons)}`,
        at: ask?.createdAt ?? f.createdAt, outletId: f.outletId,
      });
    });
  },

  async low_stock({ me }) {
    const rows = await prisma.warehouseStock.findMany({
      where: {
        lowStockLevel: { gt: 0 }, currentStock: { lte: prisma.warehouseStock.fields.lowStockLevel },
        ingredient: { status: 'active' }, warehouse: { outletId: me.scope },
      },
      select: { id: true, ingredient: { select: { name: true } }, warehouse: warehouseSelect },
      orderBy: { ingredient: { name: 'asc' } },
    });
    return groupByWarehouse(rows.map((r) => ({ ...r, name: r.ingredient.name })), (list, place) => ({
      kind: 'low_stock', title: `${plural(list.length, 'ingredient')} low in ${place}`, at: null,
    }));
  },

  async expiring({ me, now }) {
    const where = { remainingQty: { gt: 0 }, warehouse: { outletId: me.scope, ...(me.role === 'Kitchen Manager' ? { type: 'KITCHEN' as const } : {}) } };
    const [stock, produced] = await Promise.all([
      prisma.stockBatch.findMany({
        where: { ...where, OR: [{ expiryDate: { not: null } }, { shelfLifeMinutes: { not: null } }, { ingredient: { shelfLifeHours: { not: null } } }] },
        select: { id: true, createdAt: true, expiryDate: true, shelfLifeMinutes: true, ingredient: { select: { name: true, shelfLifeHours: true } }, warehouse: warehouseSelect },
      }),
      prisma.productionBatch.findMany({
        where,
        select: { id: true, createdAt: true, shelfLifeMinutes: true, productionItem: { select: { name: true, shelfLifeHours: true } }, warehouse: warehouseSelect },
      }),
    ]);
    const rows = [
      ...stock.map((b) => ({ ...b, item: b.ingredient })),
      ...produced.map((b) => ({ ...b, expiryDate: null, item: b.productionItem })),
    ].flatMap((b) => {
      const state = batchWarning({ ...b, shelfLifeHours: b.item.shelfLifeHours }, now);
      return state ? [{ id: b.id, name: b.item.name + (state === 'expired' ? ' (expired)' : ''), warehouse: b.warehouse }] : [];
    });
    return groupByWarehouse(rows, (list, place) => ({ kind: 'expiring', title: `${plural(list.length, 'batch', 'es')} expiring in ${place}`, at: null }));
  },

  async expired({ me, now }) {
    const rows = await prisma.wasteRecord.findMany({
      where: {
        outletId: me.scope, recordedBy: 'System (Auto Expiry)', date: { gte: new Date(+now - DAY_MS) },
        warehouse: me.role === 'Kitchen Manager' ? { type: 'KITCHEN' } : { isNot: null },
      },
      select: { id: true, itemName: true, date: true, warehouse: warehouseSelect },
      orderBy: { date: 'desc' },
    });
    return groupByWarehouse(rows.map((r) => ({ id: r.id, date: r.date, name: r.itemName ?? 'Item', warehouse: r.warehouse! })), (list, place) => ({
      kind: 'expired', title: `${plural(list.length, 'expired batch', 'es')} removed from ${place}`, at: list[0].date,
    }));
  },

  async purchase_request({ me }) {
    const rows = await prisma.purchaseRequest.findMany({
      where: { status: 'PENDING', warehouse: { outletId: me.scope }, requestedById: { not: me.id } },
      include: { requestedBy: { select: { name: true } }, warehouse: warehouseSelect, _count: { select: { items: true } } },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((r) => one('purchase_request', r.id, {
      title: 'Purchase request to approve', detail: `${r.requestedBy.name}: ${plural(r._count.items, 'item')} for ${r.warehouse.name}`,
      at: r.createdAt, outletId: r.warehouse.outletId,
    }));
  },

  async demand({ me }) {
    // approveDemand's rule: the main warehouse's demands are the Super Admin's, a kitchen's are its branch's.
    const where = me.role === 'Super Admin'
      ? { requestingWH: { type: 'BRANCH' as const, ...(me.scope ? { outletId: me.scope } : {}) } }
      : { requestingWH: { type: 'KITCHEN' as const }, supplyingWH: { outletId: me.scope } };
    const rows = await prisma.stockDemand.findMany({
      where: { ...where, status: 'PENDING', OR: [{ requestedById: null }, { requestedById: { not: me.id } }] },
      include: { requestingWH: warehouseSelect, _count: { select: { items: true } } },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((d) => one('demand', d.id, {
      title: `${d.requestingWH.name} needs stock`, detail: `Demand ${d.demandNo}, ${plural(d._count.items, 'item')}`,
      at: d.createdAt, outletId: d.requestingWH.outletId,
    }));
  },

  async booking({ outlet, now }) {
    const today = new Date(`${new Date(+now + 5 * 3_600_000).toISOString().split('T')[0]}T00:00:00.000Z`);
    const rows = await prisma.reservation.findMany({
      where: { ...outlet, source: 'website', status: 'pending', date: { gte: today } },
      select: { id: true, customerName: true, date: true, time: true, orderType: true, createdAt: true, outletId: true },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((r) => one('booking', r.id, {
      title: `Website booking: ${r.customerName}`, detail: `${r.orderType}, ${day(r.date)} at ${r.time}`, at: r.createdAt, outletId: r.outletId,
    }));
  },

  async inquiry({ outlet }) {
    const rows = await prisma.eventInquiry.findMany({ where: { ...outlet, status: 'new' }, orderBy: { createdAt: 'desc' }, take: PER_KIND });
    return rows.map((r) => one('inquiry', r.id, {
      title: `Event inquiry: ${r.name}`, detail: `${r.guests} guests on ${day(r.eventDate)}`, at: r.createdAt, outletId: r.outletId,
    }));
  },

  async leave({ me, outlet }) {
    const rows = await prisma.leaveRequest.findMany({
      // A branch Admin reviews the branch; the Super Admin only needs to hear about the Admins themselves.
      where: { ...outlet, status: 'pending', userId: { not: me.id }, ...(me.role === 'Super Admin' ? { user: { role: 'ADMIN' as const } } : {}) },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((r) => one('leave', r.id, {
      title: `${r.user.name} asked for leave`, detail: `${r.leaveType}, ${plural(r.totalDays, 'day')} from ${day(new Date(r.startDate))}`,
      at: r.createdAt, outletId: r.outletId,
    }));
  },

  async account_request({ me, outlet }) {
    const rows = await prisma.accountApproval.findMany({
      where: { ...outlet, status: 'pending', requestedById: { not: me.id } }, orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    const what: Record<string, string> = { new_account: 'New account', role_change: 'Role change', reactivate: 'Reactivation' };
    return rows.map((r) => one('account_request', r.id, {
      title: `${what[r.type] ?? 'Account'} to approve`, detail: `${r.targetName}, asked by ${r.requestedByName}`, at: r.createdAt, outletId: r.outletId,
    }));
  },

  async account_change({ me, outlet, since }) {
    const rows = await prisma.activityLog.findMany({
      where: {
        ...outlet, createdAt: { gte: since },
        AND: [
          // `not` alone would also drop rows without an actor, such as an automatic suspension.
          { OR: [{ actorId: null }, { actorId: { not: me.id } }] },
          {
            OR: [
              { action: { in: ['account_created', 'account_changed', 'account_suspended', 'account_reactivated', 'login_blocked', 'two_factor_reset'] } },
              // A wrong authenticator code means the password was right. Plain wrong passwords stay in Activity.
              { action: 'login_failed', summary: { contains: 'authenticator' } },
            ],
          },
        ],
      },
      orderBy: { createdAt: 'desc' }, take: PER_KIND,
    });
    return rows.map((a) => one('account_change', a.id, {
      title: a.targetName ?? a.actorName, detail: `${a.summary}${a.actorId && a.actorId !== a.targetUserId ? `, by ${a.actorName}` : ''}`,
      at: a.createdAt, outletId: a.outletId,
    }));
  },
};

export async function loadAlerts(me: AlertViewer, kinds: readonly AlertKind[], now = new Date()) {
  const ctx: Ctx = { me, now, outlet: me.scope ? { outletId: me.scope } : {}, since: new Date(+now - 7 * DAY_MS) };
  // Only a Super Admin on every branch needs to be told which branch it is.
  const [lists, outlets] = await Promise.all([
    Promise.all(kinds.map((k) => SOURCES[k](ctx))),
    me.scope ? [] : prisma.outlet.findMany({ select: { id: true, name: true } }),
  ]);
  const names = new Map(outlets.map((o) => [o.id, o.name]));
  return lists.flat()
    // A standing condition (low stock) has no time of its own and goes after today's news.
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
    .map(({ outletId, ...a }) => ({ ...a, branch: (outletId && names.get(outletId)) || null }));
}
