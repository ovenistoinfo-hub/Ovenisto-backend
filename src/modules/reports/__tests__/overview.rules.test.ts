import { describe, expect, it } from 'vitest';
import { groupSales, menuMatrix, overviewChannel, salesByHour } from '../overview.rules.js';

describe('salesByHour', () => {
  const at = (pkt: string, sale: number) => ({ createdAt: new Date(`${pkt}+05:00`), sale });
  it('keeps the night after midnight at the end, and drops the closed hours', () => {
    const h = salesByHour([at('2026-12-26T21:10:00', 100), at('2026-12-27T01:59:00', 50), at('2026-12-26T21:50:00', 25.4)]);
    expect(h.map((x) => x.hour)).toEqual([21, 22, 23, 0, 1]);
    expect(h[0]).toEqual({ hour: 21, orders: 2, sale: 125 });
    expect(h[4].sale).toBe(50);
  });
  it('is empty without sales', () => expect(salesByHour([])).toEqual([]));
});

describe('groupSales', () => {
  it('adds lines up, largest first', () => {
    const r = groupSales([
      { key: 'b', name: 'Burgers', qty: 1, sale: 250, cost: 100 },
      { key: 'p', name: 'Pizza', qty: 1, sale: 500, cost: 200 },
      { key: 'p', name: 'Pizza', qty: 2, sale: 250, cost: 100 },
    ]);
    expect(r).toEqual([
      { key: 'p', name: 'Pizza', qty: 3, sale: 750, cost: 300, sharePct: 75, profitPct: 60 },
      { key: 'b', name: 'Burgers', qty: 1, sale: 250, cost: 100, sharePct: 25, profitPct: 60 },
    ]);
  });
  it('has no profit % for something given away', () => {
    expect(groupSales([{ key: 'x', name: 'Free', qty: 1, sale: 0, cost: 40 }])[0]).toMatchObject({ sharePct: 0, profitPct: null });
  });
});

describe('menuMatrix', () => {
  const d = (name: string, qty: number, price: number, cost: number) => ({ name, qty, sale: qty * price, cost: qty * cost });
  it('sorts dishes into the four groups', () => {
    // 100 plates, 4 dishes: 17.5 plates is enough. Average profit of a plate = 24,500 / 100 = 245.
    const m = menuMatrix([d('Pizza', 45, 500, 150), d('Fries', 40, 200, 100), d('Steak', 10, 900, 500), d('Salad', 5, 200, 150)]);
    expect(Object.fromEntries(m.map((x) => [x.name, x.group]))).toEqual({ Pizza: 'star', Fries: 'workhorse', Steak: 'puzzle', Salad: 'weak' });
    expect(m[0]).toEqual({ name: 'Pizza', qty: 45, plateProfit: 350, group: 'star' });
  });
  it('is empty without sales', () => expect(menuMatrix([])).toEqual([]));
});

it('puts QR table orders under dine in', () => {
  expect(['Dine In', 'Self Order', 'Take Away', 'Foodpanda', 'Walk-in'].map(overviewChannel)).toEqual(['Dine in', 'Dine in', 'Takeaway', 'Foodpanda', 'Other']);
});
