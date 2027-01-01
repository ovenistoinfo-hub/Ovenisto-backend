import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ taken: new Set<string>(), latest: 'ORD-005' }));
vi.mock('../../../config/database.js', () => ({
  prisma: {
    order: {
      findFirst: async () => ({ orderNumber: db.latest }),
      findUnique: async ({ where }: { where: { orderNumber: string } }) => (db.taken.has(where.orderNumber) ? { id: 'x' } : null),
      count: async () => db.taken.size,
    },
  },
}));
import { saveWithOrderNumber } from '../order.number.js';

const clash = (field: string) => Object.assign(new Error('unique'), { code: 'P2002', meta: { target: [field] } });
// The unique index: the first to write a number keeps it.
const save = (n: string) => (db.taken.has(n) ? Promise.reject(clash('orderNumber')) : (db.taken.add(n), Promise.resolve(n)));

describe('saveWithOrderNumber', () => {
  beforeEach(() => { db.taken = new Set(['ORD-005']); db.latest = 'ORD-005'; });

  it('gives orders made at the same moment their own numbers', async () => {
    const got = await Promise.all(Array.from({ length: 8 }, () => saveWithOrderNumber(save, 'ORD-006')));
    expect(new Set(got).size).toBe(8);
  });
  it('leaves every other error to the caller, without trying again', async () => {
    const write = vi.fn(() => Promise.reject(clash('clientRequestId')));
    await expect(saveWithOrderNumber(write, 'ORD-006')).rejects.toMatchObject({ meta: { target: ['clientRequestId'] } });
    expect(write).toHaveBeenCalledTimes(1);
  });
});
