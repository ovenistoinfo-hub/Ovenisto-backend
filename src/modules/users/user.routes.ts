/**
 * User Routes
 * GET    /api/users      - List all users (Admin+)
 * GET    /api/users/:id  - Get single user (Admin+)
 * POST   /api/users      - Create user (Admin+)
 * PUT    /api/users/:id  - Update user (Admin+)
 * POST   /api/users/:id/two-factor/reset - Forget a lost phone (rank rule: in practice Super Admin for an Admin)
 * Accounts are never deleted: suspend with PUT { status: 'inactive' }.
 * GET    /api/users/approvals              - Account approval requests (Super Admin all, Admin/Manager own branch)
 * POST   /api/users/approvals/:id/decide   - Approve or reject (Super Admin; Admin own branch)
 * GET    /api/users/online                 - Ids of staff whose app is open now (Manager+; own branch)
 * GET    /api/users/activity               - Account activity log (Super Admin, Admin)
 */

import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { createUserSchema, updateUserSchema, userQuerySchema } from '../auth/auth.schema.js';
import {
  getUsers,
  getUser,
  createUser,
  updateUser,
  resetTwoFactor,
  getUnlinkedEmployees,
  getStaffPicker,
  getOnlineUsers,
  listApprovals,
  decideApproval,
  listActivity,
} from './user.controller.js';

const decideSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().max(200).optional(),
});

const router = Router();

// Roles that can initiate/approve an order cancellation request — same set as the
// orders module's kitchenRoles, since the staff-picker feeds those dropdowns.
const cancellationStaffRoles = [
  'Super Admin', 'Admin', 'Manager', 'Cashier',
  'Kitchen Staff', 'Kitchen Manager', 'Waiter', 'Floor Manager',
];

// All user routes require authenticate
router.use(authenticate);

router.get('/staff-picker', authorize(cancellationStaffRoles), getStaffPicker);
router.get('/unlinked-employees', authorize(['Super Admin', 'Admin', 'Manager']), getUnlinkedEmployees);
router.get('/', authorize(['Super Admin', 'Admin', 'Manager']), validateRequest({ query: userQuerySchema }), getUsers);
router.post('/', authorize(['Super Admin', 'Admin', 'Manager']), validateRequest({ body: createUserSchema }), createUser);

router.get('/online', authorize(['Super Admin', 'Admin', 'Manager']), getOnlineUsers);
// Registered before /:id so "approvals" and "activity" are never read as an id.
router.get('/approvals', authorize(['Super Admin', 'Admin', 'Manager']), listApprovals);
router.post('/approvals/:id/decide', authorize(['Super Admin', 'Admin']), validateRequest({ body: decideSchema }), decideApproval);
router.get('/activity', authorize(['Super Admin', 'Admin']), listActivity);

router.get('/:id', authorize(['Super Admin', 'Admin']), getUser);
router.post('/:id/two-factor/reset', authorize(['Super Admin', 'Admin']), resetTwoFactor);
router.put('/:id', authorize(['Super Admin', 'Admin']), validateRequest({ body: updateUserSchema }), updateUser);

export default router;
