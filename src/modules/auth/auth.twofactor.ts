/**
 * Second sign-in step for Super Admin and Admin (client PDF "Users and security"): a 6-digit code from an
 * authenticator app (TOTP, RFC 6238), or a one-time backup code.
 *
 * The password step answers with a signed challenge instead of tokens. It is signed with its own secret, because
 * `authenticate` accepts any JWT made with JWT_SECRET and would otherwise take the challenge as a session.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { prisma } from '../../config/database.js';
import { logActivity } from '../users/user.activity.js';

const STEP_SECONDS = 30;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// No 0/O or 1/I/L, so a code copied by hand is read back right.
const BACKUP_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const BACKUP_CODES = 8;

export const needsTwoFactor = (role: string) => role === 'SUPER_ADMIN' || role === 'ADMIN';

export function newSecret(): string {
  return Array.from(crypto.randomBytes(32), (b) => BASE32[b & 31]).join('');
}

function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of text) {
    value = ((value << 5) | BASE32.indexOf(c)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

export const stepAt = (nowMs: number) => Math.floor(nowMs / 1000 / STEP_SECONDS);

export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const at = mac[mac.length - 1]! & 0xf;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The time step this code belongs to (one step either side is allowed for clock drift), or null when it is wrong. */
export function matchTotp(secret: string, code: string, nowMs: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = stepAt(nowMs);
  for (const step of [now, now - 1, now + 1]) {
    if (crypto.timingSafeEqual(Buffer.from(totp(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

export const otpauthUrl = (secret: string, email: string) =>
  `otpauth://totp/${encodeURIComponent(`Ovenisto:${email}`)}?secret=${secret}&issuer=Ovenisto`;

export function newBackupCodes(): string[] {
  return Array.from({ length: BACKUP_CODES }, () => {
    const c = Array.from({ length: 10 }, () => BACKUP_ALPHABET[crypto.randomInt(BACKUP_ALPHABET.length)]).join('');
    return `${c.slice(0, 5)}-${c.slice(5)}`;
  });
}

const derived = (use: string) => `${env.JWT_SECRET}:${use}`;

/** Case, spaces and the dash don't matter when a backup code is typed. */
export const hashBackupCode = (code: string) =>
  crypto.createHmac('sha256', derived('2fa-backup')).update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

// Encrypted at rest, so a copy of the database alone can't make codes. Changing JWT_SECRET makes stored secrets
// unreadable: delete the `user_two_factor` rows then, and everyone sets up again.
const cipherKey = () => crypto.createHash('sha256').update(derived('2fa-secret')).digest();

export function sealSecret(secret: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', cipherKey(), iv);
  const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

export function openSecret(sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', cipherKey(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

/** `secret` is set only while setting up: nothing is stored until the first right code. */
export interface Challenge { userId: string; secret?: string }

export function signChallenge(c: Challenge): string {
  // Longer while setting up: the person may still be installing the app.
  return jwt.sign({ ...c }, derived('login-2fa'), { expiresIn: c.secret ? '20m' : '10m' });
}

export function readChallenge(token: unknown): Challenge | null {
  try {
    const c = jwt.verify(String(token), derived('login-2fa')) as Challenge;
    return typeof c.userId === 'string' ? c : null;
  } catch {
    return null;
  }
}

/** Forgets the phone and its backup codes. The next sign-in shows a new QR code. */
export async function clearTwoFactor(
  target: { id: string; name: string; outletId: string | null },
  actor: { id: string; name: string },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.userTwoFactor.deleteMany({ where: { userId: target.id } });
    if (count === 0) return false;
    await logActivity(tx, {
      outletId: target.outletId, actorId: actor.id, actorName: actor.name, action: 'two_factor_reset',
      targetUserId: target.id, targetName: target.name, summary: 'Reset the authenticator app',
    });
    return true;
  }, { timeout: 20000 });
}

/** Checks an app code or a backup code and uses it up, so neither works twice. Null when it is wrong. */
export async function useCode(userId: string, code: string): Promise<'app' | 'backup' | null> {
  const row = await prisma.userTwoFactor.findUnique({ where: { userId } });
  if (!row) return null;
  if (/^\d{6}$/.test(code)) {
    const step = matchTotp(openSecret(row.secret), code, Date.now());
    if (step === null) return null;
    const claimed = await prisma.userTwoFactor.updateMany({ where: { userId, lastStep: { lt: step } }, data: { lastStep: step } });
    return claimed.count === 1 ? 'app' : null;
  }
  const hash = hashBackupCode(code);
  const used = await prisma.$executeRaw`
    UPDATE "user_two_factor" SET "backupCodes" = array_remove("backupCodes", ${hash})
    WHERE "userId" = ${userId} AND ${hash} = ANY("backupCodes")`;
  return used === 1 ? 'backup' : null;
}
