import { describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { env } from '../../../config/env.js';
import {
  hashBackupCode, matchTotp, needsTwoFactor, newBackupCodes, newSecret, openSecret, readChallenge,
  sealSecret, signChallenge, stepAt, totp,
} from '../auth.twofactor.js';

// RFC 6238 appendix B, SHA-1 key "12345678901234567890" (last 6 of its 8 digits).
const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('authenticator codes', () => {
  it.each([[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']])(
    'matches the RFC 6238 value at %i s', (seconds, code) => {
      expect(totp(RFC, stepAt(seconds * 1000))).toBe(code);
    });

  it('allows one step of clock drift and no more', () => {
    const now = 1_800_000_000_000;
    const step = stepAt(now);
    expect(matchTotp(RFC, totp(RFC, step), now)).toBe(step);
    expect(matchTotp(RFC, totp(RFC, step - 1), now)).toBe(step - 1);
    expect(matchTotp(RFC, totp(RFC, step + 1), now)).toBe(step + 1);
    expect(matchTotp(RFC, totp(RFC, step - 2), now)).toBeNull();
    expect(matchTotp(RFC, '12345', now)).toBeNull();
  });

  it('makes base32 secrets that survive sealing', () => {
    const secret = newSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(sealSecret(secret)).not.toContain(secret);
    expect(openSecret(sealSecret(secret))).toBe(secret);
  });
});

describe('backup codes', () => {
  it('are unique and match however they are typed', () => {
    const codes = newBackupCodes();
    expect(new Set(codes).size).toBe(8);
    expect(codes[0]).toMatch(/^[2-9A-Z]{5}-[2-9A-Z]{5}$/);
    expect(hashBackupCode(` ${codes[0]!.toLowerCase().replace('-', ' ')} `)).toBe(hashBackupCode(codes[0]!));
    expect(hashBackupCode(codes[0]!)).not.toBe(hashBackupCode(codes[1]!));
  });
});

describe('challenge', () => {
  it('round-trips, and a session token is not a challenge', () => {
    expect(readChallenge(signChallenge({ userId: 'u1', secret: RFC }))).toMatchObject({ userId: 'u1', secret: RFC });
    expect(readChallenge(jwt.sign({ userId: 'u1' }, env.JWT_SECRET))).toBeNull();
    expect(readChallenge(undefined)).toBeNull();
  });

  it('is never accepted as a session token', () => {
    expect(() => jwt.verify(signChallenge({ userId: 'u1' }), env.JWT_SECRET)).toThrow();
  });
});

it('only Super Admin and Admin need the second step', () => {
  expect(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'CASHIER', 'RIDER'].filter(needsTwoFactor)).toEqual(['SUPER_ADMIN', 'ADMIN']);
});
