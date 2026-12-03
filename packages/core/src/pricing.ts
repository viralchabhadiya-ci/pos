import { allocate, mulDiv } from "./money.js";

/** A tax rate. `rateBp` is in basis points: 500 = 5%. */
export interface TaxRate {
  id: string;
  name: string;
  rateBp: number;
  /** True when product prices already include this tax (usual for UAE retail shelf prices). */
  priceIncluded: boolean;
}

export interface LineInput {
  id: string;
  /** The product sold; null only on a gift card line, which sells stored value, not goods. */
  variantId: string | null;
  /** Set on a line that sells or tops up a gift card. It takes no discount or promotion. */
  giftCardCode?: string;
  name: string;
  /** Unit price in minor units, as stored on the product (tax-inclusive or not, per its tax). */
  unitPrice: number;
  /** Quantity; up to 3 decimals for weighed items. Negative for returns. */
  qty: number;
  /** Line discount in basis points: 1000 = 10%. */
  discountBp?: number;
  /**
   * Discount from a promotion, as an amount in minor units with the same sign as the line
   * (negative on a return). Worked out by applyPromotions; applied after the line discount.
   */
  promoDiscount?: number;
  /** The item promotion behind promoDiscount, if any. */
  promotionId?: string | null;
  /** Tax applied to the line; null for out-of-scope items. */
  taxId: string | null;
  /**
   * Set on a service charge line: this rate (1000 = 10%) of the bill's goods before VAT. Its
   * amount is worked out here from the other lines, so unitPrice is ignored; VAT is added on top.
   */
  serviceChargeBp?: number;
}

/** A line that sells goods or services, not a gift card or a service charge. */
export const isGoodsLine = (l: { giftCardCode?: string | null; serviceChargeBp?: number | null }) => !l.giftCardCode && !l.serviceChargeBp;

export interface PricingContext {
  taxes: Record<string, TaxRate>;
  /** Order-level discount in basis points, spread across lines before tax. */
  orderDiscountBp?: number;
}

export interface PricedLine extends LineInput {
  /** unitPrice x qty before any discount. */
  amount: number;
  lineDiscount: number;
  promoDiscount: number;
  orderDiscount: number;
  net: number;
  tax: number;
  gross: number;
}

export interface TaxSummary {
  taxId: string;
  name: string;
  rateBp: number;
  net: number;
  tax: number;
}

export interface OrderTotals {
  lines: PricedLine[];
  /** Sum of line amounts before discounts, in each line's price basis. */
  amountTotal: number;
  discountTotal: number;
  subtotalNet: number;
  taxTotal: number;
  total: number;
  taxes: TaxSummary[];
}

const QTY_SCALE = 1000;

/** Quantity is held to 3 decimals so weighed items (kg) price exactly. */
export function normalizeQty(qty: number): number {
  return Math.round(qty * QTY_SCALE) / QTY_SCALE;
}

/**
 * Prices an order. Rounding is per line, half away from zero, so a refund of a line
 * reverses exactly what the sale charged. The same function runs on the till and the
 * server; the server's result is the one that is stored.
 */
export function priceOrder(inputs: LineInput[], ctx: PricingContext): OrderTotals {
  const goods = inputs.filter((l) => !l.serviceChargeBp);
  const priced = priceGoods(goods, ctx);
  // A service charge is a share of the goods before VAT (gift cards are not goods), with VAT on top.
  const base = priced.filter(isGoodsLine).reduce((s, l) => s + l.net, 0);
  let next = 0;
  const lines = inputs.map((l): PricedLine => {
    if (!l.serviceChargeBp) return priced[next++]!;
    const tax = l.taxId ? ctx.taxes[l.taxId] : undefined;
    if (l.taxId && !tax) throw new Error(`Unknown tax ${l.taxId} on line ${l.id}`);
    const net = mulDiv(base, l.serviceChargeBp, 10_000);
    const taxAmount = tax ? mulDiv(net, tax.rateBp, 10_000) : 0;
    const gross = net + taxAmount;
    // One unit, negative on a refund, so the line reads like any other.
    const qty = base < 0 ? -1 : 1;
    return {
      ...l,
      qty,
      unitPrice: Math.abs(gross),
      discountBp: 0,
      promotionId: null,
      amount: gross,
      lineDiscount: 0,
      promoDiscount: 0,
      orderDiscount: 0,
      net,
      tax: taxAmount,
      gross,
    };
  });
  return summarise(lines, ctx);
}

function priceGoods(inputs: LineInput[], ctx: PricingContext): PricedLine[] {
  const amounts = inputs.map((l) => mulDiv(l.unitPrice, Math.round(normalizeQty(l.qty) * QTY_SCALE), QTY_SCALE));
  // Gift card lines sell money at face value, so no discount ever touches them.
  const lineDiscounts = inputs.map((l, i) => (l.giftCardCode ? 0 : mulDiv(amounts[i]!, l.discountBp ?? 0, 10_000)));
  const promos = inputs.map((l, i) => {
    const p = l.giftCardCode ? 0 : (l.promoDiscount ?? 0);
    const room = amounts[i]! - lineDiscounts[i]!;
    // A promotion never takes a line below zero, nor flips its sign.
    if (p === 0 || room === 0 || Math.sign(p) !== Math.sign(room)) return 0;
    return Math.abs(p) > Math.abs(room) ? room : p;
  });
  const afterLine = amounts.map((a, i) => a - lineDiscounts[i]! - promos[i]!);

  const discountable = afterLine.map((a, i) => (inputs[i]!.giftCardCode ? 0 : a));
  const orderDiscountTotal = mulDiv(
    discountable.reduce((s, a) => s + a, 0),
    ctx.orderDiscountBp ?? 0,
    10_000,
  );
  const orderDiscounts = allocate(orderDiscountTotal, discountable);

  return inputs.map((l, i) => {
    const priced = afterLine[i]! - orderDiscounts[i]!;
    const tax = l.taxId ? ctx.taxes[l.taxId] : undefined;
    if (l.taxId && !tax) throw new Error(`Unknown tax ${l.taxId} on line ${l.id}`);
    let net: number;
    let taxAmount: number;
    if (!tax) {
      net = priced;
      taxAmount = 0;
    } else if (tax.priceIncluded) {
      net = mulDiv(priced, 10_000, 10_000 + tax.rateBp);
      taxAmount = priced - net;
    } else {
      net = priced;
      taxAmount = mulDiv(priced, tax.rateBp, 10_000);
    }
    return {
      ...l,
      qty: normalizeQty(l.qty),
      amount: amounts[i]!,
      lineDiscount: lineDiscounts[i]!,
      promoDiscount: promos[i]!,
      orderDiscount: orderDiscounts[i]!,
      net,
      tax: taxAmount,
      gross: net + taxAmount,
    };
  });
}

function summarise(lines: PricedLine[], ctx: PricingContext): OrderTotals {
  const byTax = new Map<string, TaxSummary>();
  for (const line of lines) {
    if (!line.taxId) continue;
    const rate = ctx.taxes[line.taxId]!;
    const entry = byTax.get(rate.id) ?? { taxId: rate.id, name: rate.name, rateBp: rate.rateBp, net: 0, tax: 0 };
    entry.net += line.net;
    entry.tax += line.tax;
    byTax.set(rate.id, entry);
  }

  const sum = (f: (l: PricedLine) => number) => lines.reduce((s, l) => s + f(l), 0);
  return {
    lines,
    amountTotal: sum((l) => l.amount),
    discountTotal: sum((l) => l.lineDiscount + l.promoDiscount + l.orderDiscount),
    subtotalNet: sum((l) => l.net),
    taxTotal: sum((l) => l.tax),
    total: sum((l) => l.gross),
    taxes: [...byTax.values()],
  };
}

/** The rate as shown to people: 1000 is "10", 1250 is "12.50". */
export const serviceChargePct = (bp: number): string => (bp % 100 ? (bp / 100).toFixed(2) : String(bp / 100));

/** "Service charge" in Arabic, for the second language of receipts and the customer display. */
export const SERVICE_CHARGE_AR = "رسوم الخدمة";

/** The service charge line for a bill. Its amount is worked out by priceOrder. */
export function serviceChargeLine(id: string, bp: number, taxId: string | null): LineInput {
  return { id, variantId: null, name: `Service charge ${serviceChargePct(bp)}%`, unitPrice: 0, qty: 1, taxId, serviceChargeBp: bp };
}
