/** Order feedback: what a customer may send, what counts as a complaint, and who may settle it. Pure, so it is tested without a database. */
import { z } from 'zod';

/** Same for a bad and a good rating: points are for the feedback, never for five stars. */
export const FEEDBACK_POINTS = 50;
export const FEEDBACK_DAYS = 7;

export const FEEDBACK_REASONS = {
  cold: 'Food was cold',
  late: 'Came late',
  packing: 'Bad packing',
  small_portion: 'Portion too small',
  wrong_item: 'Wrong or missing item',
  taste: "Didn't like the taste",
  rude: 'Staff or rider behaviour',
} as const;
type Reason = keyof typeof FEEDBACK_REASONS;

export const reasonText = (keys: string[]) => keys.map((k) => FEEDBACK_REASONS[k as Reason] ?? k).join(', ');

const stars = z.number().int().min(1, 'Pick 1 to 5 stars').max(5, 'Pick 1 to 5 stars');

export const feedbackSchema = z.object({
  overall: stars,
  delivery: stars.nullish(),
  items: z.array(z.object({ orderItemId: z.string().uuid(), liked: z.boolean() })).max(100).default([]),
  reasons: z.array(z.enum(Object.keys(FEEDBACK_REASONS) as [Reason, ...Reason[]])).max(10).default([]),
  comment: z.string().trim().max(500, 'At most 500 characters').optional(),
});
export type FeedbackInput = z.infer<typeof feedbackSchema>;

/** Needs someone from the branch: 1-2 stars, a dish marked "Not good", or a problem ticked. */
export function isComplaint(f: Pick<FeedbackInput, 'overall' | 'delivery' | 'items' | 'reasons'>): boolean {
  return f.overall <= 2 || (f.delivery != null && f.delivery <= 2) || f.reasons.length > 0 || f.items.some((i) => !i.liked);
}

/** Why this order can't be rated (now), or null when it can. */
export function feedbackBlock(order: { status: string; createdAt: Date; given: boolean }, now = new Date()): string | null {
  if (order.given) return 'You have already rated this order';
  if (order.status !== 'COMPLETED') return 'You can rate an order once you have received it';
  if (+now - +order.createdAt > FEEDBACK_DAYS * 86_400_000) return `An order can be rated for ${FEEDBACK_DAYS} days`;
  return null;
}

/** `call` costs nothing; the others are compensation and need a cost. */
export const actionSchema = z.object({
  kind: z.enum(['call', 'refund', 'free_item', 'discount']),
  note: z.string().trim().min(3, 'Write what was done').max(300),
  cost: z.number().min(0).max(100_000).default(0),
}).refine((a) => a.kind === 'call' || a.cost > 0, { message: 'Write what it costs the branch', path: ['cost'] });
export type ActionInput = z.infer<typeof actionSchema>;

export const decisionSchema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(300).optional(),
});

/** The branch Admin (and the Super Admin) approve compensation. A Manager only asks for it. */
export const canApprove = (role: string) => role === 'Admin' || role === 'Super Admin';
export const needsApproval = (kind: ActionInput['kind'], role: string) => kind !== 'call' && !canApprove(role);
