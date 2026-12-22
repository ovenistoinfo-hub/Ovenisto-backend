/** Writes one activity log row. Pass the transaction client so the log and the change commit together. */
import type { Prisma } from '@prisma/client';
import { parseDateRange } from '../reports/reports.helpers.js';

const PROBLEM_ACTIONS = ['login_failed', 'login_blocked'];

/** The Activity list's filters. `from`/`to` are PKT dates; an unknown `type` filters nothing. */
export function activityWhere(q: { from?: unknown; to?: unknown; type?: unknown }): Prisma.ActivityLogWhereInput {
  const where: Prisma.ActivityLogWhereInput = {};
  if (typeof q.from === 'string' && typeof q.to === 'string' && q.from && q.to) {
    where.createdAt = parseDateRange(q.from, q.to);
  }
  if (q.type === 'signins') where.action = 'login';
  if (q.type === 'problems') where.action = { in: PROBLEM_ACTIONS };
  if (q.type === 'changes') where.action = { notIn: ['login', ...PROBLEM_ACTIONS] };
  return where;
}

export interface ActivityEntry {
  outletId: string | null;
  actorId: string | null;
  actorName: string;
  action: string;
  targetUserId?: string | null;
  targetName?: string | null;
  summary: string;
}

export function logActivity(db: Prisma.TransactionClient, e: ActivityEntry) {
  return db.activityLog.create({
    data: {
      outletId: e.outletId,
      actorId: e.actorId,
      actorName: e.actorName.slice(0, 100),
      action: e.action,
      targetUserId: e.targetUserId ?? null,
      targetName: e.targetName?.slice(0, 100) ?? null,
      summary: e.summary.slice(0, 300),
    },
  });
}
