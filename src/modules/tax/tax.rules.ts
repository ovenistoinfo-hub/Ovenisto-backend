import { nonZeroMethods, parsePaymentMethodAmounts } from '../cash-settlement/cash-settlement.service.js';
import { isOnlinePaid, isUnpaidMethod } from '../payments/payment.rules.js';
import { CREDIT_INVOICE, NEW_INVOICE } from './pra.js';

/** Money only partly in: "Advance (Cash): Rs.500" with the rest still to come. */
const isAdvanceOnly = (pm: string | null) => /^\s*advance\b/i.test(pm ?? '') && !/cod balance/i.test(pm ?? '');

/** A bill is reported once it is paid (or finished), whatever screen that happened on. */
export function isBillDue(o: { status: string; paymentMethod: string | null }): boolean {
  if (o.status === 'CANCELLED' || o.status === 'AWAITING_PAYMENT') return false;
  return o.status === 'COMPLETED' || (!isUnpaidMethod(o.paymentMethod) && !isAdvanceOnly(o.paymentMethod));
}

export interface SentRow { type: number; status: string; total: number }

/** What PRA still has to be told about this order: nothing, a new invoice, or a credit for the last one. */
export function nextStep(order: { status: string; paymentMethod: string | null; total: number }, rows: SentRow[]): 'new' | 'credit' | null {
  if (rows.some((r) => r.status !== 'sent')) return null; // that one goes first
  const last = rows[rows.length - 1];
  const reported = last?.type === NEW_INVOICE ? last : null;
  // shortcut: a swap of dishes at exactly the same total is not seen as a change; compare the lines if PRA asks for it
  if (reported) return order.status === 'CANCELLED' || Math.abs(reported.total - order.total) >= 0.01 ? 'credit' : null;
  return isBillDue(order) && order.total > 0 ? 'new' : null;
}

/** PRA's payment codes: 1 cash, 2 card (also wallets and online), 5 mixed, 6 cheque. */
export function paymentMode(pm: string | null, total: number, configured: string[]): number {
  if (isOnlinePaid(pm)) return 2;
  const codes = new Set(Object.keys(nonZeroMethods(parsePaymentMethodAmounts(isUnpaidMethod(pm) ? 'Cash' : pm, total, configured))).map((m) => {
    const name = m.trim().toLowerCase();
    if (name === 'cash' || name === 'account' || name === 'cash on delivery') return 1;
    return name.includes('cheque') ? 6 : 2;
  }));
  return codes.size > 1 ? 5 : [...codes][0] ?? 1;
}

export { CREDIT_INVOICE, NEW_INVOICE };
