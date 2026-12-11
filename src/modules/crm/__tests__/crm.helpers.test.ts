import { describe, expect, it } from 'vitest';
import { DEFAULT_CRM_CONFIG, buildCallList, isOverdue, normalizeCrmConfigInput, normalizeTags, rangeTooLong, readCrmConfig, segmentOf, validateCrmConfig, type CallRow, type SegmentStats } from '../crm.helpers.js';

// "Now" is 12:00 PKT on 2026-12-09 (= 07:00 UTC). Helpers build an instant N days before it.
const NOW = new Date('2026-12-09T07:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const stats = (first: number, last: number, orders = 3, spent = 3000): SegmentStats => ({
  completedOrders: orders,
  completedSpent: spent,
  firstCompletedAt: daysAgo(first),
  lastCompletedAt: daysAgo(last),
});
const cfg = DEFAULT_CRM_CONFIG;

describe('segmentOf', () => {
  it('has no group without a completed order', () => {
    expect(segmentOf(null, NOW, cfg)).toBeNull();
    expect(segmentOf({ completedOrders: 0, completedSpent: 0, firstCompletedAt: null, lastCompletedAt: null }, NOW, cfg)).toBeNull();
  });

  it('New: first order within 30 days (29 and 30 are New, 31 is not)', () => {
    expect(segmentOf(stats(29, 1), NOW, cfg)).toBe('new');
    expect(segmentOf(stats(30, 1), NOW, cfg)).toBe('new');
    expect(segmentOf(stats(31, 1), NOW, cfg)).toBe('regular');
  });

  it('At risk: quiet for more than 30 days, up to and including 60', () => {
    expect(segmentOf(stats(200, 29), NOW, cfg)).toBe('regular');
    expect(segmentOf(stats(200, 30), NOW, cfg)).toBe('regular');
    expect(segmentOf(stats(200, 31), NOW, cfg)).toBe('atRisk');
    expect(segmentOf(stats(200, 59), NOW, cfg)).toBe('atRisk');
    expect(segmentOf(stats(200, 60), NOW, cfg)).toBe('atRisk');
  });

  it('Lost: quiet for more than 60 days', () => {
    expect(segmentOf(stats(300, 61), NOW, cfg)).toBe('lost');
  });

  it('VIP: 10 or more completed orders, or the optional spend', () => {
    expect(segmentOf(stats(200, 2, 9), NOW, cfg)).toBe('regular');
    expect(segmentOf(stats(200, 2, 10), NOW, cfg)).toBe('vip');
    const spend = { ...cfg, vipSpend: 50_000 };
    expect(segmentOf(stats(200, 2, 3, 49_999), NOW, spend)).toBe('regular');
    expect(segmentOf(stats(200, 2, 3, 50_000), NOW, spend)).toBe('vip');
  });

  it('checks Lost, At risk, New, VIP in that order', () => {
    expect(segmentOf(stats(300, 31, 40), NOW, cfg)).toBe('atRisk'); // a VIP gone quiet is At risk
    expect(segmentOf(stats(300, 90, 40), NOW, cfg)).toBe('lost');
    expect(segmentOf(stats(5, 1, 12), NOW, cfg)).toBe('new'); // New beats VIP
  });

  it('counts whole PKT calendar days, not 24-hour blocks', () => {
    const lastSeen = new Date('2026-11-09T18:30:00.000Z'); // 23:30 PKT on 9 Nov
    const s: SegmentStats = { completedOrders: 3, completedSpent: 1, firstCompletedAt: new Date('2026-01-01T00:00:00Z'), lastCompletedAt: lastSeen };
    // 00:30 PKT on 10 Dec is 31 calendar days after 9 Nov, only 25 hours later than 23:30 PKT on 9 Dec.
    expect(segmentOf(s, new Date('2026-12-09T19:30:00.000Z'), cfg)).toBe('atRisk');
    // 23:00 PKT on 9 Dec is 30 calendar days after 9 Nov.
    expect(segmentOf(s, new Date('2026-12-09T18:00:00.000Z'), cfg)).toBe('regular');
  });
});

describe('readCrmConfig', () => {
  it('uses the defaults for empty, junk or missing values', () => {
    expect(readCrmConfig({})).toEqual(DEFAULT_CRM_CONFIG);
    expect(readCrmConfig(null)).toEqual(DEFAULT_CRM_CONFIG);
    expect(readCrmConfig({ newDays: -5, vipOrders: 'x', atRiskDays: 0.5 })).toEqual(DEFAULT_CRM_CONFIG);
  });

  it('keeps valid values', () => {
    expect(readCrmConfig({ newDays: 14, vipOrders: 5, vipSpend: 20000, atRiskDays: 20, lostDays: 40 })).toEqual({
      newDays: 14, vipOrders: 5, vipSpend: 20000, atRiskDays: 20, lostDays: 40,
    });
  });

  it('falls back to both default day limits when Lost is not above At risk', () => {
    const c = readCrmConfig({ atRiskDays: 50, lostDays: 40 });
    expect(c.atRiskDays).toBe(30);
    expect(c.lostDays).toBe(60);
  });
});

describe('validateCrmConfig', () => {
  const ok = { newDays: 30, vipOrders: 10, vipSpend: null, atRiskDays: 30, lostDays: 60 };
  it('accepts the defaults', () => expect(validateCrmConfig(ok)).toBeNull());
  it('rejects a non-number, zero or fractional value', () => {
    expect(validateCrmConfig({ ...ok, newDays: 0 })).toMatch(/newDays/);
    expect(validateCrmConfig({ ...ok, vipOrders: 1.5 })).toMatch(/vipOrders/);
    expect(validateCrmConfig({ ...ok, lostDays: '60' })).toMatch(/lostDays/);
  });
  it('rejects Lost days that are not above At risk days', () => {
    expect(validateCrmConfig({ ...ok, atRiskDays: 60, lostDays: 60 })).toMatch(/more than/);
  });
  it('rejects a bad VIP spend', () => {
    expect(validateCrmConfig({ ...ok, vipSpend: -1 })).toMatch(/vipSpend/);
    expect(validateCrmConfig({ ...ok, vipSpend: 5000 })).toBeNull();
  });
  it('rejects a missing body', () => expect(validateCrmConfig(null)).not.toBeNull());
});

describe('normalizeCrmConfigInput', () => {
  it('keeps only the known keys and fills a missing vipSpend with null', () => {
    expect(normalizeCrmConfigInput({ newDays: 30, vipOrders: 10, atRiskDays: 30, lostDays: 60, evil: { a: 1 } })).toEqual({
      newDays: 30, vipOrders: 10, vipSpend: null, atRiskDays: 30, lostDays: 60,
    });
  });
  it('an empty object stays empty (reset to defaults)', () => expect(normalizeCrmConfigInput({})).toEqual({}));
});

describe('rangeTooLong', () => {
  it('allows 366 days and refuses 367', () => {
    expect(rangeTooLong('2026-01-01', '2026-12-31')).toBe(false); // 365 days
    expect(rangeTooLong('2024-01-01', '2024-12-31')).toBe(false); // 366 days (leap year)
    expect(rangeTooLong('2024-01-01', '2025-01-01')).toBe(true); // 367 days
  });
  it('a reversed range is not too long', () => expect(rangeTooLong('2026-12-10', '2026-06-01')).toBe(false));
});

describe('normalizeTags', () => {
  it('trims, collapses spaces and drops blanks and repeats', () => {
    expect(normalizeTags(['  Pizza   lover ', 'pizza LOVER', '', 'Family'])).toEqual(['Pizza lover', 'Family']);
  });
  it('refuses a non-list, a non-text tag, a 31-character tag and more than 10 tags', () => {
    expect(normalizeTags('x')).toBeNull();
    expect(normalizeTags([1])).toBeNull();
    expect(normalizeTags(['a'.repeat(31)])).toBeNull();
    expect(normalizeTags(Array.from({ length: 11 }, (_, i) => `t${i}`))).toBeNull();
    expect(normalizeTags(Array.from({ length: 10 }, (_, i) => `t${i}`))).toHaveLength(10);
  });
});

describe('isOverdue', () => {
  it('is overdue only before today', () => {
    expect(isOverdue('2026-12-09', '2026-12-10')).toBe(true);
    expect(isOverdue('2026-12-10', '2026-12-10')).toBe(false);
    expect(isOverdue('2026-12-11', '2026-12-10')).toBe(false);
  });
});

describe('buildCallList', () => {
  const row = (id: string, due?: string): CallRow => ({
    customerId: id, name: id, phone: null, segment: 'lost', daysQuiet: 70, totalSpent: 100,
    followUp: due ? { id: `f-${id}`, reason: 'r', dueDate: due, overdue: false, assignedTo: null } : null,
  });
  it('puts planned calls first by due date, then suggestions, without repeating a person', () => {
    const list = buildCallList([row('b', '2026-12-12'), row('a', '2026-12-11')], [row('a'), row('c'), row('d')], 5);
    expect(list.map((r) => r.customerId)).toEqual(['a', 'b', 'c', 'd']);
    expect(list[0].followUp).not.toBeNull();
    expect(list[2].followUp).toBeNull();
  });
  it('caps suggestions but never planned calls', () => {
    const planned = Array.from({ length: 8 }, (_, i) => row(`p${i}`, '2026-12-11'));
    const sugg = Array.from({ length: 9 }, (_, i) => row(`s${i}`));
    expect(buildCallList(planned, sugg, 5)).toHaveLength(13);
  });
});
