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

const TRACKING_QUERY_PREFIXES = ["utm_", "matt_", "fbclid", "gclid", "mc_", "srsltid", "dib", "__mk_", "crid", "sprefix", "qid", "ufe", "ref", "pf_rd_", "pd_rd_", "content-id", "keywords", "sr", "tracking_id", "sid", "position", "type", "search_layout", "be_origin", "overlay_label", "lis"];

const BR_UFS = new Set([
  "ac", "al", "ap", "am", "ba", "ce", "df", "es", "go", "ma", "mt", "ms", "mg",
  "pa", "pb", "pr", "pe", "pi", "rj", "rn", "rs", "ro", "rr", "sc", "sp", "se", "to",
]);

const TECH_ACRONYMS: Record<string, string> = {
  "5g": "5G", "4g": "4G", "nfc": "NFC", "oled": "OLED", "amoled": "AMOLED",
  "ips": "IPS", "va": "VA", "lcd": "LCD", "led": "LED", "hd": "HD", "fhd": "FHD",
  "qhd": "QHD", "4k": "4K", "hdr": "HDR", "ram": "RAM", "ssd": "SSD", "nvme": "NVMe",
  "hdd": "HDD", "usb": "USB", "usbc": "USB-C", "usb-c": "USB-C", "hdmi": "HDMI", "dp": "DP",
  "wifi": "Wi-Fi", "wi-fi": "Wi-Fi", "rgb": "RGB", "argb": "ARGB", "hz": "Hz", "mhz": "MHz", "ghz": "GHz",
  "gb": "GB", "tb": "TB", "mb": "MB", "mp": "MP", "mah": "mAh", "pfc": "PFC",
  "ai": "AI", "ia": "IA", "gpu": "GPU", "cpu": "CPU", "rtx": "RTX", "rx": "RX", "gtx": "GTX",
  "geforce": "GeForce", "radeon": "Radeon", "gddr5": "GDDR5", "gddr6": "GDDR6",
  "pc": "PC", "ps5": "PS5", "ps4": "PS4", "tv": "TV", "lg": "LG", "aoc": "AOC", "jbl": "JBL",
  "ddr4": "DDR4", "ddr5": "DDR5", "i3": "i3", "i5": "i5", "i7": "i7", "i9": "i9",
  "asus": "ASUS", "msi": "MSI", "gigabyte": "Gigabyte", "galax": "GALAX", "corsair": "Corsair",
  "kingston": "Kingston", "xpg": "XPG", "tgt": "TGT",
  "iphone": "iPhone", "ipad": "iPad", "macbook": "MacBook", "thinkpad": "ThinkPad",
  "ultragear": "UltraGear", "galaxy": "Galaxy", "ryzen": "Ryzen", "intel": "Intel",
  "amd": "AMD", "nvidia": "NVIDIA", "samsung": "Samsung", "apple": "Apple",
  "lenovo": "Lenovo", "nintendo": "Nintendo", "sony": "Sony", "xbox": "Xbox",
  "xiaomi": "Xiaomi", "motorola": "Motorola", "esim": "eSIM",
  "gopro": "GoPro", "hypersmooth": "HyperSmooth", "hero": "HERO",
  "hdr10": "HDR10", "srgb": "sRGB", "gtg": "GtG", "mbr": "MBR",
  "freesync": "FreeSync", "g-sync": "G-SYNC", "gsync": "G-SYNC",
};

const LOWERCASE_WORDS = new Set(["de", "da", "do", "das", "dos", "com", "em", "para", "por", "e", "ou", "a", "o"]);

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
  return canonicalizeMarketplaceUrl(parsed);
}

/**
 * Strips noisy marketplace tracking parameters and hashes while preserving
 * the canonical product/listing identifier (Amazon ASIN, Mercado Livre item_id/wid, etc.).
 */
export function canonicalizeMarketplaceUrl(input: URL): URL {
  const url = new URL(input.toString());
  const host = url.hostname.toLowerCase();

  // Amazon: collapse product URLs to /dp/<ASIN>
  if (/(^|\.)amazon\.com\.br$/i.test(host)) {
    const asinMatch = url.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    if (asinMatch) {
      return new URL(`https://${url.hostname}/dp/${asinMatch[1].toUpperCase()}`);
    }
  }

  // Mercado Livre: drop polycard/search fragments and keep only pdp_filters or wid
  if (/(^|\.)(mercadolivre\.com\.br|mercadolibre\.com)$/i.test(host)) {
    const wid = url.searchParams.get("wid");
    const pdpFilters = url.searchParams.get("pdp_filters");
    url.hash = "";
    url.search = "";
    if (pdpFilters) url.searchParams.set("pdp_filters", pdpFilters);
    else if (wid) url.searchParams.set("wid", wid);
    return url;
  }

  // General cleanup for Magalu, OLX, KaBuM!, Pichau, Terabyte, Shopee, Enjoei, etc.
  url.hash = "";
  for (const key of Array.from(url.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (TRACKING_QUERY_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix))) {
      url.searchParams.delete(key);
    }
  }
  return url;
}

export function upgradeMarketplaceImageUrl(raw: string | null | undefined): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  let upgraded = trimmed.replace(/^http:\/\//i, "https://");
  // OLX CDN: upgrade tiny 120x120 / 256x256 thumbnails to crisp 700x500 WebP (~18 KB)
  upgraded = upgraded.replace(
    /^(https:\/\/img\.olx\.com\.br\/)thumbs(?:120x120|256x256)(\/)/i,
    "$1thumbs700x500$2"
  );
  return upgraded;
}

export function extractLocationFromUrl(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  const olxMatch = host.match(/^([a-z]{2})\.olx\.com\.br$/);
  if (olxMatch && BR_UFS.has(olxMatch[1])) {
    return olxMatch[1].toUpperCase();
  }
  return null;
}

export function sanitizeSpecsText(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = String(raw)
    // Replace stripped-emoji '?' bullets (e.g. "? Processador: ... ? Placa de Vídeo:") with clean "- " bullets
    .replace(/(?:^|\s{2,}|\n)\?\s+/g, (m) => (m.startsWith("\n") ? "\n- " : m.trimStart() === m ? "- " : " - "))
    .replace(/\s+\?\s+(?=[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ])/g, " - ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || null;
}

export function formatSmartTitle(raw: string): string {
  // Split concatenated GPU models like "Gtx1060" or "Rx580" -> "GTX 1060", "RX 580"
  const expanded = raw
    .replace(/\b(rtx|gtx|rx)(\d{3,4}[a-z]{0,2})\b/gi, (_, prefix: string, num: string) => `${prefix.toUpperCase()} ${num.toUpperCase()}`)
    .replace(/\s+/g, " ")
    .trim();
  const words = expanded.split(" ");
  return words
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (TECH_ACRONYMS[lower]) return TECH_ACRONYMS[lower];
      if (/^ip\d{2}$/i.test(word)) return word.toUpperCase();
      // Intel/AMD CPU SKU tokens like 10400f, 12400f, 5600g, 5700x3d
      if (/^\d{4,5}[a-z]{1,3}\d?[a-z]?$/i.test(word) && !/^\d+(gb|tb|mb|mp|hz|mhz|ghz|w|mah)$/i.test(word)) {
        return word.toUpperCase();
      }
      if (/^\d+(?:\.\d+)?(gb|tb|mb|mp|hz|mhz|ghz|w|mah)$/i.test(word)) {
        return word.replace(/(gb|tb|mb|mp|hz|mhz|ghz|w|mah)$/i, (u) => {
          const lu = u.toLowerCase();
          if (lu === "hz") return "Hz";
          if (lu === "mhz") return "MHz";
          if (lu === "ghz") return "GHz";
          if (lu === "mah") return "mAh";
          return lu.toUpperCase();
        });
      }
      if (/^[a-z]\d{2,3}$/i.test(word)) return word.toUpperCase();
      if (idx > 0 && LOWERCASE_WORDS.has(lower)) return lower;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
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
  return formatSmartTitle(cleaned).slice(0, 120);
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
    const imageUrl = upgradeMarketplaceImageUrl(ldInfo.image || ogImage);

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
