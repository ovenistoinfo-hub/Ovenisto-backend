/**
 * Staff side of the website's extra sections: "Coming soon" dishes, dish suggestions and
 * event / catering inquiries. The public side is in website.controller.ts.
 */
import type { Request, Response } from 'express';
import { prisma } from '../../config/database.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveOutletScope } from '../../middleware/outletScope.js';
import { toVideoEmbedUrl } from './site-content.helpers.js';
import { parseWebsiteContent, type WebsiteContent } from './websiteContent.js';

/** GET /api/site-content/coming-soon — every dish, hidden ones last. */
export const listComingSoon = asyncHandler(async (_req: Request, res: Response) => {
  const dishes = await prisma.comingSoonDish.findMany({
    orderBy: [{ isActive: 'desc' }, { votes: 'desc' }, { createdAt: 'asc' }],
  });
  res.json(ApiResponse.success(dishes));
});

export const createComingSoon = asyncHandler(async (req: Request, res: Response) => {
  const { name, description, image } = req.body as { name: string; description?: string; image?: string };
  const dish = await prisma.comingSoonDish.create({ data: { name, description: description || null, image: image || null } });
  res.status(201).json(ApiResponse.created(dish, 'Dish added'));
});

export const updateComingSoon = asyncHandler(async (req: Request, res: Response) => {
  const { name, description, image, isActive } = req.body as { name?: string; description?: string | null; image?: string | null; isActive?: boolean };
  const existing = await prisma.comingSoonDish.findUnique({ where: { id: req.params.id } });
  if (!existing) throw ApiError.notFound('Dish not found');
  const dish = await prisma.comingSoonDish.update({
    where: { id: existing.id },
    data: {
      ...(name !== undefined && { name }),
      ...(description !== undefined && { description: description || null }),
      ...(image !== undefined && { image: image || null }),
      ...(isActive !== undefined && { isActive }),
    },
  });
  res.json(ApiResponse.success(dish, 'Dish updated'));
});

export const deleteComingSoon = asyncHandler(async (req: Request, res: Response) => {
  const deleted = await prisma.comingSoonDish.deleteMany({ where: { id: req.params.id } });
  if (deleted.count === 0) throw ApiError.notFound('Dish not found');
  res.json(ApiResponse.success(null, 'Dish removed'));
});

/** GET /api/site-content/suggestions — the newest 100 "which dish should we start?" answers. */
export const listSuggestions = asyncHandler(async (_req: Request, res: Response) => {
  const suggestions = await prisma.dishSuggestion.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
  res.json(ApiResponse.success(suggestions));
});

export const deleteSuggestion = asyncHandler(async (req: Request, res: Response) => {
  await prisma.dishSuggestion.deleteMany({ where: { id: req.params.id } });
  res.json(ApiResponse.success(null, 'Suggestion removed'));
});

const toInquiryOut = <T extends { eventDate: Date }>(i: T) => ({ ...i, eventDate: i.eventDate.toISOString().slice(0, 10) });

/** GET /api/site-content/event-inquiries?status= — the branch's newest 200 (Super Admin: every branch). */
export const listEventInquiries = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
  const inquiries = await prisma.eventInquiry.findMany({
    where: { ...(scope ? { outletId: scope } : {}), ...(status ? { status } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const outlets = await prisma.outlet.findMany({
    where: { id: { in: [...new Set(inquiries.map((i) => i.outletId))] } },
    select: { id: true, name: true },
  });
  const names = Object.fromEntries(outlets.map((o) => [o.id, o.name]));
  res.json(ApiResponse.success(inquiries.map((i) => ({ ...toInquiryOut(i), outletName: names[i.outletId] ?? null }))));
});

/** PATCH /api/site-content/event-inquiries/:id { status } — new → contacted → closed. */
export const updateEventInquiry = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveOutletScope(req);
  const existing = await prisma.eventInquiry.findUnique({ where: { id: req.params.id } });
  if (!existing || (scope && existing.outletId !== scope)) throw ApiError.notFound('Inquiry not found');
  const updated = await prisma.eventInquiry.update({ where: { id: existing.id }, data: { status: req.body.status } });
  res.json(ApiResponse.success(toInquiryOut(updated), 'Inquiry updated'));
});

/** A kitchen post as both the staff app and the website read it. */
export const toKitchenPostOut = <T extends { videoUrl: string | null }>(p: T) => ({ ...p, videoEmbedUrl: toVideoEmbedUrl(p.videoUrl) });

type KitchenPostBody = { title?: string; body?: string | null; images?: string[]; videoUrl?: string | null; isPublished?: boolean };

/** GET /api/site-content/kitchen-posts — every post, newest first (drafts included). */
export const listKitchenPosts = asyncHandler(async (_req: Request, res: Response) => {
  const posts = await prisma.kitchenPost.findMany({ orderBy: { createdAt: 'desc' } });
  res.json(ApiResponse.success(posts.map(toKitchenPostOut)));
});

export const createKitchenPost = asyncHandler(async (req: Request, res: Response) => {
  const { title, body, images, videoUrl, isPublished } = req.body as KitchenPostBody;
  const post = await prisma.kitchenPost.create({
    data: { title: title!, body: body || null, images: images ?? [], videoUrl: videoUrl || null, isPublished: isPublished ?? true },
  });
  res.status(201).json(ApiResponse.created(toKitchenPostOut(post), 'Post added'));
});

export const updateKitchenPost = asyncHandler(async (req: Request, res: Response) => {
  const { title, body, images, videoUrl, isPublished } = req.body as KitchenPostBody;
  const existing = await prisma.kitchenPost.findUnique({ where: { id: req.params.id } });
  if (!existing) throw ApiError.notFound('Post not found');
  const post = await prisma.kitchenPost.update({
    where: { id: existing.id },
    data: {
      ...(title !== undefined && { title }),
      ...(body !== undefined && { body: body || null }),
      ...(images !== undefined && { images }),
      ...(videoUrl !== undefined && { videoUrl: videoUrl || null }),
      ...(isPublished !== undefined && { isPublished }),
    },
  });
  res.json(ApiResponse.success(toKitchenPostOut(post), 'Post updated'));
});

export const deleteKitchenPost = asyncHandler(async (req: Request, res: Response) => {
  const deleted = await prisma.kitchenPost.deleteMany({ where: { id: req.params.id } });
  if (deleted.count === 0) throw ApiError.notFound('Post not found');
  res.json(ApiResponse.success(null, 'Post removed'));
});

/** GET /api/site-content/website — logo and hero, chain-wide. */
export const getWebsiteContent = asyncHandler(async (_req: Request, res: Response) => {
  const row = await prisma.siteContent.findUnique({ where: { id: 'website' } });
  res.json(ApiResponse.success(parseWebsiteContent(row?.data)));
});

export const updateWebsiteContent = asyncHandler(async (req: Request, res: Response) => {
  const row = await prisma.siteContent.findUnique({ where: { id: 'website' } });
  // Keys this page doesn't edit (later sections) are kept.
  const data = { ...((row?.data as Record<string, unknown> | undefined) ?? {}), ...(req.body as WebsiteContent) };
  await prisma.siteContent.upsert({ where: { id: 'website' }, create: { id: 'website', data }, update: { data } });
  res.json(ApiResponse.success(parseWebsiteContent(data), 'Website updated'));
});
