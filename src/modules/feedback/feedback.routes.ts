import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { addAction, decideAction, listFeedback } from './feedback.controller.js';
import { actionSchema, decisionSchema } from './feedback.rules.js';

export const feedbackRouter = Router();
feedbackRouter.use(authenticate, authorize(['Super Admin', 'Admin', 'Manager']));

feedbackRouter.get('/', listFeedback);
feedbackRouter.post('/:id/actions', validateRequest({ body: actionSchema }), addAction);
feedbackRouter.post('/:id/decision', validateRequest({ body: decisionSchema }), decideAction);
