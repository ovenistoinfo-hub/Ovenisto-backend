/**
 * Menu Controller
 * Handles: Food Categories, Food Menu Items (with variants), Modifiers, Recipes
 */

import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { toStoredQty, toTypedQty, unitFactor, type Conversion } from './recipe.units.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

// ── Helpers ──

/** Normalize a menu item — convert Prisma Decimal fields to numbers */
export function normalizeMenuItem(item: any): any {
  return {
    ...item,
    price:          Number(item.price),
    dineInPrice:    item.dineInPrice    != null ? Number(item.dineInPrice)    : null,
    takeAwayPrice:  item.takeAwayPrice  != null ? Number(item.takeAwayPrice)  : null,
    deliveryPrice:  item.deliveryPrice  != null ? Number(item.deliveryPrice)  : null,
    foodpandaPrice: item.foodpandaPrice != null ? Number(item.foodpandaPrice) : null,
    costPrice:      Number(item.costPrice ?? 0),
    lowStockAlert:  Number(item.lowStockAlert ?? 5),
    mealTypeIds: item.mealTypeIds ?? [],
    variants: (item.variants ?? []).map((v: any) => ({
      ...v,
      price:          Number(v.price),
      dineInPrice:    v.dineInPrice    != null ? Number(v.dineInPrice)    : null,
      takeAwayPrice:  v.takeAwayPrice  != null ? Number(v.takeAwayPrice)  : null,
      deliveryPrice:  v.deliveryPrice  != null ? Number(v.deliveryPrice)  : null,
      foodpandaPrice: v.foodpandaPrice != null ? Number(v.foodpandaPrice) : null,
      costPrice:      Number(v.costPrice ?? 0),
    })),
    modifiers: (item.modifiers ?? []).map((m: any) => ({
      id:           m.modifier?.id     ?? m.id,
      name:         m.modifier?.name   ?? m.name,
      price:        Number(m.modifier?.price ?? m.price ?? 0),
      type:         m.modifier?.type   ?? m.type,
      status:       m.modifier?.status ?? m.status,
      variantIds:   m.variantIds ?? [],
      qty:          Number(m.qty ?? 1),
      sellingPrice: Number(m.sellingPrice ?? 0),
      variantConfig: Array.isArray(m.variantConfig) ? m.variantConfig : [],
      // ingredient info
      ingredientId:   m.modifier?.ingredientId ?? null,
      ingredientCost: m.modifier?.ingredient?.purchasePrice != null
        ? Number(m.modifier.ingredient.purchasePrice)
        : null,
      ingredientUnit: m.modifier?.ingredient?.unit?.name ?? null,
    })),
    recipes: item.recipes ? item.recipes.map((r: any) => ({
      ...r,
      qtyPerUnit: Number(r.qtyPerUnit),
      ingredient: r.ingredient ? {
        ...r.ingredient,
        purchasePrice: r.ingredient.purchasePrice != null ? Number(r.ingredient.purchasePrice) : null,
        currentStock: r.ingredient.currentStock != null ? Number(r.ingredient.currentStock) : 0,
        lowStockLevel: r.ingredient.lowStockLevel != null ? Number(r.ingredient.lowStockLevel) : 0,
      } : null,
    })) : undefined,
  };
}

/** Portions-remaining threshold at which POS flags a dish "Low Stock".
 *  Coerced to a non-negative whole number; anything missing or unparseable
 *  falls back to 5, the value that used to be hardcoded for every dish. 0 is a
 *  legitimate setting ("never warn me, only tell me when it's actually out"),
 *  so it is kept rather than treated as unset — hence `??`, not `||`. */
function normalizeLowStockAlert(value: unknown): number {
  const n = Number(value ?? 5);
  if (!Number.isFinite(n) || n < 0) return 5;
  return Math.floor(n);
}

/** Hours a dish must be booked ahead on the website: a whole number from 1 to 720, else null (any time). */
export function normalizeAdvanceHours(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(720, Math.floor(n));
}

/** Auto-generate item code from name: "Chicken Tikka" → "CT", "Pizza" → "PIZ" */
function buildCodePrefix(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return words.map(w => w[0].toUpperCase()).join('').slice(0, 4);
  }
  return words[0].slice(0, 3).toUpperCase();
}

async function generateUniqueCode(name: string): Promise<string> {
  const prefix = buildCodePrefix(name);
  let n = 1;
  while (n <= 999) {
    const candidate = `${prefix}-${String(n).padStart(3, '0')}`;
    const exists = await prisma.foodMenuItem.findUnique({ where: { code: candidate } });
    if (!exists) return candidate;
    n++;
  }
  // Fallback: prefix + timestamp
  return `${prefix}-${Date.now().toString().slice(-4)}`;
}

// ============================================================
// FOOD CATEGORIES
// ============================================================

/** GET /api/menu/categories */
export const getCategories = asyncHandler(async (req: Request, res: Response) => {
  const { status } = req.query;
  const categories = await prisma.foodCategory.findMany({
    where: status ? { status: String(status) } : undefined,
    orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    include: { _count: { select: { menuItems: true } } },
  });
  res.json(ApiResponse.success(categories));
});

/** POST /api/menu/categories */
export const createCategory = asyncHandler(async (req: Request, res: Response) => {
  const { name, displayOrder, status } = req.body;
  if (!name?.trim()) throw ApiError.badRequest('Category name is required');

  const existing = await prisma.foodCategory.findFirst({ where: { name: { equals: name.trim(), mode: 'insensitive' } } });
  if (existing) throw ApiError.conflict('A category with this name already exists');

  const category = await prisma.foodCategory.create({
    data: { name: name.trim(), displayOrder: displayOrder ?? 0, status: status ?? 'active' },
    include: { _count: { select: { menuItems: true } } },
  });
  res.status(201).json(ApiResponse.created(category, 'Category created'));
});

/** PUT /api/menu/categories/:id */
export const updateCategory = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { name, displayOrder, status } = req.body;

  const existing = await prisma.foodCategory.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Category not found');

  if (name && name.trim() !== existing.name) {
    const nameTaken = await prisma.foodCategory.findFirst({ where: { name: { equals: name.trim(), mode: 'insensitive' }, NOT: { id } } });
    if (nameTaken) throw ApiError.conflict('A category with this name already exists');
  }

  const category = await prisma.foodCategory.update({
    where: { id },
    data: { ...(name && { name: name.trim() }), ...(displayOrder !== undefined && { displayOrder }), ...(status && { status }) },
    include: { _count: { select: { menuItems: true } } },
  });
  res.json(ApiResponse.success(category, 'Category updated'));
});

/** DELETE /api/menu/categories/:id */
export const deleteCategory = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const existing = await prisma.foodCategory.findUnique({ where: { id }, include: { _count: { select: { menuItems: true } } } });
  if (!existing) throw ApiError.notFound('Category not found');
  if (existing._count.menuItems > 0) throw ApiError.badRequest(`Cannot delete: ${existing._count.menuItems} menu item(s) use this category`);

  await prisma.foodCategory.delete({ where: { id } });
  res.json(ApiResponse.success(null, 'Category deleted'));
});

// ============================================================
// FOOD MENU ITEMS
// ============================================================

const MENU_ITEM_INCLUDE = {
  category: { select: { id: true, name: true } },
  variants: { orderBy: { displayOrder: 'asc' as const } },
  modifiers: {
    include: {
      modifier: {
        include: {
          ingredient: { select: { id: true, name: true, purchasePrice: true, unit: { select: { id: true, name: true, symbol: true } } } },
        },
      },
    },
  },
  recipes: {
    include: {
      ingredient: { select: { id: true, name: true, purchasePrice: true, currentStock: true, lowStockLevel: true, unit: { select: { id: true, name: true, symbol: true } } } },
      productionItem: { select: { id: true, name: true, unit: true } },
    },
  },
} as const;

/** GET /api/menu/items */
export const getMenuItems = asyncHandler(async (req: Request, res: Response) => {
  const { search, category, available, page = '1', limit = '100' } = req.query;
  const skip = (Number(page) - 1) * Number(limit);

  const where: any = {};
  if (search) where.name = { contains: String(search), mode: 'insensitive' };
  if (category) where.categoryId = String(category);
  if (available !== undefined) where.available = available === 'true';

  const [items, total] = await Promise.all([
    prisma.foodMenuItem.findMany({
      where,
      skip,
      take: Number(limit),
      orderBy: [{ category: { displayOrder: 'asc' } }, { name: 'asc' }],
      include: MENU_ITEM_INCLUDE,
    }),
    prisma.foodMenuItem.count({ where }),
  ]);

  res.json(ApiResponse.paginated(items.map(normalizeMenuItem), Number(page), Number(limit), total));
});

/** GET /api/menu/items/:id */
export const getMenuItem = asyncHandler(async (req: Request, res: Response) => {
  const item = await prisma.foodMenuItem.findUnique({
    where: { id: req.params.id },
    include: {
      category: { select: { id: true, name: true } },
      variants: { orderBy: { displayOrder: 'asc' } },
      recipes: {
        include: {
          ingredient: { include: { unit: true } },
          productionItem: { select: { id: true, name: true, unit: true } },
          usageUnit: USAGE_UNIT,
        },
      },
      modifiers: {
        include: {
          modifier: {
            include: {
              ingredient: { select: { id: true, name: true, purchasePrice: true, unit: { select: { id: true, name: true, symbol: true } } } },
            },
          },
        },
      },
    },
  });
  if (!item) throw ApiError.notFound('Menu item not found');
  res.json(ApiResponse.success(normalizeMenuItem({ ...item, recipes: item.recipes.map(asTyped) })));
});

/**
 * Parse the modifiers input array (supports both legacy and new format).
 * Returns: { modifierId, variantIds, qty, sellingPrice, variantConfig }[]
 */
function parseModData(modifiersInput: any[] | undefined, modifierIds: string[] | undefined) {
  if (modifiersInput?.length) {
    return modifiersInput.map((m: any) => ({
      modifierId:    m.id,
      variantIds:    m.variantIds ?? [],
      qty:           m.qty ?? 1,
      sellingPrice:  m.sellingPrice ?? 0,
      variantConfig: m.variantConfig ?? [],
    }));
  }
  if (modifierIds?.length) {
    return modifierIds.map((mid: string) => ({
      modifierId:    mid,
      variantIds:    [] as string[],
      qty:           1,
      sellingPrice:  0,
      variantConfig: [],
    }));
  }
  return [];
}

/** POST /api/menu/items */
export const createMenuItem = asyncHandler(async (req: Request, res: Response) => {
  const {
    name, code, categoryId, price, dineInPrice, takeAwayPrice, deliveryPrice, foodpandaPrice, costPrice, lowStockAlert,
    available, image, tags, cookingTime, mealTypeIds, isNew, advanceHours, variants, modifierIds, modifiers: modifiersInput,
  } = req.body;

  if (!name?.trim()) throw ApiError.badRequest('Item name is required');
  if (price === undefined || price === null) throw ApiError.badRequest('Price is required');

  // Auto-generate code if not provided; validate uniqueness if provided
  let finalCode: string | null = null;
  if (code?.trim()) {
    const codeTaken = await prisma.foodMenuItem.findUnique({ where: { code: code.trim() } });
    if (codeTaken) throw ApiError.conflict('An item with this code already exists');
    finalCode = code.trim();
  } else {
    finalCode = await generateUniqueCode(name);
  }

  const modData = parseModData(modifiersInput, modifierIds);

  const item = await prisma.foodMenuItem.create({
    data: {
      name: name.trim(),
      code: finalCode,
      categoryId: categoryId || null,
      price,
      dineInPrice:    dineInPrice    ?? null,
      takeAwayPrice:  takeAwayPrice  ?? null,
      deliveryPrice:  deliveryPrice  ?? null,
      foodpandaPrice: foodpandaPrice ?? null,
      costPrice: costPrice ?? 0,
      lowStockAlert: normalizeLowStockAlert(lowStockAlert),
      available: available ?? true,
      image: image || null,
      tags: tags ?? [],
      cookingTime: cookingTime ?? 0,
      mealTypeIds: mealTypeIds ?? [],
      isNew: isNew === true,
      advanceHours: normalizeAdvanceHours(advanceHours),
      variants: variants?.length
        ? { create: variants.map((v: any, i: number) => ({
            name: v.name, price: v.price, displayOrder: i,
            dineInPrice: v.dineInPrice ?? null, takeAwayPrice: v.takeAwayPrice ?? null,
            deliveryPrice: v.deliveryPrice ?? null, foodpandaPrice: v.foodpandaPrice ?? null,
            costPrice: v.costPrice ?? 0,
          })) }
        : undefined,
      modifiers: modData.length
        ? { create: modData }
        : undefined,
    },
    include: MENU_ITEM_INCLUDE,
  });
  res.status(201).json(ApiResponse.created(normalizeMenuItem(item), 'Menu item created'));
});

/** PUT /api/menu/items/:id */
export const updateMenuItem = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const {
    name, code, categoryId, price, dineInPrice, takeAwayPrice, deliveryPrice, foodpandaPrice, costPrice, lowStockAlert,
    available, image, tags, cookingTime, mealTypeIds, isNew, advanceHours, variants, modifierIds, modifiers: modifiersInput,
  } = req.body;

  const existing = await prisma.foodMenuItem.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Menu item not found');

  if (code && code !== existing.code) {
    const codeTaken = await prisma.foodMenuItem.findUnique({ where: { code } });
    if (codeTaken) throw ApiError.conflict('An item with this code already exists');
  }

  // Resolve modifier data
  const hasModInput = modifiersInput !== undefined || modifierIds !== undefined;
  const modData = parseModData(modifiersInput, modifierIds);

  // Update item + replace variants & modifiers if provided
  const item = await prisma.$transaction(async (tx) => {
    if (variants !== undefined) {
      // Sync sizes in place (by id, else by name) instead of delete + recreate: deals, recipes and
      // order lines point at a size by id, and recreating it left them with dead ids.
      const current = await tx.foodMenuVariant.findMany({ where: { menuItemId: id } });
      const kept = new Set<string>();
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        const match =
          current.find((c) => c.id === v.id && !kept.has(c.id)) ??
          current.find((c) => c.name.trim().toLowerCase() === String(v.name).trim().toLowerCase() && !kept.has(c.id));
        const data = {
          name: v.name, price: v.price, displayOrder: i,
          dineInPrice: v.dineInPrice ?? null, takeAwayPrice: v.takeAwayPrice ?? null,
          deliveryPrice: v.deliveryPrice ?? null, foodpandaPrice: v.foodpandaPrice ?? null,
          costPrice: v.costPrice ?? 0,
        };
        if (match) {
          kept.add(match.id);
          await tx.foodMenuVariant.update({ where: { id: match.id }, data });
        } else {
          const created = await tx.foodMenuVariant.create({ data: { ...data, menuItemId: id } });
          kept.add(created.id);
        }
      }
      await tx.foodMenuVariant.deleteMany({ where: { menuItemId: id, id: { notIn: [...kept] } } });
    }
    if (hasModInput) {
      await tx.menuItemModifier.deleteMany({ where: { menuItemId: id } });
    }
    return tx.foodMenuItem.update({
      where: { id },
      data: {
        ...(name && { name: name.trim() }),
        ...(code !== undefined && { code: code?.trim() || null }),
        ...(categoryId !== undefined && { categoryId: categoryId || null }),
        ...(price !== undefined && { price }),
        ...(dineInPrice !== undefined && { dineInPrice: dineInPrice ?? null }),
        ...(takeAwayPrice !== undefined && { takeAwayPrice: takeAwayPrice ?? null }),
        ...(deliveryPrice !== undefined && { deliveryPrice: deliveryPrice ?? null }),
        ...(foodpandaPrice !== undefined && { foodpandaPrice: foodpandaPrice ?? null }),
        ...(costPrice !== undefined && { costPrice: costPrice ?? 0 }),
        ...(lowStockAlert !== undefined && { lowStockAlert: normalizeLowStockAlert(lowStockAlert) }),
        ...(available !== undefined && { available }),
        ...(image !== undefined && { image: image || null }),
        ...(tags !== undefined && { tags }),
        ...(cookingTime !== undefined && { cookingTime }),
        ...(mealTypeIds !== undefined && { mealTypeIds }),
        ...(isNew !== undefined && { isNew: isNew === true }),
        ...(advanceHours !== undefined && { advanceHours: normalizeAdvanceHours(advanceHours) }),
        ...(hasModInput && modData.length > 0 && {
          modifiers: { create: modData },
        }),
      },
      include: MENU_ITEM_INCLUDE,
    });
  }, { timeout: 25000, maxWait: 10000 });

  res.json(ApiResponse.success(normalizeMenuItem(item), 'Menu item updated'));
});

/** DELETE /api/menu/items/:id */
export const deleteMenuItem = asyncHandler(async (req: Request, res: Response) => {
  const existing = await prisma.foodMenuItem.findUnique({ where: { id: req.params.id } });
  if (!existing) throw ApiError.notFound('Menu item not found');
  await prisma.foodMenuItem.delete({ where: { id: req.params.id } });
  res.json(ApiResponse.success(null, 'Menu item deleted'));
});

// ============================================================
// MODIFIERS
// ============================================================

/** GET /api/menu/modifiers */
export const getModifiers = asyncHandler(async (_req: Request, res: Response) => {
  const modifiers = await prisma.modifier.findMany({
    orderBy: { name: 'asc' },
    include: {
      ingredient: {
        select: { id: true, name: true, purchasePrice: true, unit: { select: { id: true, name: true, symbol: true } } },
      },
    },
  });
  res.json(ApiResponse.success(modifiers.map((m: any) => ({
    ...m,
    price: Number(m.price),
    ingredientCost: m.ingredient?.purchasePrice != null ? Number(m.ingredient.purchasePrice) : null,
    ingredientUnit: m.ingredient?.unit?.name ?? null,
    ingredientUnitSymbol: m.ingredient?.unit?.symbol ?? null,
  }))));
});

/** POST /api/menu/modifiers */
export const createModifier = asyncHandler(async (req: Request, res: Response) => {
  const { name, price, type, status, ingredientId } = req.body;

  let finalName = name?.trim();

  // If ingredient-backed, auto-set name from ingredient
  if (ingredientId) {
    const ing = await prisma.ingredient.findUnique({
      where: { id: ingredientId },
      select: { name: true },
    });
    if (!ing) throw ApiError.badRequest('Ingredient not found');
    finalName = finalName || ing.name;
  }

  if (!finalName) throw ApiError.badRequest('Modifier name is required');

  // Check for duplicate ingredient-backed modifier
  if (ingredientId) {
    const dup = await prisma.modifier.findFirst({ where: { ingredientId } });
    if (dup) throw ApiError.conflict(`A modifier for ingredient "${finalName}" already exists`);
  }

  const modifier = await prisma.modifier.create({
    data: {
      name: finalName,
      price: price ?? 0,
      type: type || 'addon',
      status: status ?? 'active',
      ingredientId: ingredientId || null,
    },
    include: {
      ingredient: { select: { id: true, name: true, purchasePrice: true, unit: { select: { id: true, name: true, symbol: true } } } },
    },
  });
  res.status(201).json(ApiResponse.created({
    ...modifier,
    price: Number(modifier.price),
    ingredientCost: modifier.ingredient?.purchasePrice != null ? Number(modifier.ingredient.purchasePrice) : null,
    ingredientUnit: modifier.ingredient?.unit?.name ?? null,
    ingredientUnitSymbol: modifier.ingredient?.unit?.symbol ?? null,
  }, 'Modifier created'));
});

/** PUT /api/menu/modifiers/:id */
export const updateModifier = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { name, price, type, status, ingredientId } = req.body;

  const existing = await prisma.modifier.findUnique({ where: { id } });
  if (!existing) throw ApiError.notFound('Modifier not found');

  let finalName = name?.trim();
  let finalIngredientId = ingredientId !== undefined ? (ingredientId || null) : existing.ingredientId;

  // If switching to a different ingredient, auto-set name
  if (ingredientId && ingredientId !== existing.ingredientId) {
    const ing = await prisma.ingredient.findUnique({ where: { id: ingredientId }, select: { name: true } });
    if (!ing) throw ApiError.badRequest('Ingredient not found');
    // Check for duplicate
    const dup = await prisma.modifier.findFirst({ where: { ingredientId, NOT: { id } } });
    if (dup) throw ApiError.conflict(`A modifier for this ingredient already exists`);
    if (!finalName) finalName = ing.name;
  }

  const modifier = await prisma.modifier.update({
    where: { id },
    data: {
      ...(finalName && { name: finalName }),
      ...(price !== undefined && { price }),
      ...(type && { type }),
      ...(status && { status }),
      ingredientId: finalIngredientId,
    },
    include: {
      ingredient: { select: { id: true, name: true, purchasePrice: true, unit: { select: { id: true, name: true, symbol: true } } } },
    },
  });
  res.json(ApiResponse.success({
    ...modifier,
    price: Number(modifier.price),
    ingredientCost: modifier.ingredient?.purchasePrice != null ? Number(modifier.ingredient.purchasePrice) : null,
    ingredientUnit: modifier.ingredient?.unit?.name ?? null,
    ingredientUnitSymbol: modifier.ingredient?.unit?.symbol ?? null,
  }, 'Modifier updated'));
});

/** DELETE /api/menu/modifiers/:id */
export const deleteModifier = asyncHandler(async (req: Request, res: Response) => {
  const existing = await prisma.modifier.findUnique({ where: { id: req.params.id } });
  if (!existing) throw ApiError.notFound('Modifier not found');
  await prisma.modifier.delete({ where: { id: req.params.id } });
  res.json(ApiResponse.success(null, 'Modifier deleted'));
});

// ============================================================
// RECIPES (per menu item)
// ============================================================

const USAGE_UNIT = { select: { id: true, name: true, conversionsFrom: { select: { toUnitId: true, factor: true } } } } as const;

/** A recipe row in the unit it was typed in. Every other reader (stock, POS, reports) wants the stored quantity. */
function asTyped<T extends { qtyPerUnit: unknown; usageUnitId: string | null; usageUnit: { id: string; name: string; conversionsFrom: Conversion[] } | null; ingredient: { unitId: string | null } | null }>(r: T) {
  const factor = unitFactor(r.usageUnitId, r.ingredient?.unitId, r.usageUnit?.conversionsFrom) ?? 1;
  return { ...r, qtyPerUnit: toTypedQty(Number(r.qtyPerUnit), factor), usageUnit: r.usageUnit && { id: r.usageUnit.id, name: r.usageUnit.name } };
}

/** Typed recipe quantities in each ingredient's own unit, in the same order. */
async function storedQuantities(rows: { ingredientId?: string | null; usageUnitId?: string | null; qtyPerUnit: unknown }[]): Promise<number[]> {
  const ids = (key: 'ingredientId' | 'usageUnitId') => [...new Set(rows.map((r) => r[key]).filter((x): x is string => !!x))];
  const [ingredients, conversions] = await Promise.all([
    prisma.ingredient.findMany({ where: { id: { in: ids('ingredientId') } }, select: { id: true, name: true, unitId: true } }),
    prisma.unitConversion.findMany({ where: { fromUnitId: { in: ids('usageUnitId') } }, select: { fromUnitId: true, toUnitId: true, factor: true } }),
  ]);
  return rows.map((r) => {
    const typed = Number(r.qtyPerUnit);
    if (!(typed > 0)) throw ApiError.badRequest('Each recipe quantity must be more than 0');
    if (!r.ingredientId) return typed;
    const ingredient = ingredients.find((i) => i.id === r.ingredientId);
    const factor = unitFactor(r.usageUnitId, ingredient?.unitId, conversions.filter((c) => c.fromUnitId === r.usageUnitId));
    if (factor === null) throw ApiError.badRequest(`The unit chosen for ${ingredient?.name ?? 'an ingredient'} can't be converted to the unit it is stocked in`);
    const stored = toStoredQty(typed, factor);
    if (stored <= 0) throw ApiError.badRequest(`The quantity of ${ingredient?.name ?? 'an ingredient'} is too small`);
    return stored;
  });
}

/** GET /api/menu/items/:id/recipe */
export const getRecipe = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const item = await prisma.foodMenuItem.findUnique({ where: { id }, select: { id: true, name: true } });
  if (!item) throw ApiError.notFound('Menu item not found');

  const recipes = await prisma.foodRecipe.findMany({
    where: { menuItemId: id },
    include: {
      ingredient: { include: { unit: { select: { id: true, name: true } }, category: { select: { id: true, name: true } } } },
      productionItem: { select: { id: true, name: true, unit: true } },
      usageUnit: USAGE_UNIT,
    },
  });
  res.json(ApiResponse.success(recipes.map(asTyped)));
});

/** PUT /api/menu/items/:id/recipe (replace all) */
export const updateRecipe = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { ingredients } = req.body; // [{ ingredientId, qtyPerUnit, variantId?, usageUnitId? }]

  const item = await prisma.foodMenuItem.findUnique({ where: { id }, select: { id: true } });
  if (!item) throw ApiError.notFound('Menu item not found');

  if (ingredients?.length) {
    for (const r of ingredients) {
      const hasIng = !!r.ingredientId, hasProd = !!r.productionItemId;
      if (hasIng === hasProd) throw ApiError.badRequest('Each recipe row must reference exactly one of ingredientId or productionItemId');
    }
  }

  const quantities = await storedQuantities(ingredients ?? []);

  await prisma.$transaction(async (tx) => {
    await tx.foodRecipe.deleteMany({ where: { menuItemId: id } });
    if (ingredients?.length) {
      await tx.foodRecipe.createMany({
        data: ingredients.map((r: any, i: number) => ({
          menuItemId: id,
          ingredientId: r.ingredientId ?? null,
          productionItemId: r.productionItemId ?? null,
          qtyPerUnit: quantities[i],
          variantId: r.variantId || null,
          usageUnitId: r.usageUnitId || null,
        })),
      });
    }
  }, { timeout: 25000, maxWait: 10000 });

  const recipes = await prisma.foodRecipe.findMany({
    where: { menuItemId: id },
    include: {
      ingredient: { include: { unit: { select: { id: true, name: true } } } },
      productionItem: { select: { id: true, name: true, unit: true } },
      usageUnit: USAGE_UNIT,
    },
  });
  res.json(ApiResponse.success(recipes.map(asTyped), 'Recipe updated'));
});
