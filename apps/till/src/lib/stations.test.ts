import { encodeReceipt } from "@pos/escpos";
import { describe, expect, it } from "vitest";
import type { KitchenStation } from "./db.js";
import { kitchenDoc } from "./print.js";
import { groupByStation } from "./stations.js";

const grill: KitchenStation = { id: "g", name: "Grill", nameAr: null, sort: 0, isDefault: false };
const bar: KitchenStation = { id: "b", name: "Bar", nameAr: null, sort: 1, isDefault: true };
const route: Record<string, string | null> = { burger: "g", cola: "b", fries: null };
const lines = [
  { variantId: "cola", name: "Cola" },
  { variantId: "burger", name: "Burger" },
  { variantId: "fries", name: "Fries" },
  { variantId: null, name: "Extra napkins" },
];

describe("kitchen stations on the till", () => {
  it("splits a send by station, in the business's order, with the default station taking the rest", () => {
    const groups = groupByStation(lines, [bar, grill], (v) => route[v] ?? null);
    expect(groups.map((g) => [g.station?.name, g.lines.map((l) => l.name)])).toEqual([
      ["Grill", ["Burger"]],
      ["Bar", ["Cola", "Fries", "Extra napkins"]],
    ]);
  });

  it("keeps items with no station on their own slip, last, when there is no default", () => {
    const groups = groupByStation(lines, [{ ...bar, isDefault: false }, grill], (v) => route[v] ?? null);
    expect(groups.map((g) => g.station?.name ?? null)).toEqual(["Grill", "Bar", null]);
    expect(groups.at(-1)!.lines.map((l) => l.name)).toEqual(["Fries", "Extra napkins"]);
  });

  it("is one slip for a business without stations", () => {
    const groups = groupByStation(lines, [], () => null);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.station).toBeNull();
    expect(groups[0]!.lines).toHaveLength(4);
  });

  it("prints the station's name at the top of its slip", () => {
    const ticket = { label: "Table 4", guests: 2, createdAt: "2026-12-03T10:00:00Z", lines: [{ name: "Burger", qty: 1, modifiers: [] }] };
    const text = Buffer.from(encodeReceipt(kitchenDoc(ticket, { by: "Aisha", timezone: "Asia/Dubai", station: "Grill" }), { width: 48 })).toString("latin1");
    expect(text.indexOf("GRILL")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("GRILL")).toBeLessThan(text.indexOf("Table 4"));
    expect(Buffer.from(encodeReceipt(kitchenDoc(ticket, { by: "Aisha", timezone: "Asia/Dubai" }), { width: 48 })).toString("latin1")).not.toContain("GRILL");
  });
});
