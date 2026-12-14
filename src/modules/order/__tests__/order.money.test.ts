import { describe, expect, it } from 'vitest';
import { invalidOrderMoney } from '../order.money.js';

const line = { name: 'Water', qty: 1, price: 60, discount: 0 };

describe('invalidOrderMoney', () => {
  it('accepts a normal order, a free line, a status-only update and numeric strings', () => {
    expect(invalidOrderMoney({ items: [line, { ...line, price: 0 }], subtotal: 60, tax: 10, total: 70 })).toBeNull();
    expect(invalidOrderMoney({ status: 'completed' })).toBeNull();
    expect(invalidOrderMoney({ items: [{ name: 'Water', qty: '2', price: '60' }], total: '120', discount: null })).toBeNull();
  });

  it('refuses a quantity below 1, a part quantity or a missing one', () => {
    for (const qty of [-3, 0, 1.5, undefined, 'x']) expect(invalidOrderMoney({ items: [{ ...line, qty }] })).toMatch(/Quantity/);
  });

  it('refuses negative money and points', () => {
    expect(invalidOrderMoney({ total: -180 })).toMatch(/total/);
    expect(invalidOrderMoney({ discount: -1 })).toMatch(/discount/);
    expect(invalidOrderMoney({ items: [{ ...line, price: -60 }] })).toMatch(/Price/);
    expect(invalidOrderMoney({ redeemPoints: -500 })).toMatch(/redeemPoints/);
  });
});
