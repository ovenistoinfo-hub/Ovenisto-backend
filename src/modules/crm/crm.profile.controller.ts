/**
 * CRM profile handlers: a customer's notes, follow-ups (planned calls), tags, offers consent and bookings.
 * Notes and follow-ups belong to the branch that wrote them: a branch user sees only their own branch's,
 * a Super Admin sees all (or the picked branch's). Tags and consent live on the customer, which is chain-wide.
 */
import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveCreateOutlet, resolveOutletScope } from '../../middleware/outletScope.js';
import { usablePhoneDigits } from '../customer/customer.stats.js';
import { normalizeTags } from './crm.helpers.js';

const PKT_MS = 5 * 60 * 60 * 1000;
const pktToday = (): string => new Date(Date.now() + PKT_MS).toISOString().slice(0, 10);
const ymd = (d: Date): string => d.toISOString().slice(0, 10);

async function requireCustomer(id: string) {
  const c = await prisma.customer.findUnique({ where: { id }, select: { id: true, name: true, phone: true } });
  if (!c) throw ApiError.notFound('Customer not found');
  return c;
}

const actor = (req: Request) => ({ id: req.user?.id ?? null, name: req.user?.name || 'Staff' });
const isAdmin = (req: Request) => req.user?.role === 'Admin' || req.user?.role === 'Super Admin';

// ---- notes ----

export const listNotes = asyncHandler(async (req: Request, res: Response) => {
  const customer = await requireCustomer(req.params.id);
  const scope = resolveOutletScope(req);
  const rows = await prisma.customerNote.findMany({
    where: { customerId: customer.id, ...(scope ? { outletId: scope } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  res.json(ApiResponse.success(rows.map((n) => ({ id: n.id, text: n.text, authorName: n.authorName, createdAt: n.createdAt.toISOString(), mine: n.authorId === req.user?.id }))));
});

export const createNote = asyncHandler(async (req: Request, res: Response) => {
  const customer = await requireCustomer(req.params.id);
  const outletId = resolveCreateOutlet(req);
  const who = actor(req);
  const n = await prisma.customerNote.create({
    data: { customerId: customer.id, outletId, authorId: who.id, authorName: who.name, text: req.body.text },
  });
  res.status(201).json(ApiResponse.created({ id: n.id, text: n.text, authorName: n.authorName, createdAt: n.createdAt.toISOString(), mine: true }));
});

export const deleteNote = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const n = await prisma.customerNote.findUnique({ where: { id: req.params.id } });
  if (!n || (scope && n.outletId !== scope)) throw ApiError.notFound('Note not found');
  if (n.authorId !== req.user?.id && !isAdmin(req)) throw ApiError.forbidden('Only the writer or an Admin can delete a note');
  await prisma.customerNote.delete({ where: { id: n.id } });
  res.json(ApiResponse.success(null, 'Note deleted'));
});

// ---- follow-ups ----

const mapFollowUp = (f: { id: string; reason: string; dueDate: Date; status: string; createdByName: string; doneByName: string | null; doneAt: Date | null }, today: string) => {
  const dueDate = ymd(f.dueDate);
  return {
    id: f.id,
    reason: f.reason,
    dueDate,
    status: f.status as 'open' | 'done',
    overdue: f.status === 'open' && dueDate < today,
    createdByName: f.createdByName,
    doneByName: f.doneByName,
    doneAt: f.doneAt ? f.doneAt.toISOString() : null,
  };
};

export const listFollowUps = asyncHandler(async (req: Request, res: Response) => {
  const customer = await requireCustomer(req.params.id);
  const scope = resolveOutletScope(req);
  const rows = await prisma.customerFollowUp.findMany({
    where: { customerId: customer.id, ...(scope ? { outletId: scope } : {}) },
    orderBy: [{ status: 'desc' }, { dueDate: 'asc' }], // open first, soonest first
    take: 200,
  });
  const today = pktToday();
  res.json(ApiResponse.success(rows.map((f) => mapFollowUp(f, today))));
});

export const createFollowUp = asyncHandler(async (req: Request, res: Response) => {
  const customer = await requireCustomer(req.params.id);
  const outletId = resolveCreateOutlet(req);
  const { reason, dueDate } = req.body as { reason: string; dueDate: string };
  const today = pktToday();
  if (dueDate < today) throw ApiError.badRequest('Pick today or a later day');
  if (Date.parse(`${dueDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`) > 365 * 86_400_000) throw ApiError.badRequest('Pick a day within the next year');
  const who = actor(req);
  const f = await prisma.customerFollowUp.create({
    data: { customerId: customer.id, outletId, reason, dueDate: new Date(`${dueDate}T00:00:00.000Z`), createdById: who.id, createdByName: who.name },
  });
  res.status(201).json(ApiResponse.created(mapFollowUp(f, today)));
});

export const updateFollowUp = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const f = await prisma.customerFollowUp.findUnique({ where: { id: req.params.id } });
  if (!f || (scope && f.outletId !== scope)) throw ApiError.notFound('Follow-up not found');
  const status = req.body.status as 'open' | 'done';
  const who = actor(req);
  // A guarded update: a second click (or a second tab) on an already-changed row changes nothing.
  await prisma.customerFollowUp.updateMany({
    where: { id: f.id, status: status === 'done' ? 'open' : 'done' },
    data: status === 'done' ? { status, doneAt: new Date(), doneById: who.id, doneByName: who.name } : { status, doneAt: null, doneById: null, doneByName: null },
  });
  const fresh = await prisma.customerFollowUp.findUniqueOrThrow({ where: { id: f.id } });
  res.json(ApiResponse.success(mapFollowUp(fresh, pktToday())));
});

export const deleteFollowUp = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const f = await prisma.customerFollowUp.findUnique({ where: { id: req.params.id } });
  if (!f || (scope && f.outletId !== scope)) throw ApiError.notFound('Follow-up not found');
  await prisma.customerFollowUp.delete({ where: { id: f.id } });
  res.json(ApiResponse.success(null, 'Follow-up deleted'));
});

// ---- tags and offers consent ----

export const updateProfile = asyncHandler(async (req: Request, res: Response) => {
  const customer = await requireCustomer(req.params.id);
  const { addTag, removeTag, marketingConsent } = req.body as { addTag?: string; removeTag?: string; marketingConsent?: boolean };
  const data: { tags?: string[]; marketingConsent?: boolean; marketingConsentAt?: Date | null } = {};
  if (addTag !== undefined || removeTag !== undefined) {
    // Change one tag against what is stored now, never against what the client last saw.
    const current = (await prisma.customer.findUniqueOrThrow({ where: { id: customer.id }, select: { tags: true } })).tags;
    const kept = removeTag === undefined ? current : current.filter((t) => t.toLowerCase() !== removeTag.toLowerCase());
    const clean = normalizeTags(addTag === undefined ? kept : [...kept, addTag]);
    if (!clean) throw ApiError.badRequest('A customer can have up to 10 tags of 30 characters each');
    data.tags = clean;
  }
  if (marketingConsent !== undefined) {
    data.marketingConsent = marketingConsent;
    data.marketingConsentAt = marketingConsent ? new Date() : null;
  }
  const c = await prisma.customer.update({ where: { id: customer.id }, data, select: { id: true, tags: true, marketingConsent: true, marketingConsentAt: true } });
  res.json(ApiResponse.success({ id: c.id, tags: c.tags, marketingConsent: c.marketingConsent, marketingConsentAt: c.marketingConsentAt ? c.marketingConsentAt.toISOString() : null }));
});

// ---- bookings and event inquiries, found by phone ----

export const listBookings = asyncHandler(async (req: Request, res: Response) => {
  const customer = await requireCustomer(req.params.id);
  const digits = usablePhoneDigits(customer.phone);
  if (!digits) {
    res.json(ApiResponse.success([]));
    return;
  }
  const scope = resolveOutletScope(req);
  // Stored phones are free text ("0300-1234567" or "03001234567"), so ask for both spellings.
  const phones = [digits, digits.length === 11 ? `${digits.slice(0, 4)}-${digits.slice(4)}` : digits];

  const [reservations, events] = await Promise.all([
    prisma.reservation.findMany({
      where: { customerPhone: { in: phones }, ...(scope ? { outletId: scope } : {}) },
      orderBy: { date: 'desc' },
      take: 30,
      select: { id: true, date: true, time: true, guestCount: true, status: true, source: true, orderType: true, bookingType: true },
    }),
    prisma.eventInquiry.findMany({
      where: { phone: { in: phones }, ...(scope ? { outletId: scope } : {}) },
      orderBy: { eventDate: 'desc' },
      take: 30,
      select: { id: true, eventType: true, eventDate: true, guests: true, status: true },
    }),
  ]);

  const rows = [
    ...reservations.map((r) => ({
      kind: 'reservation' as const,
      id: r.id,
      title: r.bookingType === 'table_reservation' ? `Table for ${r.guestCount}` : `${r.orderType} pre-order`,
      date: ymd(r.date),
      time: r.time as string | null,
      source: r.source ?? 'staff',
      status: r.status,
    })),
    ...events.map((e) => ({
      kind: 'event' as const,
      id: e.id,
      title: `${e.eventType} event inquiry · ${e.guests} guests`,
      date: ymd(e.eventDate),
      time: null as string | null,
      source: 'website',
      status: e.status,
    })),
  ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  res.json(ApiResponse.success(rows));
});
