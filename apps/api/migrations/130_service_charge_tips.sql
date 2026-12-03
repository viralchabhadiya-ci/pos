-- Restaurants: a service charge on the bill (a taxable supply, VAT on top) and tips for staff
-- (outside VAT, owed to the staff, not the business's sales).

-- 1000 = 10%. 0 is off. dine_in: only bills for a table (tabs); all: every sale at the till.
ALTER TABLE stores ADD COLUMN service_charge_bp int NOT NULL DEFAULT 0 CHECK (service_charge_bp BETWEEN 0 AND 3000);
ALTER TABLE stores ADD COLUMN service_charge_scope text NOT NULL DEFAULT 'dine_in' CHECK (service_charge_scope IN ('dine_in', 'all'));
-- The VAT on the service charge (normally the standard 5%).
ALTER TABLE stores ADD COLUMN service_charge_tax_id uuid REFERENCES taxes(id);
-- The till asks for a tip at payment, offering these percentages of the bill.
ALTER TABLE stores ADD COLUMN tips_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE stores ADD COLUMN tip_presets int[] NOT NULL DEFAULT '{500,1000,1500}';

-- The service charge line on a bill carries its rate; it has no product.
ALTER TABLE order_lines ADD COLUMN service_charge_bp int CHECK (service_charge_bp BETWEEN 1 AND 3000);
-- A line is exactly one of: a product, a gift card, or the service charge.
ALTER TABLE order_lines DROP CONSTRAINT order_lines_product_or_gift_card;
ALTER TABLE order_lines ADD CONSTRAINT order_lines_one_kind
  CHECK ((variant_id IS NOT NULL)::int + (gift_card_code IS NOT NULL)::int + (service_charge_bp IS NOT NULL)::int = 1);

-- The tip given with a sale, paid with the bill, and who it is for.
ALTER TABLE orders ADD COLUMN tip int NOT NULL DEFAULT 0 CHECK (tip >= 0);
ALTER TABLE orders ADD COLUMN tip_staff_id uuid REFERENCES users(id);
CREATE INDEX orders_tips_idx ON orders (tenant_id, created_at) WHERE tip > 0;
