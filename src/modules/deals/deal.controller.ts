/**
 * Deal Controller — CRUD for Deals & Combos.
 *
 * Scoping is a deliberate EXCEPTION to this project's standard outlet-scoping
 * contract (see root CLAUDE.md's "Outlet Scoping" section): a Deal is a
 * pricing overlay on the chain-wide menu catalog (FoodMenuItem/FoodCategory
 * have no outletId either), so it does not use resolveOutletScope's
 * where.outletId shape. Instead `Deal.outletIds: String[]` is an allow-list —
 * empty means "every outlet". Reads filter by membership; writes are gated by
 * role — every role except Super Admin is pinned to their own outlet; only
 * Super Admin can publish chain-wide or target any specific outlet(s). Do not
 * read this module's absence of where.outletId as a scoping leak when
 * auditing against the standard contract.
 */

import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { mapDealOut } from './deal.pricing.js';
import type { DealInput } from './deal.schema.js';

const dealInclude = {
  components: { orderBy: { displayOrder: 'asc' as const } },
  bogoItems: { orderBy: { displayOrder: 'asc' as const } },
  optionGroups: {
    orderBy: { displayOrder: 'asc' as const },
    include: { options: { orderBy: { displayOrder: 'asc' as const } } },
  },
};

/** GET /api/deals */
export const getDeals = asyncHandler(async (req: Request, res: Response) => {
  const includeArchived = req.query.includeArchived === 'true';
  const scope = resolveOutletScope(req);

  const where: any = {};
  if (!includeArchived) where.status = { not: 'archived' };
  if (scope) {
    where.OR = [{ outletIds: { isEmpty: true } }, { outletIds: { has: scope } }];
  }

  const deals = await prisma.deal.findMany({
    where,
    include: dealInclude,
    orderBy: { createdAt: 'desc' },
  });
  res.json(ApiResponse.success(deals.map(mapDealOut)));
});

/** GET /api/deals/:id */
export const getDealById = asyncHandler(async (req: Request, res: Response) => {
  const deal = await prisma.deal.findUnique({ where: { id: req.params.id }, include: dealInclude });
  if (!deal) throw ApiError.notFound('Deal not found');

  const scope = resolveOutletScope(req);
  if (scope && deal.outletIds.length > 0 && !deal.outletIds.includes(scope)) {
    throw ApiError.notFound('Deal not found');
  }
  res.json(ApiResponse.success(mapDealOut(deal)));
});

/** Every other role is locked to their own outlet, including Admin — only
 *  Super Admin may publish chain-wide (empty outletIds) or to any specific
 *  list. Returns the outletIds actually allowed to be persisted for this
 *  actor. */
function resolveWritableOutletIds(req: Request, requested: string[]): string[] {
  const role = req.user?.role;
  if (role === 'Super Admin') return requested;

  // Every other role: forced to their own outlet, regardless of what was requested.
  const own = req.user?.outletId;
  if (!own) throw ApiError.badRequest('Your account has no assigned outlet');
  return [own];
}

const TYPE_TO_PRISMA: Record<DealInput['type'], string> = {
  combo: 'COMBO',
  option_combo: 'OPTION_COMBO',
  percentage: 'PERCENTAGE',
  buy_x_get_y: 'BUY_X_GET_Y',
  promo_code: 'PROMO_CODE',
  min_spend: 'MIN_SPEND',
};

/** A promo code is looked up case-insensitively at order time, so it is
 *  normalized once here rather than at every lookup site. Only promo_code
 *  rows are touched — other types' `code` is just a free-text label. */
function normalizeDealCode(body: DealInput): string | null {
  if (body.type !== 'promo_code' || !body.code) return body.code || null;
  return body.code.trim().toUpperCase();
}

function buildNestedWrite(body: DealInput) {
  if (body.type === 'combo') {
    return {
      components: {
        create: body.components.map((c, idx) => ({
          menuItemId: c.menuItemId,
          variantId: c.variantId ?? null,
          qty: c.qty,
          displayOrder: c.displayOrder ?? idx,
        })),
      },
    };
  }
  if (body.type === 'option_combo') {
    return {
      optionGroups: {
        create: body.optionGroups.map((g, idx) => buildOptionGroupCreate(g, idx, null)),
      },
    };
  }
  if (body.type === 'buy_x_get_y') {
    const { buy, get } = normalizeBogoSides(body);
    const bogoItemsCreate: any[] = [];
    const optionGroupsCreate: any[] = [];

    if (body.buyMode === 'customizable') {
      optionGroupsCreate.push(...body.buyGroups.map((g, idx) => buildOptionGroupCreate(g, idx, 'BUY')));
    } else {
      bogoItemsCreate.push(...buy.map((r, idx) => ({ ...r, role: 'BUY' as const, displayOrder: idx })));
    }
    if (body.getMode === 'customizable') {
      optionGroupsCreate.push(...body.getGroups.map((g, idx) => buildOptionGroupCreate(g, idx, 'GET')));
    } else {
      bogoItemsCreate.push(...get.map((r, idx) => ({ ...r, role: 'GET' as const, displayOrder: idx })));
    }

    const nested: Record<string, any> = {};
    if (bogoItemsCreate.length > 0) nested.bogoItems = { create: bogoItemsCreate };
    if (optionGroupsCreate.length > 0) nested.optionGroups = { create: optionGroupsCreate };
    return nested;
  }
  // percentage has no nested rows — its contents live entirely in the flat
  // fields below.
  return {};
}

/** One DealOptionGroup nested-create, shared by option_combo (bogoSide null)
 *  and a Buy X Get Y side in "Customizable" mode (bogoSide BUY/GET). */
function buildOptionGroupCreate(g: DealInput['optionGroups'][number], idx: number, bogoSide: 'BUY' | 'GET' | null) {
  return {
    label: g.label,
    minSelections: g.minSelections,
    maxSelections: g.maxSelections,
    displayOrder: g.displayOrder ?? idx,
    bogoSide,
    options: {
      create: g.options.map((o, oIdx) => ({
        menuItemId: o.menuItemId,
        variantId: o.variantId ?? null,
        extraPrice: o.extraPrice ?? 0,
        displayOrder: o.displayOrder ?? oIdx,
      })),
    },
  };
}

/** The two sides of a Buy X Get Y offer, from whichever shape the client sent.
 *  buyItems/getItems are the real shape; a client that still posts the flat
 *  single-item fields is read into a one-row side so it keeps working. */
function normalizeBogoSides(body: DealInput) {
  const toRow = (r: { menuItemId: string; variantId?: string | null; qty: number }) => ({
    menuItemId: r.menuItemId,
    variantId: r.variantId ?? null,
    qty: Math.max(1, Math.trunc(r.qty || 1)),
  });

  const buy = body.buyItems.length > 0
    ? body.buyItems.map(toRow)
    : body.buyItemId
      ? [toRow({ menuItemId: body.buyItemId, variantId: body.buyVariantId, qty: body.buyQty ?? 1 })]
      : [];

  const get = body.getItems.length > 0
    ? body.getItems.map(toRow)
    : body.getItemId
      ? [toRow({ menuItemId: body.getItemId, variantId: body.getVariantId, qty: body.getQty ?? 1 })]
      : [];

  return { buy, get };
}

/** Flat fields shared by percentage/buy_x_get_y — nulled out for
 *  combo/option_combo so switching a deal's type on edit cleanly drops the
 *  previous type's fields instead of leaving stale data behind. */
function buildFlatFields(body: DealInput) {
  return {
    price: body.price ?? null,
    discountPercent: body.discountPercent ?? null,
    // Channel discount overrides only mean something for the two formats that
    // discount live menu prices; a flat-price combo varies via *Price instead.
    ...channelPercentFields(body),
    applicableItems: body.applicableItems ?? [],
    applicableCategories: body.applicableCategories ?? [],
    ...bogoFlatMirror(body),
    ...orderDiscountFields(body),
    ...limitFields(body),
    ...channelAvailabilityFields(body),
  };
}

/** minSpend/flatDiscount only mean something for promo_code/min_spend —
 *  cleared for every other type so switching a deal's format on edit doesn't
 *  leave stale values behind (same reasoning as bogoFlatMirror/
 *  channelPercentFields). Both new types keep both fields: a Promo Code deal
 *  may also carry a minimum spend requirement (a code plus a floor), matching
 *  the pre-split shape. */
function orderDiscountFields(body: DealInput) {
  // A percentage deal may take Rs. off each item instead; combos and BOGO have no amount of their own.
  const amountType = body.type === 'promo_code' || body.type === 'min_spend' || body.type === 'percentage';
  return {
    minSpend: body.minSpend || null,
    flatDiscount: amountType ? (body.flatDiscount ?? null) : null,
  };
}

/** Limits and eligibility apply to any format; the cap and exclusions only where there is a discount to cap. */
function limitFields(body: DealInput) {
  const amountType = body.type === 'promo_code' || body.type === 'min_spend' || body.type === 'percentage';
  const wholeOrder = body.type === 'promo_code' || body.type === 'min_spend';
  return {
    maxUses: body.maxUses ?? null,
    maxUsesPerCustomer: body.maxUsesPerCustomer ?? null,
    usePeriod: body.maxUsesPerCustomer ? (body.usePeriod ?? null) : null,
    maxDiscount: amountType ? (body.maxDiscount ?? null) : null,
    customerGroups: body.customerGroups ?? [],
    availableWebsite: body.availableWebsite ?? true,
    priority: body.priority ?? 5,
    excludedCategories: wholeOrder ? (body.excludedCategories ?? []) : [],
    excludedItems: wholeOrder ? (body.excludedItems ?? []) : [],
  };
}

/** Channel-availability gates apply to every deal type, unconditionally —
 *  unlike the type-conditional fields above, nothing to clear on a type switch. */
function channelAvailabilityFields(body: DealInput) {
  return {
    availableDineIn: body.availableDineIn ?? true,
    availableTakeaway: body.availableTakeaway ?? true,
    availableDelivery: body.availableDelivery ?? true,
  };
}

/** Sorted, de-duplicated weekday list. "All seven days" is stored as an empty
 *  array — the same thing the column already means for every existing row, so
 *  there is only one representation of "runs every day" to check against. */
function normalizeActiveDays(days: number[] | undefined): number[] {
  const unique = [...new Set(days ?? [])].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
  return unique.length === 7 ? [] : unique;
}

/** dineIn/takeAway/delivery/foodpanda discount-% overrides, cleared for the
 *  formats that sell at a flat bundle price — leaving a stale percentage on a
 *  combo would be dead data that a later format change could silently apply. */
function channelPercentFields(body: DealInput) {
  if (body.type !== 'percentage' && body.type !== 'buy_x_get_y') {
    return { dineInPercent: null, takeAwayPercent: null, deliveryPercent: null, foodpandaPercent: null };
  }
  return {
    dineInPercent: body.dineInPercent ?? null,
    takeAwayPercent: body.takeAwayPercent ?? null,
    deliveryPercent: body.deliveryPercent ?? null,
    foodpandaPercent: body.foodpandaPercent ?? null,
  };
}

/** Keeps the legacy flat columns pointing at the FIRST item of each side, so a
 *  client reading the old fields still shows something sane. The DealBogoItem
 *  relation is the source of truth — these are a mirror, never read back by
 *  anything that has the relation available. */
function bogoFlatMirror(body: DealInput) {
  if (body.type !== 'buy_x_get_y') {
    return { buyItemId: null, buyVariantId: null, buyQty: null, getItemId: null, getVariantId: null, getQty: null };
  }
  const { buy, get } = normalizeBogoSides(body);
  return {
    buyItemId: buy[0]?.menuItemId ?? null,
    buyVariantId: buy[0]?.variantId ?? null,
    buyQty: buy[0]?.qty ?? null,
    getItemId: get[0]?.menuItemId ?? null,
    getVariantId: get[0]?.variantId ?? null,
    getQty: get[0]?.qty ?? null,
  };
}

/** Buy X Get Y pins every configured item to one specific variant. This check
 *  needs the live menu records, so it cannot live in the Zod schema:
 *
 *   - a variant, when given, must actually belong to the item it is paired with
 *     (otherwise the deal would reference a size of some other dish);
 *   - a variant is REQUIRED whenever the item has any. Without it, it means
 *     "any variant", and order-time matching would let a customer qualify
 *     with the cheapest size while claiming the priciest one free.
 *
 *  A Fixed side is checked row-by-row (same item+size can't appear twice — it
 *  would make matching a submitted line to a row ambiguous). A Customizable
 *  side is checked per group instead (the same item+size CAN appear in two
 *  different groups — those are independent picks, e.g. two separate BUY
 *  requirements — but not twice within one group, which would make matching a
 *  submitted pick to an option ambiguous the same way). */
async function assertBuyXGetYVariants(body: DealInput) {
  if (body.type !== 'buy_x_get_y') return;

  const { buy, get } = normalizeBogoSides(body);
  const fixedSides = [
    { label: 'Buy', rows: body.buyMode === 'fixed' ? buy : [] },
    { label: 'Get', rows: body.getMode === 'fixed' ? get : [] },
  ];
  const groupSides = [
    { label: 'Buy', groups: body.buyMode === 'customizable' ? body.buyGroups : [] },
    { label: 'Get', groups: body.getMode === 'customizable' ? body.getGroups : [] },
  ];

  const itemIds = [
    ...fixedSides.flatMap((s) => s.rows.map((r) => r.menuItemId)),
    ...groupSides.flatMap((s) => s.groups.flatMap((g) => g.options.map((o) => o.menuItemId))),
  ];
  if (itemIds.length === 0) return;

  const menuItems = await prisma.foodMenuItem.findMany({
    where: { id: { in: [...new Set(itemIds)] } },
    include: { variants: true },
  });
  const byId = new Map(menuItems.map((m) => [m.id, m]));

  const assertVariantPins = (label: string, menuItemId: string, variantId: string | null | undefined) => {
    const menuItem = byId.get(menuItemId);
    if (!menuItem) throw ApiError.badRequest(`A "${label}" item no longer exists`);
    if (variantId) {
      if (!menuItem.variants.some((v) => v.id === variantId)) {
        throw ApiError.badRequest(`A "${label}" size does not belong to ${menuItem.name}`);
      }
    } else if (menuItem.variants.length > 0) {
      throw ApiError.badRequest(
        `${menuItem.name} comes in ${menuItem.variants.length} sizes — pick which one the "${label}" side applies to`
      );
    }
    return menuItem;
  };

  for (const side of fixedSides) {
    const seen = new Set<string>();
    for (const row of side.rows) {
      const menuItem = assertVariantPins(side.label, row.menuItemId, row.variantId);
      // Same item+size twice on one side has no meaning the customer could act
      // on, and would make order-time row matching ambiguous.
      const key = `${row.menuItemId}:${row.variantId ?? ''}`;
      if (seen.has(key)) {
        throw ApiError.badRequest(`${menuItem.name} is listed twice on the "${side.label}" side — raise its quantity instead`);
      }
      seen.add(key);
    }
  }

  for (const side of groupSides) {
    for (const group of side.groups) {
      const seen = new Set<string>();
      for (const option of group.options) {
        const menuItem = assertVariantPins(side.label, option.menuItemId, option.variantId);
        const key = `${option.menuItemId}:${option.variantId ?? ''}`;
        if (seen.has(key)) {
          throw ApiError.badRequest(`${menuItem.name} is listed twice in "${group.label}" — raise its quantity instead`);
        }
        seen.add(key);
      }
    }
  }
}

/** Sanity check for Fixed Bundles only: the deal price shouldn't exceed the
 *  regular value of its components (Customizable combos are skipped — which
 *  group(s) a customer picks varies, so "the regular total" is ambiguous;
 *  DealForm.tsx's own savings calculator has the same Fixed-Bundle-only scope). */
async function assertPriceBelowRegularValue(body: DealInput) {
  if (body.type !== 'combo' || body.components.length === 0) return;
  const menuItems = await prisma.foodMenuItem.findMany({
    where: { id: { in: body.components.map((c) => c.menuItemId) } },
    include: { variants: true },
  });
  const byId = new Map(menuItems.map((m) => [m.id, m]));
  let regularTotal = 0;
  for (const c of body.components) {
    const menuItem = byId.get(c.menuItemId);
    if (!menuItem) continue;
    const variant = c.variantId ? menuItem.variants.find((v) => v.id === c.variantId) : undefined;
    const unitPrice = Number(variant?.price ?? menuItem.price);
    regularTotal += unitPrice * c.qty;
  }
  if (regularTotal > 0 && body.price != null && body.price > regularTotal) {
    throw ApiError.badRequest(
      `Deal price (${body.price}) cannot exceed the regular value of its included items (${regularTotal})`
    );
  }
}

/** POST /api/deals */
export const createDeal = asyncHandler(async (req: Request, res: Response) => {
  const body = req.body as DealInput;
  await assertPriceBelowRegularValue(body);
  await assertBuyXGetYVariants(body);
  const outletIds = resolveWritableOutletIds(req, body.outletIds);

  try {
    const deal = await prisma.deal.create({
      data: {
        name: body.name,
        code: normalizeDealCode(body),
        description: body.description || null,
        image: body.image || null,
        type: TYPE_TO_PRISMA[body.type] as any,
        ...buildFlatFields(body),
        dineInPrice: body.dineInPrice ?? null,
        takeAwayPrice: body.takeAwayPrice ?? null,
        deliveryPrice: body.deliveryPrice ?? null,
        foodpandaPrice: body.foodpandaPrice ?? null,
        isActive: body.isActive ?? true,
        outletIds,
        tiers: normalizeTiers(body.tiers),
        validFrom: body.validFrom,
        validTo: body.validTo ?? null,
        startTime: body.startTime ?? null,
        endTime: body.endTime ?? null,
        activeDays: normalizeActiveDays(body.activeDays),
        ...buildNestedWrite(body),
      },
      include: dealInclude,
    });
    res.status(201).json(ApiResponse.created(mapDealOut(deal), 'Deal created'));
  } catch (err: any) {
    if (err?.code === 'P2002') throw ApiError.badRequest('A deal with this code already exists');
    throw err;
  }
});

/** Non-Super-Admin may only change a deal that targets exactly their own outlet. */
/** Trimmed, de-duplicated (case-insensitive) tier names. */
function normalizeTiers(raw: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw ?? []) {
    const name = t.trim();
    if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); out.push(name); }
  }
  return out;
}

function assertCanModifyDeal(req: Request, existing: { outletIds: string[] }) {
  if (req.user?.role === 'Super Admin') return;
  const own = req.user?.outletId;
  const ownOnly = existing.outletIds.length === 1 && existing.outletIds[0] === own;
  if (!ownOnly) {
    throw ApiError.forbidden('Only Super Admin can edit a chain-wide deal, or a deal outside your outlet');
  }
}

/** PUT /api/deals/:id — full replace (components/optionGroups deleted + recreated). */
export const updateDeal = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const existing = await prisma.deal.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Deal not found');

  assertCanModifyDeal(req, existing);

  const body = req.body as DealInput;
  await assertPriceBelowRegularValue(body);
  await assertBuyXGetYVariants(body);
  const outletIds = resolveWritableOutletIds(req, body.outletIds);

  try {
    const deal = await prisma.$transaction(async (tx) => {
      await tx.dealComponent.deleteMany({ where: { dealId: id } });
      await tx.dealOptionGroup.deleteMany({ where: { dealId: id } }); // cascades to DealOptionItem
      await tx.dealBogoItem.deleteMany({ where: { dealId: id } });

      return tx.deal.update({
        where: { id },
        data: {
          name: body.name,
          code: normalizeDealCode(body),
          description: body.description || null,
          image: body.image || null,
          type: TYPE_TO_PRISMA[body.type] as any,
          ...buildFlatFields(body),
          dineInPrice: body.dineInPrice ?? null,
          takeAwayPrice: body.takeAwayPrice ?? null,
          deliveryPrice: body.deliveryPrice ?? null,
          foodpandaPrice: body.foodpandaPrice ?? null,
          isActive: body.isActive ?? true,
          outletIds,
          tiers: normalizeTiers(body.tiers),
          validFrom: body.validFrom,
          validTo: body.validTo ?? null,
          startTime: body.startTime ?? null,
          endTime: body.endTime ?? null,
          activeDays: normalizeActiveDays(body.activeDays),
          ...buildNestedWrite(body),
        },
        include: dealInclude,
      });
    }, { timeout: 25000, maxWait: 10000 });
    res.json(ApiResponse.success(mapDealOut(deal), 'Deal updated'));
  } catch (err: any) {
    if (err?.code === 'P2002') throw ApiError.badRequest('A deal with this code already exists');
    throw err;
  }
});

/** PATCH /api/deals/:id/toggle */
export const toggleDeal = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const existing = await prisma.deal.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Deal not found');
  assertCanModifyDeal(req, existing);

  const deal = await prisma.deal.update({
    where: { id },
    data: { isActive: !existing.isActive },
    include: dealInclude,
  });
  res.json(ApiResponse.success(mapDealOut(deal), deal.isActive ? 'Deal activated' : 'Deal deactivated'));
});

/** DELETE /api/deals/:id — archives if the deal has sale history (preserves
 *  OrderItem.dealId/dealName for historical receipts/reports), otherwise hard-deletes. */
export const deleteDeal = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const existing = await prisma.deal.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Deal not found');
  assertCanModifyDeal(req, existing);

  const soldCount = await prisma.orderItem.count({ where: { dealId: id } });
  if (soldCount > 0) {
    await prisma.deal.update({ where: { id }, data: { status: 'archived', isActive: false } });
    res.json(ApiResponse.success(null, `Deal archived (it has ${soldCount} past sale${soldCount > 1 ? 's' : ''})`));
    return;
  }

  await prisma.deal.delete({ where: { id } }); // cascades to components/optionGroups/options
  res.json(ApiResponse.success(null, 'Deal deleted'));
});
