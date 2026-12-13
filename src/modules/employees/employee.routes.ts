import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import {
  getEmployees,
  getEmployee,
  getMyEmployee,
  getSupervisorOptions,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  terminateEmployee,
  rehireEmployee,
} from './employee.controller.js';

const writeRoles = ['Super Admin', 'Admin', 'Manager', 'Store Manager'];
const adminRoles = ['Super Admin', 'Admin'];
// Roles that have the employees, attendance or payroll page. Employee records hold CNIC, birth date and pay.
const readRoles = ['Super Admin', 'Admin', 'Manager', 'Store Manager'];

export const employeesRouter = Router();

// Specific paths BEFORE /:id to avoid Express param shadowing.
employeesRouter.get('/me',          authenticate, getMyEmployee);
employeesRouter.get('/supervisors', authenticate, authorize(readRoles), getSupervisorOptions);
employeesRouter.get('/',            authenticate, authorize(readRoles), getEmployees);
employeesRouter.get('/:id',         authenticate, authorize(readRoles), getEmployee);
employeesRouter.post('/',           authenticate, authorize(writeRoles), createEmployee);
employeesRouter.put('/:id',         authenticate, authorize(adminRoles), updateEmployee);
employeesRouter.put('/:id/terminate', authenticate, authorize(adminRoles), terminateEmployee);
employeesRouter.put('/:id/rehire',    authenticate, authorize(adminRoles), rehireEmployee);
employeesRouter.delete('/:id',      authenticate, authorize(adminRoles), deleteEmployee);
