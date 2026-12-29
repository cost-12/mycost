import type { OfferCondition, ParsedLinkMetadata } from "./types.ts";

interface PlatformRule {
  match: RegExp;
  name: string;
  defaultCondition: OfferCondition;
}

const PLATFORM_RULES: PlatformRule[] = [
  { match: /(^|\.)olx\.com\.br$/i, name: "OLX", defaultCondition: "used" },
  { match: /(^|\.)(mercadolivre\.com\.br|mercadolibre\.com|meli\.la)$/i, name: "Mercado Livre", defaultCondition: "new" },
  { match: /(^|\.)(amazon\.com\.br|amzn\.to|a\.co)$/i, name: "Amazon", defaultCondition: "new" },
  { match: /(^|\.)kabum\.com\.br$/i, name: "KaBuM!", defaultCondition: "new" },
  { match: /(^|\.)pichau\.com\.br$/i, name: "Pichau", defaultCondition: "new" },
  { match: /(^|\.)terabyteshop\.com\.br$/i, name: "Terabyte", defaultCondition: "new" },
  { match: /(^|\.)(magazineluiza\.com\.br|magalu\.com\.br)$/i, name: "Magalu", defaultCondition: "new" },
  { match: /(^|\.)(shopee\.com\.br|shope\.ee)$/i, name: "Shopee", defaultCondition: "new" },
  { match: /(^|\.)aliexpress\.com$/i, name: "AliExpress", defaultCondition: "new" },
  { match: /(^|\.)enjoei\.com\.br$/i, name: "Enjoei", defaultCondition: "used" },
  { match: /(^|\.)facebook\.com$/i, name: "Facebook Marketplace", defaultCondition: "used" },
  { match: /(^|\.)trocafone\.com\.br$/i, name: "Trocafone", defaultCondition: "refurbished" },
  { match: /(^|\.)casasbahia\.com\.br$/i, name: "Casas Bahia", defaultCondition: "new" },
  { match: /(^|\.)carrefour\.com\.br$/i, name: "Carrefour", defaultCondition: "new" },
];

const BLOCKED_HOSTS = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[::1\]|172\.(1[6-9]|2\d|3[01])\.)/i;

export function normalizePublicUrl(raw: string): URL {
  const trimmed = raw.trim();
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Apenas links http:// ou https:// são permitidos.");
  }
  if (BLOCKED_HOSTS.test(parsed.hostname) || !parsed.hostname.includes(".")) {
    throw new Error("Host inválido ou privado não permitido.");
  }
  return parsed;
}

export function detectPlatform(url: URL): { platform: string; suggestedCondition: OfferCondition } {
  for (const rule of PLATFORM_RULES) {
    if (rule.match.test(url.hostname)) {
      const pathLower = url.pathname.toLowerCase();
      const suggestedCondition =
        pathLower.includes("usado") || pathLower.includes("seminovo")
          ? "used"
          : pathLower.includes("recondicionado") || pathLower.includes("refurbished")
          ? "refurbished"
          : rule.defaultCondition;
      return { platform: rule.name, suggestedCondition };
    }
  }
  const cleanHost = url.hostname.replace(/^www\./i, "");
  return { platform: cleanHost, suggestedCondition: "new" };
}

export function guessTitleFromSlug(url: URL): string | null {
  const segments = url.pathname
    .split("/")
    .map((s) => decodeURIComponentSafe(s))
    .filter((s) => s.length >= 4 && !/^(dp|gp|produto|p|item|anuncio|mlb-?\d+|_jm|\d+)$/i.test(s));

  if (segments.length === 0) return null;

  // Pick longest descriptive slug segment
  const best = segments.sort((a, b) => b.length - a.length)[0];
  const cleaned = best
    .replace(/^MLB-?\d+-/i, "")
    .replace(/-_JM$/i, "")
    .replace(/-\d{7,}$/g, "")
    .replace(/[-_+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length < 3) return null;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Polite single-request metadata extractor (OpenGraph + JSON-LD Product/Offer).
 * Never attempts to bypass anti-bot walls: falls back gracefully to URL slug heuristics.
 */
export async function parsePublicLinkMetadata(rawUrl: string): Promise<ParsedLinkMetadata> {
  const url = normalizePublicUrl(rawUrl);
  const { platform, suggestedCondition } = detectPlatform(url);
  const slugTitle = guessTitleFromSlug(url);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9",
        "User-Agent": "MyCostCuratorBot/1.0 (+https://mycost.apps-6a2.workers.dev)",
      },
    });

    const contentType = res.headers.get("Content-Type") || "";
    if (!res.ok || !contentType.includes("text/html")) {
      return {
        url: url.toString(),
        platform,
        suggested_condition: suggestedCondition,
        title: slugTitle,
        image_url: null,
        price: null,
        fetched_metadata: false,
        note: `Plataforma ${platform} identificada via URL (página não expôs metadados abertos: HTTP ${res.status}). Preencha o preço manualmente.`,
      };
    }

    // Read only the first 160 KB to keep Worker memory bounded
    const htmlChunk = await readBoundedText(res, 160 * 1024);
    const ogTitle = extractMetaContent(htmlChunk, "og:title") || extractHtmlTitle(htmlChunk);
    const ogImage = extractMetaContent(htmlChunk, "og:image");
    const ldInfo = extractJsonLdProduct(htmlChunk);

    const price =
      ldInfo.price ??
      parsePriceNumber(extractMetaContent(htmlChunk, "product:price:amount")) ??
      parsePriceNumber(extractMetaContent(htmlChunk, "og:price:amount"));

    const title = cleanTitle(ldInfo.name || ogTitle || slugTitle);
    const imageUrl = (ldInfo.image || ogImage || "").replace(/^http:\/\//i, "https://") || null;

    return {
      url: url.toString(),
      platform,
      suggested_condition: suggestedCondition,
      title,
      image_url: imageUrl,
      price,
      fetched_metadata: Boolean(title || price || imageUrl),
      note: price
        ? `Metadados e preço lidos automaticamente de ${platform}. Confira antes de salvar.`
        : `Plataforma ${platform} identificada. Confira o título e informe o preço atual.`,
    };
  } catch {
    return {
      url: url.toString(),
      platform,
      suggested_condition: suggestedCondition,
      title: slugTitle,
      image_url: null,
      price: null,
      fetched_metadata: false,
      note: `Plataforma ${platform} identificada via URL (leitura direta indisponível). Complete título e preço manualmente.`,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let total = 0;
  let result = "";

  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    total += value.byteLength;
    result += decoder.decode(value, { stream: true });
  }
  result += decoder.decode();
  try {
    await reader.cancel();
  } catch {
    // Ignore stream cancellation error
  }
  return result;
}

function extractMetaContent(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return decodeHtmlEntities(m[1].trim());
  }
  return null;
}

function extractHtmlTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m && m[1] ? decodeHtmlEntities(m[1].trim()) : null;
}

function extractJsonLdProduct(html: string): {
  name: string | null;
  image: string | null;
  price: number | null;
} {
  const scripts = html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of scripts) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown;
      const found = findProductNode(parsed);
      if (found) return found;
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  return { name: null, image: null, price: null };
}

function findProductNode(
  node: unknown
): { name: string | null; image: string | null; price: number | null } | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const res = findProductNode(item);
      if (res) return res;
    }
    return null;
  }

  const obj = node as Record<string, unknown>;
  if (Array.isArray(obj["@graph"])) {
    const res = findProductNode(obj["@graph"]);
    if (res) return res;
  }

  const typeVal = obj["@type"];
  const isProduct =
    typeVal === "Product" ||
    (Array.isArray(typeVal) && typeVal.includes("Product"));

  if (isProduct) {
    const name = typeof obj.name === "string" ? obj.name : null;
    let image: string | null = null;
    if (typeof obj.image === "string") image = obj.image;
    else if (Array.isArray(obj.image) && typeof obj.image[0] === "string") image = obj.image[0];

    let price: number | null = null;
    const offers = obj.offers;
    if (offers && typeof offers === "object") {
      const offerObj = Array.isArray(offers) ? offers[0] : offers;
      if (offerObj && typeof offerObj === "object") {
        const rec = offerObj as Record<string, unknown>;
        price = parsePriceNumber(rec.price ?? rec.lowPrice);
      }
    }
    return { name, image, price };
  }

  return null;
}

function parsePriceNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  if (typeof val !== "string") return null;
  const cleaned = val.replace(/[^\d.,]/g, "");
  if (!cleaned) return null;
  // Handle Brazilian decimal comma (e.g. "1.499,90" -> "1499.90")
  const normalized =
    cleaned.includes(",") && cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")
      ? cleaned.replace(/\./g, "").replace(",", ".")
      : cleaned.replace(/,/g, "");
  const num = Number(normalized);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function cleanTitle(raw: string | null): string | null {
  if (!raw) return null;
  return raw
    .replace(/\s*\|\s*(Mercado Livre|OLX|Amazon\.com\.br|KaBuM!|Pichau|Terabyte|Shopee|Magalu).*$/i, "")
    .replace(/\s+-\s+(Mercado Livre|OLX|Amazon).*$/i, "")
    .trim()
    .slice(0, 140) || null;
}

function decodeURIComponentSafe(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}
