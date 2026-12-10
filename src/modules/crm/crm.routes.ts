import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { getOverview } from './crm.controller.js';

export const crmRouter = Router();

// authenticate is required: the controller scopes by req.user's outlet
crmRouter.get('/overview', authenticate, authorize(['Super Admin', 'Admin', 'Manager']), getOverview);
