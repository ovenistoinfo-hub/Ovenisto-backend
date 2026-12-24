/**
 * Staff passwords (owner, 2026-12-24): an Admin gives a temporary password, the person chooses their own at the first
 * sign-in, and a forgotten one is reset with a code sent by email.
 */
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../../config/env.js';

export const PASSWORD_MIN = 8;
export const newPassword = z.string().min(PASSWORD_MIN, `Password must be at least ${PASSWORD_MIN} characters`).max(72, 'Password can be at most 72 characters');

/** A shared kiosk screen keeps the password the Admin gave it: nobody sits there to choose one. */
export const needsOwnPassword = (role: string) => role !== 'CUSTOMER_SCREEN' && role !== 'Customer Screen';

/** False for a session older than the last password change. `iat` is in whole seconds, so the same second still counts. */
export const issuedAfter = (iat: number | undefined, changedAt: Date | null | undefined): boolean =>
  !changedAt || (iat ?? 0) >= Math.floor(changedAt.getTime() / 1000);

/**
 * Proof that the temporary password was right, exchanged for a session once the new one is chosen. Signed with the
 * current hash too, so it stops working as soon as the password changes. Its own secret: `authenticate` must not take it.
 */
const stepSecret = (hash: string) => `${env.JWT_SECRET}:set-password:${hash}`;
export const signPasswordStep = (u: { id: string; passwordHash: string }): string =>
  jwt.sign({ userId: u.id }, stepSecret(u.passwordHash), { expiresIn: '15m' });

export function passwordStepUser(challenge: string): string | null {
  const c = jwt.decode(challenge);
  return c && typeof c === 'object' && typeof c.userId === 'string' ? c.userId : null;
}
export function isPasswordStep(challenge: string, u: { id: string; passwordHash: string }): boolean {
  try {
    return (jwt.verify(challenge, stepSecret(u.passwordHash)) as { userId?: string }).userId === u.id;
  } catch {
    return false;
  }
}
