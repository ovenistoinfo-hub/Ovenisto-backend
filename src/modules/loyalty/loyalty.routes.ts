import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { getCustomerPoints, getLoyaltySettings, loyaltySettingsSchema, updateLoyaltySettings } from './loyalty.controller.js';

export const loyaltyRouter = Router();

// authenticate on every route: controllers scope by req.user's outlet
loyaltyRouter.get('/settings', authenticate, authorize(['Super Admin', 'Admin', 'Manager']), getLoyaltySettings);
loyaltyRouter.put('/settings', authenticate, authorize(['Super Admin', 'Admin']), validateRequest({ body: loyaltySettingsSchema }), updateLoyaltySettings);
// POS / Waiter read a customer's balance at checkout, so any signed-in staff may ask
loyaltyRouter.get('/customers/:id', authenticate, getCustomerPoints);
