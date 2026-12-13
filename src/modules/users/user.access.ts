/**
 * Who may create, read, edit or delete which login account. Pure, so it can be unit tested.
 * Roles here are the display strings ('Super Admin'), the same ones `req.user.role` holds.
 */
export interface UserAccessInput {
  actorRole: string;
  /** The actor's outlet scope: null for Super Admin (sees every branch). */
  scope: string | null;
  /** The account being read/edited/deleted (omit when creating). */
  target?: { role: string; outletId: string | null };
  /** The role being set (create or edit). */
  newRole?: string;
  /** The outlet being set (create or edit). */
  newOutletId?: string | null;
}

/** Returns an error message when the action is not allowed, else null. */
export function userAccessError(i: UserAccessInput): string | null {
  if (i.actorRole === 'Super Admin') return null;
  if (i.newRole === 'Super Admin') return 'Only a Super Admin can give the Super Admin role';
  if (i.target) {
    if (i.target.role === 'Super Admin') return 'Only a Super Admin can manage a Super Admin account';
    if (i.scope && i.target.outletId !== i.scope) return 'User not found';
  }
  if (i.newOutletId && i.scope && i.newOutletId !== i.scope) return 'You can only manage accounts in your own branch';
  return null;
}
