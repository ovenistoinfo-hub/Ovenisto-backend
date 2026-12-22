import { describe, it, expect } from 'vitest';
import { onlineUserIds, resolveEventRooms, riderRoom } from '../socket.js';

describe('onlineUserIds', () => {
  const sockets = [
    { userId: 'a', outletId: 'o1' }, { userId: 'a', outletId: 'o1' }, // two tabs
    { userId: 'b', outletId: 'o2' }, { userId: 'sa', outletId: null }, {},
  ];
  it('counts each person once, every branch for a Super Admin', () => {
    expect(onlineUserIds(sockets, null)).toEqual(['a', 'b', 'sa']);
  });
  it('shows a branch only its own staff', () => {
    expect(onlineUserIds(sockets, 'o1')).toEqual(['a']);
  });
});

describe('resolveEventRooms', () => {
  it('two distinct outlets → both rooms + super-admin', () => {
    expect(resolveEventRooms(['o1', 'o2']).sort()).toEqual(
      ['outlet:o1', 'outlet:o2', 'super-admin'].sort()
    );
  });

  it('duplicate outlet ids → deduped to one room', () => {
    expect(resolveEventRooms(['o1', 'o1']).sort()).toEqual(
      ['outlet:o1', 'super-admin'].sort()
    );
  });

  it('a null id (central MAIN warehouse) → skipped, other side still targeted', () => {
    expect(resolveEventRooms([null, 'o2']).sort()).toEqual(
      ['outlet:o2', 'super-admin'].sort()
    );
  });

  it('undefined id → skipped', () => {
    expect(resolveEventRooms([undefined, 'o2']).sort()).toEqual(
      ['outlet:o2', 'super-admin'].sort()
    );
  });

  it('all-null ids → only super-admin', () => {
    expect(resolveEventRooms([null, null])).toEqual(['super-admin']);
  });

  it('empty list → only super-admin', () => {
    expect(resolveEventRooms([])).toEqual(['super-admin']);
  });
});

describe('riderRoom', () => {
  it('returns rider:<riderId>', () => {
    expect(riderRoom('r-123')).toBe('rider:r-123');
  });
});

