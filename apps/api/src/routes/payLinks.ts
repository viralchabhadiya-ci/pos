import { formatMoney } from "@pos/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DeviceContext } from "../app.js";
import { withTx } from "../db.js";
import { HttpError } from "../errors.js";
import { LINK_PROVIDERS, type LinkProviderId } from "../payments/links.js";
import {
  FINAL_LINK,
  expireLinks,
  linkRequest,
  linkView,
  newToken,
  onlineSettings,
  providerFor,
  refundLink,
  saveLink,
} from "../payments/linkService.js";
import { audit } from "./audit.js";
import { esc, page } from "./receiptPage.js";

const Provider = z.enum(Object.keys(LINK_PROVIDERS) as [LinkProviderId, ...LinkProviderId[]]);

const Phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9 ]{7,20}$/, "Enter a phone number like +971 50 123 4567")
  .transform((v) => v.replace(/\s+/g, ""));

const StartSchema = z.object({
  /** Made on the till, so pressing twice gives the one link. */
  id: z.string().uuid(),
  provider: Provider,
  amount: z.number().int().positive().max(100_000_000),
  orderId: z.string().uuid(),
  userId: z.string().uuid(),
  /** Where to text the link; without it the customer scans the QR code. */
  phone: Phone.nullish(),
  channel: z.enum(["sms", "whatsapp"]).default("sms"),
});

const SendSchema = z.object({ userId: z.string().uuid(), phone: Phone, channel: z.enum(["sms", "whatsapp"]).default("sms") });

const RefundSchema = z.object({
  id: z.string().uuid(),
  /** The original link payment the money goes back to. */
  refundOf: z.string().uuid(),
  amount: z.number().int().positive().max(100_000_000),
  orderId: z.string().uuid(),
  userId: z.string().uuid(),
});

/**
 * Paying on the customer's phone at the till: Tabby, Tamara or a card payment link. The till
 * shows the QR code (the customer display too) or texts the link, and asks here until it is paid.
 */
export async function payLinkRoutes(app: FastifyInstance) {
  // The simulator's checkout page posts a plain HTML form.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 4096 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  async function load(device: DeviceContext, id: string) {
    const { rows } = await app.db.query("SELECT * FROM payment_links WHERE id = $1 AND tenant_id = $2 AND store_id = $3", [
      id,
      device.tenantId,
      device.storeId,
    ]);
    if (!rows[0]) throw new HttpError(404, "not_found", "Payment link not found");
    return rows[0];
  }

  async function till(req: FastifyRequest, userId: string) {
    const device = await app.authenticate(req);
    if (device.role !== "till") throw new HttpError(403, "forbidden", "Only a till can take payments");
    const u = await app.db.query("SELECT 1 FROM users WHERE id = $1 AND tenant_id = $2 AND active", [userId, device.tenantId]);
    if (!u.rowCount) throw new HttpError(400, "bad_request", "Unknown cashier");
    return device;
  }

  async function sendLink(device: DeviceContext, row: Record<string, unknown>, phone: string, channel: "sms" | "whatsapp") {
    const store = (await app.db.query("SELECT name FROM stores WHERE id = $1", [device.storeId])).rows[0];
    const v = linkView(row);
    const text = `${store.name}: pay AED ${formatMoney(v.amount)} with ${v.providerLabel} here: ${v.url}`;
    await app.senders[channel].send({ to: phone, text });
  }

  app.post("/pay-links", async (req) => {
    const b = StartSchema.parse(req.body);
    const device = await till(req, b.userId);
    const existing = await app.db.query("SELECT * FROM payment_links WHERE id = $1 AND tenant_id = $2", [b.id, device.tenantId]);
    if (existing.rows[0]) return linkView(existing.rows[0]);

    const p = LINK_PROVIDERS[b.provider];
    const method = await app.db.query("SELECT 1 FROM payment_methods WHERE tenant_id = $1 AND provider = $2 AND active", [device.tenantId, b.provider]);
    if (!method.rowCount) throw new HttpError(409, "not_enabled", `${p.label} is not switched on. Turn it on in the back office under Online payments.`);
    const settings = await onlineSettings(app.db, device.tenantId);
    if (p.kind === "bnpl" && (b.amount < settings.bnpl_min || b.amount > settings.bnpl_max)) {
      throw new HttpError(409, "amount_out_of_range", `${p.label} takes bills from AED ${formatMoney(settings.bnpl_min)} to AED ${formatMoney(settings.bnpl_max)}`);
    }

    const inserted = await app.db.query(
      `INSERT INTO payment_links (id, tenant_id, store_id, register_id, provider, kind, amount, token, phone, order_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'sale', $6, $7, $8, $9, $10, now() + make_interval(mins => $11))
       ON CONFLICT (id) DO NOTHING RETURNING *`,
      [b.id, device.tenantId, device.storeId, device.registerId, b.provider, b.amount, newToken(), b.phone ?? null, b.orderId, b.userId, settings.link_minutes],
    );
    // Two presses at the same moment: only the one that made the row opens the checkout.
    if (!inserted.rows[0]) return linkView(await load(device, b.id));
    let row = inserted.rows[0];
    try {
      row = await saveLink(app.db, row.id, await providerFor(app, b.provider).create(linkRequest(row)));
    } catch (err) {
      row = await saveLink(app.db, row.id, { status: "failed", message: (err as Error).message });
    }
    await audit(app.db, device, b.userId, "pay_link.create", "payment_link", row.id, { provider: b.provider, amount: b.amount, texted: !!b.phone });
    if (b.phone && row.status === "pending") {
      await sendLink(device, row, b.phone, b.channel).catch((err) => app.log.error(err, "payment link message failed"));
    }
    return linkView(row);
  });

  /** The till asks every few seconds. An open link past its time expires. */
  app.get<{ Params: { id: string } }>("/pay-links/:id", async (req) => {
    const device = await app.authenticate(req);
    let row = await load(device, z.string().uuid().parse(req.params.id));
    if (!FINAL_LINK.has(row.status)) {
      if (row.kind === "sale" && new Date(row.expires_at) <= new Date()) {
        row = await saveLink(app.db, row.id, { status: "expired", message: "The link expired" });
      } else {
        try {
          row = await saveLink(app.db, row.id, await providerFor(app, row.provider).status(linkRequest(row), row.status));
        } catch (err) {
          app.log.warn(err, "payment link status failed");
        }
      }
    }
    return linkView(row);
  });

  /** Texts (or sends on WhatsApp) a link already open, e.g. when the customer can't scan. */
  app.post<{ Params: { id: string } }>("/pay-links/:id/send", async (req) => {
    const b = SendSchema.parse(req.body);
    const device = await till(req, b.userId);
    const row = await load(device, z.string().uuid().parse(req.params.id));
    if (row.kind !== "sale" || row.status !== "pending") throw new HttpError(409, "not_open", "This link is no longer open");
    await app.db.query("UPDATE payment_links SET phone = $2, updated_at = now() WHERE id = $1", [row.id, b.phone]);
    try {
      await sendLink(device, row, b.phone, b.channel);
    } catch (err) {
      app.log.error(err, "payment link message failed");
      throw new HttpError(502, "send_failed", "The message could not be sent. Let the customer scan the QR code.");
    }
    await audit(app.db, device, b.userId, "pay_link.send", "payment_link", row.id, { channel: b.channel });
    return linkView({ ...row, phone: b.phone });
  });

  app.post<{ Params: { id: string } }>("/pay-links/:id/cancel", async (req) => {
    const b = z.object({ userId: z.string().uuid() }).parse(req.body);
    const device = await till(req, b.userId);
    let row = await load(device, z.string().uuid().parse(req.params.id));
    if (!FINAL_LINK.has(row.status)) {
      // The provider may answer that the customer has just paid; then it stays paid.
      const res = await providerFor(app, row.provider)
        .cancel(linkRequest(row))
        .catch((err: Error) => {
          app.log.warn(err, "payment link cancel failed");
          return { status: "pending" as const, message: "Could not reach the provider to cancel. Check again." };
        });
      row = await saveLink(app.db, row.id, res);
      await audit(app.db, device, b.userId, "pay_link.cancel", "payment_link", row.id, { status: row.status });
    }
    return linkView(row);
  });

  /** Money back to the customer's Tabby, Tamara or card, for a refund at the till. */
  app.post("/pay-links/refunds", async (req) => {
    const b = RefundSchema.parse(req.body);
    const device = await till(req, b.userId);
    const { row, created } = await refundLink(app, { ...b, tenantId: device.tenantId, storeId: device.storeId, registerId: device.registerId });
    if (created) {
      await audit(app.db, device, b.userId, "pay_link.refund", "payment_link", row.id, { provider: row.provider, amount: b.amount, status: row.status });
    }
    return linkView(row);
  });

  /** The link payment behind a sale, so a refund can go back to it. */
  app.get<{ Params: { orderId: string } }>("/pay-links/for-order/:orderId", async (req) => {
    const device = await app.authenticate(req);
    const { rows } = await app.db.query(
      `SELECT l.*, l.amount - COALESCE((SELECT SUM(r.amount) FROM payment_links r WHERE r.refund_of = l.id AND r.status IN ('paid', 'pending')), 0)::int AS left_to_refund
         FROM payments p JOIN payment_links l ON l.id = p.pay_link_id
        WHERE p.order_id = $1 AND l.tenant_id = $2 AND l.kind = 'sale' AND l.status = 'paid' ORDER BY l.created_at`,
      [z.string().uuid().parse(req.params.orderId), device.tenantId],
    );
    return { links: rows.map((r) => ({ ...linkView(r), leftToRefund: r.left_to_refund as number })) };
  });

  // The customer's page. With the simulator it is the checkout itself.
  app.get<{ Params: { token: string } }>("/pay/:token", async (req, reply) => checkout(req.params.token, reply));
  app.post<{ Params: { token: string } }>("/pay/:token", async (req, reply) => {
    const outcome = z.object({ outcome: z.enum(["paid", "declined"]) }).safeParse(req.body);
    if (outcome.success) {
      await withTx(app.db, async (tx) => {
        const row = (await tx.query("SELECT * FROM payment_links WHERE token = $1 AND kind = 'sale' FOR UPDATE", [req.params.token])).rows[0];
        // Only the simulator's own page takes the answer; a real provider tells us itself.
        if (row && row.status === "pending" && !row.checkout_url && new Date(row.expires_at) > new Date()) {
          await saveLink(tx, row.id, { status: outcome.data.outcome, message: outcome.data.outcome === "paid" ? "Paid by the customer" : "Declined by the customer" });
        }
      });
    }
    return reply.redirect(`/pay/${encodeURIComponent(req.params.token)}`, 303);
  });

  async function checkout(token: string, reply: FastifyReply) {
    reply.type("text/html; charset=utf-8").header("cache-control", "no-store").header("x-robots-tag", "noindex");
    const { rows } = await app.db.query(
      `SELECT l.*, s.name AS store_name, s.name_ar AS store_name_ar FROM payment_links l JOIN stores s ON s.id = l.store_id WHERE l.token = $1 AND l.kind = 'sale'`,
      [token],
    );
    const l = rows[0];
    if (!l) {
      reply.status(404);
      return page("Payment", `<main class="card"><h1>This payment link is not valid</h1><p class="center" dir="rtl" lang="ar">رابط الدفع هذا غير صالح</p></main>`);
    }
    if (l.status === "pending" && new Date(l.expires_at) <= new Date()) await expireLinks(app.db, l.tenant_id);
    const status = l.status === "pending" && new Date(l.expires_at) <= new Date() ? "expired" : l.status;
    if (l.checkout_url && status === "pending") return reply.redirect(l.checkout_url, 302);
    const p = LINK_PROVIDERS[l.provider as LinkProviderId];
    const split = p.instalments > 1 ? Math.ceil(l.amount / p.instalments) : null;
    const state =
      status === "paid"
        ? `<p class="ok">Paid. Thank you! You can go back to the counter.</p><p class="ok" dir="rtl" lang="ar">تم الدفع. شكرًا لك! يمكنك العودة إلى الكاشير.</p>`
        : status === "pending"
          ? `<form method="post"><input type="hidden" name="outcome" value="paid"><button class="pay">Pay AED ${formatMoney(l.amount)} · ادفع</button></form>
             <form method="post"><input type="hidden" name="outcome" value="declined"><button class="decline">Decline · رفض</button></form>
             <p class="test">Test checkout: no money moves. The real ${esc(p.label)} page opens here once the shop connects its ${esc(p.label)} account.</p>`
          : `<p class="bad">${
              status === "expired"
                ? `This link has expired. Ask the cashier for a new one.</p><p class="bad" dir="rtl" lang="ar">انتهت صلاحية هذا الرابط. اطلب رابطًا جديدًا من الكاشير.`
                : status === "declined"
                  ? `The payment was declined.</p><p class="bad" dir="rtl" lang="ar">تم رفض الدفع.`
                  : `This payment was cancelled.</p><p class="bad" dir="rtl" lang="ar">تم إلغاء هذا الدفع.`
            }</p>`;
    return page(
      `Pay ${l.store_name}`,
      `<main class="card"><header><h1>${esc(l.store_name)}</h1>${l.store_name_ar ? `<p class="ar" dir="rtl" lang="ar">${esc(l.store_name_ar)}</p>` : ""}
        <p class="doc">${esc(p.label)}</p></header>
        <p class="amount">AED ${formatMoney(l.amount)}</p>
        ${split ? `<p class="muted center">${p.instalments} payments of AED ${formatMoney(split)}, the first one today</p><p class="muted center" dir="rtl" lang="ar">${p.instalments} دفعات، الأولى اليوم</p>` : ""}
        ${state}</main>
        <style>.amount{font-size:40px;font-weight:700;text-align:center;margin:16px 0 4px;font-variant-numeric:tabular-nums}.center{text-align:center;margin:2px 0}
        form{margin:12px 0}button{width:100%;min-height:52px;border-radius:12px;font:inherit;font-weight:700;font-size:18px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
        .pay{background:var(--accent);color:#fff;border-color:var(--accent)}.ok{color:var(--accent);font-weight:700;text-align:center;margin:8px 0}.bad{color:#ad2219;font-weight:700;text-align:center;margin:8px 0}
        .test{font-size:13px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:10px;padding:8px;margin-top:16px}
        @media (prefers-color-scheme:dark){.bad{color:#ff8a80}}</style>`,
    );
  }
}
