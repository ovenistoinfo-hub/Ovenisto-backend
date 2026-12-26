/**
 * Customer Controller — Phase 6
 */
import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { parseDateRange } from '../reports/reports.helpers.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { segmentOf, isSegment } from '../crm/crm.helpers.js';
import { loyaltyBadges } from '../loyalty/loyalty.service.js';
import { loadCrmConfig } from '../crm/crm.service.js';
import { dedupeCustomers, getCustomerStatsMap, pickCustomerStat } from './customer.stats.js';

export { pickCustomerStat };


function formatPakistaniPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('92') && digits.length === 12) {
    digits = '0' + digits.slice(2);
  }
  if (digits.length === 11) {
    return `${digits.slice(0, 4)}-${digits.slice(4)}`;
  }
  return String(phone).trim();
}

function validateAndFormatPhone(phone: string | null | undefined, required = false): string | null {
  if (!phone || !String(phone).trim()) {
    if (required) throw new ApiError('Phone number is required', 400);
    return null;
  }
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('92') && digits.length === 12) {
    digits = '0' + digits.slice(2);
  }
  if (digits.length !== 11) {
    throw new ApiError('Phone number must be exactly 11 digits (e.g. 0300-1234567)', 400);
  }
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}

function mapCustomerWithStats(c: any, statsMap?: Record<string, any>, periodActive = false) {
  const stat = pickCustomerStat(c, statsMap);

  const formattedPhone = formatPakistaniPhone(c.phone);

  // When a period filter is active, a customer with no matching stat had zero orders in that
  // window -- show 0, never fall back to their lifetime totals (that would misreport the period).
  return {
    ...c,
    phone: formattedPhone || c.phone,
    totalOrders: stat ? stat.totalOrders : (periodActive ? 0 : (c.totalOrders || 0)),
    totalSpent: stat ? Math.round(stat.totalSpent) : (periodActive ? 0 : Number(c.totalSpent || 0)),
    outstandingDue: stat ? Math.round(stat.outstandingDue) : (periodActive ? 0 : Number(c.outstandingDue || 0)),
  };
}

export const getCustomers = asyncHandler(async (req: Request, res: Response) => {
  const { search, customerType, segment, page = '1', limit = '100', from, to } = req.query as Record<string, string>;
  if (segment && !isSegment(segment)) throw new ApiError('Unknown customer group', 400);
  const skip = (Number(page) - 1) * Number(limit);

  const where: any = {};
  if (search) {
    const cleanSearch = search.replace(/\D/g, '');
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      // Phones are stored as 0300-1234567, so a digits-only search also tries the dashed form.
      ...(cleanSearch.length >= 3
        ? [
            { phone: { contains: cleanSearch } },
            { phone: { contains: search } },
            ...(cleanSearch.length > 4 ? [{ phone: { contains: `${cleanSearch.slice(0, 4)}-${cleanSearch.slice(4)}` } }] : []),
          ]
        : [{ phone: { contains: search, mode: 'insensitive' as const } }]),
      { email: { contains: search, mode: 'insensitive' } },
    ];
  }
  if (customerType) where.customerType = customerType;

  // Optional activity-window filter (Customers.tsx's date-range bar) -- when set, only customers with at least one
  // order in that window are shown, and their Orders/Total Spent/Due reflect that window, not lifetime.
  const periodActive = Boolean(from || to);
  const range = periodActive ? parseDateRange(from, to) : null;

  // Branch users see the customers who ordered at their branch (Super Admin: everyone, or the picked branch).
  const scope = resolveOutletScope(req);
  const config = await loadCrmConfig(scope);
  const now = new Date();

  const [data, lifetimeMap, windowMap] = await Promise.all([
    prisma.customer.findMany({ where, orderBy: { name: 'asc' } }),
    getCustomerStatsMap(undefined, undefined, scope),
    range ? getCustomerStatsMap(range.gte, range.lte, scope) : Promise.resolve(null),
  ]);
  const statsMap = windowMap ?? lifetimeMap;

  let uniqueList = dedupeCustomers(data);
  // A customer added at this branch but with no order yet is still shown (createCustomer stamps outletId).
  if (scope) uniqueList = uniqueList.filter((c) => c.outletId === scope || pickCustomerStat(c, lifetimeMap));
  if (windowMap) uniqueList = uniqueList.filter((c) => (pickCustomerStat(c, windowMap)?.totalOrders ?? 0) > 0);

  // The group always comes from the lifetime stats, even when the table shows a date window.
  const rows = uniqueList
    .map((c) => ({ c, group: segmentOf(pickCustomerStat(c, lifetimeMap), now, config) }))
    .filter((r) => !segment || r.group === segment);

  const total = rows.length;
  const pagedList = rows.slice(skip, skip + Number(limit));
  const badges = await loyaltyBadges(pagedList.map((r) => r.c.id), scope);

  return res.json(ApiResponse.paginated(
    pagedList.map((r) => ({ ...mapCustomerWithStats(r.c, statsMap, periodActive), segment: r.group, loyalty: badges.get(r.c.id) ?? null })),
    Number(page), Number(limit), total
  ));
});

export const getCustomer = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const [c, statsMap, config] = await Promise.all([
    prisma.customer.findUnique({ where: { id: req.params.id } }),
    getCustomerStatsMap(undefined, undefined, scope),
    loadCrmConfig(scope),
  ]);
  if (!c) throw new ApiError('Customer not found', 404);
  const badge = (await loyaltyBadges([c.id], scope)).get(c.id) ?? null;
  return res.json(ApiResponse.success({
    ...mapCustomerWithStats(c, statsMap),
    segment: segmentOf(pickCustomerStat(c, statsMap), new Date(), config),
    loyalty: badge,
  }));
});

/** Corporate opens corporate deals, so staff who only sell can't hand it out. */
const assertMaySetCorporate = (req: Request): void => {
  if (!['Super Admin', 'Admin', 'Manager'].includes(req.user?.role ?? '')) {
    throw ApiError.forbidden('Only a Manager or Admin can change who is a Corporate customer');
  }
};

export const createCustomer = asyncHandler(async (req: Request, res: Response) => {
  const { name, phone, email, address, customerType } = req.body;
  if (customerType === 'corporate') assertMaySetCorporate(req);
  if (!name) throw new ApiError('Name is required', 400);

  const formattedPhone = phone ? validateAndFormatPhone(phone, false) : null;
  const cleanPhone = formattedPhone ? formattedPhone.replace(/\D/g, '') : '';
  const isDummyPhone = !cleanPhone || cleanPhone === '00000000000' || cleanPhone === '11111111111' || cleanPhone === '12345678901';

  let existing = null;
  if (!isDummyPhone && cleanPhone.length >= 7) {
    existing = await prisma.customer.findFirst({
      where: {
        OR: [
          { phone: { contains: cleanPhone } },
          { phone: { equals: formattedPhone || '' } },
        ],
      },
    });
  }

  if (!existing && name.trim()) {
    existing = await prisma.customer.findFirst({
      where: {
        name: { equals: name.trim(), mode: 'insensitive' },
      },
    });
  }

  if (existing) {
    const updated = await prisma.customer.update({
      where: { id: existing.id },
      // An already-known customer is only completed, never overwritten: the cashier may not see who they are
      // (another branch's customer), and renaming them from a POS form would change them everywhere. Edit via PUT.
      data: {
        name: existing.name || name.trim(),
        phone: existing.phone || formattedPhone,
        email: existing.email || (email ? email.trim() : null),
        address: existing.address || (address ? address.trim() : null),
        customerType: existing.customerType || customerType,
      },
    });
    return res.status(200).json(ApiResponse.success(mapCustomerWithStats(updated), 'Customer updated'));
  }

  const c = await prisma.customer.create({
    data: {
      name: name.trim(),
      phone: formattedPhone,
      email: email ? email.trim() : null,
      address: address ? address.trim() : null,
      customerType: customerType || 'walk-in',
      outletId: resolveOutletScope(req), // the branch that added them, so they show there before a first order
    },
  });
  return res.status(201).json(ApiResponse.created(mapCustomerWithStats(c), 'Customer created'));
});

export const updateCustomer = asyncHandler(async (req: Request, res: Response) => {
  const { name, phone, email, address, customerType } = req.body;
  const formattedPhone = phone !== undefined ? (phone ? validateAndFormatPhone(phone, false) : null) : undefined;
  if (customerType !== undefined) {
    const current = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { customerType: true } });
    if (current && (current.customerType === 'corporate') !== (customerType === 'corporate')) assertMaySetCorporate(req);
  }
  const c = await prisma.customer.update({
    where: { id: req.params.id },
    data: {
      name,
      phone: formattedPhone,
      email,
      address,
      customerType,
    },
  });
  return res.json(ApiResponse.success(mapCustomerWithStats(c), 'Customer updated'));
});

export const deleteCustomer = asyncHandler(async (req: Request, res: Response) => {
  await prisma.customer.delete({ where: { id: req.params.id } });
  return res.json(ApiResponse.success(null, 'Customer deleted'));
});
