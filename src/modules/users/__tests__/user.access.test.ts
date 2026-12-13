import { describe, expect, it } from 'vitest';
import { userAccessError } from '../user.access.js';

const DHA = 'outlet-dha';
const MAIN = 'outlet-main';

describe('userAccessError', () => {
  it('lets a Super Admin do anything', () => {
    expect(userAccessError({ actorRole: 'Super Admin', scope: null, target: { role: 'Super Admin', outletId: null }, newRole: 'Super Admin', newOutletId: MAIN })).toBeNull();
  });

  it('refuses a branch Admin giving the Super Admin role, including to themselves', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, target: { role: 'Admin', outletId: DHA }, newRole: 'Super Admin' })).toMatch(/Super Admin/);
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, newRole: 'Super Admin' })).toMatch(/Super Admin/);
  });

  it('refuses a branch Admin touching a Super Admin account, even one linked to their branch', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, target: { role: 'Super Admin', outletId: DHA } })).toMatch(/Super Admin/);
  });

  it('hides an account of another branch', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, target: { role: 'Cashier', outletId: MAIN } })).toBe('User not found');
  });

  it('refuses moving or creating an account in another branch', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, newOutletId: MAIN })).toMatch(/own branch/);
  });

  it('allows normal work inside the own branch, and Admin creating Admin', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, target: { role: 'Cashier', outletId: DHA }, newRole: 'Admin', newOutletId: DHA })).toBeNull();
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, newRole: 'Admin' })).toBeNull();
  });
});
