import { z } from 'zod';
import { WEBSITE_ORDER_TYPES, WEBSITE_BOOKING_TYPES } from './website.helpers.js';

export const itemSchema = z.object({
  menuItemId: z.string().uuid().optional().nullable(),
  variantId: z.string().uuid().optional().nullable(),
  name: z.string().min(1).max(200),
  qty: z.number().int().min(1).max(50),
  modifierIds: z.array(z.string().uuid()).optional(),
  notes: z.string().max(500).optional().nullable(),
  dealId: z.string().uuid().optional().nullable(),
  dealLineId: z.string().optional().nullable(),
  dealGroupId: z.string().uuid().optional().nullable(),
  dealRole: z.enum(['buy', 'get']).optional().nullable(),
});

export const quoteCartSchema = z.object({
  outletId: z.string().uuid('Invalid outletId'),
  orderType: z.enum(WEBSITE_ORDER_TYPES, { errorMap: () => ({ message: 'type must be Delivery or Take Away' }) }),
  items: z.array(itemSchema).min(1).max(50, 'Cart cannot have more than 50 distinct items'),
  dealCode: z.string().trim().max(20).optional().nullable(),
  // Checkout's phone field, so the quote shows the first-order offer exactly as the order will.
  customerPhone: z.string().trim().max(20).optional(),
  // Loyalty points to spend (whole hundreds). Needs a phone-verified sign-in; the server prices and checks them.
  redeemPoints: z.number().int().min(0).max(1_000_000).optional(),
  // A free item for points (one of the branch's rewards), instead of any other discount.
  rewardId: z.string().uuid().optional(),
});

export const createOrderSchema = quoteCartSchema.extend({
  customerName: z.string().trim().min(1, 'Name is required').max(100),
  customerPhone: z.string().trim().max(20, 'Phone is too long'),
  deliveryAddress: z.string().trim().max(300).optional(),
  deliveryLocation: z.object({ lat: z.number(), lng: z.number() }).optional(),
  specialInstructions: z.string().max(500).optional(),
  clientRequestId: z.string().max(64).optional(),
  paymentChoice: z.enum(['online', 'cash']).optional().default('cash'),
  // "Send as a gift": the address above is the recipient's, and the rider calls them, not the buyer.
  gift: z.object({
    recipientName: z.string().trim().min(2, 'Enter the recipient\'s name').max(100),
    recipientPhone: z.string().trim().min(1, 'Enter the recipient\'s mobile number').max(20),
    message: z.string().trim().max(200, 'The card message can be up to 200 characters').optional(),
  }).optional(),
}).superRefine((data, ctx) => {
  if (data.gift && data.orderType !== 'Delivery') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'A gift is delivered: choose Delivery', path: ['gift'] });
  }
  if (data.orderType === 'Delivery') {
    if (!data.deliveryAddress || data.deliveryAddress.length < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Delivery address is required and must be at least 10 characters',
        path: ['deliveryAddress'],
      });
    }
  }
});

const bookingTypeSchema = z.enum(WEBSITE_BOOKING_TYPES, { errorMap: () => ({ message: 'type must be Dine In, Take Away or Delivery' }) });

// A Take Away / Delivery booking is a future order, so it needs food; Dine In may pre-order or not.
function requireItemsUnlessDineIn(data: { orderType: string; items: unknown[] }, ctx: z.RefinementCtx) {
  if (data.orderType !== 'Dine In' && data.items.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Add at least one item to pre-order', path: ['items'] });
  }
}

export const reservationSchema = z.object({
  outletId: z.string().uuid('Invalid outletId'),
  customerName: z.string().trim().min(1, 'Name is required').max(100),
  customerPhone: z.string().trim().max(20, 'Phone is too long'),
  date: z.string().trim().min(1, 'Date is required'),
  time: z.string().trim().min(1, 'Time is required'),
  guestCount: z.number().int().min(1).max(20).optional().default(1),
  specialRequests: z.string().trim().max(500).optional(),
  orderType: bookingTypeSchema.optional().default('Dine In'),
  items: z.array(itemSchema).max(50, 'Cart cannot have more than 50 distinct items').optional().default([]),
  deliveryAddress: z.string().trim().max(300).optional(),
  deliveryLocation: z.object({ lat: z.number(), lng: z.number() }).optional(),
}).superRefine((data, ctx) => {
  requireItemsUnlessDineIn(data, ctx);
  if (data.orderType === 'Delivery' && (!data.deliveryAddress || data.deliveryAddress.length < 10)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Delivery address is required and must be at least 10 characters',
      path: ['deliveryAddress'],
    });
  }
});

export const quoteReservationSchema = z.object({
  outletId: z.string().uuid('Invalid outletId'),
  orderType: bookingTypeSchema,
  items: z.array(itemSchema).max(50, 'Cart cannot have more than 50 distinct items').optional().default([]),
  // The booking time once picked ("HH:mm" PKT): dishes are checked against their meal type's serving time.
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/,'Invalid time (HH:mm)').optional(),
  // With the time, a dish that must be booked hours ahead is checked against the booking.
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)').optional(),
}).superRefine(requireItemsUnlessDineIn);

// Forgot password (code by email). Firebase's own minimum password length is 6.
export const passwordResetRequestSchema = z.object({
  email: z.string().trim().email('Enter a valid email address').max(254),
});
export const passwordResetVerifySchema = z.object({
  challenge: z.string().min(10).max(1000),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email'),
});
export const passwordResetConfirmSchema = passwordResetVerifySchema.extend({
  password: z.string().min(6, 'Use at least 6 characters').max(128),
});

export const suggestionSchema = z.object({
  text: z.string().trim().min(3, 'Write the dish you would like').max(120),
  outletId: z.string().uuid().optional(),
});

export const EVENT_TYPES = ['Birthday', 'Wedding', 'Corporate', 'Family gathering', 'Milad / Aqeeqah', 'Catering at your venue'] as const;

export const eventInquirySchema = z.object({
  outletId: z.string().uuid('Invalid outletId'),
  eventType: z.enum(EVENT_TYPES, { errorMap: () => ({ message: 'Choose an event type' }) }),
  eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date'),
  guests: z.number().int().min(10, 'At least 10 guests').max(2000, 'At most 2000 guests'),
  venue: z.enum(['at_ovenisto', 'your_venue']),
  name: z.string().trim().min(1, 'Name is required').max(100),
  phone: z.string().trim().max(20, 'Phone is too long'),
  notes: z.string().trim().max(500).optional(),
});
