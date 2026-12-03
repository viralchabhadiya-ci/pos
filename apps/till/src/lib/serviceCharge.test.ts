import { checkPayments, priceOrder } from "@pos/core";
import { describe, expect, it } from "vitest";
import { addGiftCard, addItem, cartTotals, emptyCart, serviceChargeRate, withServiceCharge, type SellableItem } from "./cart.js";
import type { DeviceSetup, LocalOrder } from "./db.js";
import { receiptDoc } from "./print.js";
import { maxTip, presetLabel, tipFor } from "./tips.js";

const vat = { id: "vat", name: "VAT 5%", rateBp: 500, priceIncluded: false };
const burger: SellableItem = { variantId: "b", name: "Burger", price: 4000, taxId: "vat", uom: "unit" };
const store = { serviceChargeBp: 1000, serviceChargeScope: "dine_in" as const, serviceChargeTaxId: "vat" };
let n = 0;
const id = () => `line-${++n}`;
const table = { ...addItem(emptyCart(), burger, 2, id), tabId: "tab-1" };

describe("service charge on the till", () => {
  it("applies to a table's bill, not to a counter sale, under the dine-in scope", () => {
    const counter = addItem(emptyCart(), burger, 1, id);
    expect(serviceChargeRate(table, store)).toBe(1000);
    expect(serviceChargeRate(counter, store)).toBe(0);
    expect(serviceChargeRate(counter, { ...store, serviceChargeScope: "all" })).toBe(1000);
  });

  it("is off when the store has none, when a manager took it off, and for delivery or web orders", () => {
    expect(serviceChargeRate(table, { ...store, serviceChargeBp: 0 })).toBe(0);
    expect(serviceChargeRate({ ...table, serviceChargeOffBy: "mgr" }, store)).toBe(0);
    expect(serviceChargeRate({ ...table, delivery: { name: "Talabat", code: "T1" } }, store)).toBe(0);
    expect(serviceChargeRate({ ...table, webOrderId: "w1" }, store)).toBe(0);
  });

  it("does not charge on a bill of only gift cards", () => {
    const cards = addGiftCard({ ...emptyCart(), tabId: "tab-1" }, "GC-1", 5000);
    expect(serviceChargeRate(cards, store)).toBe(0);
  });

  it("adds the charge as a line, with VAT on top of it", () => {
    const charged = withServiceCharge(table, store);
    expect(charged.lines).toHaveLength(table.lines.length + 1);
    const t = cartTotals(charged, { vat });
    // 2 burgers at 40.00 = 80.00; 10% = 8.00; VAT on 88.00 = 4.40.
    expect(t.subtotalNet).toBe(8800);
    expect(t.taxTotal).toBe(440);
    expect(t.total).toBe(9240);
    expect(withServiceCharge({ ...table, serviceChargeOffBy: "mgr" }, store).lines).toEqual(table.lines);
  });

  it("returns the original sale's rate on a refund, in proportion to what comes back", () => {
    const refund = { ...addItem(emptyCart(), burger, -1, id), refundOfOrderId: "o1", serviceChargeBp: 1000, serviceChargeTaxId: "vat" };
    // The store's own setting is ignored: the sale decides.
    expect(serviceChargeRate(refund, { ...store, serviceChargeBp: 0 })).toBe(1000);
    const t = cartTotals(withServiceCharge(refund, store), { vat });
    expect(t.total).toBe(-4620);
    expect(serviceChargeRate({ ...refund, serviceChargeBp: undefined }, store)).toBe(0);
  });
});

describe("tips", () => {
  it("offers a share of the bill rounded to 25 fils", () => {
    expect(tipFor(9240, 1000)).toBe(925);
    expect(tipFor(10_000, 500)).toBe(500);
    expect(tipFor(333, 1000)).toBe(25);
    expect(tipFor(0, 1000)).toBe(0);
    expect(presetLabel(1000)).toBe("10%");
    expect(presetLabel(1250)).toBe("12.5%");
  });

  it("stops a tip larger than the bill, with room for small bills", () => {
    expect(maxTip(9240)).toBe(9240);
    expect(maxTip(300)).toBe(5000);
  });

  it("is paid with the bill but is no part of its total", () => {
    const total = cartTotals(withServiceCharge(table, store), { vat }).total;
    const pay = [{ id: "p", methodId: "card", kind: "card" as const, amount: total + 925 }];
    expect(checkPayments(total + 925, pay).complete).toBe(true);
    expect(checkPayments(total + 925, pay).remaining).toBe(0);
    // Judged against the bill alone the same payment is 9.25 too much: the tip is not in the total.
    expect(checkPayments(total, pay).remaining).toBe(-925);
  });
});

describe("receipt with service charge and tip", () => {
  const setup = { store: { name: "Demo", timezone: "Asia/Dubai" } } as DeviceSetup;
  const lines = withServiceCharge(table, store).lines.map((l) => ({ ...l, variantId: l.variantId }));
  const totals = priceOrder(lines, { taxes: { vat } });
  const payments = [{ id: "p1", methodId: "card", kind: "card" as const, amount: totals.total + 925 }];
  const order = {
    id: "o1",
    number: "D-1",
    refundOfOrderId: null,
    createdAt: "2026-10-22T08:30:00.000Z",
    lines,
    payments,
    totals,
    tip: { amount: 925, staffId: "s1" },
    payment: checkPayments(totals.total + 925, payments),
  } as unknown as LocalOrder;
  const text = (lang: "en" | "bilingual") =>
    receiptDoc(setup, order, { cashierName: "A", methods: [{ id: "card", name: "Card" }], lang })
      .blocks.map((b) => ("text" in b ? b.text : "left" in b ? `${b.left} ${b.right}` : ""))
      .join("\n")
      .replace(/[⁨⁩]/g, "");

  it("prints the charge as a share of the bill, then the tip below the total", () => {
    const t = text("en");
    expect(t).toContain("Service charge 10%");
    expect(t).toContain("10% of the bill 8.40");
    expect(t).not.toContain("1 x");
    expect(t).toContain("Tip for staff 9.25");
    expect(t).toContain("Payable AED 101.65");
    expect(t.indexOf("Total AED")).toBeLessThan(t.indexOf("Tip for staff"));
  });

  it("has the Arabic words in the bilingual receipt", () => {
    const t = text("bilingual");
    expect(t).toContain("رسوم الخدمة 10%");
    expect(t).toContain("إكرامية للموظفين");
  });
});
