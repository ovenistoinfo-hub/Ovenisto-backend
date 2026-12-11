import { prisma } from '../../config/database.js';
import { normalizePkPhone } from './website.helpers.js';
import { ApiError } from '../../utils/ApiError.js';

export async function getActiveOutlet(outletId: unknown) {
  if (typeof outletId !== 'string') throw ApiError.badRequest('outletId is required');
  const outlet = await prisma.outlet.findUnique({ where: { id: outletId } });
  if (!outlet || !outlet.isActive) throw ApiError.notFound('Outlet not found');
  return outlet;
}

export async function getOutletSettings(outletId: string) {
  const specific = await prisma.settings.findFirst({ where: { outletId } });
  if (specific) return specific;
  const fallback = await prisma.settings.findFirst();
  return fallback;
}

import { PrismaClient } from '@prisma/client';

export async function findOrCreateWebsiteCustomer(prisma: PrismaClient, params: { name: string, phone: string, address?: string | null }) {
  const digits11 = params.phone.replace('-', '');
  let customer = await prisma.customer.findFirst({
    where: { OR: [{ phone: params.phone }, { phone: digits11 }] }
  });

  if (!customer) {
    customer = await prisma.customer.create({
      data: {
        name: params.name,
        phone: params.phone,
        address: params.address || null,
        customerType: 'walk-in'
      }
    });
  }
  return customer;
}

/** No earlier website order (not cancelled) on this account or this phone: the first-order offer applies. */
export async function isFirstWebsiteOrder(prisma: PrismaClient, who: { uid: string; phone?: string | null }) {
  const earlier = await prisma.order.count({
    where: {
      orderSource: 'website',
      status: { not: 'CANCELLED' },
      OR: [{ customerUid: who.uid }, ...(who.phone ? [{ phone: who.phone }] : [])],
    },
  });
  return earlier === 0;
}


/**
 * The Customer row behind a signed-in website account, for loyalty (Rewards page, member-only deals).
 * Only a phone Firebase has verified by SMS counts: matching on a phone someone typed at checkout would let
 * anyone claim another customer's points and tier. Google / email accounts have no verified phone, so no rewards.
 */
export async function findLoyaltyCustomerId(prisma: PrismaClient, verifiedPhoneClaim: unknown): Promise<string | null> {
  const local = normalizePkPhone(verifiedPhoneClaim);
  if (!local) return null;
  const c = await prisma.customer.findFirst({ where: { OR: [{ phone: local }, { phone: local.replace('-', '') }] }, select: { id: true } });
  return c?.id ?? null;
}
