import { PrismaClient } from '@prisma/client';
import { WebsiteOrderType, WebsiteBookingType, WebsiteConfig, computeDeliveryFee, advanceBlock, firstOrderDiscountAmount, firstOrderLabel } from './website.helpers.js';
import { getActiveOutlet, getOutletSettings, isFirstWebsiteOrder, findLoyaltyCustomerId } from './website.service.js';
import { rewardBlock } from '../loyalty/loyalty.helpers.js';
import { type RewardView, getCustomerLoyalty, loadCustomerTier, planRedemption, planReward } from '../loyalty/loyalty.service.js';
import { maxRedeemablePoints } from '../loyalty/loyalty.helpers.js';
import { readWebsiteConfig, isAcceptingOrders, isOpenAt, pktMinuteNow } from './website.helpers.js';
import { loadBranchMealTypes, assertServedAt } from '../menu/mealTimes.js';
import { validateOrderStock } from '../order/order.controller.js';
import { parsePrices, findSoldOutItem } from '../menu/publicMenu.js';
import { resolveChannelPrice } from '../deals/deal.pricing.js';
import { revalidateDealLines, withDealItemKeys, resolveOrderDiscount } from '../deals/deal.revalidate.js';
import { ApiError } from '../../utils/ApiError.js';

function round2(num: number): number {
  return Math.round(num * 100) / 100;
}

// `checkStock: false` is for reservation pre-orders on a later day: a booking days ahead must not be refused
// on today's stock (the staff Reservations picker skips the check for the same reason). `stockHint` ends the
// sold-out message.
// `servedAt`: refuse a dish whose meal types (Breakfast, Lunch…) aren't served at that PKT minute; `hint`
// ends the message. The dishes inside a deal are checked too: a deal has its own days/time window, its dishes
// still can't be cooked before their meal starts.
// `advance`: refuse a dish that must be ordered N hours ahead unless `bookingMs` (null = now) is far enough off.
// `firstOrder`: the signed-in customer, for the branch's first-order offer (orders only, never bookings).
export async function priceWebsiteCart(prisma: PrismaClient, req: { outletId: string, orderType: WebsiteBookingType, items: any[], dealCode?: string | null, checkStock?: boolean, stockHint?: string, servedAt?: { minute: number; hint: string }, advance?: { bookingMs: number | null; hint: string }, firstOrder?: { uid?: string | null; phone?: string | null }, verifiedPhone?: string | null, redeemPoints?: number, rewardId?: string, preview?: boolean }) {
  const { outletId, orderType, dealCode, checkStock = true, stockHint = '', servedAt, advance, firstOrder, verifiedPhone, redeemPoints, rewardId } = req;

  const outlet = await getActiveOutlet(outletId);
  const settings = await getOutletSettings(outlet.id);
  const config = readWebsiteConfig(settings?.websiteConfig);
  const taxRate = settings?.taxRate != null ? Number(settings.taxRate) : 16;
  const acceptingOrders = isAcceptingOrders({ outletActive: outlet.isActive, onlineOrders: settings?.onlineOrders ?? true, config });

  // Loyalty tier, points and rewards: from the SMS-verified phone only (see findLoyaltyCustomerId).
  const loyaltyCustomerId = await findLoyaltyCustomerId(prisma, verifiedPhone);
  if (rewardId && !loyaltyCustomerId) throw ApiError.badRequest('Sign in with your phone number to use a free reward');
  // The free dish joins the cart as a plain line, so it passes the same stock, time and availability checks.
  const reward = rewardId && loyaltyCustomerId ? await planReward(loyaltyCustomerId, outlet.id, rewardId) : null;
  const items = reward ? [...req.items, reward.line] : req.items;

  // Stock: name the sold-out dish first; validateOrderStock's per-ingredient message is meant for staff.
  if (checkStock !== false) {
    const soldOut = await findSoldOutItem(prisma, outlet.id, items);
    if (soldOut) throw ApiError.badRequest(`"${soldOut}" is sold out today. ${stockHint}`.trim());
    try {
      await validateOrderStock(prisma, outlet.id, items);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      throw ApiError.badRequest(`We don't have enough stock for these quantities today. Lower a quantity or remove an item. ${stockHint}`.trim());
    }
  }

  const customerTier = await loadCustomerTier(loyaltyCustomerId, outlet.id);
  const dealContext = {
    website: true,
    preview: req.preview,
    outletId: outlet.id,
    buyer: { customerId: loyaltyCustomerId, uid: firstOrder?.uid, phone: firstOrder?.phone ?? verifiedPhone },
  };

  const itemsData: any[] = [];
  const linesOut: any[] = [];
  
  // separate plain vs deal lines
  const plainItems = items.filter(i => !i.dealId || !i.dealLineId);
  const dealItems = items.filter(i => i.dealId && i.dealLineId);

  // Process plain lines
  if (plainItems.length > 0) {
    const itemIds = plainItems.map(i => i.menuItemId).filter(Boolean) as string[];
    const dbItems = await prisma.foodMenuItem.findMany({
      where: { id: { in: itemIds }, available: true },
      include: { 
        variants: true, 
        modifiers: { include: { modifier: true } }
      }
    });

    const mealTypes = servedAt ? await loadBranchMealTypes(prisma, outlet.id) : [];

    for (const reqItem of plainItems) {
      if (!reqItem.menuItemId) {
        throw ApiError.badRequest('Item missing menuItemId');
      }
      const dbItem = dbItems.find(i => i.id === reqItem.menuItemId);
      if (!dbItem) {
        throw ApiError.badRequest(`Item "${reqItem.name}" is no longer available`);
      }
      if (servedAt) assertServedAt(dbItem, mealTypes, servedAt.minute, servedAt.hint);
      if (advance) {
        const blocked = advanceBlock(dbItem, advance.bookingMs, Date.now(), advance.hint);
        if (blocked) throw ApiError.badRequest(blocked);
      }

      let pricingSource = dbItem;
      const variant = reqItem.variantId ? dbItem.variants.find(v => v.id === reqItem.variantId) : undefined;
      const isReward = reqItem === reward?.line;
      const computedName = isReward ? reqItem.name : `${dbItem.name}${variant ? ` (${variant.name})` : ''}`;

      if (reqItem.variantId) {
        if (!variant) {
          throw ApiError.badRequest(`Unknown variant for ${dbItem.name}`);
        }
        pricingSource = variant as any;
      }

      let unitPrice = isReward ? 0 : resolveChannelPrice(parsePrices(pricingSource), orderType);
      
      const reqModIds = reqItem.modifierIds || [];
      const appliedModifiers: string[] = [];
      const dbModIds: any[] = [];

      for (const modId of reqModIds) {
        const link = dbItem.modifiers.find(m => m.modifierId === modId);
        if (!link || link.modifier.status !== 'active') {
          throw ApiError.badRequest(`Modifier is not available for ${dbItem.name}`);
        }
        unitPrice += Number(link.modifier.price);
        appliedModifiers.push(link.modifier.name);
        dbModIds.push({ modifierId: modId, qty: 1 });
      }

      const lineTotal = round2(unitPrice * reqItem.qty);
      const discount = 0;

      itemsData.push({
        menuItemId: reqItem.menuItemId,
        variantId: reqItem.variantId || null,
        name: computedName,
        price: unitPrice,
        qty: reqItem.qty,
        discount: 0,
        modifiers: appliedModifiers,
        modifierIds: dbModIds,
        cookingTime: dbItem.cookingTime ?? null,
        notes: reqItem.notes || null,
        dealId: null,
        dealName: null,
        dealLineId: null,
        dealItemKey: null
      });

      linesOut.push({
        name: computedName,
        qty: reqItem.qty,
        unitPrice,
        discount: 0,
        lineTotal,
        dealName: null
      });
    }
  }

  // Process deal lines
  if (dealItems.length > 0) {
    const dealIds = [...new Set(dealItems.map(i => i.dealId))];
    const dbDeals = await prisma.deal.findMany({
      where: { id: { in: dealIds as string[] } },
      select: { id: true, name: true, outletIds: true }
    });
    
    for (const d of dbDeals) {
      if (d.outletIds && d.outletIds.length > 0 && !d.outletIds.includes(outlet.id)) {
        throw ApiError.badRequest(`Deal "${d.name}" is not available at this branch`);
      }
    }
    
    const validatedDealItems = await revalidateDealLines(prisma, orderType, dealItems, customerTier, dealContext);
    
    if (servedAt || advance) {
      const dishes = await prisma.foodMenuItem.findMany({
        where: { id: { in: validatedDealItems.map((d) => d.menuItemId).filter((id): id is string => !!id) } },
        select: { name: true, mealTypeIds: true, advanceHours: true },
      });
      const mealTypes = servedAt ? await loadBranchMealTypes(prisma, outlet.id) : [];
      for (const dish of dishes) {
        if (servedAt) assertServedAt(dish, mealTypes, servedAt.minute, servedAt.hint);
        const blocked = advance && advanceBlock(dish, advance.bookingMs, Date.now(), advance.hint);
        if (blocked) throw ApiError.badRequest(blocked);
      }
    }

    for (const dItem of validatedDealItems) {
      const price = dItem.price ?? 0;
      const discount = dItem.discount ?? 0;
      const lineTotal = round2(price * dItem.qty - discount);
      
      itemsData.push({
        menuItemId: dItem.menuItemId,
        variantId: dItem.variantId,
        name: dItem.name,
        price,
        qty: dItem.qty,
        discount,
        modifiers: dItem.modifiers,
        modifierIds: dItem.modifierIds,
        cookingTime: dItem.cookingTime ?? null,
        notes: dItem.notes,
        dealId: dItem.dealId,
        dealName: dItem.dealName,
        dealLineId: dItem.dealLineId,
        dealItemKey: null
      });

      linesOut.push({
        name: dItem.name,
        qty: dItem.qty,
        unitPrice: price,
        discount,
        lineTotal,
        dealName: dItem.dealName
      });
    }
  }

  // apply dealItemKey
  const keyedItemsData = withDealItemKeys(itemsData);

  const hasLineDeal = keyedItemsData.some(i => i.dealId);
  if (hasLineDeal && dealCode) {
    throw ApiError.badRequest('Cannot apply a coupon — this order already has a deal applied');
  }

  const subtotal = round2(keyedItemsData.reduce((sum, item) => sum + (item.price * item.qty) - item.discount, 0));
  
  if (reward) {
    const blocked = rewardBlock({ paidItems: subtotal, hasDeal: hasLineDeal, hasCode: Boolean(dealCode), pointsUsed: redeemPoints ?? 0, discount: 0 });
    if (blocked) throw ApiError.badRequest(blocked);
  }
  // A free reward is the order's one discount: no Minimum Spend deal and no first-order offer beside it.
  const orderDiscount = hasLineDeal || reward ? null : await resolveOrderDiscount(prisma, { enteredCode: dealCode, orderType, subtotal, customerTier, ...dealContext, lines: keyedItemsData.map((i) => ({ menuItemId: i.menuItemId, amount: i.price * i.qty - i.discount })) });
  let discount = orderDiscount?.amount ?? 0;
  let appliedDeal = orderDiscount ? { dealId: orderDiscount.dealId as string | null, code: orderDiscount.code, dealName: orderDiscount.dealName } : null;

  // The branch's first-order offer: never with a line deal or a typed promo code, and it replaces an
  // automatic Minimum Spend deal only when it is bigger (one discount per order).
  const offer = config.firstOrderDiscount;
  if (offer.enabled && firstOrder?.uid && !hasLineDeal && !dealCode && !reward) {
    const amount = firstOrderDiscountAmount(subtotal, offer.percent);
    if (amount > discount && await isFirstWebsiteOrder(prisma, { uid: firstOrder.uid, phone: firstOrder.phone })) {
      discount = amount;
      appliedDeal = { dealId: null, code: null, dealName: firstOrderLabel(offer.percent) };
    }
  }
  // Loyalty points: one more discount on the food, for the SMS-verified customer only, never beside a line deal
  // (one discount per order). Asked for = a quote/order that passes redeemPoints (reservations don't).
  let pointsUsed = reward?.points ?? 0;
  let pointsDiscount = 0;
  let loyalty: { tier: string; availablePoints: number; maxPoints: number; redeemRupeesPer100: number; minRedeemPoints: number; rewards: RewardView[] } | null = null;
  if (redeemPoints !== undefined && loyaltyCustomerId) {
    const info = await getCustomerLoyalty(loyaltyCustomerId, outlet.id);
    if (info.enabled) {
      const base = round2(subtotal - discount);
      loyalty = hasLineDeal ? null : { tier: info.tier, availablePoints: info.availablePoints, maxPoints: maxRedeemablePoints(info.availablePoints, base, info), redeemRupeesPer100: info.redeemRupeesPer100, minRedeemPoints: info.minRedeemPoints, rewards: info.rewards };
      if (redeemPoints > 0) {
        if (hasLineDeal) throw ApiError.badRequest('Points cannot be used on an order that already has a deal applied');
        const plan = await planRedemption(loyaltyCustomerId, outlet.id, redeemPoints, base);
        pointsUsed = plan.points;
        pointsDiscount = plan.rupees;
        discount = round2(discount + pointsDiscount);
      }
    }
  }
  if (redeemPoints && redeemPoints > 0 && !loyaltyCustomerId) {
    throw ApiError.badRequest('Sign in with your phone number to use points');
  }
  const taxable = round2(subtotal - discount);
  const tax = Math.round(taxable * taxRate / 100);
  const deliveryFee = computeDeliveryFee(orderType, config, taxable);
  const total = round2(taxable + tax + deliveryFee);
  // Judged on the cart the customer sees, before the discount: a first-order 10% off must not push a
  // Rs. 520 cart under a Rs. 500 minimum.
  const meetsMinOrder = orderType !== 'Delivery' || subtotal >= config.minOrder;

  return {
    outlet,
    acceptingOrders,
    /** False outside the branch's opening hours: it can only be ordered for later. */
    openNow: isOpenAt(config.hours, pktMinuteNow()),
    itemsData: keyedItemsData,
    lines: linesOut,
    subtotal,
    discount,
    pointsUsed,
    pointsDiscount,
    loyalty,
    loyaltyCustomerId,
    appliedDeal,
    taxRate,
    tax,
    deliveryFee,
    total,
    minOrder: config.minOrder,
    freeDeliveryAbove: config.freeDeliveryAbove,
    meetsMinOrder
  };
}
