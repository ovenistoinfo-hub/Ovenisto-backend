import { describe, it, expect } from 'vitest';
import { activityWhere } from '../user.activity.js';

describe('activityWhere', () => {
  it('filters nothing by default or on unknown values', () => {
    expect(activityWhere({})).toEqual({});
    expect(activityWhere({ type: 'x', from: '2026-12-22' })).toEqual({});
  });
  it('takes a PKT day', () => {
    expect(activityWhere({ from: '2026-12-22', to: '2026-12-22' }).createdAt).toEqual({
      gte: new Date('2026-12-21T19:00:00.000Z'), lte: new Date('2026-12-22T18:59:59.999Z'),
    });
  });
  it('groups actions by type', () => {
    expect(activityWhere({ type: 'signins' }).action).toBe('login');
    expect(activityWhere({ type: 'problems' }).action).toEqual({ in: ['login_failed', 'login_blocked'] });
    expect(activityWhere({ type: 'changes' }).action).toEqual({ notIn: ['login', 'login_failed', 'login_blocked'] });
  });
  it('rejects a bad date', () => {
    expect(() => activityWhere({ from: 'nope', to: 'nope' })).toThrow();
  });
});
