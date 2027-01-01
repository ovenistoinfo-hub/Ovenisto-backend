// Punjab Revenue Authority, eIMS cloud API. Fields and addresses are from PRA's own "POS Component User Manual" (2026)
// and "Technical Specification 1.2": https://e.pra.punjab.gov.pk/templates/
import { allocateDealDiscount, round2 } from '../deals/deal.pricing.js';

export type TaxMode = 'test' | 'live';
export const NEW_INVOICE = 1;
export const CREDIT_INVOICE = 3;

const BASE = process.env.PRA_API_BASE ?? 'https://ims.pral.com.pk/ims'; // overridden only by local tests
const PATH: Record<TaxMode, string> = { test: 'sandbox', live: 'production' };

/** The public page where a customer checks the bill; the QR code holds this address. */
export const verifyUrl = (fiscalNumber: string) =>
  `https://reg.pra.punjab.gov.pk/IMSFiscalReport/SearchPOSInvoice_Report.aspx?PRAInvNo=${encodeURIComponent(fiscalNumber)}`;

export interface BillForTax {
  orderNumber: string;
  createdAt: Date;
  discount: number; // order level; a line's own discount is on the line
  tax: number;
  deliveryFee: number;
  total: number;
  items: { id: string; name: string; qty: number; price: number; discount: number }[];
}

interface PraItem {
  ItemCode: string; ItemName: string; PCTCode: string; Quantity: number; TaxRate: number; SaleValue: number;
  Discount: number; FurtherTax: number; TaxCharged: number; TotalAmount: number; InvoiceType: number; RefUSIN: string | null;
}
export interface PraInvoice {
  InvoiceNumber: string; POSID: number; USIN: string; RefUSIN: string | null; DateTime: string;
  TotalSaleValue: number; TotalTaxCharged: number; TotalQuantity: number; Discount: number; FurtherTax: number;
  TotalBillAmount: number; PaymentMode: number; InvoiceType: number; Items: PraItem[];
}

const pktStamp = (d: Date) => new Date(d.getTime() + 5 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const sum = (ns: number[]) => round2(ns.reduce((a, b) => a + b, 0));

/** The bill in PRA's shape. Sale values are without tax and discount; the lines always add up to what the customer paid. */
export function buildInvoice(bill: BillForTax, o: { posId: string; pctCode: string; usin: string; paymentMode: number; taxRate: number }): PraInvoice {
  const gross = bill.items.map((i) => round2(i.price * i.qty - i.discount));
  const shares = allocateDealDiscount(bill.discount, gross);
  const net = gross.map((g, i) => round2(g - shares[i]));
  const taxes = allocateDealDiscount(bill.tax, net);
  // The branch's rate, unless the bill was made at another one (the rate changed since).
  const taxable = sum(net);
  const rate = Math.abs((taxable * o.taxRate) / 100 - bill.tax) <= 1 ? o.taxRate : taxable > 0 ? round2((bill.tax / taxable) * 100) : 0;
  const line = (code: string, name: string, qty: number, sale: number, tax: number, discount: number, taxRate: number): PraItem => ({
    ItemCode: code, ItemName: name.slice(0, 150), PCTCode: o.pctCode, Quantity: qty, TaxRate: taxRate, SaleValue: sale,
    Discount: discount, FurtherTax: 0, TaxCharged: tax, TotalAmount: round2(sale + tax), InvoiceType: NEW_INVOICE, RefUSIN: null,
  });
  const items = bill.items.map((i, n) => line(i.id.slice(0, 50), i.name, i.qty, net[n], taxes[n], round2(i.discount + shares[n]), rate));
  if (bill.deliveryFee > 0) items.push(line('DELIVERY', 'Delivery fee', 1, round2(bill.deliveryFee), 0, 0, 0)); // never taxed on our bills
  return {
    InvoiceNumber: '', POSID: Number(o.posId), USIN: o.usin, RefUSIN: null, DateTime: pktStamp(bill.createdAt),
    TotalSaleValue: sum(items.map((i) => i.SaleValue)), TotalTaxCharged: round2(bill.tax), TotalQuantity: bill.items.reduce((a, i) => a + i.qty, 0),
    Discount: sum(items.map((i) => i.Discount)), FurtherTax: 0, TotalBillAmount: round2(bill.total), PaymentMode: o.paymentMode,
    InvoiceType: NEW_INVOICE, Items: items,
  };
}

/** Takes a reported invoice back: the same bill, as a credit that points at it. */
export function creditFor(original: PraInvoice, usin: string, at: Date): PraInvoice {
  return {
    ...original, InvoiceNumber: '', USIN: usin, RefUSIN: original.USIN, InvoiceType: CREDIT_INVOICE, DateTime: pktStamp(at),
    Items: original.Items.map((i) => ({ ...i, InvoiceType: CREDIT_INVOICE, RefUSIN: original.USIN })),
  };
}

/** PRA's answer. Read from the text: the number is longer than a JavaScript number can hold, and the JSON may come quoted. */
export function readAnswer(body: string): { fiscalNumber: string } | { error: string } {
  const text = body.replace(/\\"/g, '"');
  const code = text.match(/"Code"\s*:\s*"?(\d+)/i)?.[1];
  const fiscalNumber = text.match(/"InvoiceNumber"\s*:\s*"?([0-9A-Za-z-]+)/i)?.[1];
  if (code === '100' && fiscalNumber && fiscalNumber !== 'null') return { fiscalNumber };
  const said = text.match(/"(?:Response|Errors?|Message)"\s*:\s*"([^"]+)"/i)?.[1];
  return { error: (said ?? 'PRA did not accept this bill').slice(0, 280) };
}

export type SendResult = { kind: 'sent'; fiscalNumber: string } | { kind: 'rejected'; error: string } | { kind: 'unreachable'; error: string };

export async function sendInvoice(mode: TaxMode, token: string, invoice: unknown): Promise<SendResult> {
  let res: Response;
  let body: string;
  try {
    res = await fetch(`${BASE}/${PATH[mode]}/api/Live/PostData`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(invoice),
      signal: AbortSignal.timeout(8000),
    });
    body = await res.text();
  } catch {
    return { kind: 'unreachable', error: 'PRA could not be reached. The bill will be sent again.' };
  }
  if (res.status === 401 || res.status === 403) return { kind: 'unreachable', error: 'PRA refused the connection. Check the token, and that PRA has allowed our server address.' };
  if (res.status >= 500) return { kind: 'unreachable', error: 'PRA is not working right now. The bill will be sent again.' };
  const answer = readAnswer(body);
  return 'fiscalNumber' in answer ? { kind: 'sent', ...answer } : { kind: 'rejected', ...answer };
}
