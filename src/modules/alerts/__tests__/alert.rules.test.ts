import { describe, it, expect } from 'vitest';
import { ALERT_KINDS, ROLE_ALERTS, batchWarning, cashDifferenceText, groupByWarehouse, handDiscount, nameList } from '../alert.rules.js';

describe('ROLE_ALERTS', () => {
  it('gives a branch Admin everything', () => expect(ROLE_ALERTS.Admin).toEqual(ALERT_KINDS));
  it('sends a request only to people who can approve it', () => {
    const who = (k: any) => Object.keys(ROLE_ALERTS).filter((r) => ROLE_ALERTS[r]!.includes(k));
    expect(who('purchase_request')).toEqual(['Admin']);
    expect(who('leave')).toEqual(['Super Admin', 'Admin']);
    expect(who('account_request')).toEqual(['Super Admin', 'Admin']);
    expect(who('account_change')).toEqual(['Super Admin', 'Admin']);
    expect(who('cancellation')).toEqual(['Admin', 'Manager']);
    expect(who('big_discount')).toEqual(['Super Admin', 'Admin', 'Manager']);
  });
  it('spares the Super Admin daily branch noise', () => {
    for (const k of ['low_stock', 'kitchen_delay', 'expiring', 'expired', 'website_order'] as const) expect(ROLE_ALERTS['Super Admin']).not.toContain(k);
  });
  it('gives other roles no alerts', () => {
    for (const r of ['Cashier', 'Waiter', 'Rider', 'Kitchen Staff', 'Accountant', 'Floor Manager', 'Customer Screen']) expect(ROLE_ALERTS[r]).toBeUndefined();
  });
});

describe('handDiscount', () => {
  const line = (price: number, qty: number, discount: number, dealId: string | null = null) => ({ price, qty, discount, dealId });
  it('is a share of the whole bill', () => {
    expect(handDiscount([line(500, 2, 200), line(1000, 1, 0)])).toEqual({ rupees: 200, percent: 10 });
    expect(handDiscount([line(300, 1, 61)]).percent).toBe(20.3);
  });
  it('ignores what a deal took off', () => {
    expect(handDiscount([line(1000, 1, 500, 'd'), line(1000, 1, 100)])).toEqual({ rupees: 100, percent: 5 });
  });
  it('survives an empty or free bill', () => {
    expect(handDiscount([]).percent).toBe(0);
    expect(handDiscount([line(0, 1, 0)]).percent).toBe(0);
  });
});

describe('batchWarning', () => {
  const now = new Date('2026-12-22T10:00:00Z');
  const b = (x: object) => ({ createdAt: new Date('2026-12-22T08:00:00Z'), expiryDate: null, shelfLifeMinutes: null, shelfLifeHours: null, ...x });
  it('warns 2 days ahead for a dated batch', () => {
    expect(batchWarning(b({ expiryDate: new Date('2026-12-24T10:00:00Z') }), now)).toBe('soon');
    expect(batchWarning(b({ expiryDate: new Date('2026-12-24T10:00:01Z') }), now)).toBeNull();
    expect(batchWarning(b({ expiryDate: now }), now)).toBe('expired');
  });
  it('warns in the last hour for a short-life batch, whose own minutes win', () => {
    expect(batchWarning(b({ shelfLifeHours: 3 }), now)).toBe('soon');
    expect(batchWarning(b({ shelfLifeHours: 8 }), now)).toBeNull();
    expect(batchWarning(b({ shelfLifeHours: 8, shelfLifeMinutes: 60 }), now)).toBe('expired');
  });
  it('ignores a batch that keeps', () => expect(batchWarning(b({}), now)).toBeNull());
});

describe('texts and grouping', () => {
  it('shortens a long list and says short or over', () => {
    expect(nameList(['A', 'B', 'B'])).toBe('A, B');
    expect(nameList(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C and 2 more');
    expect(cashDifferenceText(-1500)).toBe('Rs. 1,500 short');
    expect(cashDifferenceText(20)).toBe('Rs. 20 over');
  });
  it('makes one alert per warehouse and keeps a key per row', () => {
    const wh = (id: string) => ({ id, name: `W${id}`, outletId: 'o' });
    const out = groupByWarehouse(
      [{ id: '1', name: 'Flour', warehouse: wh('a') }, { id: '2', name: 'Oil', warehouse: wh('a') }, { id: '3', name: 'Salt', warehouse: wh('b') }],
      (l, place) => ({ kind: 'low_stock', title: `${l.length} ${place}`, at: null }));
    expect(out.map((a) => [a.id, a.title, a.detail, a.keys])).toEqual([
      ['low_stock:a', '2 Wa', 'Flour, Oil', ['low_stock:1', 'low_stock:2']],
      ['low_stock:b', '1 Wb', 'Salt', ['low_stock:3']],
    ]);
  });
});
