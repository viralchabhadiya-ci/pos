import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { HttpError, notFound } from "../../errors.js";
import { assertRecordStore } from "../../stores.js";
import { adminAudit } from "./common.js";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const ServiceSchema = z.object({
  /** 1000 = 10%. 0 turns the service charge off. */
  serviceChargeBp: z.number().int().min(0).max(3000),
  scope: z.enum(["dine_in", "all"]),
  /** The VAT on the service charge; null when it carries none. */
  taxId: z.string().uuid().nullable(),
  tipsEnabled: z.boolean(),
  /** Tip buttons the till offers, as percentages of the bill in basis points. */
  tipPresets: z.array(z.number().int().min(100).max(5000)).max(4),
});

const ReportSchema = z
  .object({ from: Day, to: Day, storeId: z.string().uuid().optional() })
  .refine((r) => r.from <= r.to, { message: "The start date is after the end date", path: ["to"] })
  .refine((r) => (Date.parse(r.to) - Date.parse(r.from)) / 86_400_000 <= 366, { message: "Pick a range of a year or less", path: ["to"] });

/**
 * A restaurant's service charge (a share of the bill, with VAT, kept as sales) and tips
 * (given by the customer to staff, no VAT, not sales). Both are set per store.
 */
export async function serviceChargeRoutes(app: FastifyInstance) {
  app.get("/service-charge", async (req) => {
    const ctx = await app.authAdmin(req);
    const [stores, taxes] = await Promise.all([
      app.db.query(
        `SELECT id, code, name, service_charge_bp AS "serviceChargeBp", service_charge_scope AS "scope", service_charge_tax_id AS "taxId",
                tips_enabled AS "tipsEnabled", tip_presets AS "tipPresets"
           FROM stores WHERE tenant_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) ORDER BY code`,
        [ctx.tenantId, ctx.storeIds],
      ),
      app.db.query(`SELECT id, name, rate_bp AS "rateBp" FROM taxes WHERE tenant_id = $1 AND active ORDER BY rate_bp DESC, name`, [ctx.tenantId]),
    ]);
    return { stores: stores.rows, taxes: taxes.rows };
  });

  app.put<{ Params: { storeId: string } }>("/service-charge/:storeId", async (req) => {
    const ctx = await app.authAdmin(req);
    if (ctx.role !== "owner") throw new HttpError(403, "forbidden", "Only the owner can change the service charge and tips");
    const b = ServiceSchema.parse(req.body);
    const store = (await app.db.query("SELECT id FROM stores WHERE id = $1 AND tenant_id = $2", [z.string().uuid().parse(req.params.storeId), ctx.tenantId])).rows[0];
    if (!store) throw notFound("Store");
    assertRecordStore(ctx, [store.id], "Store");
    if (b.taxId) {
      const t = await app.db.query("SELECT 1 FROM taxes WHERE id = $1 AND tenant_id = $2 AND active", [b.taxId, ctx.tenantId]);
      if (!t.rowCount) throw new HttpError(400, "bad_request", "That tax does not exist");
    }
    const presets = [...new Set(b.tipPresets)].sort((x, y) => x - y);
    await app.db.query(
      `UPDATE stores SET service_charge_bp = $2, service_charge_scope = $3, service_charge_tax_id = $4, tips_enabled = $5, tip_presets = $6,
              updated_at = now() WHERE id = $1`,
      [store.id, b.serviceChargeBp, b.scope, b.taxId, b.tipsEnabled, presets],
    );
    await adminAudit(app.db, ctx, "service_charge.update", "store", store.id, { ...b, tipPresets: presets });
    return { ok: true };
  });

  /**
   * Tips per member of staff over a range of store days, for paying them out. Tips on a card
   * or link payment were never in the drawer, so they are paid to staff from the business's account.
   */
  app.get("/tips", async (req) => {
    const ctx = await app.authAdmin(req);
    const q = ReportSchema.parse(req.query);
    if (q.storeId) {
      const s = await app.db.query("SELECT id FROM stores WHERE id = $1 AND tenant_id = $2", [q.storeId, ctx.tenantId]);
      if (!s.rows[0]) throw notFound("Store");
      assertRecordStore(ctx, [q.storeId], "Store");
    }
    const scope = `o.tenant_id = $1 AND o.tip > 0 AND ($2::uuid[] IS NULL OR o.store_id = ANY($2::uuid[])) AND ($3::uuid IS NULL OR o.store_id = $3)
                   AND (o.created_at AT TIME ZONE s.timezone)::date BETWEEN $4::date AND $5::date`;
    const params = [ctx.tenantId, ctx.storeIds, q.storeId ?? null, q.from, q.to];
    const { rows } = await app.db.query(
      `SELECT u.id, u.name, COUNT(*)::int AS bills, SUM(o.tip)::int AS tips
         FROM orders o JOIN stores s ON s.id = o.store_id JOIN users u ON u.id = o.tip_staff_id
        WHERE ${scope} GROUP BY u.id, u.name ORDER BY tips DESC, u.name`,
      params,
    );
    const days = await app.db.query(
      `SELECT to_char((o.created_at AT TIME ZONE s.timezone)::date, 'YYYY-MM-DD') AS day, SUM(o.tip)::int AS tips, COUNT(*)::int AS bills
         FROM orders o JOIN stores s ON s.id = o.store_id WHERE ${scope} GROUP BY 1 ORDER BY 1`,
      params,
    );
    const total = rows.reduce((s, r) => s + r.tips, 0);
    return { staff: rows, days: days.rows, total, bills: rows.reduce((s, r) => s + r.bills, 0) };
  });
}
