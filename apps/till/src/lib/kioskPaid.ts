import type { PaymentInput } from "@pos/core";
import { walletLabel } from "./card.js";
import type { Cart } from "./cart.js";

/** The card payment a guest made on a kiosk, as the server lists it with the order. */
export interface KioskCard {
  id: string;
  brand: string | null;
  last4: string | null;
  wallet: string | null;
  amount: number;
}

/** What the receipt says about the card, e.g. "Apple Pay Visa ****1234". */
export const kioskCardLabel = (c: KioskCard) => [walletLabel(c.wallet), c.brand, c.last4 && `****${c.last4}`].filter(Boolean).join(" ");

/**
 * The payment that records a kiosk sale: the card payment the guest already made, for the whole bill.
 * The server ties it to the sale by its id, so the card payment is on the bill, can be refunded
 * and is no longer listed as taken but not rung up.
 */
export function kioskPayment(card: KioskCard, methodId: string): PaymentInput {
  return { id: crypto.randomUUID(), methodId, kind: "card", amount: card.amount, reference: kioskCardLabel(card) || undefined, cardTransactionId: card.id };
}

/** Whether the bill on the till is exactly what the guest paid; a sale for any other amount is not recorded as paid. */
export const matchesKioskCard = (cart: Cart, billTotal: number) => !!cart.paidAtKiosk && cart.paidAtKiosk.amount === billTotal;

interface PaidLine {
  variantId: string | null;
  unitPrice?: number;
  modifiers?: { optionId?: string }[];
}
const lineKey = (variantId: string, modifiers?: { optionId?: string }[]) => `${variantId}|${(modifiers ?? []).map((m) => m.optionId ?? "").sort().join(",")}`;

/**
 * Puts each line of the sale at the price the guest paid on the kiosk, matched by item and choices,
 * even if the till's own price has changed since. Lines it cannot match keep the till's price.
 */
export function atPaidPrices(cart: Cart, paid: PaidLine[]): Cart {
  const price = new Map<string, number>();
  for (const l of paid) if (l.variantId && l.unitPrice !== undefined) price.set(lineKey(l.variantId, l.modifiers), l.unitPrice);
  return {
    ...cart,
    lines: cart.lines.map((l) => {
      const p = l.variantId ? price.get(lineKey(l.variantId, l.modifiers)) : undefined;
      return p === undefined ? l : { ...l, unitPrice: p, listPrice: p };
    }),
  };
}
