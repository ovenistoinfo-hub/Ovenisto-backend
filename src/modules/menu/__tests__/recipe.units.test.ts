import { describe, expect, it } from 'vitest';
import { addOnQty, toStoredQty, toTypedQty, unitFactor } from '../recipe.units.js';

describe('recipe units', () => {
  const gram = [{ toUnitId: 'kg', factor: '0.001' }];
  it('knows the factor, and refuses units that do not convert', () => {
    expect(unitFactor('g', 'kg', gram)).toBe(0.001);
    expect(unitFactor('kg', 'kg')).toBe(1);
    expect(unitFactor(null, 'kg')).toBe(1);
    expect(unitFactor('g', 'box', gram)).toBeNull();
  });
  it('comes back as it was typed', () => {
    // [typed, factor, stored]: grams per kg, ml per litre, pieces per dozen, kg per gram, dozen per piece
    for (const [typed, factor, stored] of [[150, 0.001, 0.15], [7.5, 0.001, 0.0075], [1, 0.08333333, 0.0833], [0.5, 0.08333333, 0.0417], [0.005, 1000, 5], [2, 12, 24], [0.0375, 1, 0.0375]]) {
      expect(toStoredQty(typed, factor)).toBe(stored);
      expect(toTypedQty(stored, factor)).toBe(typed);
    }
  });
});

describe('addOnQty', () => {
  it('uses the size, then the dish, and nothing for a removed add-on', () => {
    const link = { qty: '0.03', variantConfig: [{ variantId: 'large', qty: 0.06 }] };
    expect(addOnQty(link, 'large')).toBe(0.06);
    expect(addOnQty(link, 'small')).toBe(0.03);
    expect(addOnQty(link, null)).toBe(0.03);
    expect(addOnQty(undefined, null)).toBe(0);
  });
});
