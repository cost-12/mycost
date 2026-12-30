-- ============================================================================
-- Migration 0005: Structured Payment (Pix / Installments) & Shipping / Pickup
-- - Adds explicit Pix price, installment total/count/interest-free flag
-- - Adds structured shipping_type (free, full_prime, paid, pickup, varies),
--   numeric shipping_cost, and pickup_available flag on product_offers
-- - Backfills shipping_type for existing offers from legacy shipping_info text
-- ============================================================================

ALTER TABLE product_offers ADD COLUMN pix_price REAL CHECK (pix_price IS NULL OR pix_price > 0);
ALTER TABLE product_offers ADD COLUMN installment_price REAL CHECK (installment_price IS NULL OR installment_price > 0);
ALTER TABLE product_offers ADD COLUMN installment_count INTEGER CHECK (installment_count IS NULL OR installment_count >= 1);
ALTER TABLE product_offers ADD COLUMN installment_interest_free INTEGER CHECK (installment_interest_free IS NULL OR installment_interest_free IN (0, 1));
ALTER TABLE product_offers ADD COLUMN shipping_type TEXT CHECK (shipping_type IS NULL OR shipping_type IN ('free', 'full_prime', 'paid', 'pickup', 'varies'));
ALTER TABLE product_offers ADD COLUMN shipping_cost REAL CHECK (shipping_cost IS NULL OR shipping_cost >= 0);
ALTER TABLE product_offers ADD COLUMN pickup_available INTEGER NOT NULL DEFAULT 0 CHECK (pickup_available IN (0, 1));

-- Backfill structured shipping_type for existing records from shipping_info
UPDATE product_offers
SET shipping_type = 'full_prime'
WHERE shipping_type IS NULL
  AND shipping_info IS NOT NULL
  AND (lower(shipping_info) LIKE '%full%' OR lower(shipping_info) LIKE '%prime%');

UPDATE product_offers
SET shipping_type = 'free'
WHERE shipping_type IS NULL
  AND shipping_info IS NOT NULL
  AND (lower(shipping_info) LIKE '%grátis%' OR lower(shipping_info) LIKE '%gratis%');
