/**
 * Staff orders still carry the client's own prices and totals, so at least refuse numbers no screen can
 * produce: a negative quantity or amount lowers the day's sales and, at completion, adds stock back.
 * Price 0 is allowed (Buy X Get Y free lines). Returns an error message, or null when fine.
 */
export function invalidOrderMoney(body: Record<string, unknown>): string | null {
  const bad = (v: unknown, min: number, whole = false) => {
    if (v === undefined || v === null || v === '') return false;
    const n = Number(v);
    return !Number.isFinite(n) || n < min || (whole && !Number.isInteger(n));
  };
  for (const key of ['subtotal', 'tax', 'discount', 'total', 'deliveryFee', 'advancePayment']) {
    if (bad(body[key], 0)) return `${key} cannot be negative`;
  }
  if (bad(body.redeemPoints, 0, true)) return 'redeemPoints must be 0 or more';
  if (body.items === undefined) return null;
  if (!Array.isArray(body.items)) return 'items must be a list';
  for (const item of body.items as Record<string, unknown>[]) {
    const name = typeof item?.name === 'string' ? item.name : 'item';
    if (item?.qty === undefined || item.qty === null || bad(item.qty, 1, true)) return `Quantity of "${name}" must be 1 or more`;
    if (bad(item.price, 0) || bad(item.discount, 0)) return `Price of "${name}" cannot be negative`;
  }
  return null;
}
