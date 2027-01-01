import { describe, expect, it } from 'vitest';
import { buildInvoice, creditFor, readAnswer } from '../pra.js';
import { isBillDue, nextStep, paymentMode } from '../tax.rules.js';

const at = new Date('2027-01-01T19:30:00Z'); // 00:30 on the 2nd in Pakistan
const bill = {
  orderNumber: 'ORD-9', createdAt: at, discount: 252, tax: 161, deliveryFee: 150, total: 1319,
  items: [{ id: 'a', name: 'Burger', qty: 2, price: 520, discount: 0 }, { id: 'b', name: 'Fries', qty: 1, price: 220, discount: 0 }],
};
const opts = { posId: '123456', pctCode: '98012000', usin: 'ORD-9', paymentMode: 1, taxRate: 16 };

describe('the bill PRA gets', () => {
  const inv = buildInvoice(bill, opts);
  it('adds up to what the customer paid, line by line', () => {
    const add = (k: 'SaleValue' | 'TaxCharged' | 'TotalAmount' | 'Discount') => Math.round(inv.Items.reduce((a, i) => a + i[k], 0) * 100) / 100;
    expect([add('SaleValue'), add('TaxCharged'), add('TotalAmount'), add('Discount')]).toEqual([1158, 161, 1319, 252]);
    expect([inv.TotalSaleValue, inv.TotalTaxCharged, inv.TotalBillAmount, inv.Discount, inv.TotalQuantity]).toEqual([1158, 161, 1319, 252, 3]);
    expect(inv.Items.map((i) => i.TaxRate)).toEqual([16, 16, 0]); // delivery is not taxed
    expect(inv.DateTime).toBe('2027-01-02 00:30:00');
  });
  it('keeps the rate the bill was made at when the setting has changed since', () => {
    expect(buildInvoice({ ...bill, discount: 0, tax: 63, deliveryFee: 0, total: 1323 }, opts).Items[0].TaxRate).toBe(5);
  });
  it('takes a bill back with a credit that points at it', () => {
    const c = creditFor(inv, 'ORD-9-2', at);
    expect(c).toMatchObject({ InvoiceType: 3, RefUSIN: 'ORD-9', USIN: 'ORD-9-2', TotalBillAmount: 1319 });
    expect(c.Items.every((i) => i.InvoiceType === 3 && i.RefUSIN === 'ORD-9')).toBe(true);
  });
});

describe("PRA's answer", () => {
  it('keeps every digit of the long number, also when the answer comes quoted', () => {
    expect(readAnswer('{"InvoiceNumber":90000520191112000369,"Response":"Invoice received successfully","Code":"100"}')).toEqual({ fiscalNumber: '90000520191112000369' });
    expect(readAnswer('"{\\"InvoiceNumber\\":\\"126983DJCN820607\\",\\"Code\\":\\"100\\"}"')).toEqual({ fiscalNumber: '126983DJCN820607' });
  });
  it('says why a bill was refused', () => {
    expect(readAnswer('{"InvoiceNumber":"Not Available","Code":"104","Response":"POSID is invalid"}')).toEqual({ error: 'POSID is invalid' });
    expect(readAnswer('<html>')).toEqual({ error: 'PRA did not accept this bill' });
  });
});

describe('what has to be reported', () => {
  const o = (status: string, paymentMethod: string | null, total = 500) => ({ status, paymentMethod, total });
  it('a bill is due once it is paid or finished', () => {
    expect(isBillDue(o('PENDING', 'Cash'))).toBe(true);
    expect(isBillDue(o('COMPLETED', 'Pending'))).toBe(true);
    expect(isBillDue(o('PENDING', 'Pending'))).toBe(false);
    expect(isBillDue(o('PENDING', 'Advance (JazzCash): Rs.200'))).toBe(false);
    expect(isBillDue(o('CANCELLED', 'Cash'))).toBe(false);
    expect(isBillDue(o('AWAITING_PAYMENT', null))).toBe(false);
  });
  it('a change or a cancel takes the old invoice back, then reports the new total', () => {
    const sent = (type: number, total = 500) => ({ type, total, status: 'sent' });
    expect(nextStep(o('PENDING', 'Cash'), [])).toBe('new');
    expect(nextStep(o('PENDING', 'Cash'), [sent(1)])).toBeNull();
    expect(nextStep(o('PENDING', 'Cash', 700), [sent(1)])).toBe('credit');
    expect(nextStep(o('PENDING', 'Cash', 700), [sent(1), sent(3)])).toBe('new');
    expect(nextStep(o('CANCELLED', 'Cash'), [sent(1)])).toBe('credit');
    expect(nextStep(o('CANCELLED', 'Cash'), [sent(1), sent(3)])).toBeNull();
    expect(nextStep(o('PENDING', 'Cash', 700), [{ type: 1, total: 500, status: 'pending' }])).toBeNull();
  });
  it('knows cash, cards, wallets and split payments apart', () => {
    const own = ['Cash', 'Credit Card', 'Account', 'JazzCash', 'EasyPaisa'];
    expect(['Cash', 'Credit Card', 'JazzCash', 'Online (Safepay)', 'Pending', 'Cash: Rs.300, JazzCash: Rs.200', 'JazzCash: Rs.300, EasyPaisa: Rs.200'].map((m) => paymentMode(m, 500, own))).toEqual([1, 2, 2, 2, 1, 5, 2]);
  });
});
