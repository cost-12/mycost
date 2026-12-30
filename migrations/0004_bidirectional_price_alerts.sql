-- ============================================================================
-- Migration 0004: Bidirectional Price Alerts & Per-Offer Cooldown
-- - Adds last_alerted_at and last_alerted_price to product_offers (per-store cooldown)
-- - Expands price_alerts.alert_type CHECK to include 'price_increase'
-- ============================================================================

ALTER TABLE product_offers ADD COLUMN last_alerted_at TEXT;
ALTER TABLE product_offers ADD COLUMN last_alerted_price REAL;

CREATE TABLE price_alerts_new (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  alert_type TEXT NOT NULL CHECK (
    alert_type IN ('target_reached', 'price_drop', 'price_increase', 'official_promo', 'test')
  ),
  previous_price REAL,
  new_price REAL NOT NULL,
  target_price REAL,
  drop_pct REAL,
  platform TEXT NOT NULL,
  url TEXT,
  delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  delivery_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (product_id) REFERENCES curated_products(id) ON DELETE CASCADE,
  FOREIGN KEY (offer_id) REFERENCES product_offers(id) ON DELETE SET NULL
);

INSERT INTO price_alerts_new (
  id, product_id, offer_id, alert_type, previous_price, new_price,
  target_price, drop_pct, platform, url, delivered, delivery_error, created_at
)
SELECT
  id, product_id, offer_id, alert_type, previous_price, new_price,
  target_price, drop_pct, platform, url, delivered, delivery_error, created_at
FROM price_alerts;

DROP TABLE price_alerts;
ALTER TABLE price_alerts_new RENAME TO price_alerts;

CREATE INDEX IF NOT EXISTS idx_price_alerts_created_at
  ON price_alerts (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_price_alerts_product_created
  ON price_alerts (product_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_price_alerts_offer_created
  ON price_alerts (offer_id, created_at DESC);
