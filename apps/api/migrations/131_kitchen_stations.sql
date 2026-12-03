-- Kitchen stations (grill, bar, cold ...): each product (or its category) belongs to a station,
-- a sent ticket is split into one ticket per station, and each kitchen screen shows the
-- stations it is set to. Stations are the business's, shared by every store.

CREATE TABLE kitchen_stations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  name_ar text,
  sort int NOT NULL DEFAULT 0,
  -- Items that belong to no station go here (at most one station is the default).
  is_default boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX kitchen_stations_name_idx ON kitchen_stations (tenant_id, lower(name));
CREATE UNIQUE INDEX kitchen_stations_default_idx ON kitchen_stations (tenant_id) WHERE is_default;

-- A product's own station wins over its category's (or its category's parent).
ALTER TABLE products ADD COLUMN station_id uuid REFERENCES kitchen_stations(id) ON DELETE SET NULL;
ALTER TABLE categories ADD COLUMN station_id uuid REFERENCES kitchen_stations(id) ON DELETE SET NULL;

-- The stations a kitchen screen shows; null shows every ticket (the pass or expo screen).
ALTER TABLE devices ADD COLUMN station_ids uuid[];

-- What the till sent is source_id; a send for several stations becomes one ticket for each.
ALTER TABLE kitchen_tickets ADD COLUMN station_id uuid REFERENCES kitchen_stations(id) ON DELETE SET NULL;
ALTER TABLE kitchen_tickets ADD COLUMN source_id uuid;
CREATE INDEX kitchen_tickets_source_idx ON kitchen_tickets (source_id) WHERE source_id IS NOT NULL;
CREATE INDEX kitchen_tickets_station_idx ON kitchen_tickets (store_id, station_id, created_at) WHERE status <> 'done';
