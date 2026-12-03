import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTx } from "../../db.js";
import { HttpError, notFound } from "../../errors.js";
import { LINK_PROVIDERS, type LinkProviderId } from "../../payments/links.js";
import { expireLinks, LINK_PROBLEM_SQL, linkView, onlineSettings, refundLink } from "../../payments/linkService.js";
import { assertRecordStore } from "../../stores.js";
import { adminAudit } from "./common.js";

const ids = Object.keys(LINK_PROVIDERS) as LinkProviderId[];

const SettingsSchema = z
  .object({
    linkMinutes: z.number().int().min(5).max(1440),
    bnplMin: z.number().int().min(0).max(100_000_000),
    bnplMax: z.number().int().min(0).max(100_000_000),
    enabled: z.record(z.enum(ids as [LinkProviderId, ...LinkProviderId[]]), z.boolean()),
  })
  .refine((s) => s.bnplMax >= s.bnplMin, { message: "The largest bill must be at least the smallest", path: ["bnplMax"] });

const ListSchema = z.object({
  status: z.enum(["all", "paid", "problem"]).default("all"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Names the till shows for each provider's payment method. */
const METHOD_NAME: Record<LinkProviderId, string> = { tabby: "Tabby", tamara: "Tamara", link: "Pay by link" };

/**
 * Online payments in the back office: which of Tabby, Tamara and card links the business
 * takes, its limits, and every link made at the tills, with the ones to look at.
 */
export async function onlinePaymentRoutes(app: FastifyInstance) {
  app.get("/online-payments", async (req) => {
    const ctx = await app.authAdmin(req);
    const [settings, methods] = await Promise.all([
      onlineSettings(app.db, ctx.tenantId),
      app.db.query("SELECT id, provider, active FROM payment_methods WHERE tenant_id = $1 AND provider IS NOT NULL", [ctx.tenantId]),
    ]);
    const active = new Map(methods.rows.map((m) => [m.provider as string, m.active as boolean]));
    return {
      settings: { linkMinutes: settings.link_minutes, bnplMin: settings.bnpl_min, bnplMax: settings.bnpl_max },
      providers: ids.map((id) => ({
        id,
        label: LINK_PROVIDERS[id].label,
        kind: LINK_PROVIDERS[id].kind,
        instalments: LINK_PROVIDERS[id].instalments,
        enabled: active.get(id) ?? false,
        // Every provider is the simulator until the business connects its merchant account.
        mode: "test" as const,
      })),
    };
  });

  /** Switching a provider on gives the tills a payment method for it; off hides it. */
  app.put("/online-payments", async (req) => {
    const ctx = await app.authAdmin(req);
    if (ctx.role !== "owner") throw new HttpError(403, "forbidden", "Only the owner can change online payments");
    const b = SettingsSchema.parse(req.body);
    await withTx(app.db, async (tx) => {
      await tx.query(
        `INSERT INTO online_payment_settings (tenant_id, link_minutes, bnpl_min, bnpl_max) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET link_minutes = $2, bnpl_min = $3, bnpl_max = $4, updated_at = now()`,
        [ctx.tenantId, b.linkMinutes, b.bnplMin, b.bnplMax],
      );
      for (const id of ids) {
        const on = b.enabled[id];
        if (on === undefined) continue;
        const res = await tx.query("UPDATE payment_methods SET active = $3, updated_at = now() WHERE tenant_id = $1 AND provider = $2", [ctx.tenantId, id, on]);
        if (!res.rowCount && on) {
          await tx.query("INSERT INTO payment_methods (id, tenant_id, name, kind, provider) VALUES ($1, $2, $3, $4, $5)", [
            randomUUID(),
            ctx.tenantId,
            METHOD_NAME[id],
            LINK_PROVIDERS[id].kind,
            id,
          ]);
        }
      }
      await adminAudit(tx, ctx, "online_payments.update", "tenant", ctx.tenantId, b);
    });
    return { ok: true };
  });

  /** Every link made at the tills; "problem" lists paid ones that never reached a bill. */
  app.get("/pay-links", async (req) => {
    const ctx = await app.authAdmin(req);
    const f = ListSchema.parse(req.query);
    await expireLinks(app.db, ctx.tenantId);
    const where = ["l.tenant_id = $1", "($2::uuid[] IS NULL OR l.store_id = ANY($2::uuid[]))"];
    if (f.status === "paid") where.push("l.status = 'paid'");
    if (f.status === "problem") where.push(LINK_PROBLEM_SQL);
    const sql = where.join(" AND ");
    const [count, problems, list] = await Promise.all([
      app.db.query(`SELECT COUNT(*)::int AS n FROM payment_links l WHERE ${sql}`, [ctx.tenantId, ctx.storeIds]),
      app.db.query(`SELECT COUNT(*)::int AS n FROM payment_links l WHERE l.tenant_id = $1 AND ($2::uuid[] IS NULL OR l.store_id = ANY($2::uuid[])) AND ${LINK_PROBLEM_SQL}`, [
        ctx.tenantId,
        ctx.storeIds,
      ]),
      app.db.query(
        `SELECT l.*, s.name AS store_name, u.name AS cashier_name, o.id AS bill_id, o.number AS bill_number,
                (${LINK_PROBLEM_SQL}) AS problem,
                COALESCE((SELECT SUM(r.amount) FROM payment_links r WHERE r.refund_of = l.id AND r.status = 'paid'), 0)::int AS refunded
           FROM payment_links l JOIN stores s ON s.id = l.store_id LEFT JOIN users u ON u.id = l.created_by
           LEFT JOIN LATERAL (SELECT p.order_id FROM payments p WHERE p.pay_link_id = l.id LIMIT 1) pl ON true
           LEFT JOIN orders o ON o.id = pl.order_id
          WHERE ${sql} ORDER BY l.created_at DESC LIMIT ${f.limit} OFFSET ${f.offset}`,
        [ctx.tenantId, ctx.storeIds],
      ),
    ]);
    return {
      count: count.rows[0].n,
      problems: problems.rows[0].n,
      links: list.rows.map((r) => ({
        ...linkView(r),
        storeName: r.store_name,
        cashierName: r.cashier_name ?? null,
        createdAt: r.created_at,
        paidAt: r.paid_at ?? null,
        billId: r.bill_id ?? null,
        billNumber: r.bill_number ?? null,
        refunded: r.refunded,
        problem: r.problem,
        resolvedAt: r.resolved_at ?? null,
      })),
    };
  });

  async function loadLink(ctx: { tenantId: string; storeIds: string[] | null }, id: string) {
    const { rows } = await app.db.query("SELECT * FROM payment_links WHERE id = $1 AND tenant_id = $2", [z.string().uuid().parse(id), ctx.tenantId]);
    if (!rows[0]) throw notFound("Payment link");
    assertRecordStore(ctx, [rows[0].store_id], "Payment link");
    return rows[0];
  }

  /** A manager confirms a paid link with no bill was dealt with (e.g. the sale was rung up again). */
  app.post<{ Params: { id: string } }>("/pay-links/:id/resolve", async (req) => {
    const ctx = await app.authAdmin(req);
    const row = await loadLink(ctx, req.params.id);
    await app.db.query("UPDATE payment_links SET resolved_at = COALESCE(resolved_at, now()), resolved_by = COALESCE(resolved_by, $2) WHERE id = $1", [row.id, ctx.userId]);
    await adminAudit(app.db, ctx, "pay_link.resolved", "payment_link", row.id, { amount: row.amount });
    return { ok: true };
  });

  /** Gives the customer's money back when a paid link never became a sale. */
  app.post<{ Params: { id: string } }>("/pay-links/:id/refund", async (req) => {
    const ctx = await app.authAdmin(req);
    if (ctx.role !== "owner") throw new HttpError(403, "forbidden", "Only the owner can send money back from the back office");
    const b = z.object({ id: z.string().uuid() }).parse(req.body);
    const orig = await loadLink(ctx, req.params.id);
    const left = await app.db.query("SELECT COALESCE(SUM(amount), 0)::int AS n FROM payment_links WHERE refund_of = $1 AND status IN ('paid', 'pending')", [orig.id]);
    const { row, created } = await refundLink(app, {
      id: b.id,
      tenantId: ctx.tenantId,
      storeId: orig.store_id,
      registerId: null,
      refundOf: orig.id,
      amount: Math.max(1, orig.amount - left.rows[0].n),
      orderId: null,
      userId: ctx.userId,
    });
    if (created) await adminAudit(app.db, ctx, "pay_link.refund", "payment_link", row.id, { refundOf: orig.id, amount: row.amount, status: row.status });
    if (row.status === "paid") {
      await app.db.query("UPDATE payment_links SET resolved_at = COALESCE(resolved_at, now()), resolved_by = COALESCE(resolved_by, $2) WHERE id = $1", [orig.id, ctx.userId]);
    }
    return linkView(row);
  });
}
