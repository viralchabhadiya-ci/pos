import { describe, expect, it } from "vitest";
import { pointsEligible, priceOrder, serviceChargeLine, type LineInput, type TaxRate } from "./index.js";

const VAT: TaxRate = { id: "vat", name: "VAT 5%", rateBp: 500, priceIncluded: true };
const taxes = { vat: VAT };
const line = (id: string, unitPrice: number, qty = 1, extra: Partial<LineInput> = {}): LineInput => ({
  id,
  variantId: `v-${id}`,
  name: id,
  unitPrice,
  qty,
  taxId: "vat",
  ...extra,
});

describe("service charge", () => {
  it("charges a share of the goods before VAT, with VAT on top", () => {
    // AED 105.00 of food is 100.00 + 5.00 VAT; 10% service is 10.00 + 0.50 VAT.
    const t = priceOrder([line("a", 10_500), serviceChargeLine("s", 1000, "vat")], { taxes });
    const s = t.lines[1]!;
    expect(s).toMatchObject({ name: "Service charge 10%", qty: 1, unitPrice: 1050, net: 1000, tax: 50, gross: 1050 });
    expect(t.total).toBe(11_550);
    expect(t.subtotalNet).toBe(11_000);
    expect(t.taxTotal).toBe(550);
    expect(t.taxes).toEqual([{ taxId: "vat", name: "VAT 5%", rateBp: 500, net: 11_000, tax: 550 }]);
  });

  it("follows discounts, leaves out gift cards, and takes no discount itself", () => {
    const t = priceOrder(
      [line("a", 21_000), line("g", 5_000, 1, { variantId: null, giftCardCode: "GC1", taxId: null }), serviceChargeLine("s", 1250, "vat")],
      { taxes, orderDiscountBp: 5000 },
    );
    // Food 210.00 less half is 105.00 = 100.00 net; 12.5% of that is 12.50 + 0.63 VAT.
    expect(t.lines[2]).toMatchObject({ name: "Service charge 12.50%", net: 1250, tax: 63, orderDiscount: 0, lineDiscount: 0 });
    expect(t.total).toBe(10_500 + 5_000 + 1_313);
  });

  it("goes back on a refund in proportion", () => {
    const t = priceOrder([line("a", 10_500, -1), serviceChargeLine("s", 1000, "vat")], { taxes });
    expect(t.lines[1]).toMatchObject({ qty: -1, unitPrice: 1050, net: -1000, tax: -50, gross: -1050 });
    expect(t.total).toBe(-11_550);
  });

  it("earns no loyalty points", () => {
    const t = priceOrder([line("a", 10_500), serviceChargeLine("s", 1000, "vat")], { taxes });
    expect(pointsEligible(t.lines, [])).toBe(10_500);
  });
});
