import { describe, expect, it } from 'vitest';
import { unusedWhere } from '../user.unused.js';

describe('unusedWhere', () => {
  const now = new Date('2026-12-31T12:00:00Z');

  it('takes only active accounts last seen more than 30 days ago, never a Super Admin', () => {
    expect(unusedWhere(now)).toEqual({
      status: 'active',
      role: { not: 'SUPER_ADMIN' },
      lastSeenAt: { lt: new Date('2026-12-01T12:00:00Z') },
    });
  });

  it('can check one account', () => {
    expect(unusedWhere(now, 'u1')).toMatchObject({ id: 'u1', status: 'active' });
  });
});
