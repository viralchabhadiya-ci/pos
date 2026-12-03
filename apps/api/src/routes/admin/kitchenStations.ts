import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTx } from "../../db.js";
import { HttpError, notFound } from "../../errors.js";
import { assertRecordStore } from "../../stores.js";
import { adminAudit, isUniqueViolation } from "./common.js";

const StationSchema = z.object({
  name: z.string().trim().min(1).max(40),
  nameAr: z.string().trim().max(40).nullish(),
  /** Items with no station of their own go here. */
  isDefault: z.boolean().default(false),
});

const Route = z.object({ id: z.string().uuid(), stationId: z.string().uuid().nullable() });
const RoutingSchema = z.object({ categories: z.array(Route).max(1000).default([]), products: z.array(Route).max(2000).default([]) });
const ScreenSchema = z.object({ stationIds: z.array(z.string().uuid()).max(30).nullable() });

/**
 * Kitchen stations (grill, bar, cold ...) are the business's, shared by every store. A product
 * or category is sent to a station; a ticket the till sends is split into one for each station;
 * each kitchen screen shows the stations it is set to (or all of them).
 */
export async function kitchenStationRoutes(app: FastifyInstance) {
  app.get("/kitchen-stations", async (req) => {
    const ctx = await app.authAdmin(req);
    const [stations, categories, products, screens, unrouted] = await Promise.all([
      app.db.query(
        `SELECT s.id, s.name, s.name_ar AS "nameAr", s.is_default AS "isDefault",
                (SELECT COUNT(*)::int FROM categories c WHERE c.station_id = s.id) AS "categories",
                (SELECT COUNT(*)::int FROM products p WHERE p.station_id = s.id) AS "products"
           FROM kitchen_stations s WHERE s.tenant_id = $1 ORDER BY s.sort, s.name`,
        [ctx.tenantId],
      ),
      app.db.query(`SELECT id, name, parent_id AS "parentId", station_id AS "stationId" FROM categories WHERE tenant_id = $1 AND active ORDER BY sort, name`, [ctx.tenantId]),
      app.db.query(
        `SELECT id, name, category_id AS "categoryId", station_id AS "stationId" FROM products WHERE tenant_id = $1 AND active ORDER BY name LIMIT 3000`,
        [ctx.tenantId],
      ),
      app.db.query(
        `SELECT d.id, d.name, s.name AS "storeName", d.station_ids AS "stationIds", d.last_seen_at AS "lastSeenAt"
           FROM devices d JOIN registers r ON r.id = d.register_id JOIN stores s ON s.id = r.store_id
          WHERE s.tenant_id = $1 AND d.role = 'kitchen' AND d.revoked_at IS NULL AND ($2::uuid[] IS NULL OR s.id = ANY($2::uuid[]))
          ORDER BY s.code, d.name`,
        [ctx.tenantId, ctx.storeIds],
      ),
      // Active products that would reach no station: none of their own, their category's or a default.
      app.db.query(
        `SELECT COUNT(*)::int AS n
           FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories cp ON cp.id = c.parent_id
          WHERE p.tenant_id = $1 AND p.active AND COALESCE(p.station_id, c.station_id, cp.station_id) IS NULL
            AND NOT EXISTS (SELECT 1 FROM kitchen_stations d WHERE d.tenant_id = $1 AND d.is_default)`,
        [ctx.tenantId],
      ),
    ]);
    return {
      stations: stations.rows,
      categories: categories.rows,
      products: products.rows,
      screens: screens.rows,
      unrouted: stations.rows.length ? (unrouted.rows[0].n as number) : 0,
    };
  });

  app.post("/kitchen-stations", async (req) => {
    const ctx = await app.authAdmin(req);
    const b = StationSchema.parse(req.body);
    const id = randomUUID();
    try {
      await withTx(app.db, async (tx) => {
        if (b.isDefault) await tx.query("UPDATE kitchen_stations SET is_default = false, updated_at = now() WHERE tenant_id = $1 AND is_default", [ctx.tenantId]);
        await tx.query(
          `INSERT INTO kitchen_stations (id, tenant_id, name, name_ar, sort, is_default)
           VALUES ($1, $2, $3, $4, COALESCE((SELECT MAX(sort) + 1 FROM kitchen_stations WHERE tenant_id = $2), 0), $5)`,
          [id, ctx.tenantId, b.name, b.nameAr || null, b.isDefault],
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, "name_taken", "There is already a station with that name");
      throw err;
    }
    await adminAudit(app.db, ctx, "kitchen_station.create", "kitchen_station", id, b);
    return { id };
  });

  app.put<{ Params: { id: string } }>("/kitchen-stations/:id", async (req) => {
    const ctx = await app.authAdmin(req);
    const id = z.string().uuid().parse(req.params.id);
    const b = StationSchema.parse(req.body);
    try {
      const found = await withTx(app.db, async (tx) => {
        if (b.isDefault) await tx.query("UPDATE kitchen_stations SET is_default = false, updated_at = now() WHERE tenant_id = $1 AND is_default AND id <> $2", [ctx.tenantId, id]);
        const r = await tx.query(
          "UPDATE kitchen_stations SET name = $3, name_ar = $4, is_default = $5, updated_at = now() WHERE id = $1 AND tenant_id = $2",
          [id, ctx.tenantId, b.name, b.nameAr || null, b.isDefault],
        );
        return r.rowCount;
      });
      if (!found) throw notFound("Station");
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, "name_taken", "There is already a station with that name");
      throw err;
    }
    await adminAudit(app.db, ctx, "kitchen_station.update", "kitchen_station", id, b);
    return { ok: true };
  });

  /** Deleting a station sends its items back to "no station" and puts its screens back on everything. */
  app.delete<{ Params: { id: string } }>("/kitchen-stations/:id", async (req) => {
    const ctx = await app.authAdmin(req);
    const id = z.string().uuid().parse(req.params.id);
    const gone = await withTx(app.db, async (tx) => {
      const s = (await tx.query("SELECT name FROM kitchen_stations WHERE id = $1 AND tenant_id = $2 FOR UPDATE", [id, ctx.tenantId])).rows[0];
      if (!s) return null;
      // The tills must hear that these products and categories changed.
      await tx.query("UPDATE products SET station_id = NULL, updated_at = now() WHERE station_id = $1", [id]);
      await tx.query("UPDATE categories SET station_id = NULL, updated_at = now() WHERE station_id = $1", [id]);
      await tx.query(
        `UPDATE devices SET station_ids = CASE WHEN cardinality(array_remove(station_ids, $1::uuid)) = 0 THEN NULL ELSE array_remove(station_ids, $1::uuid) END
          WHERE $1::uuid = ANY(station_ids)
            AND register_id IN (SELECT r.id FROM registers r JOIN stores s ON s.id = r.store_id WHERE s.tenant_id = $2)`,
        [id, ctx.tenantId],
      );
      await tx.query("DELETE FROM kitchen_stations WHERE id = $1", [id]);
      return s.name as string;
    });
    if (gone === null) throw notFound("Station");
    await adminAudit(app.db, ctx, "kitchen_station.delete", "kitchen_station", id, { name: gone });
    return { ok: true };
  });

  /** Sends categories and products to stations (null: back to the category's, or none). */
  app.put("/kitchen-stations/routing", async (req) => {
    const ctx = await app.authAdmin(req);
    const b = RoutingSchema.parse(req.body);
    const wanted = [...new Set([...b.categories, ...b.products].map((r) => r.stationId).filter((x): x is string => !!x))];
    if (wanted.length) {
      const ok = await app.db.query("SELECT COUNT(*)::int AS n FROM kitchen_stations WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [ctx.tenantId, wanted]);
      if (ok.rows[0].n !== wanted.length) throw new HttpError(400, "bad_request", "That station does not exist");
    }
    const changed = await withTx(app.db, async (tx) => {
      let n = 0;
      for (const r of b.categories) {
        n += (
          await tx.query("UPDATE categories SET station_id = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND station_id IS DISTINCT FROM $3", [r.id, ctx.tenantId, r.stationId])
        ).rowCount!;
      }
      for (const r of b.products) {
        n += (
          await tx.query("UPDATE products SET station_id = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND station_id IS DISTINCT FROM $3", [r.id, ctx.tenantId, r.stationId])
        ).rowCount!;
      }
      return n;
    });
    if (changed) await adminAudit(app.db, ctx, "kitchen_station.routing", "kitchen_station", ctx.tenantId, { categories: b.categories.length, products: b.products.length, changed });
    return { changed };
  });

  /** The stations a kitchen screen shows; null shows every ticket (the pass). A store's manager may set their own. */
  app.put<{ Params: { id: string } }>("/kitchen-screens/:id", async (req) => {
    const ctx = await app.authAdmin(req);
    const id = z.string().uuid().parse(req.params.id);
    const { stationIds } = ScreenSchema.parse(req.body);
    const d = (
      await app.db.query(
        `SELECT d.id, r.store_id FROM devices d JOIN registers r ON r.id = d.register_id JOIN stores s ON s.id = r.store_id
          WHERE d.id = $1 AND s.tenant_id = $2 AND d.role = 'kitchen' AND d.revoked_at IS NULL`,
        [id, ctx.tenantId],
      )
    ).rows[0];
    if (!d) throw notFound("Kitchen screen");
    assertRecordStore(ctx, [d.store_id], "Kitchen screen");
    const picked = [...new Set(stationIds ?? [])];
    if (picked.length) {
      const ok = await app.db.query("SELECT COUNT(*)::int AS n FROM kitchen_stations WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [ctx.tenantId, picked]);
      if (ok.rows[0].n !== picked.length) throw new HttpError(400, "bad_request", "That station does not exist");
    }
    await app.db.query("UPDATE devices SET station_ids = $2 WHERE id = $1", [id, picked.length ? picked : null]);
    await adminAudit(app.db, ctx, "kitchen_screen.update", "device", id, { stationIds: picked.length ? picked : null });
    return { ok: true };
  });
}
