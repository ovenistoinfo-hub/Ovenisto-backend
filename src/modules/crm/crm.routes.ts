import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validateRequest } from '../../middleware/validateRequest.js';
import { getOverview } from './crm.controller.js';
import {
  createFollowUp, createNote, deleteFollowUp, deleteNote, listBookings, listFollowUps, listNotes, updateFollowUp, updateProfile,
} from './crm.profile.controller.js';
import { createFollowUpSchema, createNoteSchema, updateFollowUpSchema, updateProfileSchema } from './crm.schema.js';

export const crmRouter = Router();

// authenticate is required on every route: the controllers scope by req.user's outlet
const crmRoles = authorize(['Super Admin', 'Admin', 'Manager']);

crmRouter.get('/overview', authenticate, crmRoles, getOverview);

crmRouter.get('/customers/:id/notes', authenticate, crmRoles, listNotes);
crmRouter.post('/customers/:id/notes', authenticate, crmRoles, validateRequest({ body: createNoteSchema }), createNote);
crmRouter.delete('/notes/:id', authenticate, crmRoles, deleteNote);

crmRouter.get('/customers/:id/follow-ups', authenticate, crmRoles, listFollowUps);
crmRouter.post('/customers/:id/follow-ups', authenticate, crmRoles, validateRequest({ body: createFollowUpSchema }), createFollowUp);
crmRouter.patch('/follow-ups/:id', authenticate, crmRoles, validateRequest({ body: updateFollowUpSchema }), updateFollowUp);
crmRouter.delete('/follow-ups/:id', authenticate, crmRoles, deleteFollowUp);

crmRouter.patch('/customers/:id/profile', authenticate, crmRoles, validateRequest({ body: updateProfileSchema }), updateProfile);
crmRouter.get('/customers/:id/bookings', authenticate, crmRoles, listBookings);
