import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callerAddress, networkKey, openAnywhere, ruleApplies, GRACE_MS } from '../network.rules.js';

const findUnique = vi.hoisted(() => vi.fn());
vi.mock('../../../config/database.js', () => ({ prisma: { branchNetwork: { findUnique } } }));
import { isOffNetwork } from '../network.service.js';

describe('networkKey', () => {
  it('keeps IPv4, unwraps mapped IPv4 and cuts IPv6 to its /64', () => {
    expect(networkKey('160.30.105.137')).toBe('160.30.105.137');
    expect(networkKey('::ffff:10.0.0.5')).toBe('10.0.0.5');
    expect(networkKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(networkKey('2001:0DB8:1:2::9')).toBe(networkKey('2001:db8:1:2:ffff:1:2:3'));
    expect(networkKey('::1')).toBe('0:0:0:0::/64');
  });
  it('is null for anything else', () => {
    for (const bad of ['', null, undefined, 'unknown', '1.2.3', '1.2.3.4, 5.6.7.8']) expect(networkKey(bad)).toBeNull();
  });
});

it('callerAddress prefers X-Real-IP and ignores X-Forwarded-For', () => {
  expect(callerAddress({ 'x-real-ip': '1.1.1.1', 'x-forwarded-for': '9.9.9.9' }, '2.2.2.2')).toBe('1.1.1.1');
  expect(callerAddress({ 'x-forwarded-for': '9.9.9.9' }, '2.2.2.2')).toBe('2.2.2.2');
});

it('ruleApplies never blocks Super Admin, Admin, Rider or a person without a branch', () => {
  const on = { enabled: true, ip: '1.1.1.1' };
  for (const role of ['Super Admin', 'Admin', 'Rider']) expect(ruleApplies(role, 'b', on)).toBe(false);
  for (const role of ['Manager', 'Cashier', 'Waiter', 'Kitchen Staff']) expect(ruleApplies(role, 'b', on)).toBe(true);
  expect(ruleApplies('Cashier', null, on)).toBe(false);
  expect(ruleApplies('Cashier', 'b', { ...on, enabled: false })).toBe(false);
  expect(ruleApplies('Cashier', 'b', null)).toBe(false);
});

describe('openAnywhere', () => {
  it("opens a person's own schedule and leave", () => {
    for (const r of ['GET /api/auth/me', 'POST /api/auth/logout', 'GET /api/staff-schedules/my?week=2026-12-21', 'GET /api/leave-requests',
      'POST /api/leave-requests', 'DELETE /api/leave-requests/abc', 'GET /api/leave-requests/my-balance', 'GET /api/employees/me', 'GET /api/settings']) {
      const [method, url] = r.split(' ');
      expect(openAnywhere(method, url), r).toBe(true);
    }
  });
  it('keeps everything else shut, including its neighbours', () => {
    for (const r of ['GET /api/orders', 'POST /api/orders', 'GET /api/staff-schedules', 'POST /api/staff-schedules', 'GET /api/leave-requests/balances',
      'PUT /api/leave-requests/abc/review', 'GET /api/employees', 'PUT /api/auth/me', 'GET /api/settings/mine', 'PUT /api/settings',
      'POST /api/attendance/clock-in', 'GET /api/orders?x=/leave-requests', 'GET /api/orders/../leave-requests', 'DELETE /api/leave-requests']) {
      const [method, url] = r.split(' ');
      expect(openAnywhere(method, url), r).toBe(false);
    }
  });
});

describe('isOffNetwork', () => {
  let n = 0;
  let who: { role: string; outletId: string };
  const home = '9.9.9.9', shop = '1.1.1.1';
  const token = (x: string) => x.repeat(50);
  beforeEach(() => {
    vi.useFakeTimers();
    who = { role: 'Cashier', outletId: `b${n++}` }; // a new branch each time, so the 15 s cache never carries over
    findUnique.mockReset().mockResolvedValue({ enabled: true, ip: shop });
  });

  it('refuses a sign-in from another address and allows one from the branch', async () => {
    expect(await isOffNetwork(who, home)).toBe(true);
    expect(await isOffNetwork(who, null)).toBe(true);
    expect(await isOffNetwork(who, shop)).toBe(false);
  });

  it('gives a session a grace that its own refused requests do not extend', async () => {
    expect(await isOffNetwork(who, shop, token('a'))).toBe(false);
    vi.advanceTimersByTime(GRACE_MS - 1000);
    expect(await isOffNetwork(who, home, token('a'))).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(await isOffNetwork(who, home, token('a'))).toBe(true);
  });

  it("does not lend one session's grace to another", async () => {
    await isOffNetwork(who, shop, token('b'));
    expect(await isOffNetwork(who, home, token('c'))).toBe(true);
  });

  it('allows everyone when the branch has no rule, and never reads it for exempt roles', async () => {
    findUnique.mockResolvedValue(null);
    expect(await isOffNetwork(who, home)).toBe(false);
    findUnique.mockClear();
    expect(await isOffNetwork({ ...who, role: 'Admin' }, home)).toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
