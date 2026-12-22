/**
 * Accounts nobody used for 30 days are suspended (client PDF "Users and security").
 * There is no timer: the check runs when the account signs in and when Users & access loads its list.
 * `User.lastSeenAt` is the clock. `authenticate` moves it on any request and switching an account on restarts it.
 * A Super Admin is never suspended here, so the owner can't be locked out.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { logActivity } from './user.activity.js';

export const UNUSED_DAYS = 30;

export function unusedWhere(now: Date, userId?: string): Prisma.UserWhereInput {
  return {
    ...(userId && { id: userId }),
    status: 'active',
    role: { not: 'SUPER_ADMIN' },
    lastSeenAt: { lt: new Date(now.getTime() - UNUSED_DAYS * 86_400_000) },
  };
}

/** Suspends unused accounts (all, or just one) and returns how many it suspended. */
export async function suspendUnusedAccounts(userId?: string): Promise<number> {
  const where = unusedWhere(new Date(), userId);
  const unused = await prisma.user.findMany({ where, select: { id: true, name: true, outletId: true } });
  let suspended = 0;
  for (const u of unused) {
    await prisma.$transaction(async (tx) => {
      // Re-checked in the update, so two people opening the page at once write one activity row.
      const claimed = await tx.user.updateMany({ where: { ...where, id: u.id }, data: { status: 'inactive' } });
      if (claimed.count !== 1) return;
      await logActivity(tx, {
        outletId: u.outletId, actorId: null, actorName: 'System', action: 'account_suspended',
        targetUserId: u.id, targetName: u.name, summary: `Suspended automatically: not used for ${UNUSED_DAYS} days`,
      });
      suspended++;
    }, { timeout: 20000 });
  }
  return suspended;
}
