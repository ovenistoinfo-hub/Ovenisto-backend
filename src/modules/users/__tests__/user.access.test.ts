import { describe, expect, it } from 'vitest';
import { employmentEndError, userAccessError } from '../user.access.js';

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

  const edit = (actorRole: string, role: string, extra = {}) =>
    userAccessError({ actorRole, scope: DHA, actorId: 'me', target: { id: 'them', role, outletId: DHA }, write: true, ...extra });

  it('allows managing and giving roles below your own', () => {
    expect(edit('Admin', 'Cashier', { newRole: 'Manager' })).toBeNull();
    expect(userAccessError({ actorRole: 'Manager', scope: DHA, newRole: 'Cashier' })).toBeNull();
  });

  it('refuses a role equal to or above your own', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, newRole: 'Admin' })).toMatch(/below your own/);
    expect(userAccessError({ actorRole: 'Manager', scope: DHA, newRole: 'Manager' })).toMatch(/below your own/);
    expect(edit('Admin', 'Cashier', { newRole: 'Admin' })).toMatch(/below your own/);
    expect(edit('Admin', 'Admin')).toMatch(/below your own/);
  });

  it('refuses changing your own account, Super Admin included', () => {
    for (const actorRole of ['Super Admin', 'Admin']) {
      expect(userAccessError({ actorRole, scope: null, actorId: 'me', target: { id: 'me', role: actorRole, outletId: DHA }, write: true })).toMatch(/your own access/);
    }
  });

  it('still lets an Admin read a peer', () => {
    expect(userAccessError({ actorRole: 'Admin', scope: DHA, actorId: 'me', target: { id: 'them', role: 'Admin', outletId: DHA } })).toBeNull();
  });
});

describe('employmentEndError', () => {
  const end = (actorRole: string, role: string, extra = {}) =>
    employmentEndError({ actorId: 'me', actorRole, scope: actorRole === 'Super Admin' ? null : DHA, login: { id: 'them', role, outletId: DHA, ...extra } });

  it('lets an Admin end the employment of someone below them', () => {
    expect(end('Admin', 'Cashier')).toBeNull();
    expect(end('Super Admin', 'Admin')).toBeNull();
  });

  it('refuses a peer, a Super Admin, themselves and another branch', () => {
    expect(end('Admin', 'Admin')).toMatch(/below your own/);
    expect(end('Admin', 'Super Admin')).toMatch(/Super Admin/);
    expect(end('Super Admin', 'Super Admin', { id: 'me' })).toMatch(/your own employment/);
    expect(end('Admin', 'Cashier', { outletId: MAIN })).toMatch(/another branch/);
  });
});
