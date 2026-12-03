-- Paying by card on the self-order kiosk. A card terminal can stand at a kiosk instead of a
-- till, and a card payment can be for a guest's web order instead of a bill on a till.

ALTER TABLE payment_terminals ALTER COLUMN register_id DROP NOT NULL;
ALTER TABLE payment_terminals ADD COLUMN kiosk_id uuid REFERENCES kiosks(id);
-- A terminal belongs to a till or to a kiosk, never both and never neither.
ALTER TABLE payment_terminals ADD CONSTRAINT payment_terminals_one_place CHECK ((register_id IS NULL) <> (kiosk_id IS NULL));
CREATE UNIQUE INDEX payment_terminals_kiosk_idx ON payment_terminals (kiosk_id) WHERE active;

ALTER TABLE card_transactions ALTER COLUMN register_id DROP NOT NULL;
ALTER TABLE card_transactions ADD COLUMN kiosk_id uuid REFERENCES kiosks(id);
ALTER TABLE card_transactions ADD COLUMN web_order_id uuid REFERENCES web_orders(id);
ALTER TABLE card_transactions ADD CONSTRAINT card_transactions_one_place CHECK (register_id IS NOT NULL OR kiosk_id IS NOT NULL);
CREATE INDEX card_transactions_web_order_idx ON card_transactions (web_order_id) WHERE web_order_id IS NOT NULL;
-- An order can have one card charge going or done at a time, so two taps on the kiosk (or two
-- kiosks racing) can never charge the guest twice. A declined or cancelled one frees the slot.
CREATE UNIQUE INDEX card_transactions_one_charge_idx ON card_transactions (web_order_id)
  WHERE web_order_id IS NOT NULL AND kind = 'sale' AND status IN ('pending', 'unknown', 'approved');

-- A kiosk with a card terminal can still send guests to the counter, or insist on card.
ALTER TABLE kiosks ADD COLUMN counter_payment boolean NOT NULL DEFAULT true;

-- Set when the guest's card payment was approved: the order is paid, and went to the kitchen.
ALTER TABLE web_orders ADD COLUMN paid_at timestamptz;
