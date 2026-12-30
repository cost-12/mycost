import * as Sentry from "@sentry/cloudflare";
import type {
  Env,
  WorkerExecutionContext,
  WorkerExportedHandler,
  WorkerScheduledController,
} from "./env.d.ts";
import {
  evaluatePriceAlertCandidate,
  listRecentPriceAlerts,
  recordAndDispatchAlert,
  sendWebhookNotification,
} from "./alerts.ts";
import {
  APIFY_ACTORS,
  extractSingleUrlViaApify,
  isApifySupportedPlatform,
  searchMarketplacesViaApify,
  type ApifySupportedPlatform,
} from "./apify-client.ts";
import {
  addOfferToProduct,
  addPriceSnapshot,
  canonicalizeExistingDatabaseRecords,
  countAutoTrackedDeals,
  createCuratedProduct,
  deleteCuratedProduct,
  deleteOffer,
  deletePriceSnapshot,
  getCuratedDealById,
  listAutoTrackedDeals,
  listCuratedDeals,
  updateCuratedProduct,
  updateOffer,
} from "./deals-store.ts";
import { parsePublicLinkMetadata } from "./link-parser.ts";
import {
  applySecurityHeaders,
  buildCorsHeaders,
  errorResponse,
  jsonResponse,
  logError,
  logInfo,
  redactSensitiveUrl,
  verifyAdminRequest,
} from "./security.ts";
import {
  isIsoDate,
  isValidCategory,
  isValidConditionScope,
  isValidOfferCondition,
  isValidShippingType,
  isValidStatus,
  type CreateOfferInput,
  type CreateProductInput,
  type CreateSnapshotInput,
  type CuratedDealDTO,
  type UpdateOfferInput,
  type UpdateProductInput,
} from "./types.ts";

const DEALS_CACHE_KEY_PATH = "/__cache/curated-deals-v1";
const GITHUB_CACHE_TTL_SECS = 3600;
const IMAGE_PROXY_CACHE_TTL_SECS = 86400;
const CRON_SCHEDULE = "0 11,17,23 * * *";
const CRON_MONITOR_SLUGS: Record<string, string> = {
  [CRON_SCHEDULE]: "mycost-deals-auto-track",
};

function resolveSentryTracesSampleRate(raw: string | undefined, environment: string): number {
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
  }
  return environment === "development" ? 1.0 : 0.1;
}
const DEFAULT_PUBLIC_ORIGIN = "https://mycost.apps-6a2.workers.dev";

const ALLOWED_IMAGE_PROXY_HOST_PATTERNS: RegExp[] = [
  /(^|\.)mlstatic\.com$/i,
  /^img\.olx\.com\.br$/i,
  /(^|\.)media-amazon\.com$/i,
  /(^|\.)ssl-images-amazon\.com$/i,
  /^a-static\.mlcdn\.com\.br$/i,
  /^images\.kabum\.com\.br$/i,
  /^media\.pichau\.com\.br$/i,
  /^img\.terabyteshop\.com\.br$/i,
  /(^|\.)susercontent\.com$/i,
  /^cf\.shopee\.com\.br$/i,
  /^photos\.enjoei\.com\.br$/i,
];

export function parseAllowedImageProxyUrl(raw: string | null | undefined): URL | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.replace(/^http:\/\//i, "https://"));
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!ALLOWED_IMAGE_PROXY_HOST_PATTERNS.some((re) => re.test(parsed.hostname))) {
    return null;
  }
  return parsed;
}

async function handleImageProxy(
  request: Request,
  rawUrl: string | null,
  ctx: WorkerExecutionContext,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const targetUrl = parseAllowedImageProxyUrl(rawUrl);
  if (!targetUrl) {
    return errorResponse("URL de imagem inválida ou host não autorizado no proxy.", 403, corsHeaders);
  }

  const edgeCache = caches.default;
  const cacheReq = new Request(
    new URL(`/__cache/img-v1?u=${encodeURIComponent(targetUrl.toString())}`, request.url).toString(),
    { method: "GET" }
  );

  if (edgeCache) {
    const cached = await edgeCache.match(cacheReq);
    if (cached) {
      const headers = new Headers(cached.headers);
      for (const [k, v] of Object.entries(corsHeaders)) headers.set(k, v);
      headers.set("X-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);
  try {
    const upstream = await fetch(targetUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
    });

    if (!upstream.ok || !upstream.body) {
      return errorResponse(`Imagem upstream retornou HTTP ${upstream.status}.`, 502, corsHeaders);
    }

    const contentType = (upstream.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/") || contentType === "image/svg+xml") {
      try {
        await upstream.body.cancel();
      } catch {
        // Ignore stream cancellation error
      }
      return errorResponse("Recurso upstream não é uma imagem raster permitida.", 415, corsHeaders);
    }

    const headers = new Headers({
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${IMAGE_PROXY_CACHE_TTL_SECS}, s-maxage=${IMAGE_PROXY_CACHE_TTL_SECS}, stale-while-revalidate=604800`,
      "Content-Security-Policy": "default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Cache": "MISS",
      ...corsHeaders,
    });
    const contentLength = upstream.headers.get("Content-Length");
    if (contentLength) headers.set("Content-Length", contentLength);

    const response = new Response(upstream.body, { status: 200, headers });
    if (edgeCache) {
      ctx.waitUntil(edgeCache.put(cacheReq, response.clone()));
    }
    return response;
  } catch (err) {
    logError("image_proxy_fetch_failed", err, { host: targetUrl.hostname });
    return errorResponse("Falha ao buscar miniatura upstream.", 502, corsHeaders);
  } finally {
    clearTimeout(timeoutId);
  }
}

function maybeStripBodyForHead(response: Response, method: string): Response {
  if (method !== "HEAD") return response;
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

interface ProductApifyRefreshSummary {
  product_id: string;
  product_name: string;
  checked_offers: number;
  updated_offers: number;
  image_backfilled: boolean;
  alerts_triggered: number;
  alerts_delivered: number;
  alert_reasons: Array<{ platform: string; reason: string; previous_price: number; new_price: number }>;
  errors: Array<{ offer_id: string; platform: string; reason: string }>;
}

async function refreshProductOffersViaApify(
  target: CuratedDealDTO,
  env: Env,
  sourceLabel: "Apify" | "Cron Apify" = "Apify"
): Promise<ProductApifyRefreshSummary> {
  let updatedOffers = 0;
  let backfilledImageUrl: string | null = target.image_url;
  let alertsTriggered = 0;
  let alertsDelivered = 0;
  const alertReasons: ProductApifyRefreshSummary["alert_reasons"] = [];
  const errors: Array<{ offer_id: string; platform: string; reason: string }> = [];

  const cooldownHours = Math.max(1, Number(env.ALERT_COOLDOWN_HOURS || "24"));
  let currentStatus = target.status;

  for (const offer of target.offers) {
    try {
      const useApify = isApifySupportedPlatform(offer.platform) && Boolean(env.APIFY_API_TOKEN?.trim());
      const meta = useApify
        ? await extractSingleUrlViaApify(offer.url, env)
        : await parsePublicLinkMetadata(offer.url);

      if (meta && !backfilledImageUrl && meta.image_url) {
        backfilledImageUrl = meta.image_url;
        await updateCuratedProduct(target.id, { image_url: backfilledImageUrl }, env);
      }
      if (meta && meta.price !== null && meta.price > 0) {
        const previousPrice = offer.current_price;
        const providerNote = useApify ? sourceLabel : "Parser OG/JSON-LD";
        const updatedOffer = await updateOffer(
          offer.id,
          {
            current_price: meta.price,
            ...(meta.original_price !== undefined ? { original_price: meta.original_price } : {}),
            ...(meta.shipping_info ? { shipping_info: meta.shipping_info } : {}),
            ...(meta.payment_info ? { payment_info: meta.payment_info } : {}),
            ...(meta.pix_price !== undefined && meta.pix_price !== null ? { pix_price: meta.pix_price } : {}),
            ...(meta.installment_price !== undefined && meta.installment_price !== null ? { installment_price: meta.installment_price } : {}),
            ...(meta.installment_count !== undefined && meta.installment_count !== null ? { installment_count: meta.installment_count } : {}),
            ...(meta.installment_interest_free !== undefined && meta.installment_interest_free !== null ? { installment_interest_free: meta.installment_interest_free } : {}),
            ...(meta.shipping_type ? { shipping_type: meta.shipping_type } : {}),
            ...(meta.shipping_cost !== undefined && meta.shipping_cost !== null ? { shipping_cost: meta.shipping_cost } : {}),
            ...(meta.pickup_available ? { pickup_available: true } : {}),
            snapshot_note: `Atualizado via ${providerNote} (${offer.platform})`,
          },
          env
        );
        updatedOffers++;

        const evaluation = evaluatePriceAlertCandidate(
          {
            target_price: target.target_price,
            last_alerted_at: target.last_alerted_at,
            last_alerted_price: target.last_alerted_price,
            stats: target.stats,
          },
          meta.price,
          previousPrice,
          {
            cooldownHours,
            originalPrice: meta.original_price ?? offer.original_price,
            offerLastAlertedAt: offer.last_alerted_at ?? null,
            offerLastAlertedPrice: offer.last_alerted_price ?? null,
          }
        );

        alertReasons.push({
          platform: offer.platform,
          reason: evaluation.reason,
          previous_price: previousPrice,
          new_price: meta.price,
        });

        if (evaluation.shouldAlert && updatedOffer) {
          const { dispatch } = await recordAndDispatchAlert(
            target,
            updatedOffer,
            evaluation,
            env
          );
          alertsTriggered++;
          if (dispatch.delivered) alertsDelivered++;

          if (evaluation.alertType === "target_reached" && currentStatus === "pesquisando") {
            currentStatus = "promocao";
            await updateCuratedProduct(target.id, { status: "promocao" }, env);
          }
        }
      }
    } catch (err) {
      errors.push({
        offer_id: offer.id,
        platform: offer.platform,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    product_id: target.id,
    product_name: target.name,
    checked_offers: target.offers.length,
    updated_offers: updatedOffers,
    image_backfilled: Boolean(!target.image_url && backfilledImageUrl),
    alerts_triggered: alertsTriggered,
    alerts_delivered: alertsDelivered,
    alert_reasons: alertReasons,
    errors,
  };
}

async function runScheduledAutoTrack(
  env: Env,
  cacheOrigin: string = DEFAULT_PUBLIC_ORIGIN
): Promise<{
  ran: boolean;
  skipped_reason?: string;
  tracked_products: number;
  updated_offers: number;
  alerts_triggered: number;
  alerts_delivered: number;
  results: ProductApifyRefreshSummary[];
}> {
  if (!env.APIFY_API_TOKEN?.trim()) {
    logInfo("cron_auto_track_skipped", { reason: "missing_apify_token" });
    return {
      ran: false,
      skipped_reason: "APIFY_API_TOKEN não configurado no Worker.",
      tracked_products: 0,
      updated_offers: 0,
      alerts_triggered: 0,
      alerts_delivered: 0,
      results: [],
    };
  }

  const tracked = await listAutoTrackedDeals(env, 10);
  if (tracked.length === 0) {
    logInfo("cron_auto_track_empty", { tracked_products: 0 });
    return {
      ran: true,
      tracked_products: 0,
      updated_offers: 0,
      alerts_triggered: 0,
      alerts_delivered: 0,
      results: [],
    };
  }

  const results: ProductApifyRefreshSummary[] = [];
  let updatedOffers = 0;
  let alertsTriggered = 0;
  let alertsDelivered = 0;

  for (const deal of tracked) {
    const summary = await refreshProductOffersViaApify(deal, env, "Cron Apify");
    results.push(summary);
    updatedOffers += summary.updated_offers;
    alertsTriggered += summary.alerts_triggered;
    alertsDelivered += summary.alerts_delivered;
  }

  if (updatedOffers > 0 || alertsTriggered > 0) {
    await invalidatePublicDealsCache(cacheOrigin);
  }

  logInfo("cron_auto_track_completed", {
    tracked_products: tracked.length,
    updated_offers: updatedOffers,
    alerts_triggered: alertsTriggered,
    alerts_delivered: alertsDelivered,
  });

  return {
    ran: true,
    tracked_products: tracked.length,
    updated_offers: updatedOffers,
    alerts_triggered: alertsTriggered,
    alerts_delivered: alertsDelivered,
    results,
  };
}

async function handleCachedGitHubProfile(
  request: Request,
  handle: string,
  ctx: WorkerExecutionContext,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const safeHandle = handle.trim().replace(/^@/, "");
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(safeHandle)) {
    return errorResponse("Handle do GitHub inválido.", 400, corsHeaders);
  }

  const edgeCache = caches.default;
  const cacheReq = new Request(
    new URL(`/__cache/github-v1/${encodeURIComponent(safeHandle.toLowerCase())}`, request.url).toString(),
    { method: "GET" }
  );

  if (edgeCache) {
    const cached = await edgeCache.match(cacheReq);
    if (cached) {
      const headers = new Headers(cached.headers);
      for (const [k, v] of Object.entries(corsHeaders)) headers.set(k, v);
      headers.set("X-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  const ghHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "mycost-cloudflare-worker/1.0",
  };

  const [uRes, rRes] = await Promise.all([
    fetch(`https://api.github.com/users/${encodeURIComponent(safeHandle)}`, { headers: ghHeaders }),
    fetch(
      `https://api.github.com/users/${encodeURIComponent(safeHandle)}/repos?sort=updated&per_page=12`,
      { headers: ghHeaders }
    ),
  ]);

  if (!uRes.ok) {
    return errorResponse(`GitHub API retornou HTTP ${uRes.status}.`, 502, corsHeaders);
  }

  const uData = (await uRes.json()) as { public_repos?: number; followers?: number; login?: string };
  const rData = rRes.ok
    ? ((await rRes.json()) as Array<{
        full_name?: string;
        language?: string | null;
        description?: string | null;
        html_url?: string;
      }>)
    : [];

  const payload = {
    profile: {
      login: uData.login || safeHandle,
      public_repos: Number(uData.public_repos ?? 0),
      followers: Number(uData.followers ?? 0),
    },
    repos: Array.isArray(rData)
      ? rData.map((r) => ({
          full_name: r.full_name || "",
          language: r.language || null,
          description: r.description || null,
          html_url: r.html_url || "",
        }))
      : [],
    cached_at: new Date().toISOString(),
  };

  const response = jsonResponse(
    payload,
    {
      status: 200,
      headers: {
        "Cache-Control": `public, max-age=${GITHUB_CACHE_TTL_SECS}, s-maxage=${GITHUB_CACHE_TTL_SECS}, stale-while-revalidate=7200`,
        "X-Cache": "MISS",
      },
    },
    corsHeaders
  );

  if (edgeCache) {
    ctx.waitUntil(edgeCache.put(cacheReq, response.clone()));
  }
  return response;
}

async function invalidatePublicDealsCache(requestUrl: string): Promise<void> {
  const edgeCache = caches.default;
  if (!edgeCache) return;
  const cacheUrl = new URL(DEALS_CACHE_KEY_PATH, requestUrl).toString();
  await edgeCache.delete(new Request(cacheUrl, { method: "GET" }));
}

async function handlePublicDeals(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const ttl = Math.max(30, Number(env.PUBLIC_DEALS_CACHE_TTL || "300"));
  const edgeCache = caches.default;
  const cacheReq = new Request(new URL(DEALS_CACHE_KEY_PATH, request.url).toString(), {
    method: "GET",
  });

  if (edgeCache) {
    const cached = await edgeCache.match(cacheReq);
    if (cached) {
      const headers = new Headers(cached.headers);
      for (const [k, v] of Object.entries(corsHeaders)) {
        headers.set(k, v);
      }
      headers.set("X-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  const deals = await listCuratedDeals(env, { includeUnfeatured: false });
  const response = jsonResponse(
    {
      deals,
      count: deals.length,
      generated_at: new Date().toISOString(),
    },
    {
      status: 200,
      headers: {
        "Cache-Control": `public, max-age=${ttl}, s-maxage=${ttl * 2}, stale-while-revalidate=${ttl * 6}`,
        "X-Cache": "MISS",
      },
    },
    corsHeaders
  );

  if (edgeCache) {
    ctx.waitUntil(edgeCache.put(cacheReq, response.clone()));
  }

  return response;
}

async function readJsonBody<T>(request: Request): Promise<T> {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.includes("application/json")) {
    throw new Error("Header Content-Type deve ser application/json.");
  }
  return (await request.json()) as T;
}

const workerHandler: WorkerExportedHandler<Env> = {
  async fetch(
    request: Request,
    env: Env,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();
    const corsHeaders = buildCorsHeaders(request, env);

    if (method === "OPTIONS" && pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      // ======================================================================
      // Health Check
      // ======================================================================
      if (pathname === "/api/health" && (method === "GET" || method === "HEAD")) {
        return maybeStripBodyForHead(
          jsonResponse(
            { ok: true, service: "mycost-curated-deals", timestamp: new Date().toISOString() },
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          ),
          method
        );
      }

      // ======================================================================
      // Public Curated Deals Showcase & Edge-Cached GitHub Profile
      // ======================================================================
      if (pathname === "/api/deals" && (method === "GET" || method === "HEAD")) {
        return maybeStripBodyForHead(await handlePublicDeals(request, env, ctx, corsHeaders), method);
      }

      if (pathname === "/api/github" && (method === "GET" || method === "HEAD")) {
        const handle = url.searchParams.get("handle") || "cost-12";
        return maybeStripBodyForHead(
          await handleCachedGitHubProfile(request, handle, ctx, corsHeaders),
          method
        );
      }

      if (pathname === "/api/image-proxy" && (method === "GET" || method === "HEAD")) {
        const target = url.searchParams.get("url");
        return maybeStripBodyForHead(
          await handleImageProxy(request, target, ctx, corsHeaders),
          method
        );
      }

      // ======================================================================
      // Admin Curation API (Protected by ADMIN_SECRET)
      // ======================================================================
      if (pathname.startsWith("/api/admin/")) {
        if (!(await verifyAdminRequest(request, env))) {
          return errorResponse("Token administrativo inválido ou ausente.", 401, corsHeaders);
        }

        // GET /api/admin/capabilities — checks Apify, Webhook & Cron auto-track status
        if (pathname === "/api/admin/capabilities" && method === "GET") {
          const autoTrackCount = await countAutoTrackedDeals(env);
          return jsonResponse(
            {
              apify_enabled: Boolean(env.APIFY_API_TOKEN?.trim()),
              apify_platforms: Object.keys(APIFY_ACTORS),
              actors: APIFY_ACTORS,
              webhook_enabled: Boolean(env.ALERT_WEBHOOK_URL?.trim()),
              cooldown_hours: Math.max(1, Number(env.ALERT_COOLDOWN_HOURS || "24")),
              cron_schedule: CRON_SCHEDULE,
              auto_track_count: autoTrackCount,
            },
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // GET /api/admin/alerts — lists recent price alerts from D1
        if (pathname === "/api/admin/alerts" && method === "GET") {
          const limit = Number(url.searchParams.get("limit") || "30");
          const alerts = await listRecentPriceAlerts(env, Number.isFinite(limit) ? limit : 30);
          return jsonResponse(
            {
              alerts,
              count: alerts.length,
              webhook_enabled: Boolean(env.ALERT_WEBHOOK_URL?.trim()),
              cooldown_hours: Math.max(1, Number(env.ALERT_COOLDOWN_HOURS || "24")),
            },
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // POST /api/admin/alerts/test — sends a test notification to ALERT_WEBHOOK_URL
        if (pathname === "/api/admin/alerts/test" && method === "POST") {
          const dispatch = await sendWebhookNotification(env.ALERT_WEBHOOK_URL, {
            alertType: "test",
            productName: "Integração verificada com sucesso",
            platform: "Cloudflare Worker",
            newPrice: 999.9,
            previousPrice: 1199.9,
            targetPrice: 1000,
            dropPct: 17,
            url: `${DEFAULT_PUBLIC_ORIGIN}/#achados`,
          });
          return jsonResponse(
            dispatch,
            { status: dispatch.delivered ? 200 : 400, headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // POST /api/admin/cron/run — manually triggers the scheduled auto_track Apify check
        if (pathname === "/api/admin/cron/run" && method === "POST") {
          const summary = await runScheduledAutoTrack(env, request.url);
          return jsonResponse(
            summary,
            { status: summary.ran ? 200 : 503, headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // POST /api/admin/parse-link — detects platform, tries OG/JSON-LD, falls back to Apify Actor
        if (pathname === "/api/admin/parse-link" && method === "POST") {
          const body = await readJsonBody<{ url?: string; use_apify?: boolean }>(request);
          if (!body.url || !body.url.trim()) {
            return errorResponse("Campo 'url' é obrigatório.", 400, corsHeaders);
          }

          let metadata = await parsePublicLinkMetadata(body.url);
          const shouldTryApify =
            Boolean(env.APIFY_API_TOKEN?.trim()) &&
            (body.use_apify === true || metadata.price === null || metadata.image_url === null);

          if (shouldTryApify) {
            try {
              const apifyMeta = await extractSingleUrlViaApify(body.url, env);
              if (apifyMeta) {
                metadata = {
                  ...metadata,
                  ...apifyMeta,
                  title: apifyMeta.title || metadata.title,
                  image_url: apifyMeta.image_url || metadata.image_url,
                  price: apifyMeta.price ?? metadata.price,
                };
              }
            } catch (apifyErr) {
              logError("apify_parse_fallback_failed", apifyErr, { platform: metadata.platform });
            }
          }

          logInfo("admin_link_parsed", {
            platform: metadata.platform,
            fetched: metadata.fetched_metadata,
            hasPrice: metadata.price !== null,
          });
          return jsonResponse(metadata, { headers: { "Cache-Control": "no-store" } }, corsHeaders);
        }

        // POST /api/admin/apify/search — searches OLX, Mercado Livre, Amazon BR, Shopee BR via Apify Actors
        if (pathname === "/api/admin/apify/search" && method === "POST") {
          if (!env.APIFY_API_TOKEN?.trim()) {
            return errorResponse(
              "APIFY_API_TOKEN não configurado no Worker. Cadastre via `npx wrangler secret put APIFY_API_TOKEN`.",
              503,
              corsHeaders
            );
          }

          const body = await readJsonBody<{
            query?: string;
            platforms?: string[];
            condition?: string;
            state?: string;
            max_per_platform?: number;
            sort_by?: string;
          }>(request);

          const query = (body.query || "").trim();
          if (!query) {
            return errorResponse("Informe 'query' para buscar ofertas via Apify.", 400, corsHeaders);
          }

          const requestedPlatforms = Array.isArray(body.platforms)
            ? body.platforms.filter(isApifySupportedPlatform)
            : (["OLX", "Mercado Livre"] as ApifySupportedPlatform[]);

          if (requestedPlatforms.length === 0) {
            return errorResponse(
              `Informe ao menos uma plataforma suportada: ${Object.keys(APIFY_ACTORS).join(", ")}.`,
              400,
              corsHeaders
            );
          }

          const condition =
            body.condition === "new" || body.condition === "used" ? body.condition : "any";
          const sortBy = body.sort_by === "relevance" ? "relevance" : "price_asc";

          const result = await searchMarketplacesViaApify(
            {
              query,
              platforms: requestedPlatforms,
              condition,
              state: body.state,
              maxPerPlatform: body.max_per_platform,
              sortBy,
            },
            env
          );

          return jsonResponse(
            {
              query,
              platforms: requestedPlatforms,
              count: result.results.length,
              results: result.results,
              errors: result.errors,
            },
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // POST /api/admin/maintenance/canonicalize — cleans legacy tracking URLs, slug titles & filler verdicts in D1
        if (pathname === "/api/admin/maintenance/canonicalize" && method === "POST") {
          const summary = await canonicalizeExistingDatabaseRecords(env);
          ctx.waitUntil(invalidatePublicDealsCache(request.url));
          logInfo("admin_d1_canonicalize_completed", { ...summary });
          return jsonResponse(summary, { headers: { "Cache-Control": "no-store" } }, corsHeaders);
        }

        // POST /api/admin/products/:id/refresh-apify — updates prices, backfills image_url & evaluates alerts
        const refreshMatch = pathname.match(/^\/api\/admin\/products\/([a-zA-Z0-9-]+)\/refresh-apify$/);
        if (refreshMatch && method === "POST") {
          if (!env.APIFY_API_TOKEN?.trim()) {
            return errorResponse("APIFY_API_TOKEN não configurado no Worker.", 503, corsHeaders);
          }

          const productId = refreshMatch[1];
          const target = await getCuratedDealById(productId, env);
          if (!target) {
            return errorResponse("Produto não encontrado.", 404, corsHeaders);
          }

          const summary = await refreshProductOffersViaApify(target, env, "Apify");
          ctx.waitUntil(invalidatePublicDealsCache(request.url));
          return jsonResponse(
            summary,
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // GET /api/admin/deals — lists all curated products including hidden/archived
        if (pathname === "/api/admin/deals" && method === "GET") {
          const deals = await listCuratedDeals(env, { includeUnfeatured: true });
          return jsonResponse(
            { deals, count: deals.length },
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // POST /api/admin/products — creates a canonical product with optional offers & history
        if (pathname === "/api/admin/products" && method === "POST") {
          const body = await readJsonBody<Partial<CreateProductInput>>(request);
          if (!body.name || !body.name.trim()) {
            return errorResponse("Nome do produto é obrigatório.", 400, corsHeaders);
          }
          if (!isValidCategory(body.category)) {
            return errorResponse("Categoria inválida.", 400, corsHeaders);
          }
          if (body.condition_scope !== undefined && !isValidConditionScope(body.condition_scope)) {
            return errorResponse("condition_scope inválido (use new, used ou both).", 400, corsHeaders);
          }
          if (body.status !== undefined && !isValidStatus(body.status)) {
            return errorResponse("Status inválido.", 400, corsHeaders);
          }

          let resolvedImageUrl = body.image_url?.trim() || undefined;
          const firstOfferUrl = body.offers?.[0]?.url?.trim();
          if (!resolvedImageUrl && firstOfferUrl) {
            try {
              const quickMeta = await parsePublicLinkMetadata(firstOfferUrl);
              if (quickMeta.image_url) {
                resolvedImageUrl = quickMeta.image_url;
              } else if (
                env.APIFY_API_TOKEN?.trim() &&
                isApifySupportedPlatform(quickMeta.platform)
              ) {
                const apifyMeta = await extractSingleUrlViaApify(firstOfferUrl, env, { timeoutSecs: 18 });
                if (apifyMeta?.image_url) {
                  resolvedImageUrl = apifyMeta.image_url;
                }
              }
            } catch (imgErr) {
              logError("product_create_image_backfill_failed", imgErr, { url: firstOfferUrl });
            }
          }

          const created = await createCuratedProduct(
            {
              name: body.name,
              category: body.category,
              condition_scope: body.condition_scope,
              status: body.status,
              target_price: body.target_price ? Number(body.target_price) : null,
              specs: body.specs,
              pros: body.pros,
              cons: body.cons,
              verdict: body.verdict,
              image_url: resolvedImageUrl,
              is_featured: body.is_featured,
              auto_track: body.auto_track === true,
              offers: body.offers,
              history: body.history,
            },
            env
          );

          ctx.waitUntil(invalidatePublicDealsCache(request.url));
          return jsonResponse(
            { deal: created },
            { status: 201, headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // PATCH / DELETE /api/admin/products/:id
        const productMatch = pathname.match(/^\/api\/admin\/products\/([a-zA-Z0-9-]+)$/);
        if (productMatch) {
          const productId = productMatch[1];

          if (method === "PATCH") {
            const body = await readJsonBody<Partial<UpdateProductInput>>(request);
            if (body.category !== undefined && !isValidCategory(body.category)) {
              return errorResponse("Categoria inválida.", 400, corsHeaders);
            }
            if (body.condition_scope !== undefined && !isValidConditionScope(body.condition_scope)) {
              return errorResponse("condition_scope inválido.", 400, corsHeaders);
            }
            if (body.status !== undefined && !isValidStatus(body.status)) {
              return errorResponse("Status inválido.", 400, corsHeaders);
            }

            const updated = await updateCuratedProduct(productId, body, env);
            if (!updated) return errorResponse("Produto não encontrado.", 404, corsHeaders);
            ctx.waitUntil(invalidatePublicDealsCache(request.url));
            return jsonResponse(
              { product: updated },
              { headers: { "Cache-Control": "no-store" } },
              corsHeaders
            );
          }

          if (method === "DELETE") {
            const ok = await deleteCuratedProduct(productId, env);
            if (!ok) return errorResponse("Produto não encontrado.", 404, corsHeaders);
            ctx.waitUntil(invalidatePublicDealsCache(request.url));
            return jsonResponse(
              { deleted: true, id: productId },
              { headers: { "Cache-Control": "no-store" } },
              corsHeaders
            );
          }
        }

        // POST /api/admin/products/:id/offers — attach a new platform link to compare
        const productOffersMatch = pathname.match(/^\/api\/admin\/products\/([a-zA-Z0-9-]+)\/offers$/);
        if (productOffersMatch && method === "POST") {
          const productId = productOffersMatch[1];
          const body = await readJsonBody<Partial<CreateOfferInput>>(request);
          if (!body.url || !body.url.trim()) {
            return errorResponse("URL da oferta é obrigatória.", 400, corsHeaders);
          }
          const price = Number(body.current_price);
          if (!Number.isFinite(price) || price < 0) {
            return errorResponse("current_price inválido.", 400, corsHeaders);
          }
          if (body.condition !== undefined && !isValidOfferCondition(body.condition)) {
            return errorResponse("Condição inválida (new, used, refurbished).", 400, corsHeaders);
          }
          if (body.recorded_at !== undefined && !isIsoDate(body.recorded_at)) {
            return errorResponse("recorded_at deve seguir YYYY-MM-DD.", 400, corsHeaders);
          }
          if (body.shipping_type !== undefined && body.shipping_type !== null && !isValidShippingType(body.shipping_type)) {
            return errorResponse("shipping_type inválido (use free, full_prime, paid, pickup ou varies).", 400, corsHeaders);
          }

          const parentBefore = await getCuratedDealById(productId, env);
          if (!parentBefore) {
            return errorResponse("Produto não encontrado.", 404, corsHeaders);
          }

          const offer = await addOfferToProduct(
            productId,
            {
              platform: body.platform,
              url: body.url,
              label: body.label,
              condition: body.condition,
              current_price: price,
              original_price: body.original_price ? Number(body.original_price) : null,
              shipping_info: body.shipping_info,
              location: body.location,
              coupon_code: body.coupon_code,
              payment_info: body.payment_info,
              pix_price: body.pix_price ? Number(body.pix_price) : null,
              installment_price: body.installment_price ? Number(body.installment_price) : null,
              installment_count: body.installment_count ? Math.round(Number(body.installment_count)) : null,
              installment_interest_free:
                typeof body.installment_interest_free === "boolean"
                  ? body.installment_interest_free
                  : null,
              shipping_type: body.shipping_type ?? null,
              shipping_cost:
                body.shipping_cost !== undefined && body.shipping_cost !== null
                  ? Number(body.shipping_cost)
                  : null,
              pickup_available: body.pickup_available === true,
              recorded_at: body.recorded_at,
            },
            env,
            { skipProductCheck: true }
          );

          let alertDispatched: { triggered: boolean; delivered: boolean; type?: string } = {
            triggered: false,
            delivered: false,
          };
          if (parentBefore?.auto_track) {
            const cooldownHours = Math.max(1, Number(env.ALERT_COOLDOWN_HOURS || "24"));
            const evalRes = evaluatePriceAlertCandidate(
              parentBefore,
              offer.current_price,
              parentBefore.stats.best_price,
              {
                cooldownHours,
                originalPrice: offer.original_price,
                offerLastAlertedAt: null,
                offerLastAlertedPrice: null,
              }
            );
            if (evalRes.shouldAlert) {
              const { dispatch } = await recordAndDispatchAlert(parentBefore, offer, evalRes, env);
              alertDispatched = {
                triggered: true,
                delivered: dispatch.delivered,
                type: evalRes.alertType,
              };
            }
          }

          ctx.waitUntil(invalidatePublicDealsCache(request.url));
          return jsonResponse(
            { offer, alert: alertDispatched },
            { status: 201, headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // PATCH / DELETE /api/admin/offers/:id
        const offerMatch = pathname.match(/^\/api\/admin\/offers\/([a-zA-Z0-9-]+)$/);
        if (offerMatch) {
          const offerId = offerMatch[1];

          if (method === "PATCH") {
            const body = await readJsonBody<Partial<UpdateOfferInput>>(request);
            if (body.condition !== undefined && !isValidOfferCondition(body.condition)) {
              return errorResponse("Condição inválida.", 400, corsHeaders);
            }
            if (body.recorded_at !== undefined && !isIsoDate(body.recorded_at)) {
              return errorResponse("recorded_at deve seguir YYYY-MM-DD.", 400, corsHeaders);
            }
            if (
              body.shipping_type !== undefined &&
              body.shipping_type !== null &&
              !isValidShippingType(body.shipping_type)
            ) {
              return errorResponse(
                "shipping_type inválido (use free, full_prime, paid, pickup ou varies).",
                400,
                corsHeaders
              );
            }

            const existingOffer = await env.DB.prepare(
              "SELECT * FROM product_offers WHERE id = ?"
            )
              .bind(offerId)
              .first<{ product_id: string; current_price: number; original_price: number | null; last_alerted_at?: string | null; last_alerted_price?: number | null }>();

            const updated = await updateOffer(offerId, body, env);
            if (!updated) return errorResponse("Oferta não encontrada.", 404, corsHeaders);

            let alertDispatched: { triggered: boolean; delivered: boolean; type?: string; reason?: string } = {
              triggered: false,
              delivered: false,
            };
            if (existingOffer && body.current_price !== undefined) {
              const parentDeal = await getCuratedDealById(existingOffer.product_id, env);
              if (parentDeal?.auto_track) {
                const cooldownHours = Math.max(1, Number(env.ALERT_COOLDOWN_HOURS || "24"));
                const evalRes = evaluatePriceAlertCandidate(
                  parentDeal,
                  updated.current_price,
                  existingOffer.current_price,
                  {
                    cooldownHours,
                    originalPrice: updated.original_price,
                    offerLastAlertedAt: existingOffer.last_alerted_at ?? null,
                    offerLastAlertedPrice: existingOffer.last_alerted_price ?? null,
                  }
                );
                alertDispatched.reason = evalRes.reason;
                if (evalRes.shouldAlert) {
                  const { dispatch } = await recordAndDispatchAlert(parentDeal, updated, evalRes, env);
                  alertDispatched = {
                    triggered: true,
                    delivered: dispatch.delivered,
                    type: evalRes.alertType,
                    reason: evalRes.reason,
                  };
                  if (evalRes.alertType === "target_reached" && parentDeal.status === "pesquisando") {
                    await updateCuratedProduct(parentDeal.id, { status: "promocao" }, env);
                  }
                }
              }
            }

            ctx.waitUntil(invalidatePublicDealsCache(request.url));
            return jsonResponse(
              { offer: updated, alert: alertDispatched },
              { headers: { "Cache-Control": "no-store" } },
              corsHeaders
            );
          }

          if (method === "DELETE") {
            const ok = await deleteOffer(offerId, env);
            if (!ok) return errorResponse("Oferta não encontrada.", 404, corsHeaders);
            ctx.waitUntil(invalidatePublicDealsCache(request.url));
            return jsonResponse(
              { deleted: true, id: offerId },
              { headers: { "Cache-Control": "no-store" } },
              corsHeaders
            );
          }
        }

        // POST /api/admin/products/:id/snapshots — record historical price for any period
        const productSnapMatch = pathname.match(/^\/api\/admin\/products\/([a-zA-Z0-9-]+)\/snapshots$/);
        if (productSnapMatch && method === "POST") {
          const productId = productSnapMatch[1];
          const body = await readJsonBody<Partial<CreateSnapshotInput>>(request);
          const price = Number(body.price);
          if (!body.platform || !body.platform.trim()) {
            return errorResponse("Plataforma é obrigatória no registro histórico.", 400, corsHeaders);
          }
          if (!Number.isFinite(price) || price < 0) {
            return errorResponse("Preço inválido.", 400, corsHeaders);
          }
          if (!isIsoDate(body.recorded_at)) {
            return errorResponse("Data/período (recorded_at) deve estar no formato YYYY-MM-DD.", 400, corsHeaders);
          }
          if (body.condition !== undefined && !isValidOfferCondition(body.condition)) {
            return errorResponse("Condição inválida.", 400, corsHeaders);
          }

          const snapshot = await addPriceSnapshot(
            productId,
            {
              offer_id: body.offer_id ?? null,
              platform: body.platform,
              condition: body.condition,
              price,
              recorded_at: body.recorded_at,
              note: body.note,
            },
            env
          );

          ctx.waitUntil(invalidatePublicDealsCache(request.url));
          return jsonResponse(
            { snapshot },
            { status: 201, headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        // DELETE /api/admin/snapshots/:id
        const snapMatch = pathname.match(/^\/api\/admin\/snapshots\/([a-zA-Z0-9-]+)$/);
        if (snapMatch && method === "DELETE") {
          const ok = await deletePriceSnapshot(snapMatch[1], env);
          if (!ok) return errorResponse("Registro histórico não encontrado.", 404, corsHeaders);
          ctx.waitUntil(invalidatePublicDealsCache(request.url));
          return jsonResponse(
            { deleted: true, id: snapMatch[1] },
            { headers: { "Cache-Control": "no-store" } },
            corsHeaders
          );
        }

        return errorResponse("Rota administrativa não encontrada.", 404, corsHeaders);
      }

      if (pathname.startsWith("/api/")) {
        return errorResponse("Endpoint não encontrado.", 404, corsHeaders);
      }

      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        return applySecurityHeaders(assetRes);
      }

      return errorResponse("Recurso não encontrado.", 404, corsHeaders);
    } catch (error) {
      logError("worker_unhandled_error", error, { pathname, method });
      const message = error instanceof Error ? error.message : "Erro interno no servidor.";
      const status =
        message.includes("não encontrado") ||
        message.includes("obrigatóri") ||
        message.includes("inválido") ||
        message.includes("permitid")
          ? 400
          : 500;
      if (status >= 500) {
        Sentry.captureException(error, {
          tags: { pathname, method },
        });
      }
      return errorResponse(message, status, corsHeaders);
    }
  },

  async scheduled(
    controller: WorkerScheduledController,
    env: Env,
    _ctx: WorkerExecutionContext
  ): Promise<void> {
    logInfo("worker_cron_triggered", {
      cron: controller.cron,
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
    });
    try {
      await runScheduledAutoTrack(env, DEFAULT_PUBLIC_ORIGIN);
    } catch (err) {
      logError("worker_cron_failed", err, { cron: controller.cron });
      Sentry.captureException(err, { tags: { cron: controller.cron } });
      throw err;
    }
  },
};

export default Sentry.withSentry(
  (env: Env) => {
    const dsn = (env.SENTRY_DSN || "").trim();
    if (!dsn) return undefined;
    const environment = (
      env.SENTRY_ENVIRONMENT || (env.CF_VERSION_METADATA?.id ? "production" : "development")
    ).trim();
    const release = (env.SENTRY_RELEASE || env.CF_VERSION_METADATA?.id || "").trim();
    const frontendDsn = (env.SENTRY_FRONTEND_DSN || "").trim();
    return {
      dsn,
      environment,
      ...(release ? { release } : {}),
      tracesSampleRate: resolveSentryTracesSampleRate(env.SENTRY_TRACES_SAMPLE_RATE, environment),
      beforeSendSpan: (span) => {
        if (typeof span.name === "string") {
          span.name = redactSensitiveUrl(span.name);
        }
        if (span.attributes && typeof span.attributes === "object") {
          for (const [k, v] of Object.entries(span.attributes)) {
            if (typeof v === "string") {
              span.attributes[k] = redactSensitiveUrl(v);
            }
          }
        }
        return span;
      },
      beforeBreadcrumb: (breadcrumb) => {
        if (typeof breadcrumb.message === "string") {
          breadcrumb.message = redactSensitiveUrl(breadcrumb.message);
        }
        if (breadcrumb.data && typeof breadcrumb.data === "object") {
          for (const [k, v] of Object.entries(breadcrumb.data)) {
            if (typeof v === "string") {
              breadcrumb.data[k] = redactSensitiveUrl(v);
            }
          }
        }
        return breadcrumb;
      },
      integrations: [
        Sentry.cronTriggersIntegration({
          monitorSlug: (cron) => CRON_MONITOR_SLUGS[cron],
        }),
        Sentry.serveTunnelIntegration({
          path: "/api/sentry-tunnel",
          ...(frontendDsn ? { allowedDsns: [frontendDsn] } : {}),
        }),
      ],
    };
  },
  workerHandler as unknown as Parameters<typeof Sentry.withSentry<Env>>[1]
);
