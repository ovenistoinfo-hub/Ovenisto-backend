/**
 * Who may still use a deal: total and per-customer use limits, and CRM groups.
 * One place, used by the previews, by order pricing and by the locked re-check when an order is written.
 */
import { ApiError } from '../../utils/ApiError.js';
import { getCustomerStatsMap, pickCustomerStat } from '../customer/customer.stats.js';
import { readCrmConfig, segmentOf, type Segment } from '../crm/crm.helpers.js';
import { saveWithOrderNumber } from '../order/order.number.js';

const PKT_MS = 5 * 60 * 60 * 1000;

/** Whatever identifies the buyer of this order. All empty = a walk-in. */
export interface DealBuyer {
  customerId?: string | null;
  phone?: string | null;
  uid?: string | null;
}

interface LimitedDeal {
  id: string;
  name: string;
  maxUses?: number | null;
  maxUsesPerCustomer?: number | null;
  usePeriod?: string | null;
  customerGroups?: string[] | null;
}

export const GROUP_LABELS: Record<string, string> = {
  new: 'New', regular: 'Regular', vip: 'VIP', atRisk: 'At risk', lost: 'Lost', corporate: 'Corporate', member: 'Loyalty members',
};

/** Groups that belong to a customer record, so a typed phone number is not proof: staff pick the customer, or they sign in. */
const RECORD_GROUPS = ['corporate', 'member'];
export const isRecordGroupDeal = (groups: string[] | null | undefined): boolean =>
  !!groups?.length && groups.every((g) => RECORD_GROUPS.includes(g));

/** The last ten digits, so "0300-1234567", "03001234567" and "+923001234567" are one person. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export const isKnownBuyer = (b: DealBuyer | undefined): boolean => !!(b && (b.customerId || b.uid || phoneKey(b.phone)));

/** Start of the current PKT day or month, or null when the limit counts every use ever. */
export function periodStart(period: string | null | undefined, now: Date): Date | null {
  if (period !== 'day' && period !== 'month') return null;
  const pkt = new Date(now.getTime() + PKT_MS);
  return new Date(Date.UTC(pkt.getUTCFullYear(), pkt.getUTCMonth(), period === 'day' ? pkt.getUTCDate() : 1) - PKT_MS);
}

/** Times a deal was redeemed on orders that still stand: one per deal line, or one per order for a whole-order deal. */
async function countUses(db: any, dealId: string, opts: { buyer?: DealBuyer; since?: Date | null; excludeOrderId?: string | null }): Promise<number> {
  const { buyer, since, excludeOrderId } = opts;
  const order: any = { status: { not: 'CANCELLED' } };
  if (since) order.createdAt = { gte: since };
  if (excludeOrderId) order.id = { not: excludeOrderId };
  const key = buyer ? phoneKey(buyer.phone) : null;
  if (buyer) {
    const who: any[] = [];
    if (buyer.customerId) who.push({ customerId: buyer.customerId });
    if (buyer.uid) who.push({ customerUid: buyer.uid });
    // Stored numbers vary in format; narrow on the last seven digits, then compare all ten below.
    if (key) who.push({ phone: { contains: key.slice(-7) } });
    if (who.length === 0) return 0;
    order.OR = who;
  }
  const select = { id: true, customerId: true, customerUid: true, phone: true };
  const mine = (o: any) =>
    !buyer || (!!buyer.customerId && o.customerId === buyer.customerId) || (!!buyer.uid && o.customerUid === buyer.uid) || (!!key && phoneKey(o.phone) === key);

  const [whole, lines] = await Promise.all([
    db.order.findMany({ where: { ...order, appliedDealId: dealId }, select }),
    db.orderItem.findMany({ where: { dealId, order }, select: { orderId: true, dealLineId: true, order: { select } } }),
  ]);
  const uses = new Set<string>(whole.filter(mine).map((o: any) => o.id));
  for (const l of lines) if (mine(l.order)) uses.add(`${l.orderId}:${l.dealLineId}`);
  return uses.size;
}

/** The buyer's CRM group under the branch's rules; null for a walk-in or someone who has never completed an order. */
export async function buyerGroup(db: any, buyer: DealBuyer | undefined, outletId: string | null): Promise<Segment | null> {
  if (!buyer || (!buyer.customerId && !phoneKey(buyer.phone))) return null;
  const key = phoneKey(buyer.phone);
  const found = buyer.customerId
    ? await db.customer.findUnique({ where: { id: buyer.customerId }, select: { id: true, name: true, phone: true } })
    : (await db.customer.findMany({ where: { phone: { contains: key!.slice(-7) } }, select: { id: true, name: true, phone: true } }))
        .find((c: any) => phoneKey(c.phone) === key);
  if (!found) return null;
  const [stats, settings] = await Promise.all([
    getCustomerStatsMap(undefined, undefined, outletId),
    outletId ? db.settings.findFirst({ where: { outletId }, select: { crmConfig: true } }) : Promise.resolve(null),
  ]);
  return segmentOf(pickCustomerStat(found, stats), new Date(), readCrmConfig(settings?.crmConfig));
}

/** Whether the buyer is in any of the deal's groups. The CRM groups read every order, so they are looked up last. */
export async function buyerInGroups(db: any, groups: string[], buyer: DealBuyer | undefined, outletId: string | null): Promise<boolean> {
  const customerId = buyer?.customerId;
  if (customerId && groups.includes('corporate')) {
    const customer = await db.customer.findUnique({ where: { id: customerId }, select: { customerType: true } });
    if (customer?.customerType === 'corporate') return true;
  }
  if (customerId && outletId && groups.includes('member')) {
    const [settings, member] = await Promise.all([
      db.loyaltySettings.findFirst({ where: { outletId }, select: { enabled: true } }),
      db.loyaltyMember.findUnique({ where: { customerId }, select: { id: true } }),
    ]);
    if (settings?.enabled && member) return true;
  }
  if (groups.every((g) => RECORD_GROUPS.includes(g))) return false;
  const group = await buyerGroup(db, buyer, outletId);
  return !!group && groups.includes(group);
}

export interface UseCheck {
  buyer?: DealBuyer;
  outletId?: string | null;
  /** The order being edited: its own earlier use must not count against it. */
  excludeOrderId?: string | null;
  /** A price preview: don't refuse for buyer rules while the buyer isn't known yet (the order itself does). */
  preview?: boolean;
  /** How many times this order redeems the deal. */
  adding?: number;
}

/** Why this buyer can't use the deal now, or null when they can. */
export async function dealUseBlock(db: any, deal: LimitedDeal, check: UseCheck): Promise<string | null> {
  const adding = check.adding ?? 1;
  const groups = deal.customerGroups ?? [];
  const skipBuyer = !!check.preview && !isKnownBuyer(check.buyer);
  if (groups.length > 0 && !skipBuyer) {
    const list = groups.map((g) => GROUP_LABELS[g] ?? g).join(' / ');
    if (!isKnownBuyer(check.buyer)) return `This deal is for ${list} customers. Add the customer's phone first`;
    if (!(await buyerInGroups(db, groups, check.buyer, check.outletId ?? null))) return `This deal is for ${list} customers`;
  }
  if (deal.maxUses) {
    const used = await countUses(db, deal.id, { excludeOrderId: check.excludeOrderId });
    if (used + adding > deal.maxUses) return 'This deal has been fully used';
  }
  if (deal.maxUsesPerCustomer && !skipBuyer) {
    if (!isKnownBuyer(check.buyer)) return "Add the customer's phone number to use this deal";
    const mine = await countUses(db, deal.id, { buyer: check.buyer, since: periodStart(deal.usePeriod, new Date()), excludeOrderId: check.excludeOrderId });
    if (mine + adding > deal.maxUsesPerCustomer) {
      const window = deal.usePeriod === 'day' ? ' today' : deal.usePeriod === 'month' ? ' this month' : '';
      return `This customer has already used this deal ${mine} time${mine === 1 ? '' : 's'}${window}. The limit is ${deal.maxUsesPerCustomer}`;
    }
  }
  return null;
}

/** `order.create` that keeps a limited deal within its limit; an order with no deal is written as before. */
export async function createOrderWithinDealLimits(db: any, input: any): Promise<any> {
  const items: any[] = input.data.items?.create ?? [];
  return saveWithOrderNumber((orderNumber) => {
    const args = { ...input, data: { ...input.data, orderNumber } };
    if (!input.data.appliedDealId && !items.some((i) => i.dealId)) return db.order.create(args);
    return db.$transaction(async (tx: any) => {
      const order = await tx.order.create(args);
      await assertDealUsesAfterWrite(tx, order.id);
      return order;
    }, { timeout: 30000 });
  }, input.data.orderNumber);
}

/**
 * Re-checks the use limits after the order is written, inside its transaction. The deal rows are locked first,
 * so two orders taking the last use at the same moment can't both get it: the second one counts the first.
 */
export async function assertDealUsesAfterWrite(tx: any, orderId: string): Promise<void> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { customerId: true, customerUid: true, phone: true, appliedDealId: true, items: { select: { dealId: true } } },
  });
  if (!order) return;
  const ids = [...new Set([order.appliedDealId, ...order.items.map((i: any) => i.dealId)].filter(Boolean))].sort() as string[];
  for (const id of ids) {
    await tx.$queryRaw`SELECT 1 FROM "deals" WHERE id = ${id} FOR UPDATE`;
    const deal = await tx.deal.findUnique({ where: { id }, select: { id: true, name: true, maxUses: true, maxUsesPerCustomer: true, usePeriod: true } });
    if (!deal || (!deal.maxUses && !deal.maxUsesPerCustomer)) continue;
    // The order already counts, so nothing more is being added.
    const reason = await dealUseBlock(tx, deal, { buyer: order, adding: 0 });
    if (reason) throw ApiError.badRequest(`"${deal.name}": ${reason}`);
  }
}
