-- ============================================================================
-- Migration 0001: Multi-Platform Curated Tech & Used Market Price Comparison
-- Compatible with Cloudflare D1 (SQLite)
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Canonical curated products (new & used tech: consoles, laptops, smartphones, PC, monitors, peripherals)
CREATE TABLE IF NOT EXISTS curated_products (
  id TEXT PRIMARY KEY,                -- UUID v4
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN (
      'Monitores',
      'Consoles',
      'Laptops',
      'Smartphones',
      'PC & Hardware',
      'Periféricos',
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
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_curated_products_category_status
  ON curated_products (category, status, is_featured);

-- 2. Offers across different platforms for the same product
CREATE TABLE IF NOT EXISTS product_offers (
  id TEXT PRIMARY KEY,                -- UUID v4
  product_id TEXT NOT NULL,
  platform TEXT NOT NULL,             -- OLX, Mercado Livre, Amazon, KaBuM!, Pichau, Terabyte, Shopee, Magalu, AliExpress, Enjoei, Facebook Marketplace, Outro
  url TEXT NOT NULL,
  label TEXT,                         -- e.g. "Usado c/ caixa · OLX Pay", "Novo vendido por Amazon"
  condition TEXT NOT NULL DEFAULT 'used' CHECK (
    condition IN ('new', 'used', 'refurbished')
  ),
  current_price REAL NOT NULL CHECK (current_price >= 0),
  original_price REAL,
  shipping_info TEXT,                 -- e.g. "Frete grátis", "OLX Pay + garantia", "Retirada local"
  location TEXT,                      -- e.g. "São Luís/MA", "SP", "Nacional"
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d', 'now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (product_id) REFERENCES curated_products(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_product_offers_product_price
  ON product_offers (product_id, is_active, current_price ASC);

-- 3. Historical price snapshots across different time periods for the same product
CREATE TABLE IF NOT EXISTS price_snapshots (
  id TEXT PRIMARY KEY,                -- UUID v4
  product_id TEXT NOT NULL,
  offer_id TEXT,
  platform TEXT NOT NULL,
  condition TEXT NOT NULL DEFAULT 'used' CHECK (
    condition IN ('new', 'used', 'refurbished')
  ),
  price REAL NOT NULL CHECK (price >= 0),
  recorded_at TEXT NOT NULL,          -- YYYY-MM-DD (allows backdating past periods)
  note TEXT,                          -- e.g. "Black Friday", "Média OLX Mar/26", "Cupom 10%"
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (product_id) REFERENCES curated_products(id) ON DELETE CASCADE,
  FOREIGN KEY (offer_id) REFERENCES product_offers(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_price_snapshots_product_date
  ON price_snapshots (product_id, recorded_at ASC);
