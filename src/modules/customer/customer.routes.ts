import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { getCustomers, getCustomer, createCustomer, updateCustomer, deleteCustomer } from './customer.controller.js';

const writeRoles = ['Super Admin', 'Admin', 'Manager', 'Cashier'];
// Customers' phones and spend: not for riders, kitchen or store staff.
const readRoles = ['Super Admin', 'Admin', 'Manager', 'Cashier', 'Waiter', 'Floor Manager', 'Delivery Manager', 'Accountant'];
const adminRoles = ['Super Admin', 'Admin'];

export const customersRouter = Router();

customersRouter.get('/',     authenticate, authorize(readRoles), getCustomers);
customersRouter.get('/:id',  authenticate, authorize(readRoles), getCustomer);
customersRouter.post('/',    authenticate, authorize(writeRoles), createCustomer);
customersRouter.put('/:id',  authenticate, authorize(writeRoles), updateCustomer);
customersRouter.delete('/:id', authenticate, authorize(adminRoles), deleteCustomer);
