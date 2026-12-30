import type { Env } from "./env.d.ts";
import { logError, logInfo } from "./security.ts";
import type { CuratedDealDTO, PriceAlertRow, PriceAlertType, ProductOfferRow } from "./types.ts";

export interface AlertEvaluation {
  shouldAlert: boolean;
  reason: "target_reached" | "price_drop" | "official_promo" | "no_trigger" | "cooldown_active";
  alertType?: Exclude<PriceAlertType, "test">;
  previousPrice: number | null;
  newPrice: number;
  targetPrice: number | null;
  dropPct: number;
}

export interface WebhookDispatchResult {
  delivered: boolean;
  webhookKind: "discord" | "telegram" | "generic" | "unconfigured";
  error: string | null;
}

function formatBrl(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return `R$ ${val.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function detectWebhookKind(webhookUrl: string): "discord" | "telegram" | "generic" {
  if (/^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(webhookUrl)) {
    return "discord";
  }
  if (/^https:\/\/api\.telegram\.org\/bot[^/]+\/sendMessage/i.test(webhookUrl)) {
    return "telegram";
  }
  return "generic";
}

/**
 * Evaluates whether a refreshed offer price should trigger an alert,
 * enforcing deduplication cooldown unless price drops an extra >= 5% below the last alerted price.
 */
export function evaluatePriceAlertCandidate(
  deal: Pick<CuratedDealDTO, "target_price" | "last_alerted_at" | "last_alerted_price" | "stats">,
  newPrice: number,
  previousPrice: number | null,
  options: {
    now?: Date;
    cooldownHours?: number;
    minDropPct?: number;
    originalPrice?: number | null;
    minOfficialDiscountPct?: number;
  } = {}
): AlertEvaluation {
  const now = options.now ?? new Date();
  const cooldownHours = Math.max(1, options.cooldownHours ?? 24);
  const minDropPct = options.minDropPct ?? 10;
  const minOfficialDiscountPct = options.minOfficialDiscountPct ?? 15;

  if (!Number.isFinite(newPrice) || newPrice <= 0) {
    return {
      shouldAlert: false,
      reason: "no_trigger",
      previousPrice,
      newPrice,
      targetPrice: deal.target_price,
      dropPct: 0,
    };
  }

  const baseline =
    previousPrice !== null && previousPrice > 0
      ? previousPrice
      : deal.stats.avg_history_price !== null && deal.stats.avg_history_price > 0
      ? deal.stats.avg_history_price
      : null;

  const dropPct =
    baseline !== null && baseline > newPrice
      ? Math.round(((baseline - newPrice) / baseline) * 100)
      : 0;

  const origPrice =
    options.originalPrice !== null &&
    options.originalPrice !== undefined &&
    Number.isFinite(options.originalPrice) &&
    options.originalPrice > newPrice
      ? options.originalPrice
      : null;

  const officialDiscountPct =
    origPrice !== null ? Math.round(((origPrice - newPrice) / origPrice) * 100) : 0;

  const targetReached = deal.target_price !== null && newPrice <= deal.target_price;
  const significantDrop = dropPct >= minDropPct;
  const officialPromo = officialDiscountPct >= minOfficialDiscountPct;

  if (!targetReached && !significantDrop && !officialPromo) {
    return {
      shouldAlert: false,
      reason: "no_trigger",
      previousPrice: baseline,
      newPrice,
      targetPrice: deal.target_price,
      dropPct,
    };
  }

  // Deduplication cooldown: avoid repeated notifications within cooldownHours
  // unless price drops at least 5% lower than the last alerted price.
  if (deal.last_alerted_at) {
    const lastMs = Date.parse(deal.last_alerted_at);
    if (Number.isFinite(lastMs)) {
      const elapsedHours = (now.getTime() - lastMs) / 3_600_000;
      const lastPrice = deal.last_alerted_price;
      const deeperDrop =
        lastPrice !== null && Number.isFinite(lastPrice) && lastPrice > 0 && newPrice <= lastPrice * 0.95;

      if (elapsedHours < cooldownHours && !deeperDrop) {
        return {
          shouldAlert: false,
          reason: "cooldown_active",
          previousPrice: baseline,
          newPrice,
          targetPrice: deal.target_price,
          dropPct: Math.max(dropPct, officialDiscountPct),
        };
      }
    }
  }

  const alertType: Exclude<PriceAlertType, "test"> = targetReached
    ? "target_reached"
    : significantDrop
    ? "price_drop"
    : "official_promo";
  return {
    shouldAlert: true,
    reason: alertType,
    alertType,
    previousPrice: alertType === "official_promo" && origPrice ? origPrice : baseline,
    newPrice,
    targetPrice: deal.target_price,
    dropPct: alertType === "official_promo" ? officialDiscountPct : dropPct,
  };
}

export async function sendWebhookNotification(
  webhookUrl: string | undefined,
  payload: {
    alertType: PriceAlertType;
    productName: string;
    category?: string;
    platform: string;
    newPrice: number;
    previousPrice: number | null;
    targetPrice: number | null;
    dropPct: number;
    url: string | null;
  }
): Promise<WebhookDispatchResult> {
  const trimmed = (webhookUrl || "").trim();
  if (!trimmed) {
    return { delivered: false, webhookKind: "unconfigured", error: "ALERT_WEBHOOK_URL não configurada." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { delivered: false, webhookKind: "generic", error: "URL de webhook deve usar https:// ou http://." };
    }
  } catch {
    return { delivered: false, webhookKind: "generic", error: "URL de webhook inválida." };
  }

  const webhookKind = detectWebhookKind(trimmed);
  const badgeTitle =
    payload.alertType === "target_reached"
      ? "Preço-alvo atingido"
      : payload.alertType === "price_drop"
      ? `Queda de ${payload.dropPct}% detectada`
      : payload.alertType === "official_promo"
      ? `Oferta oficial (-${payload.dropPct}% OFF)`
      : "Teste de Webhook — MyCost Monitor";

  const summaryLines = [
    `[${badgeTitle}] ${payload.productName}`,
    `Preço atual: ${formatBrl(payload.newPrice)} (${payload.platform})`,
    payload.previousPrice ? `Referência anterior: ${formatBrl(payload.previousPrice)}` : null,
    payload.targetPrice ? `Preço-alvo: ${formatBrl(payload.targetPrice)}` : null,
    payload.dropPct > 0 ? `Variação: -${payload.dropPct}%` : null,
    payload.url ? `Link: ${payload.url}` : null,
  ].filter(Boolean);

  const plainText = summaryLines.join("\n");

  let requestUrl = parsed.toString();
  let requestBody: Record<string, unknown>;

  if (webhookKind === "discord") {
    const embedColor =
      payload.alertType === "target_reached"
        ? 0x10b981
        : payload.alertType === "price_drop"
        ? 0x8b5cf6
        : payload.alertType === "official_promo"
        ? 0xf59e0b
        : 0x3b82f6;
    requestBody = {
      username: "MyCost Monitor",
      embeds: [
        {
          title: `${badgeTitle} · ${payload.productName}`,
          url: payload.url || "https://mycost.apps-6a2.workers.dev/#achados",
          color: embedColor,
          fields: [
            { name: "Preço atual", value: formatBrl(payload.newPrice), inline: true },
            { name: "Loja", value: payload.platform, inline: true },
            ...(payload.targetPrice
              ? [{ name: "Preço-alvo", value: formatBrl(payload.targetPrice), inline: true }]
              : []),
            ...(payload.previousPrice
              ? [{ name: "Anterior", value: formatBrl(payload.previousPrice), inline: true }]
              : []),
            ...(payload.dropPct > 0
              ? [{ name: "Queda", value: `-${payload.dropPct}%`, inline: true }]
              : []),
          ],
          footer: { text: "mycost · Cloudflare Worker Cron + Apify" },
          timestamp: new Date().toISOString(),
        },
      ],
    };
  } else if (webhookKind === "telegram") {
    const chatId = parsed.searchParams.get("chat_id");
    parsed.searchParams.delete("chat_id");
    requestUrl = parsed.toString();
    requestBody = {
      ...(chatId ? { chat_id: chatId } : {}),
      text: plainText,
      disable_web_page_preview: false,
    };
  } else {
    requestBody = {
      event: "mycost.price_alert",
      text: plainText,
      alert_type: payload.alertType,
      product_name: payload.productName,
      category: payload.category || null,
      platform: payload.platform,
      new_price: payload.newPrice,
      previous_price: payload.previousPrice,
      target_price: payload.targetPrice,
      drop_pct: payload.dropPct,
      url: payload.url,
      timestamp: new Date().toISOString(),
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "mycost-cloudflare-worker/1.0",
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errSnippet = (await res.text().catch(() => "")).slice(0, 200);
      return {
        delivered: false,
        webhookKind,
        error: `HTTP ${res.status}${errSnippet ? `: ${errSnippet}` : ""}`,
      };
    }
    return { delivered: true, webhookKind, error: null };
  } catch (err) {
    return {
      delivered: false,
      webhookKind,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function recordAndDispatchAlert(
  deal: CuratedDealDTO,
  offer: ProductOfferRow,
  evaluation: AlertEvaluation,
  env: Env
): Promise<{ alert: PriceAlertRow; dispatch: WebhookDispatchResult }> {
  const alertType = evaluation.alertType ?? "price_drop";
  const dispatch = await sendWebhookNotification(env.ALERT_WEBHOOK_URL, {
    alertType,
    productName: deal.name,
    category: deal.category,
    platform: offer.platform,
    newPrice: evaluation.newPrice,
    previousPrice: evaluation.previousPrice,
    targetPrice: evaluation.targetPrice,
    dropPct: evaluation.dropPct,
    url: offer.url,
  });

  const alertId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO price_alerts (
          id, product_id, offer_id, alert_type, previous_price, new_price,
          target_price, drop_pct, platform, url, delivered, delivery_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        alertId,
        deal.id,
        offer.id,
        alertType,
        evaluation.previousPrice,
        evaluation.newPrice,
        evaluation.targetPrice,
        evaluation.dropPct,
        offer.platform,
        offer.url,
        dispatch.delivered ? 1 : 0,
        dispatch.error,
        nowIso
      ),
      env.DB.prepare(
        `UPDATE curated_products
         SET last_alerted_at = ?, last_alerted_price = ?, updated_at = ?
         WHERE id = ?`
      ).bind(nowIso, evaluation.newPrice, nowIso, deal.id),
    ]);
  } catch (err) {
    logError("price_alert_persist_failed", err, { productId: deal.id, offerId: offer.id });
  }

  logInfo("price_alert_triggered", {
    productId: deal.id,
    alertType,
    newPrice: evaluation.newPrice,
    delivered: dispatch.delivered,
    webhookKind: dispatch.webhookKind,
  });

  return {
    alert: {
      id: alertId,
      product_id: deal.id,
      product_name: deal.name,
      offer_id: offer.id,
      alert_type: alertType,
      previous_price: evaluation.previousPrice,
      new_price: evaluation.newPrice,
      target_price: evaluation.targetPrice,
      drop_pct: evaluation.dropPct,
      platform: offer.platform,
      url: offer.url,
      delivered: dispatch.delivered ? 1 : 0,
      delivery_error: dispatch.error,
      created_at: nowIso,
    },
    dispatch,
  };
}

export async function listRecentPriceAlerts(env: Env, limit = 30): Promise<PriceAlertRow[]> {
  try {
    const safeLimit = Math.min(100, Math.max(1, limit));
    const { results } = await env.DB.prepare(
      `SELECT a.*, p.name AS product_name
       FROM price_alerts a
       LEFT JOIN curated_products p ON p.id = a.product_id
       ORDER BY a.created_at DESC
       LIMIT ?`
    )
      .bind(safeLimit)
      .all<PriceAlertRow>();
    return results;
  } catch (err) {
    logError("price_alerts_list_failed", err);
    return [];
  }
}
