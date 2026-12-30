import type { Env } from "./env.d.ts";
import {
  detectPlatform,
  extractLocationFromUrl,
  normalizePublicUrl,
  upgradeMarketplaceImageUrl,
} from "./link-parser.ts";
import { logError, logInfo } from "./security.ts";
import type { OfferCondition, ParsedLinkMetadata, ShippingType } from "./types.ts";

const APIFY_API_BASE = "https://api.apify.com/v2";

// Schema-verified Apify Store Actors for Brazilian tech & used-market platforms
export const APIFY_ACTORS = {
  "Mercado Livre": "sourabhbgp~mercadolibre-scraper",
  "OLX": "webdata_labs~olx-brazil-scraper",
  "Amazon": "alfalfa~amazon-product-scraper",
  "Shopee": "lergassy~shopee-scraper",
} as const;

export type ApifySupportedPlatform = keyof typeof APIFY_ACTORS;

export interface ApifySearchCandidate {
  platform: ApifySupportedPlatform;
  title: string;
  price: number;
  original_price: number | null;
  condition: OfferCondition;
  url: string;
  image_url: string | null;
  location: string | null;
  shipping_info: string | null;
  payment_info: string | null;
  pix_price: number | null;
  installment_price: number | null;
  installment_count: number | null;
  installment_interest_free: boolean | null;
  shipping_type: ShippingType | null;
  shipping_cost: number | null;
  pickup_available: boolean;
}

export interface ApifyMultiSearchInput {
  query: string;
  platforms: ApifySupportedPlatform[];
  condition?: "any" | "new" | "used";
  state?: string; // 2-letter BR UF for OLX (e.g. "MA", "SP")
  maxPerPlatform?: number;
  sortBy?: "relevance" | "price_asc";
}

export function isApifySupportedPlatform(name: string): name is ApifySupportedPlatform {
  return name in APIFY_ACTORS;
}

/**
 * Executes an Apify Actor synchronously and returns its dataset items.
 * Keeps timeout & memory bounded for Cloudflare Workers execution.
 */
async function runApifyActorSync(
  actorSlug: string,
  input: Record<string, unknown>,
  env: Env,
  options: { timeoutSecs?: number; maxItems?: number } = {}
): Promise<Array<Record<string, unknown>>> {
  const token = (env.APIFY_API_TOKEN || "").trim();
  if (!token) {
    throw new Error("APIFY_API_TOKEN não configurado no Cloudflare Worker.");
  }

  const timeoutSecs = Math.min(Math.max(options.timeoutSecs ?? 35, 10), 45);
  const qs = new URLSearchParams({
    timeout: String(timeoutSecs),
    memory: "512",
    clean: "true",
    format: "json",
  });
  if (options.maxItems && options.maxItems > 0) {
    qs.set("limit", String(options.maxItems));
  }

  const endpoint = `${APIFY_API_BASE}/acts/${encodeURIComponent(actorSlug)}/run-sync-get-dataset-items?${qs.toString()}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(input),
  });

  if (!res.ok) {
    const errText = await res.text();
    logError("apify_actor_run_failed", errText, { actorSlug, status: res.status });
    throw new Error(`Apify Actor ${actorSlug} retornou HTTP ${res.status}.`);
  }

  const data = (await res.json()) as unknown;
  if (!Array.isArray(data)) {
    return [];
  }
  return data.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"));
}

/**
 * Extracts rich product metadata (title, price, image, condition) from a single pasted URL
 * using the platform-specific Apify Actor.
 */
export async function extractSingleUrlViaApify(
  rawUrl: string,
  env: Env,
  options: { timeoutSecs?: number } = {}
): Promise<ParsedLinkMetadata | null> {
  if (!env.APIFY_API_TOKEN?.trim()) return null;

  const urlObj = normalizePublicUrl(rawUrl);
  const { platform, suggestedCondition } = detectPlatform(urlObj);
  if (!isApifySupportedPlatform(platform)) return null;

  const actorSlug = APIFY_ACTORS[platform];
  const urlStr = urlObj.toString();

  let actorInput: Record<string, unknown>;
  switch (platform) {
    case "Mercado Livre":
      actorInput = {
        mode: "product",
        country: "BR",
        productUrls: [urlStr],
        maxItems: 1,
        includeReviews: false,
        includeQuestions: false,
        includeVariations: false,
      };
      break;
    case "OLX":
      actorInput = {
        listingUrls: [urlStr],
        maxResults: 1,
        enrichDetails: false,
      };
      break;
    case "Amazon": {
      const asinMatch = urlObj.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      actorInput = asinMatch
        ? {
            asins: [asinMatch[1].toUpperCase()],
            domain: "amazon.com.br",
            maxItems: 1,
            scrapeDetails: false,
          }
        : {
            startUrls: [{ url: urlStr }],
            domain: "amazon.com.br",
            maxItems: 1,
            scrapeDetails: true,
          };
      break;
    }
    case "Shopee":
      actorInput = {
        mode: "auto",
        country: "BR",
        startUrls: [urlStr],
        maxItems: 1,
        includeShopAndReviews: false,
      };
      break;
  }

  logInfo("apify_extract_url_started", { platform, actorSlug });
  const rows = await runApifyActorSync(actorSlug, actorInput, env, {
    timeoutSecs: options.timeoutSecs ?? 38,
    maxItems: 1,
  });
  const first = rows[0];
  if (!first) return null;

  const normalized = normalizeActorRow(platform, first, suggestedCondition);
  if (!normalized) return null;

  return {
    url: normalized.url || urlStr,
    platform,
    suggested_condition: normalized.condition,
    title: normalized.title,
    image_url: normalized.image_url,
    price: normalized.price > 0 ? normalized.price : null,
    original_price: normalized.original_price,
    shipping_info: normalized.shipping_info,
    payment_info: normalized.payment_info,
    pix_price: normalized.pix_price,
    installment_price: normalized.installment_price,
    installment_count: normalized.installment_count,
    installment_interest_free: normalized.installment_interest_free,
    shipping_type: normalized.shipping_type,
    shipping_cost: normalized.shipping_cost,
    pickup_available: normalized.pickup_available,
    fetched_metadata: true,
    note: `Extraído via Apify (${actorSlug}). Confira os dados antes de salvar.`,
  };
}

/**
 * Searches one or more Brazilian marketplaces in parallel using Apify Actors
 * (OLX Brasil, Mercado Livre BR, Amazon BR, Shopee BR) and returns normalized comparison candidates.
 */
export async function searchMarketplacesViaApify(
  input: ApifyMultiSearchInput,
  env: Env
): Promise<{
  results: ApifySearchCandidate[];
  errors: Array<{ platform: string; reason: string }>;
}> {
  const query = input.query.trim();
  const maxPerPlatform = Math.min(Math.max(input.maxPerPlatform ?? 6, 1), 15);
  const condition = input.condition ?? "any";
  const sortBy = input.sortBy ?? "price_asc";
  const platforms = input.platforms.filter(isApifySupportedPlatform);

  const settled = await Promise.allSettled(
    platforms.map(async (platform) => {
      const actorSlug = APIFY_ACTORS[platform];
      let actorInput: Record<string, unknown>;

      switch (platform) {
        case "Mercado Livre":
          actorInput = {
            mode: "search",
            country: "BR",
            searchQuery: query,
            maxItems: maxPerPlatform,
            condition,
            sortBy: sortBy === "price_asc" ? "price_asc" : "relevance",
            scrapeProductDetails: false,
            includeSponsored: false,
          };
          break;
        case "OLX":
          actorInput = {
            searchQueries: [query],
            maxResults: maxPerPlatform,
            sortBy: sortBy === "price_asc" ? "price_asc" : "relevance",
            splitLargeSearches: false,
            enrichDetails: false,
            ...(input.state && /^[A-Z]{2}$/.test(input.state.toUpperCase())
              ? { state: input.state.toUpperCase() }
              : {}),
          };
          break;
        case "Amazon":
          actorInput = {
            keywords: [query],
            domain: "amazon.com.br",
            maxItems: maxPerPlatform,
            scrapeDetails: false,
            includeSponsored: false,
            sort: sortBy === "price_asc" ? "price-low-to-high" : "relevance",
          };
          break;
        case "Shopee":
          actorInput = {
            mode: "search",
            country: "BR",
            searchTerms: [query],
            maxItems: maxPerPlatform,
            condition,
            sortBy: sortBy === "price_asc" ? "price_asc" : "relevancy",
            includeShopAndReviews: false,
          };
          break;
      }

      const defaultCond: OfferCondition =
        condition === "used" ? "used" : condition === "new" ? "new" : platform === "OLX" ? "used" : "new";

      const rows = await runApifyActorSync(actorSlug, actorInput, env, {
        timeoutSecs: 40,
        maxItems: maxPerPlatform,
      });

      return rows
        .map((row) => normalizeActorRow(platform, row, defaultCond))
        .filter((item): item is ApifySearchCandidate => item !== null && item.price > 0);
    })
  );

  const results: ApifySearchCandidate[] = [];
  const errors: Array<{ platform: string; reason: string }> = [];

  settled.forEach((outcome, idx) => {
    const platform = platforms[idx];
    if (outcome.status === "fulfilled") {
      results.push(...outcome.value);
    } else {
      errors.push({
        platform,
        reason: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      });
    }
  });

  if (sortBy === "price_asc") {
    results.sort((a, b) => a.price - b.price);
  }

  return { results, errors };
}

/**
 * Normalizes heterogeneous Actor dataset fields into a single comparison schema.
 */
export function normalizeActorRow(
  platform: ApifySupportedPlatform,
  row: Record<string, unknown>,
  fallbackCondition: OfferCondition
): ApifySearchCandidate | null {
  const title = pickString(row, ["title", "name", "subject", "productTitle", "itemTitle"]);
  const url = pickString(row, ["url", "permalink", "link", "productUrl", "listingUrl", "canonicalUrl"]);
  if (!title && !url) return null;

  const price = pickPrice(row, ["price", "currentPrice", "salePrice", "priceValue", "amount"]);
  const originalPrice = pickPrice(row, ["originalPrice", "listPrice", "oldPrice", "priceBeforeDiscount"]);
  const imageUrl = upgradeMarketplaceImageUrl(pickImage(row));
  let cleanUrl = url ? url.trim() : "";
  let inferredLoc: string | null = null;
  if (cleanUrl) {
    try {
      const parsed = normalizePublicUrl(cleanUrl);
      cleanUrl = parsed.toString();
      inferredLoc = extractLocationFromUrl(parsed);
    } catch {
      // Keep raw URL if non-standard
    }
  }
  const location = pickLocation(row) || inferredLoc;
  const shippingInfo = pickShipping(row);
  const paymentInfo = pickPaymentInfo(row, price);
  const structuredShipping = extractStructuredShipping(row, shippingInfo);
  const structuredPayment = extractStructuredPayment(row, price);
  const condition = detectNormalizedCondition(row, fallbackCondition);

  return {
    platform,
    title: (title || "Produto encontrado").trim().slice(0, 150),
    price: price ?? 0,
    original_price: originalPrice && price && originalPrice > price ? originalPrice : null,
    condition,
    url: cleanUrl,
    image_url: imageUrl,
    location,
    shipping_info: shippingInfo,
    payment_info: paymentInfo,
    pix_price: structuredPayment.pix_price,
    installment_price: structuredPayment.installment_price,
    installment_count: structuredPayment.installment_count,
    installment_interest_free: structuredPayment.installment_interest_free,
    shipping_type: structuredShipping.shipping_type,
    shipping_cost: structuredShipping.shipping_cost,
    pickup_available: structuredShipping.pickup_available,
  };
}

function pickString(row: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function pickPrice(row: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
    if (typeof val === "string") {
      const parsed = parseLooseBrlPrice(val);
      if (parsed !== null) return parsed;
    }
    if (val && typeof val === "object") {
      const nested = val as Record<string, unknown>;
      const nestedVal = nested.value ?? nested.amount ?? nested.current;
      if (typeof nestedVal === "number" && Number.isFinite(nestedVal) && nestedVal > 0) {
        return nestedVal;
      }
      if (typeof nestedVal === "string") {
        const parsed = parseLooseBrlPrice(nestedVal);
        if (parsed !== null) return parsed;
      }
    }
  }
  return null;
}

export function parseLooseBrlPrice(raw: string): number | null {
  const cleaned = raw.replace(/[^\d.,]/g, "");
  if (!cleaned) return null;
  let normalized: string;
  if (cleaned.includes(",") && cleaned.includes(".")) {
    normalized =
      cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")
        ? cleaned.replace(/\./g, "").replace(",", ".")
        : cleaned.replace(/,/g, "");
  } else if (cleaned.includes(",")) {
    const parts = cleaned.split(",");
    normalized = parts[parts.length - 1].length === 2 ? cleaned.replace(",", ".") : cleaned.replace(/,/g, "");
  } else if (cleaned.includes(".")) {
    const parts = cleaned.split(".");
    // Brazilian thousands separator like "1.480" (3 digits after dot)
    normalized = parts.length === 2 && parts[1].length === 3 ? cleaned.replace(".", "") : cleaned;
  } else {
    normalized = cleaned;
  }
  const num = Number(normalized);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function pickImage(row: Record<string, unknown>): string | null {
  const direct = pickString(row, ["thumbnail", "image", "imageUrl", "thumbnailImage", "mainImage"]);
  if (direct) return direct.replace(/^http:\/\//i, "https://");
  for (const arrayKey of ["highResolutionImages", "images", "galleryThumbnails", "pictures"]) {
    const arr = row[arrayKey];
    if (Array.isArray(arr) && arr.length > 0) {
      const first = arr[0];
      if (typeof first === "string" && first.trim()) {
        return first.trim().replace(/^http:\/\//i, "https://");
      }
      if (first && typeof first === "object") {
        const url = pickString(first as Record<string, unknown>, ["url", "secure_url", "original", "src"]);
        if (url) return url.replace(/^http:\/\//i, "https://");
      }
    }
  }
  return null;
}

function pickLocation(row: Record<string, unknown>): string | null {
  const direct = pickString(row, ["location", "city", "municipality", "state", "region"]);
  if (direct) return direct;
  if (row.location && typeof row.location === "object") {
    const loc = row.location as Record<string, unknown>;
    const parts = [loc.municipality || loc.city, loc.uf || loc.state].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    );
    if (parts.length > 0) return parts.join("/");
  }
  return null;
}

export function pickShipping(row: Record<string, unknown>): string | null {
  const parts: string[] = [];
  const isFull =
    row.isFull === true ||
    row.full === true ||
    row.fulfillment === "full" ||
    (typeof row.logisticType === "string" && row.logisticType.toLowerCase() === "fulfillment") ||
    (row.shipping !== null &&
      typeof row.shipping === "object" &&
      (row.shipping as Record<string, unknown>).logistic_type === "fulfillment");

  const isFree =
    row.freeShipping === true ||
    row.isFreeShipping === true ||
    (row.shipping !== null &&
      typeof row.shipping === "object" &&
      ((row.shipping as Record<string, unknown>).free_shipping === true ||
        (row.shipping as Record<string, unknown>).free === true));

  if (row.isPrime === true) {
    parts.push("Amazon Prime");
    parts.push("Frete grátis");
  } else if (isFree) {
    parts.push("Frete grátis");
  } else if (row.olxPay === true) {
    parts.push("OLX Pay");
  }

  if (isFull) parts.push("Full");

  const officialStoreName = pickString(row, ["officialStoreName"]);
  if (row.isOfficialStore === true && officialStoreName) {
    parts.push(`Loja oficial ${officialStoreName}`);
  } else if (row.isAmazonChoice === true) {
    parts.push("Escolha da Amazon");
  } else if (row.isBestSeller === true) {
    parts.push("Mais vendido");
  }

  if (parts.length > 0) return parts.join(" · ");

  const rawText = pickString(row, ["shippingText", "deliveryInfo", "delivery"]);
  if (rawText && /gr[áa]tis/i.test(rawText)) return "Frete grátis";
  return rawText;
}

function formatBrlCompact(val: number): string {
  return `R$ ${val.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function pickPaymentInfo(row: Record<string, unknown>, currentPrice: number | null = null): string | null {
  const condPrice = pickPrice(row, ["conditionalPrice"]);
  const condNote = pickString(row, ["conditionalPriceNote"]);
  if (condPrice !== null && condNote) {
    return `${formatBrlCompact(condPrice)} ${condNote}`.slice(0, 80);
  }

  const direct = pickString(row, ["installments", "paymentInfo", "installmentText", "pixDiscount"]);
  if (direct) return direct.slice(0, 80);

  if (row.installments && typeof row.installments === "object") {
    const inst = row.installments as Record<string, unknown>;
    const qty = Number(inst.quantity ?? inst.count ?? 0);
    const amount = Number(inst.amount ?? 0);
    const total = Number(inst.total ?? 0);
    if (qty > 1) {
      const noInterest =
        inst.rate === 0 ||
        inst.interestFree === true ||
        (total > 0 && currentPrice !== null && currentPrice > 0 && total <= currentPrice * 1.015);
      if (Number.isFinite(amount) && amount > 0) {
        return noInterest
          ? `${qty}x de ${formatBrlCompact(amount)} sem juros`
          : `Até ${qty}x de ${formatBrlCompact(amount)}`;
      }
      return noInterest ? `${qty}x sem juros` : `Até ${qty}x`;
    }
  }
  return null;
}

export function extractStructuredShipping(
  row: Record<string, unknown>,
  shippingText: string | null = null
): {
  shipping_type: ShippingType | null;
  shipping_cost: number | null;
  pickup_available: boolean;
} {
  const rawDelivery = pickString(row, ["delivery", "shippingText", "deliveryInfo"]) || shippingText || "";
  const combinedLower = `${rawDelivery} ${shippingText || ""}`.toLowerCase();
  const pickupAvailable =
    row.storePickup === true ||
    row.pickupAvailable === true ||
    /retir(?:ar|e|ada)|ag[êe]ncia|ponto de coleta|retira/i.test(combinedLower);

  const isFull =
    row.isFull === true ||
    row.full === true ||
    row.fulfillment === "full" ||
    (typeof row.logisticType === "string" && row.logisticType.toLowerCase() === "fulfillment") ||
    (row.shipping !== null &&
      typeof row.shipping === "object" &&
      (row.shipping as Record<string, unknown>).logistic_type === "fulfillment");

  const isFree =
    row.freeShipping === true ||
    row.isFreeShipping === true ||
    row.isPrime === true ||
    (row.shipping !== null &&
      typeof row.shipping === "object" &&
      ((row.shipping as Record<string, unknown>).free_shipping === true ||
        (row.shipping as Record<string, unknown>).free === true)) ||
    /frete\s+gr[áa]tis|entrega\s+gr[áa]tis/i.test(combinedLower);

  let shippingCost: number | null = null;
  if (row.shipping && typeof row.shipping === "object") {
    const costRaw = Number((row.shipping as Record<string, unknown>).cost);
    if (Number.isFinite(costRaw) && costRaw > 0) shippingCost = costRaw;
  }
  if (shippingCost === null && rawDelivery) {
    const m = rawDelivery.match(/R\$\s*(\d+(?:[.,]\d{1,2})?)/i);
    if (m && m[1]) {
      const parsed = Number(m[1].replace(",", "."));
      if (Number.isFinite(parsed) && parsed > 0) shippingCost = parsed;
    }
  }

  let shippingType: ShippingType | null = null;
  if (isFull || row.isPrime === true) {
    shippingType = "full_prime";
  } else if (isFree) {
    shippingType = "free";
  } else if (shippingCost !== null && shippingCost > 0) {
    shippingType = "paid";
  } else if (pickupAvailable) {
    shippingType = "pickup";
  }

  return {
    shipping_type: shippingType,
    shipping_cost: shippingType === "paid" ? shippingCost : null,
    pickup_available: pickupAvailable,
  };
}

export function extractStructuredPayment(
  row: Record<string, unknown>,
  currentPrice: number | null = null
): {
  pix_price: number | null;
  installment_price: number | null;
  installment_count: number | null;
  installment_interest_free: boolean | null;
} {
  let pixPrice: number | null = null;
  const condPrice = pickPrice(row, ["conditionalPrice", "pixPrice"]);
  const condNote = (pickString(row, ["conditionalPriceNote"]) || "").toLowerCase();
  if (condPrice !== null && (condNote.includes("pix") || row.pixPrice !== undefined)) {
    pixPrice = condPrice;
  }

  let installmentPrice: number | null = null;
  let installmentCount: number | null = null;
  let installmentInterestFree: boolean | null = null;

  if (row.installments && typeof row.installments === "object") {
    const inst = row.installments as Record<string, unknown>;
    const qty = Math.round(Number(inst.quantity ?? inst.count ?? 0));
    const amount = Number(inst.amount ?? 0);
    const total = Number(inst.total ?? 0);
    if (qty > 1) {
      installmentCount = qty;
      const computedTotal =
        Number.isFinite(total) && total > 0
          ? Number(total.toFixed(2))
          : Number.isFinite(amount) && amount > 0
          ? Number((amount * qty).toFixed(2))
          : null;
      installmentPrice = computedTotal;
      installmentInterestFree =
        inst.rate === 0 ||
        inst.interestFree === true ||
        (computedTotal !== null && currentPrice !== null && currentPrice > 0 && computedTotal <= currentPrice * 1.015);
    }
  }

  return {
    pix_price: pixPrice,
    installment_price: installmentPrice,
    installment_count: installmentCount,
    installment_interest_free: installmentInterestFree,
  };
}

function detectNormalizedCondition(
  row: Record<string, unknown>,
  fallback: OfferCondition
): OfferCondition {
  const raw = pickString(row, ["condition", "itemCondition", "status"]);
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (lower.includes("refurb") || lower.includes("recond")) return "refurbished";
  if (lower.includes("used") || lower.includes("usad") || lower.includes("seminov")) return "used";
  if (lower.includes("new") || lower.includes("nov")) return "new";
  return fallback;
}
