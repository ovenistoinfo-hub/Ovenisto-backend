import { describe, expect, it } from 'vitest';
import { canCountWarehouse, countLine, nextCountReference, stockCountSchema } from '../stock.count.js';

describe('stock count', () => {
  it('values what is missing or extra at the purchase price', () => {
    expect(countLine(10, 9.6, 1400)).toEqual({ systemQty: 10, countedQty: 9.6, variance: -0.4, varianceValue: -560 });
    expect(countLine(0.3, 0.1, 100)).toMatchObject({ variance: -0.2, varianceValue: -20 });
    expect(countLine(5, 5, 100)).toMatchObject({ variance: 0, varianceValue: 0 });
    expect(countLine(0, 2, 50).varianceValue).toBe(100);
  });

  it('keeps each role to its own warehouses', () => {
    const main = { type: 'MAIN', outletId: null }, kitchen = { type: 'KITCHEN', outletId: 'o' }, branch = { type: 'BRANCH', outletId: 'o' };
    const can = (role: string, outlet: string | null) => [main, kitchen, branch].map((w) => canCountWarehouse(role, w, outlet));
    expect(can('Super Admin', null)).toEqual([true, false, false]);
    expect(can('Manager', 'o')).toEqual([false, true, true]);
    expect(can('Kitchen Manager', 'o')).toEqual([false, true, false]);
    expect(can('Store Manager', 'o')).toEqual([false, false, true]);
    expect(can('Manager', 'other')).toEqual([false, false, false]);
    expect(can('Cashier', 'o')).toEqual([false, false, false]);
  });

  it('numbers the counts', () => {
    expect([nextCountReference(null), nextCountReference('ST-009'), nextCountReference('ST-999')]).toEqual(['ST-001', 'ST-010', 'ST-1000']);
  });

  it('refuses negative, repeated and empty counts', () => {
    const id = 'b1df14d3-0614-4e27-9c74-2887c6a95362';
    const parse = (items: unknown[]) => stockCountSchema.safeParse({ warehouseId: id, items }).success;
    expect(parse([{ ingredientId: id, countedQty: 0 }])).toBe(true);
    expect(parse([{ ingredientId: id, countedQty: -1 }])).toBe(false);
    expect(parse([{ ingredientId: id, countedQty: 1 }, { ingredientId: id, countedQty: 2 }])).toBe(false);
    expect(parse([])).toBe(false);
  });
});
