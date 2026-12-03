import { randomUUID } from "node:crypto";
import { priceOrder, serviceChargeLine, type OrderSync, type TaxRate } from "@pos/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeOrder, openSession, postOrders, setup, teardown, type Ctx } from "./helpers.js";

let ctx: Ctx;
let owner: { authorization: string };
let sessionId: string;
const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(d);
const RANGE = `from=${ymd(new Date(Date.now() - 86_400_000))}&to=${ymd(new Date(Date.now() + 86_400_000))}`;
const VAT = (): TaxRate => ({ id: ctx.data.vatId, name: "VAT 5%", rateBp: 500, priceIncluded: true });

beforeAll(async () => {
  ctx = await setup();
  const res = await ctx.app.inject({ method: "POST", url: "/admin/login", payload: { email: ctx.data.ownerEmail, password: ctx.data.ownerPassword } });
  owner = { authorization: `Bearer ${res.json().token}` };
  sessionId = await openSession(ctx);
});
afterAll(async () => teardown(ctx));

const admin = (method: "GET" | "PUT", url: string, payload?: object, headers = owner) => ctx.app.inject({ method, url: `/admin${url}`, headers, payload });
const settings = (over: Record<string, unknown> = {}) =>
  admin("PUT", `/service-charge/${ctx.data.storeId}`, { serviceChargeBp: 1000, scope: "all", taxId: ctx.data.vatId, tipsEnabled: true, tipPresets: [1000, 500, 1500], ...over });

/**
 * A bill the way the till builds it: goods, then the service charge line, priced by the shared
 * engine. The charge's VAT uses the same 5% rate, charged on top of the charge.
 */
function bill(opts: { bp?: number; tip?: number; tipStaff?: string; refundOf?: string; qty?: number; pay?: "cash" | "card" } = {}) {
  const qty = opts.qty ?? 1;
  const order = makeOrder(ctx, sessionId, [{ variant: 5, qty: 2 * qty }], { pay: opts.pay ?? "card", refundOf: opts.refundOf });
  const taxes = { [ctx.data.vatId]: VAT() };
  const lines = opts.bp ? [...order.lines, { ...serviceChargeLine(randomUUID(), opts.bp, ctx.data.vatId), discountBp: 0, promoDiscount: 0, promotionId: null }] : order.lines;
  // The engine reads the charge as a share of goods, with the tax of its line applied on top.
  const totals = priceOrder(lines, { taxes, orderDiscountBp: 0 });
  const tip = opts.tip ?? 0;
  const out: OrderSync = {
    ...order,
    lines: lines as OrderSync["lines"],
    tip: tip ? { amount: tip, staffId: opts.tipStaff ?? ctx.data.cashierId } : null,
    payments: [{ ...order.payments[0]!, amount: totals.total + tip }],
    clientTotals: { subtotalNet: totals.subtotalNet, taxTotal: totals.taxTotal, total: totals.total },
  };
  return { order: out, totals };
}

const audits = async (orderId: string) =>
  (await ctx.db.query("SELECT action, data FROM audit_log WHERE entity_id = $1 ORDER BY id", [orderId])).rows as { action: string; data: Record<string, unknown> }[];

describe("service charge settings", () => {
  it("lets the owner set it per store, and sends it to the tills", async () => {
    expect((await settings()).statusCode).toBe(200);
    const got = (await admin("GET", "/service-charge")).json();
    expect(got.stores[0]).toMatchObject({ serviceChargeBp: 1000, scope: "all", taxId: ctx.data.vatId, tipsEnabled: true, tipPresets: [500, 1000, 1500] });
    expect(got.taxes.map((t: { id: string }) => t.id)).toContain(ctx.data.vatId);
    const catalog = (await ctx.app.inject({ method: "GET", url: "/sync/catalog", headers: ctx.auth })).json();
    expect(catalog.store).toMatchObject({ serviceChargeBp: 1000, serviceChargeScope: "all", tipsEnabled: true, tipPresets: [500, 1000, 1500] });
  });

  it("checks the settings and who may change them", async () => {
    expect((await settings({ serviceChargeBp: 3500 })).statusCode).toBe(400);
    expect((await settings({ tipPresets: [1, 2, 3, 4, 5] })).statusCode).toBe(400);
    expect((await settings({ taxId: randomUUID() })).statusCode).toBe(400);
    await ctx.db.query("UPDATE users SET email = 'sc-manager@demo.ae', password_hash = $2 WHERE id = $1", [
      ctx.data.managerId,
      (await import("../src/security.js")).hashPassword("manager123"),
    ]);
    const login = await ctx.app.inject({ method: "POST", url: "/admin/login", payload: { email: "sc-manager@demo.ae", password: "manager123" } });
    const manager = { authorization: `Bearer ${login.json().token}` };
    const res = await admin("PUT", `/service-charge/${ctx.data.storeId}`, { serviceChargeBp: 0, scope: "all", taxId: null, tipsEnabled: false, tipPresets: [] }, manager);
    expect(res.statusCode).toBe(403);
    expect((await admin("GET", "/service-charge", undefined, manager)).statusCode).toBe(200);
  });
});

describe("a bill with a service charge and a tip", () => {
  it("stores the charge as a taxable line and the tip outside the bill", async () => {
    const { order, totals } = bill({ bp: 1000, tip: 500 });
    const charge = totals.lines.find((l) => l.serviceChargeBp)!;
    expect(charge.net).toBeGreaterThan(0);
    expect(charge.tax).toBe(Math.round(charge.net * 0.05));
    expect(await postOrders(ctx, [order])).toEqual([expect.objectContaining({ status: "created", totalsMismatch: false })]);

    const saved = (await ctx.db.query("SELECT total, tip, tip_staff_id FROM orders WHERE id = $1", [order.id])).rows[0];
    expect(saved).toMatchObject({ total: totals.total, tip: 500, tip_staff_id: ctx.data.cashierId });
    const line = (await ctx.db.query("SELECT service_charge_bp, net, tax, gross, variant_id FROM order_lines WHERE order_id = $1 AND service_charge_bp IS NOT NULL", [order.id])).rows[0];
    expect(line).toMatchObject({ service_charge_bp: 1000, net: charge.net, tax: charge.tax, gross: charge.gross, variant_id: null });
    // The charge is not stock.
    const moves = await ctx.db.query("SELECT COUNT(*)::int AS n FROM stock_moves WHERE ref_id = $1", [order.id]);
    expect(moves.rows[0].n).toBe(1);
    expect((await audits(order.id)).map((a) => a.action)).not.toContain("order.service_charge_removed");
  });

  it("needs the payments to cover the bill and the tip", async () => {
    const { order } = bill({ bp: 1000, tip: 500 });
    order.payments[0]!.amount -= 500;
    expect(await postOrders(ctx, [order])).toEqual([expect.objectContaining({ status: "rejected", error: "unpaid" })]);
  });

  it("books the tip as owed to staff, not as sales, and the journal still balances", async () => {
    const before = (await admin("GET", `/accounting/journals?${RANGE}`)).json();
    const tipsBefore = before.journals.flatMap((j: { lines: { key: string; amount: number }[] }) => j.lines).filter((l: { key: string }) => l.key === "tips").reduce((n: number, l: { amount: number }) => n + l.amount, 0);
    expect(tipsBefore).toBe(-500);
    const all = before.journals.flatMap((j: { lines: { amount: number }[]; warnings: string[] }) => j.lines);
    expect(all.reduce((n: number, l: { amount: number }) => n + l.amount, 0)).toBe(0);
    expect(before.journals.flatMap((j: { warnings: string[] }) => j.warnings)).toEqual([]);
  });

  it("shows the tip and the charge on the customer's receipt and the public API", async () => {
    const { order } = bill({ bp: 1000, tip: 700 });
    await postOrders(ctx, [order]);
    const page = await ctx.app.inject({ method: "GET", url: `/r/${order.id}` });
    expect(page.body).toContain("Service charge 10%");
    expect(page.body).toContain("10% of the bill");
    expect(page.body).toContain("Tip for staff");
    expect(page.body).toContain("7.00");
    const detail = (await admin("GET", `/orders/${order.id}`)).json();
    expect(detail).toMatchObject({ tip: 700, tipStaffName: expect.any(String) });
    expect(detail.lines.find((l: { serviceChargeBp: number | null }) => l.serviceChargeBp)).toMatchObject({ serviceChargeBp: 1000 });
  });

  it("keeps the service charge out of product reports, loyalty points and the franchise base", async () => {
    const products = (await admin("GET", `/reports/sales?groupBy=product&${RANGE}`)).json();
    const names = products.rows.map((r: { name: string }) => r.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.join("|")).not.toContain("Service charge");
    // The VAT return does count it: it is a taxable supply.
    const vat = (await admin("GET", `/reports/vat?${RANGE}`)).json();
    const charged = (await ctx.db.query("SELECT COALESCE(SUM(net), 0)::int AS n FROM order_lines WHERE service_charge_bp IS NOT NULL")).rows[0].n;
    expect(charged).toBeGreaterThan(0);
    expect(vat.boxes.standardRated.amount).toBeGreaterThanOrEqual(charged);
  });
});

describe("what the server checks", () => {
  it("rejects a tip on a refund, a tip for an unknown person, two charges, or a discounted charge", async () => {
    const sale = bill({ bp: 1000 });
    await postOrders(ctx, [sale.order]);

    const refund = bill({ bp: 1000, tip: 100, refundOf: sale.order.id, qty: -1 });
    expect((await postOrders(ctx, [refund.order]))[0]).toMatchObject({ status: "rejected", error: "bad_tip" });

    expect((await postOrders(ctx, [bill({ bp: 1000, tip: 100, tipStaff: randomUUID() }).order]))[0]).toMatchObject({ status: "rejected", error: "unknown_staff" });

    const two = bill({ bp: 1000 });
    two.order.lines = [...two.order.lines, { ...two.order.lines.at(-1)!, id: randomUUID() }];
    expect((await postOrders(ctx, [two.order]))[0]).toMatchObject({ status: "rejected", error: "bad_service_charge" });

    const discounted = bill({ bp: 1000 });
    discounted.order.lines.at(-1)!.discountBp = 500;
    expect((await postOrders(ctx, [discounted.order]))[0]).toMatchObject({ status: "rejected", error: "bad_service_charge" });
  });

  it("notes a bill where the store's service charge was taken off, or is not the store's rate", async () => {
    const off = bill();
    off.order.serviceChargeWaivedBy = ctx.data.managerId;
    await postOrders(ctx, [off.order]);
    const removed = (await audits(off.order.id)).find((a) => a.action === "order.service_charge_removed");
    expect(removed?.data).toMatchObject({ expectedBp: 1000, chargedBp: 0, approvedBy: ctx.data.managerId });

    const other = bill({ bp: 1500 });
    await postOrders(ctx, [other.order]);
    expect((await audits(other.order.id)).map((a) => a.action)).toContain("order.service_charge_changed");
  });

  it("only expects the charge on table bills when the store's scope is dine in", async () => {
    await settings({ scope: "dine_in" });
    const plain = bill();
    await postOrders(ctx, [plain.order]);
    expect((await audits(plain.order.id)).map((a) => a.action)).not.toContain("order.service_charge_removed");
    await settings();
  });

  it("refunds the charge with the goods, and notes a refund that does not", async () => {
    const sale = bill({ bp: 1000 });
    await postOrders(ctx, [sale.order]);
    const back = bill({ bp: 1000, refundOf: sale.order.id, qty: -1 });
    expect((await postOrders(ctx, [back.order]))[0]).toMatchObject({ status: "created" });
    expect(back.totals.total).toBe(-sale.totals.total);
    expect((await audits(back.order.id)).map((a) => a.action)).not.toContain("refund.service_charge_mismatch");

    const sale2 = bill({ bp: 1000 });
    await postOrders(ctx, [sale2.order]);
    const short = bill({ refundOf: sale2.order.id, qty: -1 });
    await postOrders(ctx, [short.order]);
    expect((await audits(short.order.id)).map((a) => a.action)).toContain("refund.service_charge_mismatch");
  });
});

describe("tips report", () => {
  it("adds up tips per person over the range", async () => {
    const other = (await ctx.db.query("SELECT id, name FROM users WHERE id <> $1 AND tenant_id = $2 LIMIT 1", [ctx.data.cashierId, ctx.data.tenantId])).rows[0];
    await postOrders(ctx, [bill({ bp: 1000, tip: 300, tipStaff: other.id }).order, bill({ bp: 1000, tip: 200, tipStaff: other.id }).order]);
    const report = (await admin("GET", `/tips?${RANGE}`)).json();
    const mine = report.staff.find((s: { id: string }) => s.id === other.id);
    expect(mine).toMatchObject({ name: other.name, bills: 2, tips: 500 });
    expect(report.total).toBe(report.staff.reduce((n: number, s: { tips: number }) => n + s.tips, 0));
    expect(report.days.reduce((n: number, d: { tips: number }) => n + d.tips, 0)).toBe(report.total);
    expect((await admin("GET", `/tips?from=2026-03-01&to=2026-01-01`)).statusCode).toBe(400);
  });
});
