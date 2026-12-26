import { describe, expect, it } from 'vitest';
import { actionSchema, feedbackBlock, feedbackSchema, isComplaint, needsApproval, reasonText } from '../feedback.rules.js';

const good = { overall: 5, delivery: 5, items: [], reasons: [] };

describe('isComplaint', () => {
  it('leaves a happy customer alone', () => expect(isComplaint(good)).toBe(false));
  it('catches low stars, a bad dish and a ticked problem', () => {
    expect(isComplaint({ ...good, overall: 2 })).toBe(true);
    expect(isComplaint({ ...good, delivery: 1 })).toBe(true);
    expect(isComplaint({ ...good, items: [{ orderItemId: 'x', liked: false }] })).toBe(true);
    expect(isComplaint({ ...good, reasons: ['cold'] })).toBe(true);
    expect(isComplaint({ ...good, overall: 3, delivery: null })).toBe(false);
  });
});

describe('feedbackBlock', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const at = (d: string) => ({ status: 'COMPLETED', createdAt: new Date(d), given: false });
  it('opens for a week after a completed order, once', () => {
    expect(feedbackBlock(at('2026-12-20T12:00:00Z'), now)).toBeNull();
    expect(feedbackBlock(at('2026-12-19T11:59:59Z'), now)).toMatch(/7 days/);
    expect(feedbackBlock({ ...at('2026-12-26T11:00:00Z'), status: 'READY' }, now)).toMatch(/received/);
    expect(feedbackBlock({ ...at('2026-12-26T11:00:00Z'), given: true }, now)).toMatch(/already/);
  });
});

describe('what is accepted', () => {
  it('refuses stars outside 1-5 and unknown problems', () => {
    for (const bad of [{ overall: 0 }, { overall: 6 }, { overall: 4.5 }, { overall: 4, reasons: ['free money'] }, {}]) expect(feedbackSchema.safeParse(bad).success).toBe(false);
    expect(feedbackSchema.parse({ overall: 4 })).toEqual({ overall: 4, items: [], reasons: [] });
  });
  it('asks for a cost when something is given', () => {
    expect(actionSchema.safeParse({ kind: 'call', note: 'Said sorry' }).success).toBe(true);
    expect(actionSchema.safeParse({ kind: 'refund', note: 'Paid back', cost: 0 }).success).toBe(false);
    expect(actionSchema.safeParse({ kind: 'refund', note: 'Paid back', cost: -5 }).success).toBe(false);
  });
});

it("sends a Manager's compensation to the Admin, never a phone call", () => {
  expect(needsApproval('refund', 'Manager')).toBe(true);
  expect(needsApproval('call', 'Manager')).toBe(false);
  expect(needsApproval('refund', 'Admin')).toBe(false);
});

it('says the problems in words', () => expect(reasonText(['cold', 'late'])).toBe('Food was cold, Came late'));
