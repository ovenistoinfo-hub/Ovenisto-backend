/**
 * Stock Controller
 * Phase 4: Stock Adjustments, Stock Takes, Production, Transfers, Waste Records
 */

import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { effectiveExpiry, minutesRemaining, batchStatus } from './dough.helpers.js';
import { resolveCreateOutlet, resolveOutletScope } from '../../middleware/outletScope.js';
import { autoProcessExpiredBatches } from './autoExpiry.js';
import { canCountWarehouse, countLine, nextCountReference, type StockCountInput } from './stock.count.js';

// ============================================================
// STOCK ADJUSTMENTS
// ============================================================

const applyStockScopeFilter = (req: Request, where: any) => {
  const userRole = req.user?.role || '';
  const scope = resolveOutletScope(req);

  if (userRole === 'Super Admin') {
    where.warehouse = { type: 'MAIN' };
  } else if (userRole === 'Kitchen Manager') {
    where.warehouse = { type: 'KITCHEN', outletId: scope || 'none' };
  } else if (userRole === 'Store Manager') {
    where.warehouse = { type: 'BRANCH', outletId: scope || 'none' };
  } else {
    where.outletId = scope || 'none';
  }
};

/** GET /api/stock/adjustments */
export const getAdjustments = asyncHandler(async (req: Request, res: Response) => {
  await autoProcessExpiredBatches();
  const { search, warehouseId, page = '1', limit = '50', from, to } = req.query;
  const skip = (Number(page) - 1) * Number(limit);

  const where: any = {};
  if (search) where.ingredient = { name: { contains: String(search), mode: 'insensitive' } };
  if (warehouseId) where.warehouseId = String(warehouseId);
  // Date range (YYYY-MM-DD, inclusive both ends) — keeps the correction rows date-consistent
  // with getWasteRecords below when StockAdjustments.tsx's shared filter bar picks a range.
  if (from || to) {
    const startStr = (from ?? to) as string;
    const endStr = (to ?? from) as string;
    const gte = new Date(`${startStr}T00:00:00.000Z`);
    const lt = new Date(`${endStr}T00:00:00.000Z`);
    lt.setUTCDate(lt.getUTCDate() + 1);
    where.date = { gte, lt };
  }
  applyStockScopeFilter(req, where);

  const [adjustments, total] = await Promise.all([
    prisma.stockAdjustment.findMany({
      where,
      skip,
      take: Number(limit),
      orderBy: { date: 'desc' },
      include: {
        ingredient: { select: { id: true, name: true, unit: { select: { name: true, symbol: true } }, category: { select: { name: true } } } },
        adjustedBy: { select: { id: true, name: true, phone: true, role: true, outlet: { select: { name: true } } } },
        warehouse: { select: { id: true, name: true, type: true } },
      },
    }),
    prisma.stockAdjustment.count({ where }),
  ]);

  res.json(ApiResponse.paginated(adjustments, Number(page), Number(limit), total));
});

/** Refuse to take more out of stock than is there (would leave negative stock). */
async function assertEnoughStock(ingredientId: string, warehouseId: string | null | undefined, qty: number) {
  const available = warehouseId
    ? Number((await prisma.warehouseStock.findUnique({
        where: { warehouseId_ingredientId: { warehouseId, ingredientId } },
        select: { currentStock: true },
      }))?.currentStock ?? 0)
    : Number((await prisma.ingredient.findUnique({ where: { id: ingredientId }, select: { currentStock: true } }))?.currentStock ?? 0);
  if (qty > available) {
    throw ApiError.badRequest(`Not enough stock: only ${available} available, cannot remove ${qty}`);
  }
}

/** POST /api/stock/adjustments */
export const createAdjustment = asyncHandler(async (req: Request, res: Response) => {
  const { ingredientId, type, quantity, reason, warehouseId } = req.body;

  if (!ingredientId) throw ApiError.badRequest('Ingredient is required');
  if (!quantity || Number(quantity) <= 0) throw ApiError.badRequest('Quantity must be greater than 0');
  if (!type) throw ApiError.badRequest('Type is required');

  const validTypes = ['add', 'deduct', 'damage', 'correction'];
  if (!validTypes.includes(type)) throw ApiError.badRequest(`Type must be one of: ${validTypes.join(', ')}`);

  const ingredient = await prisma.ingredient.findUnique({ where: { id: ingredientId } });
  if (!ingredient) throw ApiError.notFound('Ingredient not found');

  let outletId: string | null = null;
  if (warehouseId) {
    const adjWarehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { outletId: true } });
    if (!adjWarehouse) throw ApiError.notFound('Warehouse not found');
    outletId = adjWarehouse.outletId;
  } else {
    outletId = resolveCreateOutlet(req);
  }

  const adjustedById = req.user?.id;
  const stockChange = ['add', 'correction'].includes(type) ? Number(quantity) : -Number(quantity);
  if (stockChange < 0) await assertEnoughStock(ingredientId, warehouseId, Number(quantity));

  const adjustment = await prisma.$transaction(async (tx) => {
    const adj = await tx.stockAdjustment.create({
      data: {
        ingredientId,
        type,
        quantity: Number(quantity),
        reason: reason || null,
        adjustedById: adjustedById || null,
        warehouseId: warehouseId || null,
        outletId,
        date: new Date(),
      },
      include: {
        ingredient: { select: { id: true, name: true, unit: { select: { name: true, symbol: true } }, category: { select: { name: true } } } },
        adjustedBy: { select: { id: true, name: true, phone: true, role: true, outlet: { select: { name: true } } } },
        warehouse: { select: { id: true, name: true, type: true } },
      },
    });

    // Update global ingredient stock
    await tx.ingredient.update({
      where: { id: ingredientId },
      data: { currentStock: { increment: stockChange } },
    });

    // Update warehouse-specific stock if warehouseId provided
    if (warehouseId) {
      await tx.warehouseStock.upsert({
        where: { warehouseId_ingredientId: { warehouseId, ingredientId } },
        update: { currentStock: { increment: stockChange } },
        create: {
          warehouseId,
          ingredientId,
          currentStock: Math.max(0, stockChange),
          lowStockLevel: Number(ingredient.lowStockLevel),
        },
      });

      if (stockChange < 0) {
        const qtyToDeductAbs = Math.abs(stockChange);
        const batches = await tx.stockBatch.findMany({
          where: { warehouseId, ingredientId, remainingQty: { gt: 0 } },
          orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        });
        let qtyToDeduct = qtyToDeductAbs;
        for (const batch of batches) {
          if (qtyToDeduct <= 0) break;
          const batchRemaining = Number(batch.remainingQty);
          const deductFromBatch = Math.min(batchRemaining, qtyToDeduct);
          await tx.stockBatch.update({
            where: { id: batch.id },
            data: { remainingQty: { decrement: deductFromBatch } },
          });
          qtyToDeduct -= deductFromBatch;
        }
      }
    }

    return adj;
  }, { timeout: 60000 });

  res.status(201).json(ApiResponse.created(adjustment, 'Stock adjustment recorded'));
});

// ============================================================
// STOCK TAKES
// ============================================================

const takeInclude = {
  warehouse: { select: { id: true, name: true, type: true } },
  items: { include: { ingredient: { select: { id: true, name: true, unit: { select: { name: true, symbol: true } } } } } },
} as const;

const mapTake = (t: any) => ({
  id: t.id,
  reference: t.reference,
  countedBy: t.countedBy,
  notes: t.notes,
  warehouse: t.warehouse,
  completedAt: t.completedAt,
  totalVarianceValue: Number(t.totalVarianceValue),
  items: t.items.map((i: any) => ({
    id: i.id,
    ingredient: i.ingredient,
    systemQty: Number(i.systemQty ?? 0),
    countedQty: Number(i.countedQty ?? 0),
    variance: Number(i.variance ?? 0),
    varianceValue: Number(i.varianceValue ?? 0),
  })),
});

/** GET /api/stock/takes: the last 50 finished counts of the warehouses the caller works with. */
export const getStockTakes = asyncHandler(async (req: Request, res: Response) => {
  const where: any = { status: 'completed' };
  applyStockScopeFilter(req, where);
  const takes = await prisma.stockTake.findMany({ where, orderBy: { completedAt: 'desc' }, take: 50, include: takeInclude });
  res.json(ApiResponse.success(takes.map(mapTake)));
});

/**
 * POST /api/stock/takes: one finished physical count of one warehouse. Only the ingredients sent are changed;
 * the difference is worked out against the stock at this moment, so nothing sold meanwhile is lost.
 */
export const createStockTake = asyncHandler(async (req: Request, res: Response) => {
  const { warehouseId, items, notes } = req.body as StockCountInput;
  const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true, type: true, outletId: true } });
  if (!warehouse || !canCountWarehouse(req.user?.role, warehouse, resolveOutletScope(req))) throw ApiError.notFound('Warehouse not found');

  const take = await prisma.$transaction(async (tx) => {
    // One count of a warehouse at a time, and the stock rows can't move until it is written.
    await tx.$queryRaw`SELECT 1 FROM "warehouses" WHERE id = ${warehouseId} FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM "warehouse_stock" WHERE "warehouseId" = ${warehouseId} FOR UPDATE`;
    const ids = items.map((i) => i.ingredientId);
    const [ingredients, rows, last] = await Promise.all([
      tx.ingredient.findMany({ where: { id: { in: ids } }, select: { id: true, purchasePrice: true, lowStockLevel: true } }),
      tx.warehouseStock.findMany({ where: { warehouseId, ingredientId: { in: ids } }, select: { ingredientId: true, currentStock: true } }),
      tx.stockTake.findFirst({ orderBy: { createdAt: 'desc' }, select: { reference: true } }),
    ]);
    const ingredientById = new Map(ingredients.map((i) => [i.id, i]));
    const stockById = new Map(rows.map((r) => [r.ingredientId, Number(r.currentStock)]));

    const lines = items.map((i) => {
      const ingredient = ingredientById.get(i.ingredientId);
      if (!ingredient) throw ApiError.badRequest('One of the counted ingredients no longer exists');
      return { ingredientId: i.ingredientId, ...countLine(stockById.get(i.ingredientId) ?? 0, i.countedQty, Number(ingredient.purchasePrice ?? 0)) };
    });

    for (const line of lines) {
      if (line.variance === 0) continue;
      await tx.warehouseStock.upsert({
        where: { warehouseId_ingredientId: { warehouseId, ingredientId: line.ingredientId } },
        update: { currentStock: line.countedQty },
        create: { warehouseId, ingredientId: line.ingredientId, currentStock: line.countedQty, lowStockLevel: Number(ingredientById.get(line.ingredientId)!.lowStockLevel) },
      });
      await tx.ingredient.update({ where: { id: line.ingredientId }, data: { currentStock: { increment: line.variance } } });
      // Missing stock leaves the batches that expire first, the same order as a sale.
      let missing = -line.variance;
      if (missing <= 0) continue;
      const batches = await tx.stockBatch.findMany({
        where: { warehouseId, ingredientId: line.ingredientId, remainingQty: { gt: 0 } },
        orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      });
      for (const batch of batches) {
        if (missing <= 0) break;
        const used = Math.min(Number(batch.remainingQty), missing);
        await tx.stockBatch.update({ where: { id: batch.id }, data: { remainingQty: { decrement: used } } });
        missing -= used;
      }
    }

    return tx.stockTake.create({
      data: {
        reference: nextCountReference(last?.reference),
        date: new Date(),
        status: 'completed',
        completedAt: new Date(),
        countedBy: req.user?.name || null,
        notes: notes || null,
        warehouseId,
        outletId: warehouse.outletId,
        totalVarianceValue: lines.reduce((sum, l) => sum + l.varianceValue, 0),
        items: { create: lines },
      },
      include: takeInclude,
    });
  }, { timeout: 60000 });

  res.status(201).json(ApiResponse.created(mapTake(take), 'Stock count saved'));
});

// ============================================================
// PRODUCTION
// ============================================================

/** GET /api/stock/productions */
export const getProductions = asyncHandler(async (req: Request, res: Response) => {
  const { search, page = '1', limit = '50' } = req.query;
  const skip = (Number(page) - 1) * Number(limit);

  const where: any = {};
  if (search) where.itemName = { contains: String(search), mode: 'insensitive' };
  const scope = resolveOutletScope(req);
  if (scope) where.outletId = scope;

  const [productions, total] = await Promise.all([
    prisma.production.findMany({ where, skip, take: Number(limit), orderBy: { date: 'desc' } }),
    prisma.production.count({ where }),
  ]);

  res.json(ApiResponse.paginated(productions, Number(page), Number(limit), total));
});

/** POST /api/stock/productions */
export const createProduction = asyncHandler(async (req: Request, res: Response) => {
  const body = req.body;
  const {
    itemName, quantity, unit, notes, menuItemId, deductIngredients,
    producedIngredientId, consumedIngredients, warehouseId, shelfLifeMinutes,
  } = body;

  // Path B-new: produce a production item → goes to Production Stock
  if (body.productionItemId) {
    const { productionItemId, quantity: piQty, unit: piUnit, consumedIngredients: piConsumed = [], shelfLifeMinutes: piSlm, notes: piNotes } = body;

    if (!piQty || Number(piQty) <= 0) throw ApiError.badRequest('Quantity must be greater than 0');
    if (!Array.isArray(piConsumed) || piConsumed.length === 0) throw ApiError.badRequest('At least one consumed ingredient is required');
    const invalidIngredient = piConsumed.find((c: any) => !c.ingredientId || Number(c.qty) <= 0);
    if (invalidIngredient) throw ApiError.badRequest('Each ingredient must have an ID and quantity greater than 0');

    const productionItem = await prisma.productionItem.findUnique({ where: { id: productionItemId } });
    if (!productionItem || !productionItem.isActive) throw ApiError.badRequest('Production item not found');

    const outletId = resolveCreateOutlet(req);
    const kitchenWH = await prisma.warehouse.findFirst({
      where: { outletId, type: 'KITCHEN' as never, isActive: true },
      select: { id: true },
    });
    if (!kitchenWH) throw ApiError.badRequest('No kitchen warehouse found for this outlet');
    const piWarehouseId = kitchenWH.id;

    let totalCost = 0;
    if (piConsumed.length > 0) {
      const ids = piConsumed.map((c: any) => c.ingredientId);
      const prices = await prisma.ingredient.findMany({
        where: { id: { in: ids } },
        select: { id: true, purchasePrice: true },
      });
      const priceMap = new Map(prices.map((p: { id: string; purchasePrice: any }) => [p.id, Number(p.purchasePrice ?? 0)]));
      for (const c of piConsumed) {
        totalCost += Number(c.qty) * (priceMap.get(c.ingredientId) ?? 0);
      }
    }
    const piUnitCost = Number(piQty) > 0 ? totalCost / Number(piQty) : 0;

    // Validate raw ingredients stock availability before producing
    for (const c of piConsumed) {
      const ing = await prisma.ingredient.findUnique({ where: { id: c.ingredientId }, select: { name: true, currentStock: true } });
      const ws = await prisma.warehouseStock.findUnique({
        where: { warehouseId_ingredientId: { warehouseId: piWarehouseId, ingredientId: c.ingredientId } },
        select: { currentStock: true },
      });
      const avail = Math.max(0, Number(ws ? ws.currentStock : (ing?.currentStock ?? 0)));
      if (avail < Number(c.qty)) {
        throw ApiError.badRequest(`Insufficient stock for raw ingredient "${ing?.name || 'Item'}" (Required: ${Number(c.qty)}, Available: ${avail}). Production failed.`);
      }
    }

    await prisma.$transaction(async (tx) => {
      for (const c of piConsumed) {
        const ing = await tx.ingredient.findUnique({ where: { id: c.ingredientId }, select: { currentStock: true } });
        if (ing) {
          await tx.ingredient.update({
            where: { id: c.ingredientId },
            data: { currentStock: Math.max(0, Number(ing.currentStock) - Number(c.qty)) },
          });
        }
        const ws = await tx.warehouseStock.findUnique({
          where: { warehouseId_ingredientId: { warehouseId: piWarehouseId, ingredientId: c.ingredientId } },
          select: { currentStock: true },
        });
        const newWs = Math.max(0, (ws ? Number(ws.currentStock) : 0) - Number(c.qty));
        await tx.warehouseStock.upsert({
          where: { warehouseId_ingredientId: { warehouseId: piWarehouseId, ingredientId: c.ingredientId } },
          update: { currentStock: newWs },
          create: { warehouseId: piWarehouseId, ingredientId: c.ingredientId, currentStock: 0, lowStockLevel: 0 },
        });
      }
      await tx.productionBatch.create({
        data: {
          productionItemId,
          warehouseId: piWarehouseId,
          batchQty: Number(piQty),
          remainingQty: Number(piQty),
          shelfLifeMinutes: piSlm ?? null,
          unitCost: piUnitCost > 0 ? piUnitCost : null,
        },
      });
      await tx.productionWarehouseStock.upsert({
        where: { productionItemId_warehouseId: { productionItemId, warehouseId: piWarehouseId } },
        update: { currentStock: { increment: Number(piQty) } },
        create: { productionItemId, warehouseId: piWarehouseId, currentStock: Number(piQty) },
      });
      await tx.production.create({
        data: {
          itemName: productionItem.name,
          quantity: Number(piQty),
          unit: piUnit || productionItem.unit,
          outletId,
          notes: piNotes || null,
          producedBy: req.user?.name ?? null,
          shelfLifeMinutes: piSlm ?? null,
        },
      });
    }, { timeout: 60000 });

    return res.status(201).json(ApiResponse.created({ message: 'Production batch created' }));
  }

  if (!itemName?.trim()) throw ApiError.badRequest('Item name is required');
  if (!quantity || Number(quantity) <= 0) throw ApiError.badRequest('Quantity must be greater than 0');

  // Optional per-batch expiry override (minutes from now). Null/blank/invalid -> fall
  // back to the produced ingredient's shelfLifeHours at read time.
  const slmRaw = Number(shelfLifeMinutes);
  const batchShelfLifeMinutes =
    Number.isFinite(slmRaw) && slmRaw >= 0 ? Math.round(slmRaw) : null;

  const prodOutletId = resolveCreateOutlet(req);

  const production = await prisma.$transaction(async (tx) => {
    const prod = await tx.production.create({
      data: {
        itemName: itemName.trim(),
        quantity: Number(quantity),
        unit: unit || null,
        producedBy: req.user?.name || null,
        date: new Date(),
        notes: notes || null,
        outletId: prodOutletId,
        shelfLifeMinutes: batchShelfLifeMinutes,
      },
    });

    // Path A (existing): deduct a menu item's recipe ingredients — from BOTH global stock
    // and the kitchen warehouse stock (so the Kitchen Stock page reflects the consumption).
    if (menuItemId && deductIngredients) {
      const recipes = await tx.foodRecipe.findMany({
        where: { menuItemId },
        include: { ingredient: true },
      });
      // Soft-resolve the kitchen warehouse for this outlet. Unlike dough (Path B), a recipe
      // production must NOT hard-fail if there's no kitchen warehouse — just skip the
      // warehouse-level update and keep the global deduction.
      let kitchenWhId: string | null = warehouseId || null;
      if (!kitchenWhId) {
        const kw = await tx.warehouse.findFirst({
          where: { type: 'KITCHEN' as never, isActive: true, outletId: prodOutletId },
          select: { id: true },
        });
        kitchenWhId = kw?.id ?? null;
      }
      for (const recipe of recipes) {
        if (!recipe.ingredientId || !recipe.ingredient) continue; // skip production-item recipes
        const required = Number(recipe.qtyPerUnit) * Number(quantity);
        await tx.ingredient.update({
          where: { id: recipe.ingredientId },
          data: { currentStock: { decrement: required } },
        });
        if (kitchenWhId) {
          await tx.warehouseStock.upsert({
            where: { warehouseId_ingredientId: { warehouseId: kitchenWhId, ingredientId: recipe.ingredientId } },
            update: { currentStock: { decrement: required } },
            create: {
              warehouseId: kitchenWhId,
              ingredientId: recipe.ingredientId,
              currentStock: -required, // negative = consumed before any stock was received (audit flag)
              lowStockLevel: Number(recipe.ingredient.lowStockLevel ?? 0),
            },
          });
        }
      }
    }

    // Path B (new): produce a short-life ingredient (dough). Consume picked ingredients,
    // add the produced stock, and create a time-stamped StockBatch (the 8-hr clock starts now).
    if (producedIngredientId) {
      let whId: string | null = warehouseId || null;
      if (!whId) {
        const kw = await tx.warehouse.findFirst({
          where: { type: 'KITCHEN' as never, isActive: true, outletId: prodOutletId },
          select: { id: true },
        });
        whId = kw?.id ?? null;
      }
      if (!whId) throw ApiError.badRequest('No kitchen warehouse found to store the produced batch');

      // Pre-fetch lowStockLevel for the produced + consumed ingredients (needed when a
      // WarehouseStock row has to be created on first touch). One query, no N+1.
      const consumedList: { ingredientId: string; qty: number }[] = Array.isArray(consumedIngredients)
        ? consumedIngredients
            .filter((c: any) => c?.ingredientId && c?.qty)
            .map((c: any) => ({ ingredientId: String(c.ingredientId), qty: Number(c.qty) }))
        : [];
      const lowStockRows = await tx.ingredient.findMany({
        where: { id: { in: [producedIngredientId, ...consumedList.map((c) => c.ingredientId)] } },
        select: { id: true, lowStockLevel: true, purchasePrice: true },
      });
      const lowStockById = new Map(lowStockRows.map((r) => [r.id, Number(r.lowStockLevel ?? 0)]));
      const priceById = new Map(lowStockRows.map((r) => [r.id, Number(r.purchasePrice ?? 0)]));
      // Real make-cost of this batch = sum(consumed qty * that ingredient's purchase price),
      // expressed per produced unit. Stored on the batch so waste is valued by what the dough
      // actually cost to make (not the produced ingredient's arbitrary purchasePrice).
      const consumedCost = consumedList.reduce((sum, c) => sum + c.qty * (priceById.get(c.ingredientId) ?? 0), 0);
      const producedUnitCost = Number(quantity) > 0 ? consumedCost / Number(quantity) : 0;

      // Consume the picked ingredients: drop BOTH the global stock AND the kitchen
      // warehouse stock (so the Kitchen Stock page reflects what the dough ate).
      for (const c of consumedList) {
        await tx.ingredient.update({
          where: { id: c.ingredientId },
          data: { currentStock: { decrement: c.qty } },
        });
        await tx.warehouseStock.upsert({
          where: { warehouseId_ingredientId: { warehouseId: whId, ingredientId: c.ingredientId } },
          update: { currentStock: { decrement: c.qty } },
          create: {
            warehouseId: whId,
            ingredientId: c.ingredientId,
            currentStock: -c.qty, // negative = consumed before any stock was received (audit flag)
            lowStockLevel: lowStockById.get(c.ingredientId) ?? 0,
          },
        });
      }

      // Add the produced dough to BOTH the global stock AND the kitchen warehouse stock.
      await tx.ingredient.update({
        where: { id: producedIngredientId },
        data: { currentStock: { increment: Number(quantity) } },
      });
      await tx.warehouseStock.upsert({
        where: { warehouseId_ingredientId: { warehouseId: whId, ingredientId: producedIngredientId } },
        update: { currentStock: { increment: Number(quantity) } },
        create: {
          warehouseId: whId,
          ingredientId: producedIngredientId,
          currentStock: Number(quantity),
          lowStockLevel: lowStockById.get(producedIngredientId) ?? 0,
        },
      });

      await tx.stockBatch.create({
        data: {
          warehouseId: whId,
          ingredientId: producedIngredientId,
          batchQty: Number(quantity),
          remainingQty: Number(quantity),
          expiryDate: null, // exact expiry is derived from shelfLifeMinutes/shelfLifeHours, not this date column
          shelfLifeMinutes: batchShelfLifeMinutes, // per-batch override; null -> use ingredient.shelfLifeHours
          unitCost: producedUnitCost, // cost/unit from consumed ingredients; values waste accurately
        },
      });

      await tx.stockAdjustment.create({
        data: {
          ingredientId: producedIngredientId,
          type: 'produce',
          quantity: Number(quantity),
          reason: `Produced ${itemName.trim()}`,
          adjustedById: req.user?.id ?? null,
          warehouseId: whId,
          outletId: prodOutletId,
          date: new Date(),
        },
      });
    }

    return prod;
  }, { timeout: 60000 });

  return res.status(201).json(ApiResponse.created(production, 'Production recorded'));
});

// ============================================================
// TRANSFERS
// ============================================================

/** GET /api/stock/transfers */
export const getTransfers = asyncHandler(async (req: Request, res: Response) => {
  const { status, page = '1', limit = '50' } = req.query;
  const skip = (Number(page) - 1) * Number(limit);

  const where: any = {};
  if (status) where.status = String(status);
  const scope = resolveOutletScope(req);
  if (scope) where.OR = [{ fromOutletId: scope }, { toOutletId: scope }];

  const [transfers, total] = await Promise.all([
    prisma.transfer.findMany({
      where,
      skip,
      take: Number(limit),
      orderBy: { date: 'desc' },
      include: {
        fromOutlet: { select: { id: true, name: true } },
        toOutlet: { select: { id: true, name: true } },
      },
    }),
    prisma.transfer.count({ where }),
  ]);

  res.json(ApiResponse.paginated(transfers, Number(page), Number(limit), total));
});

/** POST /api/stock/transfers */
export const createTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { fromOutletId, toOutletId, itemName, quantity, unit, notes } = req.body;

  if (!itemName?.trim()) throw ApiError.badRequest('Item name is required');

  // Forge guard: a scoped (non-super-admin) user may only originate a transfer
  // FROM their own outlet — ignore any client-sent fromOutletId. Super Admin
  // (scope null) keeps full control over the source.
  const scope = resolveOutletScope(req);
  const safeFromOutletId = scope ?? (fromOutletId || null);

  const transfer = await prisma.transfer.create({
    data: {
      fromOutletId: safeFromOutletId,
      toOutletId: toOutletId || null,
      itemName: itemName.trim(),
      quantity: quantity ? Number(quantity) : null,
      unit: unit || null,
      transferredBy: req.user?.name || null,
      date: new Date(),
      notes: notes || null,
      status: 'pending',
    },
    include: {
      fromOutlet: { select: { id: true, name: true } },
      toOutlet: { select: { id: true, name: true } },
    },
  });

  res.status(201).json(ApiResponse.created(transfer, 'Transfer created'));
});

/** PUT /api/stock/transfers/:id */
export const updateTransferStatus = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  const transfer = await prisma.transfer.findUnique({ where: { id } });
  if (!transfer) throw ApiError.notFound('Transfer not found');
  const scope = resolveOutletScope(req);
  if (scope && transfer.fromOutletId !== scope && transfer.toOutletId !== scope) {
    throw ApiError.notFound('Transfer not found');
  }

  const updated = await prisma.transfer.update({
    where: { id },
    data: { status },
    include: {
      fromOutlet: { select: { id: true, name: true } },
      toOutlet: { select: { id: true, name: true } },
    },
  });

  res.json(ApiResponse.success(updated, 'Transfer updated'));
});

// ============================================================
// WASTE RECORDS
// ============================================================

/** GET /api/stock/waste */
export const getWasteRecords = asyncHandler(async (req: Request, res: Response) => {
  await autoProcessExpiredBatches();
  const { search, warehouseId, page = '1', limit = '50', from, to, reason } = req.query;
  const skip = (Number(page) - 1) * Number(limit);

  const where: any = {};
  if (search) where.itemName = { contains: String(search), mode: 'insensitive' };
  if (warehouseId) where.warehouseId = String(warehouseId);
  if (reason) where.reason = String(reason);
  // Date range (YYYY-MM-DD, inclusive both ends) — powers the Dashboard "Net Profit" section's
  // Food Loss drill-down (?from=&to=[&reason=]) and StockAdjustments.tsx's own filter bar.
  if (from || to) {
    const startStr = (from ?? to) as string;
    const endStr = (to ?? from) as string;
    const gte = new Date(`${startStr}T00:00:00.000Z`);
    const lt = new Date(`${endStr}T00:00:00.000Z`);
    lt.setUTCDate(lt.getUTCDate() + 1);
    where.date = { gte, lt };
  }
  applyStockScopeFilter(req, where);

  const [records, total] = await Promise.all([
    prisma.wasteRecord.findMany({ where, skip, take: Number(limit), orderBy: { date: 'desc' } }),
    prisma.wasteRecord.count({ where }),
  ]);

  res.json(ApiResponse.paginated(records, Number(page), Number(limit), total));
});

/** POST /api/stock/waste */
export const createWasteRecord = asyncHandler(async (req: Request, res: Response) => {
  const { itemName, quantity, unit, reason, cost, ingredientId, warehouseId } = req.body;

  if (!itemName?.trim()) throw ApiError.badRequest('Item name is required');
  // A negative waste quantity would add stock back through the decrement below.
  if (quantity != null && quantity !== '' && !(Number(quantity) >= 0)) throw ApiError.badRequest('Quantity cannot be negative');
  if (cost != null && cost !== '' && !(Number(cost) >= 0)) throw ApiError.badRequest('Cost cannot be negative');
  let outletId: string | null = null;
  if (warehouseId) {
    const pWarehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { outletId: true } });
    if (!pWarehouse) throw ApiError.notFound('Warehouse not found');
    outletId = pWarehouse.outletId;
  } else {
    outletId = resolveCreateOutlet(req);
  }
  if (ingredientId && quantity) await assertEnoughStock(ingredientId, warehouseId, Number(quantity));

  const record = await prisma.$transaction(async (tx) => {
    const waste = await tx.wasteRecord.create({
      data: {
        itemName: itemName.trim(),
        quantity: quantity ? Number(quantity) : null,
        unit: unit || null,
        reason: reason || null,
        cost: cost ? Number(cost) : null,
        recordedBy: req.user?.name || null,
        outletId,
        warehouseId: warehouseId || null,
        date: new Date(),
      },
    });

    // Deduct from ingredient stock if ingredientId provided
    if (ingredientId && quantity) {
      if (warehouseId) {
        // Decrement stock in the specific warehouse
        await tx.warehouseStock.upsert({
          where: { warehouseId_ingredientId: { warehouseId, ingredientId } },
          update: { currentStock: { decrement: Number(quantity) } },
          create: { warehouseId, ingredientId, currentStock: -Number(quantity) }
        });

        // FIFO: Deduct remainingQty from StockBatch in this warehouse so batch levels stay in sync
        const batches = await tx.stockBatch.findMany({
          where: { warehouseId, ingredientId, remainingQty: { gt: 0 } },
          orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        });
        let qtyToDeduct = Number(quantity);
        for (const batch of batches) {
          if (qtyToDeduct <= 0) break;
          const batchRemaining = Number(batch.remainingQty);
          const deductFromBatch = Math.min(batchRemaining, qtyToDeduct);
          await tx.stockBatch.update({
            where: { id: batch.id },
            data: { remainingQty: { decrement: deductFromBatch } },
          });
          qtyToDeduct -= deductFromBatch;
        }
      }

      // Also decrement global ingredient stock
      await tx.ingredient.update({
        where: { id: ingredientId },
        data: { currentStock: { increment: -Number(quantity) } },
      });
    }

    return waste;
  }, { timeout: 60000 });

  res.status(201).json(ApiResponse.created(record, 'Waste record saved'));
});

// ============================================================
// PRODUCTION STOCK (production items)
// ============================================================

/** GET /api/stock/production-stock */
export const getProductionStock = asyncHandler(async (req: Request, res: Response) => {
  await autoProcessExpiredBatches();
  const scope = resolveOutletScope(req);

  const warehouseWhere: any = { type: 'KITCHEN', isActive: true };
  if (scope) warehouseWhere.outletId = scope;

  const kitchenWarehouses = await prisma.warehouse.findMany({
    where: warehouseWhere,
    select: { id: true, name: true },
  });
  const warehouseIds = kitchenWarehouses.map(w => w.id);
  const warehouseMap = new Map(kitchenWarehouses.map(w => [w.id, w]));

  const stocks = await prisma.productionWarehouseStock.findMany({
    where: { warehouseId: { in: warehouseIds } },
    include: { productionItem: true },
  });

  const result = await Promise.all(stocks.map(async (s) => {
    const batches = await prisma.productionBatch.findMany({
      where: { productionItemId: s.productionItemId, warehouseId: s.warehouseId, remainingQty: { gt: 0 } },
      orderBy: { createdAt: 'asc' },
    });
    const shelfHours = s.productionItem.shelfLifeHours;
    return {
      productionItemId: s.productionItemId,
      item: {
        id: s.productionItem.id,
        name: s.productionItem.name,
        unit: s.productionItem.unit,
        shelfLifeHours: shelfHours,
      },
      warehouseId: s.warehouseId,
      warehouse: warehouseMap.get(s.warehouseId) ?? { id: s.warehouseId, name: 'Unknown' },
      currentStock: Number(s.currentStock),
      batches: batches.map(b => {
        const totalMinutes = b.shelfLifeMinutes ?? (shelfHours != null ? shelfHours * 60 : null);
        const effectiveExpiryVal = totalMinutes != null
          ? new Date(b.createdAt.getTime() + totalMinutes * 60 * 1000).toISOString()
          : null;
        return {
          id: b.id,
          batchQty: Number(b.batchQty),
          remainingQty: Number(b.remainingQty),
          shelfLifeMinutes: b.shelfLifeMinutes,
          unitCost: b.unitCost != null ? Number(b.unitCost) : null,
          createdAt: b.createdAt.toISOString(),
          effectiveExpiry: effectiveExpiryVal,
        };
      }),
    };
  }));

  res.json(ApiResponse.success(result));
});

/** POST /api/stock/production-batches/:id/waste */
export const wasteProductionBatch = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { qty } = req.body;
  if (!qty || Number(qty) <= 0) throw ApiError.badRequest('qty must be a positive number');

  const batch = await prisma.productionBatch.findUnique({ where: { id } });
  if (!batch) throw ApiError.notFound('Production batch not found');

  const batchWarehouse = await prisma.warehouse.findUnique({
    where: { id: batch.warehouseId },
    select: { outletId: true },
  });
  const scope = resolveOutletScope(req);
  if (scope && batchWarehouse?.outletId !== scope) throw ApiError.notFound('Production batch not found');

  if (Number(batch.remainingQty) <= 0) throw ApiError.badRequest('Batch is already fully consumed');

  const wasteQty = Math.min(Number(qty), Number(batch.remainingQty));
  const productionItem = await prisma.productionItem.findUnique({
    where: { id: batch.productionItemId },
    select: { name: true, unit: true },
  });

  await prisma.$transaction(async (tx) => {
    await tx.productionBatch.update({ where: { id }, data: { remainingQty: { decrement: wasteQty } } });
    await tx.productionWarehouseStock.updateMany({
      where: { productionItemId: batch.productionItemId, warehouseId: batch.warehouseId },
      data: { currentStock: { decrement: wasteQty } },
    });
    // Same record the auto-expiry writes, so manual waste shows in Food Loss reports.
    await tx.wasteRecord.create({
      data: {
        itemName: productionItem?.name ?? 'Production item',
        quantity: wasteQty,
        unit: productionItem?.unit ?? null,
        cost: batch.unitCost != null ? Number(batch.unitCost) * wasteQty : 0,
        reason: 'Production waste',
        outletId: batchWarehouse?.outletId ?? null,
        warehouseId: batch.warehouseId,
        recordedBy: req.user?.name || null,
        date: new Date(),
      },
    });
  });

  res.json(ApiResponse.success({ wastedQty: wasteQty }, 'Waste recorded'));
});

// ============================================================
// DOUGH / SHORT-LIFE BATCHES
// ============================================================

/** GET /api/stock/dough-batches?outletId=<id|all> */
export const getDoughBatches = asyncHandler(async (req: Request, res: Response) => {
  await autoProcessExpiredBatches();
  const scope = resolveOutletScope(req);
  const now = new Date();

  const batches = await prisma.stockBatch.findMany({
    where: {
      remainingQty: { gt: 0 },
      // Short-life batch = the ingredient has a default shelf life OR this batch carries a per-batch override.
      OR: [
        { ingredient: { shelfLifeHours: { not: null } } },
        { shelfLifeMinutes: { not: null } },
      ],
      ...(scope ? { warehouse: { outletId: scope } } : {}),
    },
    select: {
      id: true, ingredientId: true, remainingQty: true, createdAt: true, shelfLifeMinutes: true,
      ingredient: { select: { name: true, shelfLifeHours: true, unit: { select: { name: true } } } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const rows = batches.map((b) => {
    const expiresAt = effectiveExpiry(b.createdAt, b.shelfLifeMinutes, b.ingredient.shelfLifeHours);
    return {
      id: b.id,
      ingredientId: b.ingredientId,
      ingredientName: b.ingredient.name,
      unit: b.ingredient.unit?.name ?? null,
      remainingQty: Number(b.remainingQty),
      madeAt: b.createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      minutesRemaining: minutesRemaining(expiresAt, now),
      status: batchStatus(expiresAt, now),
    };
  });
  rows.sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime());

  res.json(ApiResponse.success(rows));
});

/** POST /api/stock/dough-batches/:id/waste */
export const wasteDoughBatch = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  const waste = await prisma.$transaction(async (tx) => {
    const batch = await tx.stockBatch.findUnique({
      where: { id },
      select: {
        remainingQty: true, ingredientId: true, warehouseId: true, unitCost: true,
        warehouse: { select: { outletId: true } },
        ingredient: { select: { name: true, purchasePrice: true, unit: { select: { name: true } } } },
      },
    });
    if (!batch) throw ApiError.notFound('Batch not found');
    const scope = resolveOutletScope(req);
    if (scope && batch.warehouse?.outletId !== scope) throw ApiError.notFound('Batch not found');
    const wasteOutletId = batch.warehouse?.outletId || null;
    const remaining = Number(batch.remainingQty);
    if (remaining <= 0) throw ApiError.badRequest('Batch already empty');

    // Atomic zero: only the call that actually flips remainingQty>0 -> 0 proceeds.
    // Prevents a double-waste race under Read Committed (two concurrent calls).
    const zeroed = await tx.stockBatch.updateMany({
      where: { id, remainingQty: { gt: 0 } },
      data: { remainingQty: 0 },
    });
    if (zeroed.count === 0) throw ApiError.badRequest('Batch already empty');

    await tx.ingredient.update({
      where: { id: batch.ingredientId },
      data: { currentStock: { decrement: remaining } },
    });
    // Also drop the kitchen warehouse stock for this batch's warehouse, so wasting/
    // expiring dough leaves the Kitchen Stock page too (mirrors the production add).
    await tx.warehouseStock.updateMany({
      where: { warehouseId: batch.warehouseId, ingredientId: batch.ingredientId },
      data: { currentStock: { decrement: remaining } },
    });

    return tx.wasteRecord.create({
      data: {
        itemName: batch.ingredient.name,
        quantity: remaining,
        unit: batch.ingredient.unit?.name ?? null,
        // Value the waste by what the dough actually cost to make (per-unit consumed-ingredient
        // cost stored at production). Legacy batches with no unitCost fall back to purchasePrice.
        cost: (batch.unitCost != null ? Number(batch.unitCost) : Number(batch.ingredient.purchasePrice ?? 0)) * remaining,
        reason: 'Expired (short shelf life)',
        outletId: wasteOutletId,
        recordedBy: req.user?.name ?? null,
        date: new Date(),
      },
    });
  }, { timeout: 60000 });

  res.status(201).json(ApiResponse.created(waste, 'Batch wasted'));
});
