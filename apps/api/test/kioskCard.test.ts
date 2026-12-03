import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimulatorProvider } from "../src/payments/simulator.js";
import { createPairingCode } from "../src/seed.js";
import { makeOrder, openSession, postOrders, setup, teardown, type Ctx } from "./helpers.js";

const DELAY = 60;
let ctx: Ctx;
let owner: { authorization: string };
let kioskId: string;
let kioskToken: string;
let terminalId: string;
let screen: { authorization: string };
let session: string;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  ctx.app.inject({ method, url: `/admin${url}`, headers: owner, payload: payload as object });
const till = (method: "GET" | "POST", url: string, payload?: unknown) => ctx.app.inject({ method, url, headers: ctx.auth, payload: payload as object });
const guest = (method: "GET" | "POST", url: string, payload?: unknown, ip = "10.0.0.1") =>
  ctx.app.inject({ method, url: `/shop-api${url}`, payload: payload as object, remoteAddress: ip });

interface Placed {
  id: string;
  token: string;
  short: number;
}
/** A guest's kiosk order for three of the first product. `total` can be set to pick the simulator's outcome (the last two digits). */
async function placeOrder(total?: number, token = kioskToken): Promise<Placed> {
  const v = ctx.data.variants[0]!;
  const res = await guest("POST", `/kiosk/${token}/orders`, { id: randomUUID(), lines: [{ variantId: v.id, qty: 3 }], expectedTotal: v.price * 3 });
  expect(res.statusCode).toBe(200);
  const placed = res.json() as Placed;
  if (total !== undefined) await ctx.db.query("UPDATE web_orders SET total = $2 WHERE id = $1", [placed.id, total]);
  return placed;
}
const pay = (p: Placed, id = randomUUID()) => guest("POST", `/dine-in/orders/${p.token}/pay`, { id });
const state = (p: Placed) => guest("GET", `/dine-in/orders/${p.token}`);
/** Polls the guest's order like the kiosk page does until the machine has answered. */
async function settled(p: Placed) {
  await wait(DELAY + 20);
  for (let i = 0; ; i++) {
    const res = await state(p);
    const s = res.json().payment?.status;
    if ((s !== "pending" && s !== "unknown") || i >= 50) return res.json();
    await wait(40);
  }
}
const web = async (id: string) => (await ctx.db.query("SELECT status, paid_at, accepted_at, ready_at FROM web_orders WHERE id = $1", [id])).rows[0];
const tickets = async (id: string) =>
  (await ctx.db.query("SELECT label, lines, status FROM kitchen_tickets WHERE web_order_id = $1 AND cancelled_at IS NULL", [id])).rows as {
    label: string;
    lines: { name: string; qty: number }[];
    status: string;
  }[];

beforeAll(async () => {
  ctx = await setup({ paymentProviders: new Map([["simulator", new SimulatorProvider(DELAY)]]) });
  owner = { authorization: `Bearer ${(await ctx.app.inject({ method: "POST", url: "/admin/login", payload: { email: ctx.data.ownerEmail, password: ctx.data.ownerPassword } })).json().token}` };
  await ctx.db.query("UPDATE products SET online = true WHERE tenant_id = $1", [ctx.data.tenantId]);
  const k = (await api("POST", "/kiosks", { storeId: ctx.data.storeId, name: "Entrance" })).json();
  kioskId = k.id;
  kioskToken = k.token;
  const code = await createPairingCode(ctx.db, ctx.data.registerId, "kitchen");
  const claim = await ctx.app.inject({ method: "POST", url: "/pairing/claim", payload: { code, deviceId: randomUUID(), deviceName: "Kitchen" } });
  screen = { authorization: `Bearer ${claim.json().token}` };
});
afterAll(async () => teardown(ctx));

describe("kiosk card terminal set-up", () => {
  it("offers only the counter while the kiosk has no card machine", async () => {
    expect((await guest("GET", `/kiosk/${kioskToken}`)).json().payment).toEqual({ card: false, counter: true });
    const p = await placeOrder();
    const res = await pay(p);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("no_terminal");
    const off = await api("PUT", `/kiosks/${kioskId}`, { name: "Entrance", counterPayment: false });
    expect(off.statusCode).toBe(409);
    await ctx.db.query("UPDATE web_orders SET status = 'cancelled' WHERE id = $1", [p.id]);
  });

  it("links a terminal to a kiosk, one per kiosk, and to a till or a kiosk but not both", async () => {
    const body = { kioskId, name: "Entrance terminal", provider: "simulator", terminalRef: "SIM-K1" };
    const made = await api("POST", "/terminals", body);
    expect(made.statusCode).toBe(200);
    terminalId = made.json().id;
    expect((await api("POST", "/terminals", { ...body, terminalRef: "SIM-K2" })).statusCode).toBe(409);
    expect((await api("POST", "/terminals", { ...body, registerId: ctx.data.registerId, terminalRef: "SIM-K3" })).statusCode).toBe(400);
    expect((await api("POST", "/terminals", { name: "Nowhere", provider: "simulator", terminalRef: "SIM-K4" })).statusCode).toBe(400);
    expect((await api("POST", "/terminals", { ...body, kioskId: randomUUID(), terminalRef: "SIM-K5" })).statusCode).toBe(404);
    const list = (await api("GET", "/terminals")).json().terminals;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kioskId, kioskName: "Entrance", registerId: null, storeName: expect.any(String) });
    // The till's own terminal lookup is not confused by a kiosk's terminal.
    expect((await till("GET", "/card/terminal")).json().terminal).toBeNull();
  });

  it("lets the owner turn off paying at the counter once there is a card machine", async () => {
    expect((await guest("GET", `/kiosk/${kioskToken}`)).json().payment).toEqual({ card: true, counter: true });
    expect((await api("PUT", `/kiosks/${kioskId}`, { name: "Entrance", counterPayment: false })).statusCode).toBe(200);
    expect((await guest("GET", `/kiosk/${kioskToken}`)).json().payment).toEqual({ card: true, counter: false });
    const kiosk = (await api("GET", `/restaurant?storeId=${ctx.data.storeId}`)).json().kiosks[0];
    expect(kiosk).toMatchObject({ counterPayment: false, terminal: { name: "Entrance terminal" } });
    expect((await api("PUT", `/kiosks/${kioskId}`, { name: "Entrance", counterPayment: true })).statusCode).toBe(200);
  });
});

describe("paying on the kiosk", () => {
  it("charges the order's total, then marks it paid and sends it to the kitchen once", async () => {
    const v = ctx.data.variants[0]!;
    const p = await placeOrder();
    expect((await state(p)).json()).toMatchObject({ status: "new", paid: false, payment: null, counterPayment: true });
    const start = await pay(p);
    expect(start.statusCode).toBe(200);
    expect(start.json()).toMatchObject({ paid: false, payment: { status: "pending", amount: v.price * 3 } });

    const done = await settled(p);
    expect(done).toMatchObject({ paid: true, status: "accepted", payment: { status: "approved", cardLast4: expect.stringMatching(/^\d{4}$/) } });
    const w = await web(p.id);
    expect(w.paid_at).toBeTruthy();
    expect(w.status).toBe("accepted");

    // Asking again (the kiosk polls, the till lists, the background check runs) does not send a second ticket.
    await state(p);
    await till("GET", "/web-orders");
    const t = await tickets(p.id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ label: `Order ${p.short}`, lines: [{ name: v.name, qty: 3 }] });

    const card = (await ctx.db.query("SELECT *, EXTRACT(EPOCH FROM updated_at - created_at) AS moved FROM card_transactions WHERE web_order_id = $1", [p.id])).rows;
    expect(card).toHaveLength(1);
    // Once the machine has answered, the payment is no longer "still starting", so it is asked about again.
    expect(Number(card[0].moved)).toBeGreaterThanOrEqual(0.001);
    expect(card[0]).toMatchObject({ register_id: null, kiosk_id: kioskId, kind: "sale", amount: v.price * 3, order_id: p.id, status: "approved" });
    const audit = await ctx.db.query("SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'kiosk.paid'", [p.id]);
    expect(audit.rowCount).toBe(1);
  });

  it("never charges twice: the same payment again, another payment while one is going, or two at once", async () => {
    const p = await placeOrder();
    const id = randomUUID();
    const [a, b] = await Promise.all([pay(p, id), pay(p, id)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const other = await pay(p, randomUUID());
    expect(other.statusCode).toBe(200);
    expect(other.json().payment.id).toBe(id);
    expect((await ctx.db.query("SELECT COUNT(*)::int AS n FROM card_transactions WHERE web_order_id = $1", [p.id])).rows[0].n).toBe(1);
    expect((await settled(p)).payment.status).toBe("approved");
    // Paid already: another payment is refused.
    const late = await pay(p, randomUUID());
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe("paid");
  });

  it("keeps the order waiting after a decline and lets the guest try again", async () => {
    const p = await placeOrder(1013);
    const first = await pay(p);
    const done = await settled(p);
    expect(done).toMatchObject({ paid: false, status: "new", payment: { status: "declined", message: expect.stringContaining("insufficient") } });
    expect(first.json().payment.id).toBe(done.payment.id);
    expect(await tickets(p.id)).toHaveLength(0);

    await ctx.db.query("UPDATE web_orders SET total = 1000 WHERE id = $1", [p.id]);
    const again = await pay(p);
    expect(again.statusCode).toBe(200);
    expect(again.json().payment.id).not.toBe(done.payment.id);
    expect((await settled(p)).paid).toBe(true);
    expect((await ctx.db.query("SELECT COUNT(*)::int AS n FROM card_transactions WHERE web_order_id = $1", [p.id])).rows[0].n).toBe(2);
  });

  it("makes the next guest wait while the card machine is in use, and frees it once that payment is done", async () => {
    const first = await placeOrder(1014);
    expect((await pay(first)).json().payment.status).toBe("pending");
    const second = await placeOrder(1000);
    const busy = await pay(second);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toBe("terminal_busy");
    const stop = await guest("POST", `/dine-in/orders/${first.token}/pay/cancel`);
    expect(stop.json().payment.status).toBe("cancelled");
    expect((await pay(second)).statusCode).toBe(200);
    expect((await settled(second)).paid).toBe(true);
  });

  it("cancels a waiting payment, and says approved when it was too late", async () => {
    const p = await placeOrder(1014);
    await pay(p);
    const stop = (await guest("POST", `/dine-in/orders/${p.token}/pay/cancel`)).json();
    expect(stop).toMatchObject({ paid: false, payment: { status: "cancelled" } });
    expect((await web(p.id)).status).toBe("new");

    const late = await placeOrder(1100);
    await pay(late);
    await wait(DELAY + 20);
    const tooLate = (await guest("POST", `/dine-in/orders/${late.token}/pay/cancel`)).json();
    expect(tooLate).toMatchObject({ paid: true, payment: { status: "approved" } });
    expect((await tickets(late.id)).length).toBe(1);
  });

  it("lets the guest give up on an unpaid order, but never on a paid or paying one", async () => {
    const unpaid = await placeOrder();
    const gone = (await guest("POST", `/dine-in/orders/${unpaid.token}/cancel`)).json();
    expect(gone.status).toBe("cancelled");
    expect((await state(unpaid)).json()).toMatchObject({ status: "cancelled", cancelReason: "Cancelled at the kiosk" });
    expect((await pay(unpaid)).statusCode).toBe(409);

    const paid = await placeOrder(1000);
    await pay(paid);
    await settled(paid);
    const kept = (await guest("POST", `/dine-in/orders/${paid.token}/cancel`)).json();
    expect(kept).toMatchObject({ paid: true, status: "new" });
    expect((await web(paid.id)).status).toBe("accepted");

    const paying = await placeOrder(1014);
    await pay(paying);
    const stillWaiting = (await guest("POST", `/dine-in/orders/${paying.token}/cancel`)).json();
    // The cancel stopped the payment first, so nothing is left going and the order is gone.
    expect(stillWaiting.payment.status).toBe("cancelled");
    expect(stillWaiting.status).toBe("cancelled");
  });

  it("keeps one guest's payment away from another's order and from a stranger", async () => {
    const a = await placeOrder(1000);
    const b = await placeOrder(1000);
    const id = randomUUID();
    await pay(a, id);
    expect((await pay(b, id)).statusCode).toBe(404);
    expect((await guest("POST", `/dine-in/orders/${"x".repeat(20)}/pay`, { id: randomUUID() })).statusCode).toBe(404);
    expect((await guest("POST", `/dine-in/orders/not-a-token/pay`, { id: randomUUID() })).statusCode).toBe(404);
    expect((await pay(a, "nope" as never)).statusCode).toBe(400);
    await settled(a);
    await ctx.db.query("UPDATE web_orders SET status = 'cancelled' WHERE id = $1", [b.id]);
  });

  it("answers 'unknown' when the machine does not answer, and finds the real result on the next check", async () => {
    const p = await placeOrder(1015);
    const first = (await pay(p)).json();
    expect(first.payment.status).toBe("unknown");
    const next = (await state(p)).json();
    expect(next).toMatchObject({ paid: true, payment: { status: "approved" } });
  });

  it("finishes an approved payment that nobody on the kiosk was watching", async () => {
    const p = await placeOrder(1000);
    await pay(p);
    await wait(DELAY + 20);
    expect((await web(p.id)).paid_at).toBeNull();
    const list = (await till("GET", "/web-orders")).json().orders as { id: string; paidAt: string | null; status: string; card: { last4: string; amount: number } | null }[];
    const o = list.find((x) => x.id === p.id)!;
    expect(o).toMatchObject({ status: "accepted", paidAt: expect.any(String), card: { amount: 1000, last4: expect.stringMatching(/^\d{4}$/) } });
    expect(await tickets(p.id)).toHaveLength(1);
  });

  it("shows the guest that the order is ready once the kitchen has made all of it", async () => {
    const p = await placeOrder(1000);
    await pay(p);
    await settled(p);
    const list = (await ctx.app.inject({ method: "GET", url: "/kitchen/tickets", headers: screen })).json().tickets as { id: string; label: string }[];
    const ticket = list.find((t) => t.label === `Order ${p.short}`)!;
    expect((await ctx.app.inject({ method: "POST", url: `/kitchen/tickets/${ticket.id}/status`, headers: screen, payload: { status: "ready" } })).statusCode).toBe(200);
    expect((await state(p)).json()).toMatchObject({ status: "ready", paid: true });
    expect((await web(p.id)).ready_at).toBeTruthy();
  });

  it("stops unpaid kiosk orders from piling up on a card-only kiosk", async () => {
    await api("PUT", `/kiosks/${kioskId}`, { name: "Entrance", counterPayment: false });
    await ctx.db.query("UPDATE web_orders SET created_at = now() - interval '2 hours' WHERE kiosk_id = $1 AND status = 'new'", [kioskId]);
    const v = ctx.data.variants[0]!;
    const res = await guest("POST", `/kiosk/${kioskToken}/orders`, { id: randomUUID(), lines: [{ variantId: v.id, qty: 1 }], expectedTotal: v.price }, "10.0.0.9");
    expect(res.statusCode).toBe(200);
    await api("PUT", `/kiosks/${kioskId}`, { name: "Entrance", counterPayment: true });
  });
});

describe("recording the sale on the till", () => {
  it("records the kiosk's card payment on the sale, hands the order over and keeps the books straight", async () => {
    const sessionId = (session = await openSession(ctx));
    const v = ctx.data.variants[0]!;
    const p = await placeOrder();
    await pay(p);
    const done = await settled(p);
    const card = done.payment.id as string;

    const order = makeOrder(ctx, sessionId, [{ variant: 0, qty: 3 }], { pay: "card" });
    order.id = p.id;
    order.webOrderId = p.id;
    order.payments[0]!.cardTransactionId = card;
    expect(order.payments[0]!.amount).toBe(v.price * 3);
    expect((await postOrders(ctx, [order]))[0]!.status).toBe("created");

    expect((await web(p.id)).status).toBe("collected");
    const linked = await ctx.db.query("SELECT card_transaction_id FROM payments WHERE order_id = $1", [p.id]);
    expect(linked.rows[0].card_transaction_id).toBe(card);
    const bad = await ctx.db.query("SELECT action FROM audit_log WHERE entity_id = $1 AND action IN ('order.card_mismatch', 'web_order.kiosk_paid_other_way')", [p.id]);
    expect(bad.rowCount).toBe(0);
    // The sale shows where the card payment is, so the till can refund it later.
    const sale = (await till("GET", `/orders/${p.id}`)).json();
    expect(JSON.stringify(sale)).toContain(card);
    const problems = (await api("GET", "/card-transactions?status=problem")).json();
    expect(problems.transactions.find((t: { id: string }) => t.id === card)).toBeUndefined();
  });

  it("notes it when the guest paid on the kiosk and the till took the money another way", async () => {
    const sessionId = session;
    const p = await placeOrder();
    await pay(p);
    await settled(p);
    const order = makeOrder(ctx, sessionId, [{ variant: 0, qty: 3 }], { pay: "cash" });
    order.id = p.id;
    order.webOrderId = p.id;
    expect((await postOrders(ctx, [order]))[0]!.status).toBe("created");
    const flagged = await ctx.db.query("SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'web_order.kiosk_paid_other_way'", [p.id]);
    expect(flagged.rowCount).toBe(1);
  });

  it("refuses to cancel an order that has a card payment, and refunds the card from a till with a terminal", async () => {
    const p = await placeOrder();
    await pay(p);
    const done = await settled(p);
    const cancel = await till("POST", `/web-orders/${p.id}/cancel`, { userId: ctx.data.cashierId, reason: "mistake" });
    expect(cancel.statusCode).toBe(409);
    expect(cancel.json().error).toBe("paid_by_card");

    // A till's own terminal refunds the kiosk's card payment.
    await api("POST", "/terminals", { registerId: ctx.data.registerId, name: "Till terminal", provider: "simulator", terminalRef: "SIM-T1" });
    const refund = await till("POST", "/card/payments", {
      id: randomUUID(),
      kind: "refund",
      amount: done.payment.amount,
      orderId: randomUUID(),
      userId: ctx.data.cashierId,
      refundOf: done.payment.id,
    });
    expect(refund.statusCode).toBe(200);
    expect(refund.json()).toMatchObject({ kind: "refund", amount: done.payment.amount });
  });

  it("lists a kiosk payment nobody recorded as a sale only after a few hours", async () => {
    const p = await placeOrder();
    await pay(p);
    const done = await settled(p);
    const id = done.payment.id as string;
    await ctx.db.query("UPDATE card_transactions SET created_at = now() - interval '1 hour' WHERE id = $1", [id]);
    const soon = (await api("GET", "/card-transactions?status=problem")).json();
    expect(soon.transactions.find((t: { id: string }) => t.id === id)).toBeUndefined();
    await ctx.db.query("UPDATE card_transactions SET created_at = now() - interval '4 hours' WHERE id = $1", [id]);
    const later = (await api("GET", "/card-transactions?status=problem")).json();
    expect(later.transactions.find((t: { id: string }) => t.id === id)).toMatchObject({ kioskId, registerName: "Entrance", status: "approved" });
  });
});

describe("kiosk removal", () => {
  it("switches the kiosk's card terminal off with the kiosk", async () => {
    expect((await api("DELETE", `/kiosks/${kioskId}`)).statusCode).toBe(200);
    const t = await ctx.db.query("SELECT active FROM payment_terminals WHERE id = $1", [terminalId]);
    expect(t.rows[0].active).toBe(false);
  });
});
