import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../utils/ApiError.js';
import { openSecret, sealSecret } from '../auth/auth.twofactor.js';
import { logActivity } from '../users/user.activity.js';
import { buildInvoice, creditFor, sendInvoice, verifyUrl, type PraInvoice, type TaxMode } from './pra.js';
import { CREDIT_INVOICE, NEW_INVOICE, isBillDue, nextStep, paymentMode } from './tax.rules.js';

type Actor = { id: string; name: string };
type Config = NonNullable<Awaited<ReturnType<typeof prisma.taxIntegration.findUnique>>>;
type Active = Config & { mode: TaxMode; token: string };

const QUIET_MS = 60_000; // after PRA could not be reached, don't try on every order
const quietUntil = new Map<string, number>();
const sweptAt = new Map<string, number>();
const queue = new Map<string, Promise<unknown>>();

/** One job at a time per branch, so the same bill is never sent twice side by side. */
function inTurn<T>(outletId: string, job: () => Promise<T>): Promise<T> {
  const next = (queue.get(outletId) ?? Promise.resolve()).then(job, job);
  queue.set(outletId, next.catch(() => {}));
  return next;
}

const isActive = (c: Config | null): c is Active => !!c && (c.mode === 'test' || c.mode === 'live') && !!c.token && !!c.posId;
const sinceOf = (c: Active) => (c.mode === 'live' ? c.liveSince : c.testSince) ?? c.updatedAt;

const ORDER = {
  id: true, orderNumber: true, outletId: true, status: true, paymentMethod: true, subtotal: true, discount: true, tax: true, deliveryFee: true,
  total: true, createdAt: true, items: { where: { status: 'active' }, select: { id: true, name: true, qty: true, price: true, discount: true } },
} satisfies Prisma.OrderSelect;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof ORDER }>;

/** Tells PRA everything it does not know yet about one order. False = PRA can't be reached, stop for now. */
async function reportOrder(c: Active, order: OrderRow, retryRejected: boolean): Promise<boolean> {
  // new -> credit -> new is the longest run one change can need.
  for (let round = 0; round < 4; round++) {
    const rows = await prisma.taxInvoice.findMany({ where: { orderId: order.id, mode: c.mode }, orderBy: { seq: 'asc' } });
    let row = rows.find((r) => r.status !== 'sent');
    if (row?.status === 'rejected') {
      if (!retryRejected) return true;
      // PRA never took it, so it is built again with today's settings and bill.
      await prisma.taxInvoice.delete({ where: { id: row.id } });
      rows.splice(rows.indexOf(row), 1);
      row = undefined;
    }
    if (!row) {
      const step = nextStep({ status: order.status, paymentMethod: order.paymentMethod, total: Number(order.total) }, rows.map((r) => ({ ...r, total: Number(r.total) })));
      if (!step || (step === 'new' && order.createdAt < sinceOf(c))) return true;
      const seq = rows.length + 1;
      const usin = seq === 1 ? order.orderNumber : `${order.orderNumber}-${seq}`;
      const last = rows[rows.length - 1];
      let payload: PraInvoice;
      if (step === 'credit') payload = creditFor(last.payload as unknown as PraInvoice, usin, new Date());
      else {
        const s = await prisma.settings.findFirst({ where: { outletId: c.outletId }, select: { taxRate: true, paymentMethods: true } });
        payload = buildInvoice({
          orderNumber: order.orderNumber, createdAt: order.createdAt, discount: Number(order.discount), tax: Number(order.tax),
          deliveryFee: Number(order.deliveryFee), total: Number(order.total),
          items: order.items.map((i) => ({ ...i, price: Number(i.price), discount: Number(i.discount) })),
        }, { posId: c.posId, pctCode: c.pctCode, usin, paymentMode: paymentMode(order.paymentMethod, Number(order.total), s?.paymentMethods ?? []), taxRate: Number(s?.taxRate ?? 16) });
      }
      row = await prisma.taxInvoice.create({
        data: {
          orderId: order.id, outletId: c.outletId, mode: c.mode, seq, type: step === 'credit' ? CREDIT_INVOICE : NEW_INVOICE, usin,
          total: step === 'credit' ? last.total : order.total, payload: payload as unknown as Prisma.InputJsonValue,
        },
      });
    }
    const result = await sendInvoice(c.mode, openSecret(c.token), row.payload);
    if (result.kind === 'sent') {
      await prisma.taxInvoice.update({ where: { id: row.id }, data: { status: 'sent', fiscalNumber: result.fiscalNumber, error: null, sentAt: new Date() } });
      continue;
    }
    await prisma.taxInvoice.update({ where: { id: row.id }, data: { status: result.kind === 'rejected' ? 'rejected' : 'pending', error: result.error } });
    if (result.kind === 'rejected') return true;
    quietUntil.set(c.outletId, Date.now() + QUIET_MS);
    return false;
  }
  return true;
}

/** Every bill of the branch that changed since the last look, plus the ones still waiting. Oldest first. */
async function sweep(c: Active, retryRejected: boolean): Promise<void> {
  const started = Date.now();
  const since = sinceOf(c);
  const last = sweptAt.get(c.outletId);
  const changed = last ? new Date(last - 5 * 60_000) : since;
  const orders = await prisma.order.findMany({
    where: {
      outletId: c.outletId,
      OR: [
        { updatedAt: { gte: changed }, createdAt: { gte: since }, status: { not: 'AWAITING_PAYMENT' } },
        { taxInvoices: { some: { mode: c.mode, status: retryRejected ? { not: 'sent' } : 'pending' } } },
        // A bill reported earlier and changed or cancelled now.
        { updatedAt: { gte: changed }, taxInvoices: { some: { mode: c.mode } } },
      ],
    },
    select: ORDER, orderBy: { createdAt: 'asc' },
  });
  for (const order of orders) if (!(await reportOrder(c, order, retryRejected))) return; // not swept: the next look starts from the same point
  sweptAt.set(c.outletId, started);
}

/** Called after every change to orders (routes/index.ts). Never throws: a tax problem must not touch the sale. */
export async function reportChangedBills(): Promise<void> {
  try {
    for (const c of await prisma.taxIntegration.findMany({ where: { mode: { in: ['test', 'live'] } } })) {
      if (isActive(c) && (quietUntil.get(c.outletId) ?? 0) < Date.now()) await inTurn(c.outletId, () => sweep(c, false));
    }
  } catch (err) {
    console.error('[tax] could not report bills:', err instanceof Error ? err.message : err);
  }
}

export interface PrintedTax { state: 'off' | 'unpaid' | 'waiting' | 'ready'; test: boolean; fiscalNumber: string | null; verifyUrl: string | null }

const OFF: PrintedTax = { state: 'off', test: false, fiscalNumber: null, verifyUrl: null };

/** What a bill prints from what PRA has already answered. */
export async function printedTax(order: { id: string; outletId: string | null; status: string; paymentMethod: string | null }): Promise<PrintedTax> {
  const c = order.outletId ? await prisma.taxIntegration.findUnique({ where: { outletId: order.outletId } }) : null;
  // A branch that was switched off later still shows the number of an older live bill.
  const mode = isActive(c) ? c.mode : 'live';
  const last = await prisma.taxInvoice.findFirst({ where: { orderId: order.id, mode }, orderBy: { seq: 'desc' } });
  const test = mode === 'test';
  if (last?.status === 'sent' && last.type === NEW_INVOICE && last.fiscalNumber) {
    return { state: 'ready', test, fiscalNumber: last.fiscalNumber, verifyUrl: verifyUrl(last.fiscalNumber) };
  }
  if (!isActive(c)) return OFF;
  return { ...OFF, test, state: isBillDue(order) ? 'waiting' : 'unpaid' };
}

/** For the print screen: reports this bill first if it is due, waiting a few seconds at most. */
export async function taxForPrint(orderNumber: string, scope: string | null): Promise<PrintedTax> {
  const order = await prisma.order.findUnique({ where: { orderNumber }, select: ORDER });
  if (!order || !order.outletId || (scope && order.outletId !== scope)) throw ApiError.notFound('Order not found');
  const c = await prisma.taxIntegration.findUnique({ where: { outletId: order.outletId } });
  if (isActive(c) && (quietUntil.get(c.outletId) ?? 0) < Date.now()) {
    const job = inTurn(c.outletId, () => reportOrder(c, order, false)).catch((err) => console.error('[tax]', order.orderNumber, err instanceof Error ? err.message : err));
    await Promise.race([job, new Promise((r) => setTimeout(r, 5000))]);
  }
  return printedTax(order);
}

export async function getTaxSetup(outletId: string) {
  const c = await prisma.taxIntegration.findUnique({ where: { outletId } });
  const mode = c?.mode === 'test' ? 'test' : 'live';
  const [sent, waiting, rejected, lastProblem] = await Promise.all([
    prisma.taxInvoice.count({ where: { outletId, mode, status: 'sent' } }),
    prisma.taxInvoice.count({ where: { outletId, mode, status: 'pending' } }),
    prisma.taxInvoice.count({ where: { outletId, mode, status: 'rejected' } }),
    prisma.taxInvoice.findFirst({ where: { outletId, mode, status: { not: 'sent' }, error: { not: null } }, orderBy: { createdAt: 'desc' }, select: { usin: true, error: true } }),
  ]);
  return {
    authority: c?.authority ?? 'pra', mode: c?.mode ?? 'off', posId: c?.posId ?? '', hasToken: !!c?.token, pctCode: c?.pctCode ?? '98012000',
    liveSince: c?.liveSince ?? null, sent, waiting, rejected, lastProblem,
  };
}

export async function saveTaxSetup(outletId: string, input: { mode: 'off' | TaxMode; posId: string; token?: string; pctCode: string }, actor: Actor) {
  if (!(await prisma.outlet.findUnique({ where: { id: outletId }, select: { id: true } }))) throw ApiError.notFound('Outlet not found');
  const before = await prisma.taxIntegration.findUnique({ where: { outletId } });
  const token = input.token ? sealSecret(input.token) : before?.token ?? null;
  if (input.mode !== 'off' && (!input.posId || !token)) throw ApiError.badRequest('Enter the POS ID and the token first');
  // The test and live token are different ones.
  if (before && before.mode !== 'off' && input.mode !== 'off' && before.mode !== input.mode && !input.token) {
    throw ApiError.badRequest(`Enter the ${input.mode === 'live' ? 'live' : 'test'} token: it is not the same as the ${before.mode} one`);
  }
  const now = new Date();
  const data = {
    mode: input.mode, posId: input.posId, pctCode: input.pctCode, token,
    ...(input.mode === 'test' && before?.mode !== 'test' ? { testSince: now } : {}),
    ...(input.mode === 'live' && !before?.liveSince ? { liveSince: now } : {}),
  };
  const said = { off: 'Stopped sending bills to PRA', test: 'PRA connection set to test', live: 'Bills now go to PRA' }[input.mode];
  await prisma.$transaction([
    prisma.taxIntegration.upsert({ where: { outletId }, create: { outletId, ...data }, update: data }),
    logActivity(prisma, { outletId, actorId: actor.id, actorName: actor.name, action: 'tax_integration', summary: before?.mode === input.mode ? 'Changed the PRA connection details' : said }),
  ]);
  quietUntil.delete(outletId);
  sweptAt.delete(outletId); // look again from the start, so bills made while it was off are not missed
  void reportChangedBills();
}

/** "Send again" on the settings page. */
export async function resendWaiting(outletId: string): Promise<void> {
  const c = await prisma.taxIntegration.findUnique({ where: { outletId } });
  if (!isActive(c)) throw ApiError.badRequest('This branch is not connected yet');
  quietUntil.delete(outletId);
  // A long list goes on in the background; the page shows what is left.
  const job = inTurn(outletId, () => sweep(c, true)).catch((err) => console.error('[tax] resend:', err instanceof Error ? err.message : err));
  await Promise.race([job, new Promise((r) => setTimeout(r, 15_000))]);
}

/** Sends a made-up bill to PRA's test system. Never in live mode: there it would be a false invoice. */
export async function testConnection(outletId: string): Promise<{ fiscalNumber: string }> {
  const c = await prisma.taxIntegration.findUnique({ where: { outletId } });
  if (!isActive(c) || c.mode !== 'test') throw ApiError.badRequest('Save the connection in Test mode first');
  const now = new Date();
  const invoice = buildInvoice(
    { orderNumber: 'TEST', createdAt: now, discount: 0, tax: 16, deliveryFee: 0, total: 116, items: [{ id: 'TEST', name: 'Test item', qty: 1, price: 100, discount: 0 }] },
    { posId: c.posId, pctCode: c.pctCode, usin: `TEST-${now.getTime()}`, paymentMode: 1, taxRate: 16 },
  );
  const result = await sendInvoice('test', openSecret(c.token), invoice);
  if (result.kind !== 'sent') throw ApiError.badRequest(result.error);
  return { fiscalNumber: result.fiscalNumber };
}
