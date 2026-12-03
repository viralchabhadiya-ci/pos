import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MessageSender, OutgoingMessage, Senders } from "../src/crm/senders.js";
import { makeOrder, openSession, postOrders, setup, teardown, type Ctx } from "./helpers.js";

let ctx: Ctx;
let owner: { authorization: string };
let sessionId: string;
const sent: (OutgoingMessage & { channel: string })[] = [];
const fake = (channel: string): MessageSender => ({
  transport: "test",
  send: async (m) => {
    sent.push({ ...m, channel });
    return {};
  },
});

beforeAll(async () => {
  const senders: Senders = { email: fake("email"), sms: fake("sms"), whatsapp: fake("whatsapp") };
  ctx = await setup({ senders });
  const res = await ctx.app.inject({ method: "POST", url: "/admin/login", payload: { email: ctx.data.ownerEmail, password: ctx.data.ownerPassword } });
  owner = { authorization: `Bearer ${res.json().token}` };
  sessionId = await openSession(ctx);
});
afterAll(async () => teardown(ctx));

const settings = (enabled: Record<string, boolean>, extra: Record<string, unknown> = {}) =>
  ctx.app.inject({
    method: "PUT",
    url: "/admin/online-payments",
    headers: owner,
    payload: { linkMinutes: 15, bnplMin: 10_000, bnplMax: 500_000, enabled, ...extra },
  });
const start = (provider: string, amount: number, extra: Record<string, unknown> = {}) =>
  ctx.app.inject({
    method: "POST",
    url: "/pay-links",
    headers: ctx.auth,
    payload: { id: randomUUID(), provider, amount, orderId: randomUUID(), userId: ctx.data.cashierId, ...extra },
  });
const status = (id: string) => ctx.app.inject({ method: "GET", url: `/pay-links/${id}`, headers: ctx.auth });
const tokenOf = (url: string) => url.split("/pay/")[1]!;
const customer = (token: string, outcome: "paid" | "declined") =>
  ctx.app.inject({
    method: "POST",
    url: `/pay/${token}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: `outcome=${outcome}`,
  });
const methodFor = async (provider: string) =>
  (await ctx.db.query("SELECT id, kind FROM payment_methods WHERE tenant_id = $1 AND provider = $2", [ctx.data.tenantId, provider])).rows[0] as {
    id: string;
    kind: "bnpl" | "pay_link";
  };

/** A sale of 20 litres of milk (AED 130) paid by the given link. */
async function saleWithLink(provider: string) {
  const order = makeOrder(ctx, sessionId, [{ variant: 4, qty: 20 }]);
  const amount = order.clientTotals.total;
  const link = (await start(provider, amount, { orderId: order.id })).json();
  await customer(tokenOf(link.url), "paid");
  const m = await methodFor(provider);
  order.payments = [{ id: randomUUID(), methodId: m.id, kind: m.kind, amount, payLinkId: link.id }];
  return { order, link, amount };
}

describe("pay by link and buy now, pay later", () => {
  it("refuses a provider the business has not switched on", async () => {
    const res = await start("tabby", 20_000);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("not_enabled");
  });

  it("lets the owner switch providers on, which gives the tills a payment method for each", async () => {
    expect((await settings({ tabby: true, tamara: true, link: true })).statusCode).toBe(200);
    const got = (await ctx.app.inject({ method: "GET", url: "/admin/online-payments", headers: owner })).json();
    expect(got.providers.map((p: { id: string; enabled: boolean }) => [p.id, p.enabled])).toEqual([
      ["tabby", true],
      ["tamara", true],
      ["link", true],
    ]);
    const sync = (await ctx.app.inject({ method: "GET", url: "/sync/catalog", headers: ctx.auth })).json();
    const linkMethods = sync.paymentMethods.filter((m: { provider: string | null }) => m.provider);
    expect(linkMethods).toHaveLength(3);
    expect(linkMethods.find((m: { provider: string }) => m.provider === "tabby")).toMatchObject({ kind: "bnpl", name: "Tabby", active: true });
    // Switching on again does not make a second method.
    await settings({ tabby: true });
    expect((await ctx.db.query("SELECT COUNT(*)::int AS n FROM payment_methods WHERE provider = 'tabby'")).rows[0].n).toBe(1);
  });

  it("checks the settings", async () => {
    expect((await settings({}, { bnplMin: 50_000, bnplMax: 10_000 })).statusCode).toBe(400);
    expect((await settings({}, { linkMinutes: 2 })).statusCode).toBe(400);
  });

  it("keeps pay later within the bill limits", async () => {
    const low = await start("tabby", 9_999);
    expect(low.statusCode).toBe(409);
    expect(low.json()).toMatchObject({ error: "amount_out_of_range", message: "Tabby takes bills from AED 100.00 to AED 5,000.00" });
    // A card link has no limits.
    expect((await start("link", 500)).json().status).toBe("pending");
  });

  it("opens a link the customer pays on the checkout page, once", async () => {
    const id = randomUUID();
    const res = await start("tamara", 30_000, { id });
    expect(res.json()).toMatchObject({ id, status: "pending", provider: "tamara", instalments: 3, amount: 30_000 });
    const again = (await start("tamara", 30_000, { id })).json();
    expect(again.url).toBe(res.json().url);
    expect((await ctx.db.query("SELECT COUNT(*)::int AS n FROM payment_links WHERE id = $1", [id])).rows[0].n).toBe(1);

    const token = tokenOf(res.json().url);
    const page = await ctx.app.inject({ method: "GET", url: `/pay/${token}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("AED 300.00");
    expect(page.body).toContain("3 payments of AED 100.00");
    expect(page.body).toContain("Test checkout");

    const back = await customer(token, "paid");
    expect(back.statusCode).toBe(303);
    expect((await status(id)).json()).toMatchObject({ status: "paid", message: "Paid by the customer" });
    expect((await ctx.app.inject({ method: "GET", url: `/pay/${token}` })).body).toContain("Paid. Thank you!");
    // A paid link stays paid, whatever comes after.
    await customer(token, "declined");
    const cancel = await ctx.app.inject({ method: "POST", url: `/pay-links/${id}/cancel`, headers: ctx.auth, payload: { userId: ctx.data.cashierId } });
    expect(cancel.json().status).toBe("paid");
  });

  it("lets the customer decline, and the cashier cancel an open link", async () => {
    const a = (await start("link", 1_500)).json();
    await customer(tokenOf(a.url), "declined");
    expect((await status(a.id)).json().status).toBe("declined");

    const b = (await start("link", 1_500)).json();
    const cancel = await ctx.app.inject({ method: "POST", url: `/pay-links/${b.id}/cancel`, headers: ctx.auth, payload: { userId: ctx.data.cashierId } });
    expect(cancel.json().status).toBe("cancelled");
    await customer(tokenOf(b.url), "paid");
    expect((await status(b.id)).json().status).toBe("cancelled");
  });

  it("expires a link left open past its time", async () => {
    const l = (await start("link", 2_000)).json();
    await ctx.db.query("UPDATE payment_links SET expires_at = now() - interval '1 second' WHERE id = $1", [l.id]);
    await customer(tokenOf(l.url), "paid");
    expect((await status(l.id)).json()).toMatchObject({ status: "expired" });
    expect((await ctx.app.inject({ method: "GET", url: `/pay/${tokenOf(l.url)}` })).body).toContain("This link has expired");
    expect((await ctx.app.inject({ method: "GET", url: "/pay/not-a-real-token" })).statusCode).toBe(404);
  });

  it("texts the link, or sends it on WhatsApp later", async () => {
    sent.length = 0;
    const l = (await start("tabby", 20_000, { phone: "+971 50 123 4567" })).json();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: "sms", to: "+971501234567" });
    expect(sent[0]!.text).toContain("pay AED 200.00 with Tabby here:");
    expect(sent[0]!.text).toContain(tokenOf(l.url));

    const res = await ctx.app.inject({
      method: "POST",
      url: `/pay-links/${l.id}/send`,
      headers: ctx.auth,
      payload: { userId: ctx.data.cashierId, phone: "0501112222", channel: "whatsapp" },
    });
    expect(res.statusCode).toBe(200);
    expect(sent[1]).toMatchObject({ channel: "whatsapp", to: "0501112222" });
    const bad = await ctx.app.inject({ method: "POST", url: `/pay-links/${l.id}/send`, headers: ctx.auth, payload: { userId: ctx.data.cashierId, phone: "abc" } });
    expect(bad.statusCode).toBe(400);
  });

  it("puts a paid link on the bill when the sale syncs", async () => {
    const { order, link } = await saleWithLink("tabby");
    expect((await postOrders(ctx, [order]))[0]).toMatchObject({ status: "created" });
    const pay = await ctx.db.query("SELECT kind, pay_link_id FROM payments WHERE order_id = $1", [order.id]);
    expect(pay.rows[0]).toMatchObject({ kind: "bnpl", pay_link_id: link.id });
    expect((await ctx.db.query("SELECT order_id FROM payment_links WHERE id = $1", [link.id])).rows[0].order_id).toBe(order.id);
    const flagged = await ctx.db.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'order.pay_link_mismatch' AND entity_id = $1", [order.id]);
    expect(flagged.rows[0].n).toBe(0);
  });

  it("rejects a link payment without its link, and flags one that was not paid", async () => {
    const m = await methodFor("link");
    const bare = makeOrder(ctx, sessionId, [{ variant: 0, qty: 1 }]);
    bare.payments = [{ id: randomUUID(), methodId: m.id, kind: "pay_link", amount: bare.clientTotals.total }];
    expect((await postOrders(ctx, [bare]))[0]).toMatchObject({ status: "rejected", error: "bad_payment" });

    const unpaid = makeOrder(ctx, sessionId, [{ variant: 0, qty: 1 }]);
    const l = (await start("link", unpaid.clientTotals.total, { orderId: unpaid.id })).json();
    unpaid.payments = [{ id: randomUUID(), methodId: m.id, kind: "pay_link", amount: unpaid.clientTotals.total, payLinkId: l.id }];
    expect((await postOrders(ctx, [unpaid]))[0]).toMatchObject({ status: "created" });
    const flagged = await ctx.db.query("SELECT data FROM audit_log WHERE action = 'order.pay_link_mismatch' AND entity_id = $1", [unpaid.id]);
    expect(flagged.rows[0].data).toMatchObject({ status: "pending" });
  });

  it("refunds back to the same Tabby payment, never more than was paid", async () => {
    const { order, amount } = await saleWithLink("tabby");
    await postOrders(ctx, [order]);
    const found = (await ctx.app.inject({ method: "GET", url: `/pay-links/for-order/${order.id}`, headers: ctx.auth })).json().links;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ provider: "tabby", leftToRefund: amount });

    const refund = (body: Record<string, unknown>) =>
      ctx.app.inject({ method: "POST", url: "/pay-links/refunds", headers: ctx.auth, payload: { orderId: randomUUID(), userId: ctx.data.cashierId, refundOf: found[0].id, ...body } });
    // The refund bill for two litres of milk, paid back to Tabby.
    const back = makeOrder(ctx, sessionId, [{ variant: 4, qty: -2 }], { refundOf: order.id });
    const backLink = (await refund({ id: randomUUID(), orderId: back.id, amount: -back.clientTotals.total })).json();
    expect(backLink).toMatchObject({ kind: "refund", status: "paid", amount: 1_300 });
    const m = await methodFor("tabby");
    back.payments = [{ id: randomUUID(), methodId: m.id, kind: "bnpl", amount: back.clientTotals.total, payLinkId: backLink.id }];
    expect((await postOrders(ctx, [back]))[0]).toMatchObject({ status: "created" });
    expect((await ctx.db.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'order.pay_link_mismatch' AND entity_id = $1", [back.id])).rows[0].n).toBe(0);

    const id = randomUUID();
    const first = await refund({ id, amount: 5_000 });
    expect(first.json()).toMatchObject({ kind: "refund", status: "paid", amount: 5_000, provider: "tabby" });
    expect((await refund({ id, amount: 5_000 })).json().id).toBe(id);
    expect((await ctx.db.query("SELECT COUNT(*)::int AS n FROM payment_links WHERE refund_of = $1", [found[0].id])).rows[0].n).toBe(2);

    const over = await refund({ id: randomUUID(), amount: amount - 1_300 - 4_999 });
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toBe("over_refund");
    const left = (await ctx.app.inject({ method: "GET", url: `/pay-links/for-order/${order.id}`, headers: ctx.auth })).json().links[0];
    expect(left.leftToRefund).toBe(amount - 1_300 - 5_000);
    // The provider can refuse a refund (the simulator refuses amounts ending in .13).
    expect((await refund({ id: randomUUID(), amount: 113 })).json()).toMatchObject({ status: "failed", message: "Refund refused by the provider" });
  });

  it("refuses to refund to a link that was not paid", async () => {
    const l = (await start("link", 700)).json();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/pay-links/refunds",
      headers: ctx.auth,
      payload: { id: randomUUID(), orderId: randomUUID(), userId: ctx.data.cashierId, refundOf: l.id, amount: 700 },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("not_paid");
  });

  it("shows paid links that never reached a bill, until a manager sorts them or the owner refunds them", async () => {
    const a = (await start("link", 4_200)).json();
    const b = (await start("tamara", 12_000)).json();
    await customer(tokenOf(a.url), "paid");
    await customer(tokenOf(b.url), "paid");
    await ctx.db.query("UPDATE payment_links SET updated_at = now() - interval '11 minutes' WHERE id = ANY($1)", [[a.id, b.id]]);

    const list = async () => (await ctx.app.inject({ method: "GET", url: "/admin/pay-links?status=problem", headers: owner })).json();
    const before = await list();
    expect(before.problems).toBeGreaterThanOrEqual(2);
    expect(before.links.map((l: { id: string }) => l.id)).toEqual(expect.arrayContaining([a.id, b.id]));

    expect((await ctx.app.inject({ method: "POST", url: `/admin/pay-links/${a.id}/resolve`, headers: owner })).statusCode).toBe(200);
    const refund = await ctx.app.inject({ method: "POST", url: `/admin/pay-links/${b.id}/refund`, headers: owner, payload: { id: randomUUID() } });
    expect(refund.json()).toMatchObject({ kind: "refund", status: "paid", amount: 12_000 });

    const after = await list();
    expect(after.links.map((l: { id: string }) => l.id)).not.toContain(a.id);
    expect(after.links.map((l: { id: string }) => l.id)).not.toContain(b.id);
    const all = (await ctx.app.inject({ method: "GET", url: "/admin/pay-links", headers: owner })).json();
    expect(all.links.find((l: { id: string }) => l.id === b.id)).toMatchObject({ refunded: 12_000, problem: false });
  });

  it("lets only the owner change online payments", async () => {
    const staff = await ctx.app.inject({
      method: "POST",
      url: "/admin/staff",
      headers: owner,
      payload: { name: "Sara (manager)", role: "manager", pin: "7788", email: "sara.links@demo.ae", password: "sarapass1" },
    });
    expect(staff.statusCode).toBe(200);
    const login = await ctx.app.inject({ method: "POST", url: "/admin/login", payload: { email: "sara.links@demo.ae", password: "sarapass1" } });
    const manager = { authorization: `Bearer ${login.json().token}` };
    const res = await ctx.app.inject({ method: "PUT", url: "/admin/online-payments", headers: manager, payload: { linkMinutes: 15, bnplMin: 0, bnplMax: 1, enabled: {} } });
    expect(res.statusCode).toBe(403);
    expect((await ctx.app.inject({ method: "GET", url: "/admin/pay-links", headers: manager })).statusCode).toBe(200);
  });
});

