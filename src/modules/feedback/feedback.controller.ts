import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../utils/ApiError.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { giveFeedbackPoints, loadLoyaltyConfig } from '../loyalty/loyalty.service.js';
import { logActivity } from '../users/user.activity.js';
import {
  FEEDBACK_POINTS, canApprove, feedbackBlock, isComplaint, needsApproval, reasonText, type ActionInput, type FeedbackInput,
} from './feedback.rules.js';

const DAY_MS = 86_400_000;
const SUMMARY_DAYS = 30;

const include = {
  order: {
    select: {
      id: true, orderNumber: true, type: true, total: true, customerId: true, customerName: true, phone: true, createdAt: true,
      rider: { select: { name: true } },
    },
  },
  outlet: { select: { name: true } },
  actions: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.OrderFeedbackInclude;

const toView = (f: Prisma.OrderFeedbackGetPayload<{ include: typeof include }>) => ({
  id: f.id, overall: f.overall, delivery: f.delivery, items: f.items, reasons: f.reasons, reasonText: reasonText(f.reasons),
  comment: f.comment, pointsGiven: f.pointsGiven, status: f.status, createdAt: f.createdAt, outletName: f.outlet?.name ?? null,
  order: { ...f.order, total: Number(f.order.total), type: f.order.type === 'DELIVERY' ? 'Delivery' : 'Take Away', rider: f.order.rider?.name ?? null },
  actions: f.actions.map((a) => ({ ...a, cost: Number(a.cost) })),
});

/** POST /website/orders/:id/feedback — the signed-in customer rates their own completed order, once. */
export const createFeedback = asyncHandler(async (req: Request, res: Response) => {
  const body = req.body as FeedbackInput;
  const uid = res.locals.customerUid as string;
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, customerUid: uid, orderSource: 'website' },
    include: { items: { where: { status: 'active' }, select: { id: true, name: true } }, feedback: { select: { id: true } } },
  });
  if (!order) throw ApiError.notFound('Order not found');
  const block = feedbackBlock({ status: order.status, createdAt: order.createdAt, given: !!order.feedback });
  if (block) throw ApiError.badRequest(block);

  // Names come from the order, never from the browser. A pickup has no delivery to rate.
  const liked = new Map(body.items.map((i) => [i.orderItemId, i.liked]));
  const items = order.items.filter((i) => liked.has(i.id)).map((i) => ({ orderItemId: i.id, name: i.name, liked: liked.get(i.id)! }));
  const delivery = order.type === 'DELIVERY' ? body.delivery ?? null : null;
  const complaint = isComplaint({ ...body, delivery, items });
  const customerId = order.customerId;
  const points = customerId && (await loadLoyaltyConfig(order.outletId)).enabled ? FEEDBACK_POINTS : 0;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.orderFeedback.create({
        data: {
          orderId: order.id, outletId: order.outletId, overall: body.overall, delivery, items, reasons: [...new Set(body.reasons)],
          comment: body.comment || null, pointsGiven: points, status: complaint ? 'new' : 'none',
        },
      });
      if (points > 0) await giveFeedbackPoints(tx, { id: order.id, orderNumber: order.orderNumber, customerId: customerId! }, points);
    }, { timeout: 20000 });
  } catch (e) {
    // Two taps: the unique orderId lets only the first one through.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw ApiError.badRequest('You have already rated this order');
    throw e;
  }
  res.status(201).json(ApiResponse.created({ pointsGiven: points, complaint }, 'Thank you for your feedback'));
});

/** GET /api/feedback — the newest 200 of the last 30 days, every open complaint however old, and the month's figures. */
export const listFeedback = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const branch = scope ? { outletId: scope } : {};
  const since = new Date(Date.now() - SUMMARY_DAYS * DAY_MS);
  const recent = { ...branch, createdAt: { gte: since } };
  const open = { ...branch, status: { in: ['new', 'awaiting_approval'] } };
  const [openRows, recentRows, average, reasons, given] = await Promise.all([
    prisma.orderFeedback.findMany({ where: open, include, orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.orderFeedback.findMany({ where: { ...recent, status: { in: ['none', 'resolved'] } }, include, orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.orderFeedback.aggregate({ where: recent, _avg: { overall: true }, _count: true }),
    prisma.orderFeedback.findMany({ where: { ...recent, reasons: { isEmpty: false } }, select: { reasons: true } }),
    prisma.feedbackAction.aggregate({ where: { decision: 'approved', decidedAt: { gte: since }, feedback: branch }, _sum: { cost: true } }),
  ]);
  const counts = new Map<string, number>();
  for (const r of reasons.flatMap((x) => x.reasons)) counts.set(r, (counts.get(r) ?? 0) + 1);
  res.json(ApiResponse.success({
    summary: {
      days: SUMMARY_DAYS,
      count: average._count,
      average: average._avg.overall === null ? null : Math.round(average._avg.overall * 10) / 10,
      compensation: Math.round(Number(given._sum.cost ?? 0)),
      reasons: [...counts].map(([key, count]) => ({ key, label: reasonText([key]), count })).sort((a, b) => b.count - a.count),
    },
    rows: [...openRows, ...recentRows].map(toView),
  }));
});

async function findInScope(req: Request) {
  const scope = resolveOutletScope(req);
  const f = await prisma.orderFeedback.findFirst({ where: { id: req.params.id, ...(scope ? { outletId: scope } : {}) }, include });
  if (!f) throw ApiError.notFound('Feedback not found');
  return f;
}
const sendOne = async (res: Response, id: string, message: string) =>
  res.json(ApiResponse.success(toView(await prisma.orderFeedback.findUniqueOrThrow({ where: { id }, include })), message));

/** Moves it on only if nobody else did in the meantime. */
async function move(tx: Prisma.TransactionClient, id: string, from: string, to: string) {
  const r = await tx.orderFeedback.updateMany({ where: { id, status: from }, data: { status: to } });
  if (r.count === 0) throw ApiError.badRequest('Someone else has just updated this complaint. Refresh the page.');
}

/** POST /api/feedback/:id/actions — what was done about a complaint. Compensation by a Manager waits for the Admin. */
export const addAction = asyncHandler(async (req: Request, res: Response) => {
  const f = await findInScope(req);
  const body = req.body as ActionInput;
  const me = req.user!;
  if (f.status !== 'new') throw ApiError.badRequest(f.status === 'awaiting_approval' ? 'This is already waiting for approval' : 'This feedback is not an open complaint');
  const wait = needsApproval(body.kind, me.role);
  const cost = body.kind === 'call' ? 0 : body.cost;
  await prisma.$transaction(async (tx) => {
    await move(tx, f.id, 'new', wait ? 'awaiting_approval' : 'resolved');
    await tx.feedbackAction.create({
      data: {
        feedbackId: f.id, kind: body.kind, note: body.note, cost, byId: me.id, byName: me.name ?? 'Staff',
        ...(wait ? {} : { decision: 'approved', decidedById: me.id, decidedByName: me.name ?? 'Staff', decidedAt: new Date() }),
      },
    });
    await logActivity(tx, {
      outletId: f.outletId, actorId: me.id, actorName: me.name ?? 'Staff', action: 'complaint',
      summary: `${wait ? 'Asked to give' : cost > 0 ? 'Gave' : 'Settled'}${cost > 0 ? ` Rs. ${cost.toLocaleString('en-US')} for` : ''} the complaint on ${f.order.orderNumber}: ${body.note}`,
    });
  });
  await sendOne(res, f.id, wait ? 'Sent to the Admin for approval' : 'Complaint settled');
});

/** POST /api/feedback/:id/decision — the Admin approves or refuses the compensation. Refused: the complaint is open again. */
export const decideAction = asyncHandler(async (req: Request, res: Response) => {
  const me = req.user!;
  if (!canApprove(me.role)) throw ApiError.forbidden('Only the branch Admin can approve this');
  const f = await findInScope(req);
  const { approve, note } = req.body as { approve: boolean; note?: string };
  const ask = f.actions.find((a) => a.decision === 'pending');
  if (f.status !== 'awaiting_approval' || !ask) throw ApiError.badRequest('Nothing is waiting for approval here');
  await prisma.$transaction(async (tx) => {
    await move(tx, f.id, 'awaiting_approval', approve ? 'resolved' : 'new');
    await tx.feedbackAction.update({
      where: { id: ask.id },
      data: { decision: approve ? 'approved' : 'rejected', decidedById: me.id, decidedByName: me.name ?? 'Admin', decisionNote: note || null, decidedAt: new Date() },
    });
    await logActivity(tx, {
      outletId: f.outletId, actorId: me.id, actorName: me.name ?? 'Admin', action: 'complaint',
      summary: `${approve ? 'Approved' : 'Refused'} Rs. ${Number(ask.cost).toLocaleString('en-US')} for the complaint on ${f.order.orderNumber}, asked by ${ask.byName}`,
    });
  });
  await sendOne(res, f.id, approve ? 'Approved' : 'Refused. The complaint is open again.');
});
