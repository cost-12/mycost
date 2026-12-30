-- ============================================================================
-- Migration 0002: Scheduled Auto-Track (Apify Cron) & Price Alert Deduplication
-- Compatible with Cloudflare D1 (SQLite)
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Opt-in automatic monitoring flag & alert cooldown metadata on curated_products
ALTER TABLE curated_products
  ADD COLUMN auto_track INTEGER NOT NULL DEFAULT 0 CHECK (auto_track IN (0, 1));

ALTER TABLE curated_products
  ADD COLUMN last_alerted_at TEXT;

ALTER TABLE curated_products
  ADD COLUMN last_alerted_price REAL;

CREATE INDEX IF NOT EXISTS idx_curated_products_auto_track
  ON curated_products (auto_track, status, is_featured);

-- 2. Historical log of triggered alerts (for Admin UI inspection & audit)
CREATE TABLE IF NOT EXISTS price_alerts (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('target_reached', 'price_drop', 'test')),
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

CREATE INDEX IF NOT EXISTS idx_price_alerts_created_at
  ON price_alerts (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_price_alerts_product_created
  ON price_alerts (product_id, created_at DESC);
