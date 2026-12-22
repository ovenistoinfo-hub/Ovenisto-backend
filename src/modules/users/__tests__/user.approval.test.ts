import { describe, expect, it } from 'vitest';
import { accountChangeSummary, approvalDecisionError, approvalNeeded } from '../user.approval.js';

const owner = { id: 'owner', role: 'Super Admin', outletId: null };
const branchAdmin = { id: 'branch-admin', role: 'Admin', outletId: 'dha' };
const pendingNew = { status: 'pending', type: 'new_account', requestedById: 'manager', outletId: 'dha', newRole: 'Waiter' };
const waiterPending = { id: 'w', role: 'Waiter', status: 'pending', outletId: 'dha', employeeLinked: true };

describe('approvalNeeded', () => {
  it('lets the owner change anything at once', () => {
    expect(approvalNeeded('Super Admin', { create: true, roleChange: true, reactivate: true })).toBeNull();
  });
  it('lets a branch Admin change anything at once', () => {
    expect(approvalNeeded('Admin', { create: true, roleChange: true, reactivate: true })).toBeNull();
  });
  it('turns a change by anyone else into a request', () => {
    expect(approvalNeeded('Manager', { create: true })).toBe('new_account');
    expect(approvalNeeded('Manager', { roleChange: true })).toBe('role_change');
    expect(approvalNeeded('Manager', { reactivate: true, roleChange: true })).toBe('reactivate');
  });
  it('lets other edits (name, phone, suspend) through', () => {
    expect(approvalNeeded('Manager', {})).toBeNull();
  });
});

describe('approvalDecisionError', () => {
  const base = { decision: 'approve' as const, decider: owner, request: pendingNew, target: waiterPending };
  it('approves a pending account with an employee record', () => {
    expect(approvalDecisionError(base)).toBeNull();
  });
  it('lets the branch Admin decide in their own branch only', () => {
    const admin = { ...base, decider: branchAdmin };
    expect(approvalDecisionError(admin)).toBeNull();
    expect(approvalDecisionError({ ...admin, decider: { ...branchAdmin, outletId: 'main' } })).toBe('Request not found');
    expect(approvalDecisionError({ ...admin, decider: { ...branchAdmin, outletId: null } })).toBe('Request not found');
    expect(approvalDecisionError({ ...admin, request: { ...pendingNew, newRole: 'Admin' } })).toMatch(/below your own/);
    expect(approvalDecisionError({ ...admin, target: { ...waiterPending, role: 'Admin' } })).toMatch(/below your own/);
    expect(approvalDecisionError({ ...base, decider: { id: 'm', role: 'Manager', outletId: 'dha' } })).toMatch(/branch Admin/);
  });
  it('refuses deciding your own request, approve or reject', () => {
    const own = { ...pendingNew, requestedById: 'owner' };
    expect(approvalDecisionError({ ...base, request: own })).toMatch(/own request/);
    expect(approvalDecisionError({ ...base, decision: 'reject', request: own })).toMatch(/own request/);
  });
  it('refuses a request already decided', () => {
    expect(approvalDecisionError({ ...base, request: { ...pendingNew, status: 'approved' } })).toMatch(/already/);
  });
  it('keeps Approve unavailable until an employee record is linked, except exempt roles', () => {
    expect(approvalDecisionError({ ...base, target: { ...waiterPending, employeeLinked: false } })).toMatch(/employee/);
    expect(approvalDecisionError({ ...base, target: { ...waiterPending, role: 'Customer Screen', employeeLinked: false } })).toBeNull();
    expect(approvalDecisionError({ ...base, decision: 'reject', target: { ...waiterPending, employeeLinked: false } })).toBeNull();
  });
  it('refuses approving when the account moved on', () => {
    expect(approvalDecisionError({ ...base, target: { ...waiterPending, status: 'active' } })).toMatch(/no longer/);
    const reac = { ...pendingNew, type: 'reactivate' };
    expect(approvalDecisionError({ ...base, request: reac, target: { ...waiterPending, status: 'active' } })).toMatch(/suspended/);
    expect(approvalDecisionError({ ...base, request: reac, target: { ...waiterPending, status: 'inactive' } })).toBeNull();
  });
});

describe('accountChangeSummary', () => {
  const before = { name: 'Ali', email: 'ali@x.com', role: 'Cashier', status: 'active', outletName: 'DHA' };
  it('names each change in one line', () => {
    expect(accountChangeSummary(before, { role: 'Manager', status: 'inactive', password: true }))
      .toBe('Changed role Cashier to Manager, status Active to Suspended, password reset');
  });
  it('ignores fields sent unchanged, including email case', () => {
    expect(accountChangeSummary(before, { name: 'Ali', email: 'ALI@x.com', role: 'Cashier', outletName: 'DHA' })).toBeNull();
  });
  it('reports branch and name changes', () => {
    expect(accountChangeSummary(before, { outletName: 'Main', name: 'Ali Raza' })).toBe('Changed branch DHA to Main, name Ali to Ali Raza');
  });
});
