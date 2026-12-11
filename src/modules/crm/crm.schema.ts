import { z } from 'zod';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Not a real date');

export const createNoteSchema = z.object({
  text: z.string().trim().min(1, 'Write something first').max(1000, 'A note can be 1,000 characters at most'),
});

export const createFollowUpSchema = z.object({
  reason: z.string().trim().min(1, 'Say what the call is about').max(200, 'Keep the reason under 200 characters'),
  dueDate: ymd,
});

export const updateFollowUpSchema = z.object({
  status: z.enum(['open', 'done']),
});

export const updateProfileSchema = z
  .object({
    // One tag at a time, so two staff members editing the same customer never overwrite each other's list.
    addTag: z.string().trim().min(1).max(30, 'A tag can be 30 characters at most').optional(),
    removeTag: z.string().trim().min(1).max(30).optional(),
    marketingConsent: z.boolean().optional(),
  })
  .refine((v) => v.addTag !== undefined || v.removeTag !== undefined || v.marketingConsent !== undefined, 'Nothing to update');
