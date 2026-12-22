/**
 * Settings Zod Validation Schemas
 */

import { z } from 'zod';
import { normalizeCrmConfigInput, validateCrmConfig } from '../crm/crm.helpers.js';

export const updateSettingsSchema = z.object({
  restaurantName: z.string().trim().min(1, 'Business name is required').max(100).optional(),
  currency: z.string().trim().min(1, 'Currency is required').max(10).optional(),
  taxRate: z.coerce.number().min(0).max(100).optional(),
  taxName: z.string().max(20).optional(),
  phone: z.string().max(20).optional().nullable(),
  email: z.string().email().max(100).optional().nullable(),
  address: z.string().optional().nullable(),
  receiptHeader: z.string().optional().nullable(),
  tableManagement: z.boolean().optional(),
  onlineOrders: z.boolean().optional(),
  reservations: z.boolean().optional(),
  selfOrderConfig: z.record(z.any()).optional(),
  websiteConfig: z.record(z.any()).optional(),
  reservationConfig: z.record(z.any()).optional(),
  shiftConfig: z.record(z.any()).optional(),
  // {} resets the branch to the defaults; anything else must be a full valid rule set, stored without extra keys.
  crmConfig: z.record(z.any()).superRefine((v, ctx) => {
    if (Object.keys(v).length === 0) return;
    const problem = validateCrmConfig(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  }).transform(normalizeCrmConfigInput).optional(),
  graceMinutes: z.coerce.number().min(10).max(30).optional(),
  // Not coerced: null means "no alert", and coercing would turn it into 0.
  discountAlertPercent: z.number().int().min(0).max(99).nullable().optional(),
  paymentMethods: z.array(z.string().trim().min(1)).optional(),
});

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;
