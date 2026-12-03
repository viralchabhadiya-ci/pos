import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPairingCode } from "../src/seed.js";
import { hashPassword } from "../src/security.js";
import { setup, teardown, type Ctx } from "./helpers.js";

let ctx: Ctx;
let owner: { authorization: string };
let manager: { authorization: string };
let grill: string;
let bar: string;
let allScreen: { authorization: string };
let grillScreen: { authorization: string };
let allScreenId: string;
let grillScreenId: string;

const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers = owner) =>
  ctx.app.inject({ method, url: `/admin${url}`, headers, payload: payload as object });
const till = (method: "GET" | "POST", url: string, payload?: unknown) => ctx.app.inject({ method, url, headers: ctx.auth, payload: payload as object });
const screenCall = (who: { authorization: string }, method: "GET" | "POST", url: string, payload?: unknown) =>
  ctx.app.inject({ method, url, headers: who, payload: payload as object });

const productOf = async (variant: number) => (await ctx.db.query("SELECT product_id, p.category_id FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = $1", [ctx.data.variants[variant]!.id])).rows[0] as { product_id: string; category_id: string };
const vid = (n: number) => ctx.data.variants[n]!.id;

const send = (lines: { variant?: number; name: string; qty?: number }[], label = "Table 3") => {
  const body = {
    id: randomUUID(),
    tabId: null,
    label,
    guests: 2,
    lines: lines.map((l, i) => ({ lineId: `l${i}`, variantId: l.variant === undefined ? null : vid(l.variant), name: l.name, qty: l.qty ?? 1, modifiers: [], note: null })),
    userId: ctx.data.cashierId,
    createdAt: new Date().toISOString(),
  };
  return body;
};
const ticketsOf = async (sourceId: string) =>
  (await ctx.db.query("SELECT id, station_id AS \"stationId\", lines FROM kitchen_tickets WHERE source_id = $1 ORDER BY created_at, id", [sourceId])).rows as {
    id: string;
    stationId: string | null;
    lines: { name: string }[];
  }[];

async function pairScreen(name: string) {
  const code = await createPairingCode(ctx.db, ctx.data.registerId, "kitchen");
  const deviceId = randomUUID();
  const res = await ctx.app.inject({ method: "POST", url: "/pairing/claim", payload: { code, deviceId, deviceName: name } });
  expect(res.statusCode).toBe(200);
  const id = (await ctx.db.query("SELECT id FROM devices WHERE name = $1 ORDER BY paired_at DESC LIMIT 1", [name])).rows[0].id as string;
  return { headers: { authorization: `Bearer ${res.json().token}` }, id };
}

beforeAll(async () => {
  ctx = await setup();
  const login = (email: string, password: string) => ctx.app.inject({ method: "POST", url: "/admin/login", payload: { email, password } });
  owner = { authorization: `Bearer ${(await login(ctx.data.ownerEmail, ctx.data.ownerPassword)).json().token}` };
  await ctx.db.query("UPDATE users SET email = 'ks-manager@demo.ae', password_hash = $2 WHERE id = $1", [ctx.data.managerId, hashPassword("manager123")]);
  await ctx.db.query("INSERT INTO user_stores (user_id, store_id, tenant_id) VALUES ($1, $2, $3)", [ctx.data.managerId, ctx.data.storeId, ctx.data.tenantId]);
  manager = { authorization: `Bearer ${(await login("ks-manager@demo.ae", "manager123")).json().token}` };
});
afterAll(async () => teardown(ctx));

describe("kitchen stations set-up", () => {
  it("lets head office make stations, with unique names and one default", async () => {
    const g = await api("POST", "/kitchen-stations", { name: "Grill", nameAr: "الشواء" });
    expect(g.statusCode).toBe(200);
    grill = g.json().id;
    const b = await api("POST", "/kitchen-stations", { name: "Bar" });
    bar = b.json().id;
    expect((await api("POST", "/kitchen-stations", { name: "grill" })).statusCode).toBe(409);
    expect((await api("POST", "/kitchen-stations", { name: "" })).statusCode).toBe(400);

    // Making another the default takes it off the first.
    expect((await api("PUT", `/kitchen-stations/${bar}`, { name: "Bar", isDefault: true })).statusCode).toBe(200);
    expect((await api("PUT", `/kitchen-stations/${grill}`, { name: "Grill", nameAr: "الشواء", isDefault: true })).statusCode).toBe(200);
    const list = (await api("GET", "/kitchen-stations")).json();
    expect(list.stations.map((s: { name: string; isDefault: boolean }) => [s.name, s.isDefault])).toEqual([
      ["Grill", true],
      ["Bar", false],
    ]);
    expect((await api("PUT", `/kitchen-stations/${randomUUID()}`, { name: "X" })).statusCode).toBe(404);
  });

  it("lets a manager see the stations but only head office change them", async () => {
    expect((await api("GET", "/kitchen-stations", undefined, manager)).statusCode).toBe(200);
    expect((await api("POST", "/kitchen-stations", { name: "Cold" }, manager)).statusCode).toBe(403);
    expect((await api("PUT", "/kitchen-stations/routing", { categories: [], products: [] }, manager)).statusCode).toBe(403);
    expect((await api("DELETE", `/kitchen-stations/${bar}`, undefined, manager)).statusCode).toBe(403);
  });

  it("sends products and categories to stations, and counts what reaches none", async () => {
    // No default: drinks and food are not routed anywhere until sent.
    await api("PUT", `/kitchen-stations/${grill}`, { name: "Grill", nameAr: "الشواء", isDefault: false });
    expect((await api("GET", "/kitchen-stations")).json().unrouted).toBeGreaterThan(0);
    const a = await productOf(0);
    const c = await productOf(4);
    const res = await api("PUT", "/kitchen-stations/routing", { categories: [{ id: a.category_id, stationId: bar }], products: [{ id: c.product_id, stationId: grill }] });
    expect(res.json().changed).toBe(2);
    expect((await api("PUT", "/kitchen-stations/routing", { categories: [{ id: a.category_id, stationId: bar }], products: [] })).json().changed).toBe(0);
    expect((await api("PUT", "/kitchen-stations/routing", { categories: [{ id: a.category_id, stationId: randomUUID() }], products: [] })).statusCode).toBe(400);
    const list = (await api("GET", "/kitchen-stations")).json();
    expect(list.stations.find((s: { id: string }) => s.id === bar)).toMatchObject({ categories: 1 });
    expect(list.stations.find((s: { id: string }) => s.id === grill)).toMatchObject({ products: 1 });
  });

  it("gets the tills' catalog the stations and each product's", async () => {
    const catalog = (await till("GET", "/sync/catalog")).json();
    expect(catalog.kitchenStations.map((s: { name: string }) => s.name).sort()).toEqual(["Bar", "Grill"]);
    const c = await productOf(4);
    expect(catalog.products.find((p: { id: string }) => p.id === c.product_id).stationId).toBe(grill);
    const a = await productOf(0);
    expect(catalog.categories.find((x: { id: string }) => x.id === a.category_id).stationId).toBe(bar);
  });
});

describe("tickets by station", () => {
  it("splits a send into one ticket per station: the product's own, then its category's, then the default", async () => {
    const food = (await productOf(4)).product_id;
    const drink = (await productOf(0)).product_id;
    expect(food).not.toBe(drink);
    // A third kind of item, to be sent to the default station (Bar).
    await api("PUT", `/kitchen-stations/${bar}`, { name: "Bar", isDefault: true });
    const other = await productOf(6);
    const t = send([
      { variant: 4, name: "Burger", qty: 2 },
      { variant: 0, name: "Water" },
      { variant: 6, name: "Salt snack" },
      { name: "Sauce on the side" },
    ]);
    const res = await till("POST", "/kitchen-tickets", t);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: "created", tickets: 2 });
    const made = await ticketsOf(t.id);
    expect(made).toHaveLength(2);
    expect(made.find((x) => x.stationId === grill)!.lines.map((l) => l.name)).toEqual(["Burger"]);
    expect(made.find((x) => x.stationId === bar)!.lines.map((l) => l.name).sort()).toEqual(["Salt snack", "Sauce on the side", "Water"]);
    expect(other.product_id).toBeTruthy();
    // Nothing the kitchen doesn't need: the product is not on the ticket.
    expect(JSON.stringify(made[0]!.lines)).not.toContain("variantId");

    // Sending the same ticket again makes nothing, even if the rules changed in between.
    await api("PUT", "/kitchen-stations/routing", { categories: [], products: [{ id: food, stationId: bar }] });
    expect((await till("POST", "/kitchen-tickets", t)).json()).toMatchObject({ status: "duplicate" });
    expect(await ticketsOf(t.id)).toHaveLength(2);
    await api("PUT", "/kitchen-stations/routing", { categories: [], products: [{ id: food, stationId: grill }] });
  });

  it("keeps a send for one station as one ticket under the id the till gave it", async () => {
    const t = send([{ variant: 4, name: "Burger" }]);
    expect((await till("POST", "/kitchen-tickets", t)).json().tickets).toBe(1);
    const made = await ticketsOf(t.id);
    expect(made.map((x) => x.id)).toEqual([t.id]);
  });

  it("finds no station for a business that has none", async () => {
    const other = (await ctx.db.query("INSERT INTO tenants (id, name) VALUES ($1, 'Other') RETURNING id", [randomUUID()])).rows[0].id as string;
    expect(other).toBeTruthy();
    const none = await import("../src/kitchen/tickets.js");
    const route = await none.stationsOf(ctx.db, other, [vid(0)]);
    expect(route.of(vid(0))).toBeNull();
  });
});

describe("kitchen screens by station", () => {
  beforeAll(async () => {
    const a = await pairScreen("Pass");
    allScreen = a.headers;
    allScreenId = a.id;
    const g = await pairScreen("Grill screen");
    grillScreen = g.headers;
    grillScreenId = g.id;
    await ctx.db.query("UPDATE kitchen_tickets SET status = 'done', done_at = now() - interval '2 hours'");
  });

  it("lets head office or the store's manager choose the stations of a screen", async () => {
    const list = (await api("GET", "/kitchen-stations")).json();
    expect(list.screens.map((s: { name: string }) => s.name).sort()).toEqual(["Grill screen", "Pass"]);
    expect((await api("PUT", `/kitchen-screens/${grillScreenId}`, { stationIds: [grill] }, manager)).statusCode).toBe(200);
    expect((await api("PUT", `/kitchen-screens/${grillScreenId}`, { stationIds: [randomUUID()] })).statusCode).toBe(400);
    expect((await api("PUT", `/kitchen-screens/${randomUUID()}`, { stationIds: null })).statusCode).toBe(404);
    // A till is not a kitchen screen.
    const tillId = (await ctx.db.query("SELECT id FROM devices WHERE role = 'till' LIMIT 1")).rows[0].id;
    expect((await api("PUT", `/kitchen-screens/${tillId}`, { stationIds: null })).statusCode).toBe(404);
    expect(((await api("GET", "/kitchen-stations")).json().screens.find((s: { id: string }) => s.id === grillScreenId)).stationIds).toEqual([grill]);
  });

  it("shows a screen the tickets of its stations only, and the pass everything", async () => {
    const t = send([{ variant: 4, name: "Burger" }, { variant: 0, name: "Water" }], "Table 9");
    await till("POST", "/kitchen-tickets", t);
    const grillList = (await screenCall(grillScreen, "GET", "/kitchen/tickets")).json();
    expect(grillList.tickets.map((x: { label: string; stationName: string }) => [x.label, x.stationName])).toEqual([["Table 9", "Grill"]]);
    expect(grillList.stations).toEqual([{ id: grill, name: "Grill", nameAr: "الشواء" }]);
    const passList = (await screenCall(allScreen, "GET", "/kitchen/tickets")).json();
    expect(passList.tickets.map((x: { stationName: string }) => x.stationName).sort()).toEqual(["Bar", "Grill"]);
    expect(passList.stations).toBeNull();
  });

  it("stops a screen from changing another station's ticket", async () => {
    const t = send([{ variant: 4, name: "Burger" }, { variant: 0, name: "Water" }], "Table 10");
    await till("POST", "/kitchen-tickets", t);
    const barTicket = (await ticketsOf(t.id)).find((x) => x.stationId === bar)!;
    const grillTicket = (await ticketsOf(t.id)).find((x) => x.stationId === grill)!;
    expect((await screenCall(grillScreen, "POST", `/kitchen/tickets/${barTicket.id}/status`, { status: "ready" })).statusCode).toBe(404);
    expect((await screenCall(grillScreen, "POST", `/kitchen/tickets/${barTicket.id}/lines`, { lineId: "l1", done: true })).statusCode).toBe(404);
    expect((await screenCall(grillScreen, "POST", `/kitchen/tickets/${grillTicket.id}/status`, { status: "ready" })).json()).toMatchObject({ status: "ready", stationName: "Grill" });
    // The pass can do either.
    expect((await screenCall(allScreen, "POST", `/kitchen/tickets/${barTicket.id}/status`, { status: "ready" })).json().status).toBe("ready");
    // The waiter hears about food from both stations.
    const recent = (await screenCall(grillScreen, "POST", `/kitchen/tickets/${grillTicket.id}/status`, { status: "done" })).json();
    expect(recent.status).toBe("done");
    expect((await screenCall(grillScreen, "GET", "/kitchen/tickets")).json().recent.map((x: { id: string }) => x.id)).toEqual([grillTicket.id]);
  });

  it("shows the kitchen today by station in the back office", async () => {
    const k = (await api("GET", `/restaurant?storeId=${ctx.data.storeId}`)).json().kitchen;
    expect(k.byStation.map((s: { name: string }) => s.name)).toEqual(["Grill", "Bar"]);
    expect(k.byStation[0].tickets).toBeGreaterThanOrEqual(2);
  });
});

describe("deleting a station", () => {
  it("sends its items back to no station and puts its screens back on everything", async () => {
    const c = await productOf(4);
    expect((await api("DELETE", `/kitchen-stations/${grill}`)).statusCode).toBe(200);
    expect((await api("DELETE", `/kitchen-stations/${grill}`)).statusCode).toBe(404);
    expect((await ctx.db.query("SELECT station_id FROM products WHERE id = $1", [c.product_id])).rows[0].station_id).toBeNull();
    expect((await ctx.db.query("SELECT station_ids FROM devices WHERE id = $1", [grillScreenId])).rows[0].station_ids).toBeNull();
    // The till hears the product changed.
    const catalog = (await till("GET", "/sync/catalog?since=" + encodeURIComponent(new Date(Date.now() - 60_000).toISOString()))).json();
    expect(catalog.products.find((p: { id: string }) => p.id === c.product_id).stationId).toBeNull();
    // Old tickets of the station stay, shown on the pass.
    expect((await screenCall(allScreen, "GET", "/kitchen/tickets")).statusCode).toBe(200);
  });
});
