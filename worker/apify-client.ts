import type { Env } from "./env.d.ts";
import {
  detectPlatform,
  extractLocationFromUrl,
  normalizePublicUrl,
  upgradeMarketplaceImageUrl,
} from "./link-parser.ts";
import { logError, logInfo } from "./security.ts";
import type { OfferCondition, ParsedLinkMetadata } from "./types.ts";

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
  env: Env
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
    case "Amazon":
      actorInput = {
        startUrls: [{ url: urlStr }],
        domain: "amazon.com.br",
        maxItems: 1,
        scrapeDetails: true,
      };
      break;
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
  const rows = await runApifyActorSync(actorSlug, actorInput, env, { timeoutSecs: 38, maxItems: 1 });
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

function pickImage(row: Record<string, unknown>): string | null {
  const direct = pickString(row, ["thumbnail", "image", "imageUrl", "thumbnailImage", "mainImage"]);
  if (direct) return direct.replace(/^http:\/\//i, "https://");
  const images = row.images;
  if (Array.isArray(images) && images.length > 0) {
    const first = images[0];
    if (typeof first === "string") return first.replace(/^http:\/\//i, "https://");
    if (first && typeof first === "object") {
      const url = pickString(first as Record<string, unknown>, ["url", "secure_url", "original"]);
      if (url) return url.replace(/^http:\/\//i, "https://");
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
