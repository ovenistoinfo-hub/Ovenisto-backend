/**
 * Who may create, read, edit or suspend which login account. Pure, so it can be unit tested.
 * Roles here are the display strings ('Super Admin'), the same ones `req.user.role` holds.
 * The staff app mirrors the rank rule in `src/lib/userRank.ts`; keep them in step.
 */
export interface UserAccessInput {
  actorRole: string;
  /** The actor's outlet scope: null for Super Admin (sees every branch). */
  scope: string | null;
  actorId?: string;
  /** The account being read/edited (omit when creating). */
  target?: { id?: string; role: string; outletId: string | null };
  /** The role being set (create or edit). */
  newRole?: string;
  /** The outlet being set (create or edit). */
  newOutletId?: string | null;
  /** True when the target is being changed; reading skips the self and rank rules. */
  write?: boolean;
}

/** Higher number = more access. Every role not listed is 0. */
const ROLE_RANK: Record<string, number> = { 'Super Admin': 3, Admin: 2, Manager: 1 };
const rank = (role: string) => ROLE_RANK[role] ?? 0;

/**
 * May this person end someone's employment, given that it suspends the linked login too?
 * Same rank rules as Users & access, so HR is not a way around them.
 */
export function employmentEndError(i: { actorId: string; actorRole: string; scope: string | null; login: { id: string; role: string; outletId: string | null } }): string | null {
  const denied = userAccessError({ actorId: i.actorId, actorRole: i.actorRole, scope: i.scope, target: i.login, write: true });
  if (denied === 'You cannot change your own access') return 'You cannot end your own employment';
  if (denied === 'User not found') return 'The login linked to this employee belongs to another branch';
  return denied;
}

/** Returns an error message when the action is not allowed, else null. */
export function userAccessError(i: UserAccessInput): string | null {
  // Nobody changes their own account here, Super Admin included (name and password are on Profile).
  if (i.write && i.actorId && i.target?.id === i.actorId) return 'You cannot change your own access';
  if (i.actorRole === 'Super Admin') return null;
  // Branch first, so another branch's account is never revealed by a different message.
  if (i.target && i.scope && i.target.outletId !== i.scope) return 'User not found';
  if (i.newRole === 'Super Admin') return 'Only a Super Admin can give the Super Admin role';
  if (i.target?.role === 'Super Admin') return 'Only a Super Admin can manage a Super Admin account';
  if (i.write && i.target && rank(i.target.role) >= rank(i.actorRole)) return 'You can only manage roles below your own';
  if (i.newRole && rank(i.newRole) >= rank(i.actorRole)) return 'You can only give a role below your own';
  if (i.newOutletId && i.scope && i.newOutletId !== i.scope) return 'You can only manage accounts in your own branch';
  return null;
}
