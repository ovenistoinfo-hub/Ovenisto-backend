import { prisma } from '../../config/database.js';

export async function generateOrderNumber(): Promise<string> {
  // Highest existing order number instead of a full COUNT(*) on every create
  // (the count scans the whole table and only grows). The dedup loop below
  // still guards against gaps and collisions.
  const latest = await prisma.order.findFirst({
    orderBy: { createdAt: 'desc' },
    select: { orderNumber: true },
  });
  const parsed = latest ? parseInt(latest.orderNumber.replace(/\D/g, ''), 10) : 0;
  // If the newest order carries the exhaustion fallback (`ORD-<6-digit timestamp>`)
  // its number is meaningless as a sequence position — fall back to COUNT(*) so we
  // don't cascade into the timestamp fallback on every subsequent order.
  const lastN = Number.isFinite(parsed) && parsed < 99999 ? parsed : await prisma.order.count();
  let n = lastN + 1;
  while (n <= 99999) {
    const candidate = `ORD-${String(n).padStart(3, '0')}`;
    const exists = await prisma.order.findUnique({ where: { orderNumber: candidate } });
    if (!exists) return candidate;
    n++;
  }
  return `ORD-${Date.now().toString().slice(-6)}`;
}

const MAX_TRIES = 25;

const isNumberTaken = (err: unknown): boolean => {
  const e = err as { code?: string; meta?: { target?: unknown } } | null;
  return e?.code === 'P2002' && String(e.meta?.target ?? '').includes('orderNumber');
};

/**
 * Saves an order under a free number. Two orders made at the same moment read the same "next" number; the database
 * lets one have it, and the other comes here again with the one after. Any other error goes to the caller.
 */
export async function saveWithOrderNumber<T>(write: (orderNumber: string) => Promise<T>, first?: string): Promise<T> {
  let orderNumber = first ?? (await generateOrderNumber());
  for (let tries = 1; ; tries++) {
    try {
      return await write(orderNumber);
    } catch (err) {
      if (!isNumberTaken(err) || tries >= MAX_TRIES) throw err;
      // A short random wait, so orders that collided don't all ask again together.
      await new Promise((r) => setTimeout(r, Math.random() * 60));
      orderNumber = await generateOrderNumber();
    }
  }
}
