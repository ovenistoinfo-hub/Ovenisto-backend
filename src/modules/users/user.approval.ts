/**
 * Owner approval and activity text for login accounts (client PDF "Users and security").
 * Pure, so it can be unit tested. Roles are display strings ('Super Admin').
 *
 * The Super Admin owns the chain and a branch Admin owns their branch (owner's rule, 2026-12-22):
 * their changes apply at once. The same change by anyone else (a Manager's new account) becomes a
 * request a branch Admin or the Super Admin approves or rejects:
 * - new_account: the account is saved with status 'pending' (login refuses it) until approved;
 * - role_change: any role change (every role below Manager has the same rank, so "increase"
 *   can't be told apart; owner's PDF: role changes need approval);
 * - reactivate: switching a suspended account back on.
 */
import { employeeLinkExemptRoles } from '../auth/auth.schema.js';
import { userAccessError } from './user.access.js';

export type ApprovalType = 'new_account' | 'role_change' | 'reactivate';
export const APPROVAL_TYPES: ApprovalType[] = ['new_account', 'role_change', 'reactivate'];

/** Which request a change needs, or null when it applies at once. */
export function approvalNeeded(
  actorRole: string,
  change: { create?: boolean; roleChange?: boolean; reactivate?: boolean },
): ApprovalType | null {
  if (actorRole === 'Super Admin' || actorRole === 'Admin') return null;
  if (change.create) return 'new_account';
  if (change.reactivate) return 'reactivate';
  if (change.roleChange) return 'role_change';
  return null;
}

export interface DecisionInput {
  decision: 'approve' | 'reject';
  decider: { id: string; role: string; outletId: string | null };
  request: { status: string; type: string; requestedById: string; outletId: string | null; newRole: string | null };
  /** The account as it is now. */
  target: { id: string; role: string; status: string; outletId: string | null; employeeLinked: boolean };
}

/** Returns why this person can't make this decision, else null. 'Request not found' hides another branch. */
export function approvalDecisionError(i: DecisionInput): string | null {
  const { decider } = i;
  if (decider.role !== 'Super Admin') {
    if (decider.role !== 'Admin') return 'Only a branch Admin or the Super Admin can approve or reject';
    // An Admin with no branch owns none; a null scope would otherwise mean every branch.
    if (!decider.outletId || i.request.outletId !== decider.outletId || i.target.outletId !== decider.outletId) return 'Request not found';
    const denied = userAccessError({
      actorRole: decider.role, scope: decider.outletId, actorId: decider.id, write: true,
      target: i.target, newRole: i.request.newRole ?? undefined,
    });
    if (denied) return denied;
  }
  if (i.request.status !== 'pending') return 'This request was already decided';
  if (i.request.requestedById === i.decider.id) return 'Nobody can approve or reject their own request';
  if (i.decision === 'reject') return null;
  if (i.request.type === 'new_account' && i.target.status !== 'pending') return 'This account is no longer waiting for approval';
  if (i.request.type === 'reactivate' && i.target.status !== 'inactive') return 'This account is no longer suspended';
  if (i.request.type === 'new_account' && !i.target.employeeLinked && !employeeLinkExemptRoles.includes(i.target.role)) {
    return 'Link an employee record to this account before approving';
  }
  return null;
}

const STATUS_WORD: Record<string, string> = { active: 'Active', inactive: 'Suspended', pending: 'Waiting for approval', rejected: 'Rejected' };

/** One line for the activity log describing an account edit, or null when nothing logged changed. */
export function accountChangeSummary(
  before: { name: string; email: string; role: string; status: string; outletName?: string | null },
  after: { name?: string; email?: string; role?: string; status?: string; outletName?: string | null; password?: boolean },
): string | null {
  const parts: string[] = [];
  if (after.role !== undefined && after.role !== before.role) parts.push(`role ${before.role} to ${after.role}`);
  if (after.status !== undefined && after.status !== before.status) {
    parts.push(`status ${STATUS_WORD[before.status] ?? before.status} to ${STATUS_WORD[after.status] ?? after.status}`);
  }
  if (after.outletName !== undefined && after.outletName !== before.outletName) {
    parts.push(`branch ${before.outletName ?? 'none'} to ${after.outletName ?? 'none'}`);
  }
  if (after.name !== undefined && after.name !== before.name) parts.push(`name ${before.name} to ${after.name}`);
  if (after.email !== undefined && after.email.toLowerCase() !== before.email) parts.push('email changed');
  if (after.password) parts.push('password reset');
  return parts.length ? `Changed ${parts.join(', ')}` : null;
}
