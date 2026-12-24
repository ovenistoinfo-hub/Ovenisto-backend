import { describe, expect, it } from 'vitest';
import { leaveDaysByYear, leaveSchema } from '../leave.rules.js';

const days = (...a: Parameters<typeof leaveDaysByYear>) => Object.fromEntries(leaveDaysByYear(...a));

describe('leaveDaysByYear', () => {
  it('splits a leave over New Year between the two years', () => {
    expect(days('2026-12-30', '2027-01-02', [], 1)).toEqual({ 2026: 2, 2027: 2 });
  });
  it('skips the weekly day off, or the published days off where a week is published', () => {
    expect(days('2026-12-21', '2026-12-23', [], 1)).toEqual({ 2026: 2 }); // Monday off
    const week = { weekStart: '2026-12-21', shifts: [{ dayIndex: 0, shiftType: 'morning' }, { dayIndex: 1, shiftType: 'off' }] };
    expect(days('2026-12-21', '2026-12-23', [week], 1)).toEqual({ 2026: 2 }); // Tuesday off instead
  });
  it('counts one day when every day is off', () => {
    expect(days('2026-12-21', '2026-12-21', [], 1)).toEqual({ 2026: 1 });
  });
});

it('leaveSchema refuses impossible requests', () => {
  const ok = { leaveType: 'casual', startDate: '2027-01-05', endDate: '2027-01-06', reason: 'Wedding' };
  expect(leaveSchema.safeParse(ok).success).toBe(true);
  for (const bad of [{ leaveType: 'halfday' }, { startDate: '2027-02-30' }, { startDate: '5/1/2027' }, { endDate: '2027-01-04' }, { reason: '  ' },
    { reason: 'x'.repeat(501) }, { endDate: '2028-01-05' }, { reason: 5 }]) {
    expect(leaveSchema.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad)).toBe(false);
  }
});
