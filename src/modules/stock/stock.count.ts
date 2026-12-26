import { z } from 'zod';

/** A physical count of one warehouse: what is really on the shelf. Ingredients left out were not counted. */
export const stockCountSchema = z.object({
  warehouseId: z.string().uuid('Pick a warehouse'),
  notes: z.string().trim().max(300).optional().nullable(),
  items: z.array(z.object({
    ingredientId: z.string().uuid(),
    countedQty: z.number().min(0, 'A counted quantity cannot be negative').max(9_999_999),
  })).min(1, 'Count at least one ingredient').max(1000)
    .refine((items) => new Set(items.map((i) => i.ingredientId)).size === items.length, 'An ingredient is counted twice'),
});
export type StockCountInput = z.infer<typeof stockCountSchema>;

const round = (n: number, places: number) => { const p = 10 ** places; return Math.round((n + Number.EPSILON) * p) / p; };

/** Shelf against system: minus = missing. Quantities keep 3 decimals (what the database stores), money 2. */
export function countLine(systemQty: number, countedQty: number, unitCost: number) {
  const counted = round(countedQty, 3);
  const variance = round(counted - systemQty, 3);
  return { systemQty, countedQty: counted, variance, varianceValue: round(variance * unitCost, 2) };
}

/** Same warehouses as Wastage & damage: Super Admin the main one, everyone else their own branch's. */
export function canCountWarehouse(role: string | undefined, warehouse: { type: string; outletId: string | null }, outletId: string | null): boolean {
  if (role === 'Super Admin') return warehouse.type === 'MAIN';
  if (!outletId || warehouse.outletId !== outletId) return false;
  if (role === 'Kitchen Manager') return warehouse.type === 'KITCHEN';
  if (role === 'Store Manager') return warehouse.type === 'BRANCH';
  return role === 'Admin' || role === 'Manager';
}

export function nextCountReference(last: string | null | undefined): string {
  return `ST-${String((Number(last?.replace(/\D/g, '')) || 0) + 1).padStart(3, '0')}`;
}
