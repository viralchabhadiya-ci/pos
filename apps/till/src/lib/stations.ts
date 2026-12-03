import { db, type KitchenStation } from "./db.js";

export interface StationGroup<L> {
  station: KitchenStation | null;
  lines: L[];
}

/**
 * Splits what is sent to the kitchen into one group for each station, in the order the business
 * set the stations, items with no station last. A business without stations gets a single group.
 * `stationOf` gives the station id of a product (its own, its category's, or none).
 */
export function groupByStation<L extends { variantId?: string | null }>(
  lines: L[],
  stations: KitchenStation[],
  stationOf: (variantId: string) => string | null,
): StationGroup<L>[] {
  if (!stations.length) return [{ station: null, lines }];
  const sorted = [...stations].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  const fallback = sorted.find((s) => s.isDefault)?.id ?? null;
  const groups = new Map<string | null, L[]>();
  for (const l of lines) {
    const id = (l.variantId ? stationOf(l.variantId) : null) ?? fallback;
    groups.set(id, [...(groups.get(id) ?? []), l]);
  }
  return [...groups.entries()]
    .map(([id, ls]) => ({ station: sorted.find((s) => s.id === id) ?? null, lines: ls }))
    .sort((a, b) => (a.station ? sorted.indexOf(a.station) : 1e6) - (b.station ? sorted.indexOf(b.station) : 1e6));
}

/** The groups for lines about to be sent, using the catalog and stations this till has. */
export async function stationGroups<L extends { variantId?: string | null }>(lines: L[]): Promise<StationGroup<L>[]> {
  const stations = await db.kitchenStations.toArray();
  if (!stations.length) return [{ station: null, lines }];
  const variants = new Map((await db.variants.bulkGet([...new Set(lines.map((l) => l.variantId).filter((v): v is string => !!v))])).filter((v) => !!v).map((v) => [v!.id, v!]));
  const products = new Map((await db.products.toArray()).map((p) => [p.id, p]));
  const categories = new Map((await db.categories.toArray()).map((c) => [c.id, c]));
  const stationOf = (variantId: string) => {
    const p = products.get(variants.get(variantId)?.productId ?? "");
    const c = p?.categoryId ? categories.get(p.categoryId) : undefined;
    return p?.stationId ?? c?.stationId ?? (c?.parentId ? categories.get(c.parentId)?.stationId : null) ?? null;
  };
  return groupByStation(lines, stations, stationOf);
}
