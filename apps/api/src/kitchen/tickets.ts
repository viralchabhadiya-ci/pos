import { createHash } from "node:crypto";
import type { Db, Tx } from "../db.js";

export interface TicketLine {
  lineId: string;
  name: string;
  qty: number;
  modifiers: string[];
  note?: string | null;
  /** The product sold, which decides the station. A line without one goes to the default station. */
  variantId?: string | null;
}

export interface NewTicket {
  /** The id the till (or the order) gave this send; kept as source_id on every ticket made from it. */
  id: string;
  tenantId: string;
  storeId: string;
  registerId?: string | null;
  tabId?: string | null;
  webOrderId?: string | null;
  label: string;
  guests?: number | null;
  lines: TicketLine[];
  createdBy?: string | null;
  createdAt?: string;
}

/** A stable uuid for the ticket one station gets from a send, so a retried send makes the same ones. */
export function stationTicketId(sourceId: string, stationId: string | null): string {
  const h = createHash("sha1").update(`${sourceId}:${stationId ?? "none"}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * The station of each product sold: its own, else its category's, else its category's parent,
 * else the business's default station. null when none of those is set.
 */
export async function stationsOf(db: Db | Tx, tenantId: string, variantIds: string[]): Promise<{ of: (variantId: string | null | undefined) => string | null; order: Map<string, number> }> {
  const ids = [...new Set(variantIds.filter(Boolean))];
  const [routes, stations] = await Promise.all([
    ids.length
      ? db.query<{ id: string; station_id: string | null }>(
          `SELECT v.id, COALESCE(p.station_id, c.station_id, cp.station_id) AS station_id
             FROM variants v JOIN products p ON p.id = v.product_id
             LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories cp ON cp.id = c.parent_id
            WHERE v.tenant_id = $1 AND v.id = ANY($2::uuid[])`,
          [tenantId, ids],
        )
      : Promise.resolve({ rows: [] as { id: string; station_id: string | null }[] }),
    db.query<{ id: string; is_default: boolean }>("SELECT id, is_default FROM kitchen_stations WHERE tenant_id = $1 ORDER BY sort, name", [tenantId]),
  ]);
  const byVariant = new Map(routes.rows.map((r) => [r.id, r.station_id]));
  const fallback = stations.rows.find((s) => s.is_default)?.id ?? null;
  return {
    of: (v) => (v ? (byVariant.get(v) ?? null) : null) ?? fallback,
    order: new Map(stations.rows.map((s, i) => [s.id, i])),
  };
}

/**
 * Saves what the kitchen was sent as one ticket per station (a single ticket, with the sent id,
 * when everything goes to one place). The same send twice saves nothing the second time.
 */
export async function createTickets(db: Db | Tx, t: NewTicket): Promise<{ created: boolean; tickets: number }> {
  const seen = await db.query("SELECT 1 FROM kitchen_tickets WHERE id = $1 OR source_id = $1 LIMIT 1", [t.id]);
  if (seen.rowCount) return { created: false, tickets: 0 };
  const route = await stationsOf(db, t.tenantId, t.lines.map((l) => l.variantId ?? ""));
  const groups = new Map<string | null, TicketLine[]>();
  for (const l of t.lines) {
    const s = route.of(l.variantId);
    groups.set(s, [...(groups.get(s) ?? []), l]);
  }
  // Stations in the order the business set them; items with no station last.
  const ordered = [...groups.entries()].sort(([a], [b]) => (a ? (route.order.get(a) ?? 999) : 1000) - (b ? (route.order.get(b) ?? 999) : 1000));
  const single = ordered.length === 1;
  for (const [stationId, lines] of ordered) {
    await db.query(
      `INSERT INTO kitchen_tickets (id, tenant_id, store_id, register_id, tab_id, web_order_id, label, guests, lines, created_by, created_at, station_id, source_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()), $12, $13) ON CONFLICT (id) DO NOTHING`,
      [
        single ? t.id : stationTicketId(t.id, stationId),
        t.tenantId,
        t.storeId,
        t.registerId ?? null,
        t.tabId ?? null,
        t.webOrderId ?? null,
        t.label,
        t.guests ?? null,
        JSON.stringify(lines.map(({ variantId: _v, ...rest }) => rest)),
        t.createdBy ?? null,
        t.createdAt ?? null,
        stationId,
        t.id,
      ],
    );
  }
  return { created: true, tickets: ordered.length };
}
