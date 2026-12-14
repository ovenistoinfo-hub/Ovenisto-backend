/**
 * Order & Kitchen Routes
 * Phase 5: Orders & POS
 */

import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import {
  getOrders, getOrdersSummary, getOrder, createOrder, updateOrder, updateOrderStatus, updateOrderKitchenStatus, deleteOrder,
  acceptOrder, rejectOrder, validateCoupon,
  getKitchens, createKitchen, updateKitchen, deleteKitchen,
} from './order.controller.js';
import { SALES_ROLES } from './order.access.js';
import { createCancellationRequest } from '../cancellation-requests/cancellation-request.controller.js';

const adminRoles = ['Super Admin', 'Admin', 'Manager'];
const posRoles = ['Super Admin', 'Admin', 'Manager', 'Cashier', 'Waiter', 'Floor Manager'];
const kitchenRoles = [
  'Super Admin', 'Admin', 'Manager', 'Cashier',
  'Kitchen Staff', 'Kitchen Manager', 'Waiter', 'Floor Manager',
];

// ── Orders router ──
export const ordersRouter = Router();
// Riders see only delivery orders that are theirs or unclaimed (order.controller.ts).
ordersRouter.get('/', authenticate, getOrders);
// Registered before /:id -- otherwise Express would match "summary" as an :id value.
ordersRouter.get('/summary', authenticate, authorize(SALES_ROLES), getOrdersSummary);
ordersRouter.get('/:id', authenticate, getOrder);
ordersRouter.post('/', authenticate, authorize(posRoles), createOrder);
ordersRouter.post('/validate-coupon', authenticate, authorize(posRoles), validateCoupon);
ordersRouter.put('/:id/status', authenticate, authorize(kitchenRoles), updateOrderStatus);
ordersRouter.put('/:id/kitchen-status', authenticate, authorize(kitchenRoles), updateOrderKitchenStatus);
ordersRouter.post('/:id/accept', authenticate, authorize([...posRoles, 'Delivery Manager']), acceptOrder);
ordersRouter.post('/:id/reject', authenticate, authorize([...posRoles, 'Delivery Manager']), rejectOrder);
// Legacy aliases for POS backwards compatibility
ordersRouter.post('/:id/accept-self-order', authenticate, authorize(posRoles), acceptOrder);
ordersRouter.post('/:id/reject-self-order', authenticate, authorize(posRoles), rejectOrder);
ordersRouter.post('/:id/cancellation-requests', authenticate, authorize(kitchenRoles), createCancellationRequest);
ordersRouter.put('/:id', authenticate, authorize(posRoles), updateOrder);
ordersRouter.delete('/:id', authenticate, authorize(adminRoles), deleteOrder);

// ── Kitchens router ──
export const kitchensRouter = Router();
kitchensRouter.get('/', authenticate, getKitchens);
kitchensRouter.post('/', authenticate, authorize(adminRoles), createKitchen);
kitchensRouter.put('/:id', authenticate, authorize(adminRoles), updateKitchen);
kitchensRouter.delete('/:id', authenticate, authorize(adminRoles), deleteKitchen);
