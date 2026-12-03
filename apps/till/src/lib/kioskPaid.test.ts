import { describe, expect, it } from "vitest";
import { addItem, emptyCart, promoteCart, type PromoEnv } from "./cart.js";
import { atPaidPrices, kioskCardLabel, kioskPayment, matchesKioskCard } from "./kioskPaid.js";

const card = { id: "11111111-1111-4111-8111-111111111111", brand: "Visa", last4: "4242", wallet: null, amount: 1575 };
const item = { variantId: "v1", name: "Latte", price: 500, taxId: "vat", uom: "unit" as const };

describe("a kiosk order paid by card", () => {
  it("is recorded as one card payment for the whole bill, tied to the guest's card payment", () => {
    const p = kioskPayment(card, "m-card");
    expect(p).toMatchObject({ methodId: "m-card", kind: "card", amount: 1575, cardTransactionId: card.id, reference: "Visa ****4242" });
    expect(kioskCardLabel({ ...card, wallet: "apple_pay" })).toBe("Apple Pay Visa ****4242");
    expect(kioskCardLabel({ ...card, brand: null, last4: null })).toBe("");
  });

  it("is only recorded when the bill is what the guest paid", () => {
    const cart = { ...emptyCart(), paidAtKiosk: card };
    expect(matchesKioskCard(cart, 1575)).toBe(true);
    expect(matchesKioskCard(cart, 1500)).toBe(false);
    expect(matchesKioskCard(emptyCart(), 1575)).toBe(false);
  });

  it("keeps the prices the guest paid, matched by item and choices, not the till's new prices", () => {
    let cart = addItem(emptyCart(), item, 2, undefined, [{ groupId: "g", optionId: "large", name: "Large", price: 200 }]);
    cart = addItem(cart, item, 1);
    const paid = [
      { variantId: "v1", unitPrice: 650, modifiers: [{ optionId: "large" }] },
      { variantId: "v1", unitPrice: 450, modifiers: [] },
    ];
    const lines = atPaidPrices(cart, paid).lines;
    expect(lines.map((l) => [l.qty, l.unitPrice, l.listPrice])).toEqual([
      [2, 650, 650],
      [1, 450, 450],
    ]);
    expect(atPaidPrices(cart, []).lines.map((l) => l.unitPrice)).toEqual(cart.lines.map((l) => l.unitPrice));
  });

  it("is never changed by promotions after it was paid", () => {
    const cart = { ...addItem(emptyCart(), item, 1), paidAtKiosk: card };
    const env: PromoEnv = { promotions: [], products: new Map(), storeId: "s", timezone: "Asia/Dubai" };
    const res = promoteCart(cart, env);
    expect(res.cart).toBe(cart);
    expect(res.applied).toEqual([]);
  });
});
