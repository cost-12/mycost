-- ============================================================================
-- Migration 0003: New Products Expansion
-- - Expands curated_products.category CHECK with 'Armazenamento' and 'Bolsas & Cases'
-- - Adds coupon_code and payment_info to product_offers (alongside original_price & shipping_info)
-- - Adds 'official_promo' alert_type to price_alerts
-- - Uses D1-safe explicit backup/restore of child tables to avoid ON DELETE CASCADE data loss
-- ============================================================================

PRAGMA defer_foreign_keys = ON;

-- 1. Snapshot all child tables before rebuilding parent curated_products
CREATE TABLE _mig0003_offers AS SELECT * FROM product_offers;
CREATE TABLE _mig0003_snapshots AS SELECT * FROM price_snapshots;
CREATE TABLE _mig0003_alerts AS SELECT * FROM price_alerts;

-- 2. Build new curated_products with expanded categories
CREATE TABLE curated_products_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN (
      'Monitores',
      'Periféricos',
      'Armazenamento',
      'PC & Hardware',
      'Smartphones',
      'Laptops',
      'Consoles',
      'Bolsas & Cases',
      'Mobile/Reposição'
    )
  ),
  condition_scope TEXT NOT NULL DEFAULT 'used' CHECK (
    condition_scope IN ('new', 'used', 'both')
  ),
  status TEXT NOT NULL DEFAULT 'pesquisando' CHECK (
    status IN ('promocao', 'pesquisando', 'comprado', 'arquivado')
  ),
  target_price REAL CHECK (target_price IS NULL OR target_price > 0),
  specs TEXT,
  pros TEXT,
  cons TEXT,
  verdict TEXT,
  image_url TEXT,
  is_featured INTEGER NOT NULL DEFAULT 1 CHECK (is_featured IN (0, 1)),
  auto_track INTEGER NOT NULL DEFAULT 0 CHECK (auto_track IN (0, 1)),
  last_alerted_at TEXT,
  last_alerted_price REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO curated_products_new (
  id, name, category, condition_scope, status, target_price,
  specs, pros, cons, verdict, image_url, is_featured,
  auto_track, last_alerted_at, last_alerted_price, created_at, updated_at
)
SELECT
  id, name, category, condition_scope, status, target_price,
  specs, pros, cons, verdict, image_url, is_featured,
  auto_track, last_alerted_at, last_alerted_price, created_at, updated_at
FROM curated_products;

-- 3. Drop old child & parent tables safely (child data preserved in _mig0003_*)
DROP TABLE price_alerts;
DROP TABLE price_snapshots;
DROP TABLE product_offers;
DROP TABLE curated_products;

ALTER TABLE curated_products_new RENAME TO curated_products;

CREATE INDEX IF NOT EXISTS idx_curated_products_category_status
  ON curated_products (category, status, is_featured);

CREATE INDEX IF NOT EXISTS idx_curated_products_auto_track
  ON curated_products (auto_track, status, is_featured);

-- 4. Recreate product_offers with coupon_code and payment_info
CREATE TABLE product_offers (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  url TEXT NOT NULL,
  label TEXT,
  condition TEXT NOT NULL DEFAULT 'used' CHECK (
    condition IN ('new', 'used', 'refurbished')
  ),
  current_price REAL NOT NULL CHECK (current_price >= 0),
  original_price REAL,
  shipping_info TEXT,
  location TEXT,
  coupon_code TEXT,
  payment_info TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d', 'now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (product_id) REFERENCES curated_products(id) ON DELETE CASCADE
);

INSERT INTO product_offers (
  id, product_id, platform, url, label, condition, current_price,
  original_price, shipping_info, location, coupon_code, payment_info,
  is_active, recorded_at, created_at, updated_at
)
SELECT
  id, product_id, platform, url, label, condition, current_price,
  original_price, shipping_info, location, NULL, NULL,
  is_active, recorded_at, created_at, updated_at
FROM _mig0003_offers;

CREATE INDEX IF NOT EXISTS idx_product_offers_product_price
  ON product_offers (product_id, is_active, current_price ASC);

-- 5. Recreate price_snapshots and restore rows
CREATE TABLE price_snapshots (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  platform TEXT NOT NULL,
  condition TEXT NOT NULL DEFAULT 'used' CHECK (
    condition IN ('new', 'used', 'refurbished')
  ),
  price REAL NOT NULL CHECK (price >= 0),
  recorded_at TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (product_id) REFERENCES curated_products(id) ON DELETE CASCADE,
  FOREIGN KEY (offer_id) REFERENCES product_offers(id) ON DELETE SET NULL
);

INSERT INTO price_snapshots (
  id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
)
SELECT
  id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
FROM _mig0003_snapshots;

CREATE INDEX IF NOT EXISTS idx_price_snapshots_product_date
  ON price_snapshots (product_id, recorded_at ASC);

-- 6. Recreate price_alerts with 'official_promo' support and restore rows
CREATE TABLE price_alerts (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('target_reached', 'price_drop', 'official_promo', 'test')),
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

INSERT INTO price_alerts (
  id, product_id, offer_id, alert_type, previous_price, new_price,
  target_price, drop_pct, platform, url, delivered, delivery_error, created_at
)
SELECT
  id, product_id, offer_id, alert_type, previous_price, new_price,
  target_price, drop_pct, platform, url, delivered, delivery_error, created_at
FROM _mig0003_alerts;

CREATE INDEX IF NOT EXISTS idx_price_alerts_created_at
  ON price_alerts (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_price_alerts_product_created
  ON price_alerts (product_id, created_at DESC);

-- 7. Clean up temporary backup tables
DROP TABLE _mig0003_alerts;
DROP TABLE _mig0003_snapshots;
DROP TABLE _mig0003_offers;
