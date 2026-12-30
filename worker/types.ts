export const DEAL_CATEGORIES = [
  "Monitores",
  "Periféricos",
  "Armazenamento",
  "PC & Hardware",
  "Smartphones",
  "Laptops",
  "Consoles",
  "Bolsas & Cases",
  "Mobile/Reposição",
] as const;

export type DealCategory = (typeof DEAL_CATEGORIES)[number];

export const CONDITION_SCOPES = ["new", "used", "both"] as const;
export type ConditionScope = (typeof CONDITION_SCOPES)[number];

export const OFFER_CONDITIONS = ["new", "used", "refurbished"] as const;
export type OfferCondition = (typeof OFFER_CONDITIONS)[number];

export const DEAL_STATUSES = ["promocao", "pesquisando", "comprado", "arquivado"] as const;
export type DealStatus = (typeof DEAL_STATUSES)[number];

export const SHIPPING_TYPES = ["free", "full_prime", "paid", "pickup", "varies"] as const;
export type ShippingType = (typeof SHIPPING_TYPES)[number];

export interface CuratedProductRow {
  id: string;
  name: string;
  category: DealCategory;
  condition_scope: ConditionScope;
  status: DealStatus;
  target_price: number | null;
  specs: string | null;
  pros: string | null;
  cons: string | null;
  verdict: string | null;
  image_url: string | null;
  is_featured: number;
  auto_track?: number;
  last_alerted_at?: string | null;
  last_alerted_price?: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProductOfferRow {
  id: string;
  product_id: string;
  platform: string;
  url: string;
  label: string | null;
  condition: OfferCondition;
  current_price: number;
  original_price: number | null;
  shipping_info: string | null;
  location: string | null;
  coupon_code: string | null;
  payment_info: string | null;
  pix_price?: number | null;
  installment_price?: number | null;
  installment_count?: number | null;
  installment_interest_free?: number | null;
  shipping_type?: ShippingType | null;
  shipping_cost?: number | null;
  pickup_available?: number | null;
  last_alerted_at?: string | null;
  last_alerted_price?: number | null;
  is_active: number;
  recorded_at: string;
  created_at: string;
  updated_at: string;
}

export interface PriceSnapshotRow {
  id: string;
  product_id: string;
  offer_id: string | null;
  platform: string;
  condition: OfferCondition;
  price: number;
  recorded_at: string;
  note: string | null;
  created_at: string;
}

export interface CuratedDealStats {
  best_price: number | null;
  max_price: number | null;
  lowest_history_price: number | null;
  highest_history_price: number | null;
  avg_history_price: number | null;
  savings_vs_max_pct: number;
  official_discount_pct: number;
  has_official_promo: boolean;
  below_target: boolean;
  platform_count: number;
}

export interface CuratedDealDTO {
  id: string;
  name: string;
  category: DealCategory;
  condition_scope: ConditionScope;
  status: DealStatus;
  target_price: number | null;
  specs: string | null;
  pros: string | null;
  cons: string | null;
  verdict: string | null;
  image_url: string | null;
  is_featured: boolean;
  auto_track: boolean;
  last_alerted_at: string | null;
  last_alerted_price: number | null;
  created_at: string;
  updated_at: string;
  offers: ProductOfferRow[];
  history: PriceSnapshotRow[];
  stats: CuratedDealStats;
}

export type PriceAlertType =
  | "target_reached"
  | "price_drop"
  | "price_increase"
  | "official_promo"
  | "test";

export interface PriceAlertRow {
  id: string;
  product_id: string;
  product_name?: string;
  offer_id: string | null;
  alert_type: PriceAlertType;
  previous_price: number | null;
  new_price: number;
  target_price: number | null;
  drop_pct: number | null;
  platform: string;
  url: string | null;
  delivered: number;
  delivery_error: string | null;
  created_at: string;
}

export interface ParsedLinkMetadata {
  url: string;
  platform: string;
  suggested_condition: OfferCondition;
  title: string | null;
  image_url: string | null;
  price: number | null;
  original_price?: number | null;
  shipping_info?: string | null;
  payment_info?: string | null;
  pix_price?: number | null;
  installment_price?: number | null;
  installment_count?: number | null;
  installment_interest_free?: boolean | null;
  shipping_type?: ShippingType | null;
  shipping_cost?: number | null;
  pickup_available?: boolean;
  fetched_metadata: boolean;
  note: string;
}

export interface CreateOfferInput {
  platform?: string;
  url: string;
  label?: string;
  condition?: OfferCondition;
  current_price: number;
  original_price?: number | null;
  shipping_info?: string;
  location?: string;
  coupon_code?: string;
  payment_info?: string;
  pix_price?: number | null;
  installment_price?: number | null;
  installment_count?: number | null;
  installment_interest_free?: boolean | null;
  shipping_type?: ShippingType | null;
  shipping_cost?: number | null;
  pickup_available?: boolean;
  recorded_at?: string;
}

export interface CreateSnapshotInput {
  offer_id?: string | null;
  platform: string;
  condition?: OfferCondition;
  price: number;
  recorded_at: string;
  note?: string;
}

export interface CreateProductInput {
  name: string;
  category: DealCategory;
  condition_scope?: ConditionScope;
  status?: DealStatus;
  target_price?: number | null;
  specs?: string;
  pros?: string;
  cons?: string;
  verdict?: string;
  image_url?: string;
  is_featured?: boolean;
  auto_track?: boolean;
  offers?: CreateOfferInput[];
  history?: CreateSnapshotInput[];
}

export interface UpdateProductInput {
  name?: string;
  category?: DealCategory;
  condition_scope?: ConditionScope;
  status?: DealStatus;
  target_price?: number | null;
  specs?: string | null;
  pros?: string | null;
  cons?: string | null;
  verdict?: string | null;
  image_url?: string | null;
  is_featured?: boolean;
  auto_track?: boolean;
}

export interface UpdateOfferInput {
  platform?: string;
  url?: string;
  label?: string | null;
  condition?: OfferCondition;
  current_price?: number;
  original_price?: number | null;
  shipping_info?: string | null;
  location?: string | null;
  coupon_code?: string | null;
  payment_info?: string | null;
  pix_price?: number | null;
  installment_price?: number | null;
  installment_count?: number | null;
  installment_interest_free?: boolean | null;
  shipping_type?: ShippingType | null;
  shipping_cost?: number | null;
  pickup_available?: boolean;
  is_active?: boolean;
  recorded_at?: string;
  snapshot_note?: string;
}

export function isValidCategory(val: unknown): val is DealCategory {
  return typeof val === "string" && (DEAL_CATEGORIES as readonly string[]).includes(val);
}

export function isValidConditionScope(val: unknown): val is ConditionScope {
  return typeof val === "string" && (CONDITION_SCOPES as readonly string[]).includes(val);
}

export function isValidOfferCondition(val: unknown): val is OfferCondition {
  return typeof val === "string" && (OFFER_CONDITIONS as readonly string[]).includes(val);
}

export function isValidStatus(val: unknown): val is DealStatus {
  return typeof val === "string" && (DEAL_STATUSES as readonly string[]).includes(val);
}

export function isValidShippingType(val: unknown): val is ShippingType {
  return typeof val === "string" && (SHIPPING_TYPES as readonly string[]).includes(val);
}

export function isIsoDate(val: unknown): val is string {
  return typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val);
}
