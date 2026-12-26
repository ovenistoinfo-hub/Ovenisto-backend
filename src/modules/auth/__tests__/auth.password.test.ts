import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { env } from '../../../config/env.js';
import { isPasswordStep, issuedAfter, needsOwnPassword, newPassword, passwordStepUser, signPasswordStep } from '../auth.password.js';

describe('passwords', () => {
  it('ends sessions from before a password change, not the one it starts', () => {
    const changed = new Date('2026-12-24T10:00:10.700Z');
    const at = (s: string) => Date.parse(s) / 1000;
    expect(issuedAfter(at('2026-12-24T10:00:09Z'), changed)).toBe(false);
    expect(issuedAfter(at('2026-12-24T10:00:10Z'), changed)).toBe(true);
    expect(issuedAfter(undefined, changed)).toBe(false);
    expect(issuedAfter(at('2020-01-01T00:00:00Z'), null)).toBe(true);
  });
  it('the first sign-in step works once, for that person, and is never a session', () => {
    const user = { id: 'u1', passwordHash: 'old' };
    const step = signPasswordStep(user);
    expect(passwordStepUser(step)).toBe('u1');
    expect(isPasswordStep(step, user)).toBe(true);
    expect(isPasswordStep(step, { ...user, passwordHash: 'new' })).toBe(false);
    expect(isPasswordStep(step, { ...user, id: 'u2' })).toBe(false);
    expect(isPasswordStep('nonsense', user)).toBe(false);
    expect(() => jwt.verify(step, env.JWT_SECRET)).toThrow();
  });
  it('wants 8 characters, and lets a kiosk keep the given password', () => {
    expect(newPassword.safeParse('1234567').success).toBe(false);
    expect(newPassword.safeParse('12345678').success).toBe(true);
    expect(needsOwnPassword('CASHIER')).toBe(true);
    expect(needsOwnPassword('Customer Screen')).toBe(false);
  });
});
