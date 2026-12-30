import type { Env } from "./env.d.ts";
import {
  detectPlatform,
  extractLocationFromUrl,
  formatSmartTitle,
  normalizePublicUrl,
  sanitizeSpecsText,
  upgradeMarketplaceImageUrl,
} from "./link-parser.ts";
import type {
  CreateOfferInput,
  CreateProductInput,
  CreateSnapshotInput,
  CuratedDealDTO,
  CuratedProductRow,
  PriceSnapshotRow,
  ProductOfferRow,
  UpdateOfferInput,
  UpdateProductInput,
} from "./types.ts";

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function hydrateCuratedDeals(
  products: CuratedProductRow[],
  offersList: ProductOfferRow[],
  snapshotsList: PriceSnapshotRow[]
): CuratedDealDTO[] {
  const offersByProduct = new Map<string, ProductOfferRow[]>();
  for (const offer of offersList) {
    const list = offersByProduct.get(offer.product_id) ?? [];
    list.push(offer);
    offersByProduct.set(offer.product_id, list);
  }

  const historyByProduct = new Map<string, PriceSnapshotRow[]>();
  for (const snap of snapshotsList) {
    const list = historyByProduct.get(snap.product_id) ?? [];
    list.push(snap);
    historyByProduct.set(snap.product_id, list);
  }

  return products.map((p) => {
    const offers = offersByProduct.get(p.id) ?? [];
    const history = historyByProduct.get(p.id) ?? [];

    const offerPrices = offers.map((o) => o.current_price).filter((v) => v > 0);
    const historyPrices = history.map((h) => h.price).filter((v) => v > 0);

    const bestPrice = offerPrices.length > 0 ? Math.min(...offerPrices) : null;
    const maxPrice = offerPrices.length > 0 ? Math.max(...offerPrices) : null;
    const lowestHistory = historyPrices.length > 0 ? Math.min(...historyPrices) : bestPrice;
    const highestHistory = historyPrices.length > 0 ? Math.max(...historyPrices) : maxPrice;
    const avgHistory =
      historyPrices.length > 0
        ? Number((historyPrices.reduce((acc, v) => acc + v, 0) / historyPrices.length).toFixed(2))
        : null;

    const savingsVsMaxPct =
      bestPrice !== null && maxPrice !== null && maxPrice > bestPrice
        ? Math.round(((maxPrice - bestPrice) / maxPrice) * 100)
        : 0;

    const officialDiscountPct = offers.reduce((bestPct, o) => {
      if (o.original_price && o.original_price > o.current_price && o.current_price > 0) {
        const pct = Math.round(((o.original_price - o.current_price) / o.original_price) * 100);
        return Math.max(bestPct, pct);
      }
      return bestPct;
    }, 0);

    const belowTarget =
      bestPrice !== null && p.target_price !== null && bestPrice <= p.target_price;

    const uniquePlatforms = new Set(offers.map((o) => o.platform));

    return {
      id: p.id,
      name: p.name,
      category: p.category,
      condition_scope: p.condition_scope,
      status: p.status,
      target_price: p.target_price,
      specs: p.specs,
      pros: p.pros,
      cons: p.cons,
      verdict: p.verdict,
      image_url: p.image_url,
      is_featured: p.is_featured === 1,
      auto_track: Number(p.auto_track ?? 0) === 1,
      last_alerted_at: p.last_alerted_at ?? null,
      last_alerted_price: p.last_alerted_price ?? null,
      created_at: p.created_at,
      updated_at: p.updated_at,
      offers,
      history,
      stats: {
        best_price: bestPrice,
        max_price: maxPrice,
        lowest_history_price: lowestHistory,
        highest_history_price: highestHistory,
        avg_history_price: avgHistory,
        savings_vs_max_pct: savingsVsMaxPct,
        official_discount_pct: officialDiscountPct,
        has_official_promo: officialDiscountPct > 0,
        below_target: belowTarget,
        platform_count: uniquePlatforms.size,
      },
    };
  });
}

/**
 * Lists curated products joined with their multi-platform offers and historical price snapshots.
 */
export async function listCuratedDeals(
  env: Env,
  options: { includeUnfeatured?: boolean } = {}
): Promise<CuratedDealDTO[]> {
  const sql = options.includeUnfeatured
    ? "SELECT * FROM curated_products ORDER BY updated_at DESC"
    : "SELECT * FROM curated_products WHERE is_featured = 1 AND status != 'arquivado' ORDER BY updated_at DESC";

  const { results: products } = await env.DB.prepare(sql).all<CuratedProductRow>();
  if (products.length === 0) return [];

  const ids = products.map((p) => p.id);
  const placeholders = ids.map(() => "?").join(", ");

  const [offersRes, snapshotsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT * FROM product_offers
       WHERE product_id IN (${placeholders}) AND is_active = 1
       ORDER BY current_price ASC, updated_at DESC`
    ).bind(...ids),
    env.DB.prepare(
      `SELECT * FROM price_snapshots
       WHERE product_id IN (${placeholders})
       ORDER BY recorded_at ASC, created_at ASC`
    ).bind(...ids),
  ]);

  return hydrateCuratedDeals(
    products,
    offersRes.results as unknown as ProductOfferRow[],
    snapshotsRes.results as unknown as PriceSnapshotRow[]
  );
}

/**
 * Fetches a single curated product with its active offers and history in one D1 batch round-trip.
 */
export async function getCuratedDealById(
  productId: string,
  env: Env
): Promise<CuratedDealDTO | null> {
  const [prodRes, offersRes, snapshotsRes] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM curated_products WHERE id = ? LIMIT 1").bind(productId),
    env.DB.prepare(
      `SELECT * FROM product_offers
       WHERE product_id = ? AND is_active = 1
       ORDER BY current_price ASC, updated_at DESC`
    ).bind(productId),
    env.DB.prepare(
      `SELECT * FROM price_snapshots
       WHERE product_id = ?
       ORDER BY recorded_at ASC, created_at ASC`
    ).bind(productId),
  ]);

  const products = prodRes.results as unknown as CuratedProductRow[];
  if (products.length === 0) return null;

  return hydrateCuratedDeals(
    products,
    offersRes.results as unknown as ProductOfferRow[],
    snapshotsRes.results as unknown as PriceSnapshotRow[]
  )[0];
}

export async function countAutoTrackedDeals(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT p.id) AS total
     FROM curated_products p
     INNER JOIN product_offers o ON o.product_id = p.id AND o.is_active = 1
     WHERE p.auto_track = 1 AND p.status != 'arquivado'`
  ).first<{ total: number }>();
  return Number(row?.total ?? 0);
}

export async function listAutoTrackedDeals(env: Env, maxProducts = 10): Promise<CuratedDealDTO[]> {
  const safeLimit = Math.max(1, Math.min(50, maxProducts));
  const { results: products } = await env.DB.prepare(
    `SELECT p.*
     FROM curated_products p
     WHERE p.auto_track = 1
       AND p.status != 'arquivado'
       AND EXISTS (SELECT 1 FROM product_offers o WHERE o.product_id = p.id AND o.is_active = 1)
     ORDER BY p.updated_at DESC
     LIMIT ?`
  )
    .bind(safeLimit)
    .all<CuratedProductRow>();

  if (products.length === 0) return [];
  const ids = products.map((p) => p.id);
  const placeholders = ids.map(() => "?").join(", ");

  const [offersRes, snapshotsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT * FROM product_offers
       WHERE product_id IN (${placeholders}) AND is_active = 1
       ORDER BY current_price ASC, updated_at DESC`
    ).bind(...ids),
    env.DB.prepare(
      `SELECT * FROM price_snapshots
       WHERE product_id IN (${placeholders})
       ORDER BY recorded_at ASC, created_at ASC`
    ).bind(...ids),
  ]);

  return hydrateCuratedDeals(
    products,
    offersRes.results as unknown as ProductOfferRow[],
    snapshotsRes.results as unknown as PriceSnapshotRow[]
  );
}

export async function createCuratedProduct(
  input: CreateProductInput,
  env: Env
): Promise<CuratedDealDTO> {
  const productId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const statements = [];

  statements.push(
    env.DB.prepare(
      `INSERT INTO curated_products (
        id, name, category, condition_scope, status, target_price,
        specs, pros, cons, verdict, image_url, is_featured, auto_track, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      productId,
      input.name.trim(),
      input.category,
      input.condition_scope ?? "used",
      input.status ?? "pesquisando",
      input.target_price ?? null,
      sanitizeSpecsText(input.specs),
      input.pros?.trim() || null,
      input.cons?.trim() || null,
      input.verdict?.trim() || null,
      upgradeMarketplaceImageUrl(input.image_url),
      input.is_featured === false ? 0 : 1,
      input.auto_track === true ? 1 : 0,
      nowIso,
      nowIso
    )
  );

  // Insert initial offers + corresponding snapshot points
  for (const rawOffer of input.offers || []) {
    const parsedUrl = normalizePublicUrl(rawOffer.url);
    const detected = detectPlatform(parsedUrl);
    const platform = rawOffer.platform?.trim() || detected.platform;
    const condition = rawOffer.condition ?? detected.suggestedCondition;
    const offerId = crypto.randomUUID();
    const recDate = rawOffer.recorded_at || todayIsoDate();

    statements.push(
      env.DB.prepare(
        `INSERT INTO product_offers (
          id, product_id, platform, url, label, condition, current_price,
          original_price, shipping_info, location, coupon_code, payment_info,
          pix_price, installment_price, installment_count, installment_interest_free,
          shipping_type, shipping_cost, pickup_available,
          is_active, recorded_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      ).bind(
        offerId,
        productId,
        platform,
        parsedUrl.toString(),
        rawOffer.label?.trim() || null,
        condition,
        rawOffer.current_price,
        rawOffer.original_price ?? null,
        rawOffer.shipping_info?.trim() || null,
        rawOffer.location?.trim() || extractLocationFromUrl(parsedUrl),
        rawOffer.coupon_code?.trim().toUpperCase() || null,
        rawOffer.payment_info?.trim() || null,
        rawOffer.pix_price ?? null,
        rawOffer.installment_price ?? null,
        rawOffer.installment_count ?? null,
        rawOffer.installment_interest_free === true ? 1 : rawOffer.installment_interest_free === false ? 0 : null,
        rawOffer.shipping_type ?? null,
        rawOffer.shipping_cost ?? null,
        rawOffer.pickup_available === true ? 1 : 0,
        recDate,
        nowIso,
        nowIso
      )
    );

    statements.push(
      env.DB.prepare(
        `INSERT INTO price_snapshots (
          id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        crypto.randomUUID(),
        productId,
        offerId,
        platform,
        condition,
        rawOffer.current_price,
        recDate,
        rawOffer.label?.trim() || `Registro inicial (${platform})`,
        nowIso
      )
    );
  }

  // Insert any additional historical snapshots across earlier periods
  for (const snap of input.history || []) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO price_snapshots (
          id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        crypto.randomUUID(),
        productId,
        snap.offer_id ?? null,
        snap.platform.trim(),
        snap.condition ?? "used",
        snap.price,
        snap.recorded_at,
        snap.note?.trim() || null,
        nowIso
      )
    );
  }

  await env.DB.batch(statements);

  const all = await listCuratedDeals(env, { includeUnfeatured: true });
  const created = all.find((d) => d.id === productId);
  if (!created) throw new Error("Falha ao carregar produto recém-criado.");
  return created;
}

export async function updateCuratedProduct(
  id: string,
  patch: UpdateProductInput,
  env: Env
): Promise<CuratedProductRow | null> {
  const existing = await env.DB.prepare("SELECT * FROM curated_products WHERE id = ?")
    .bind(id)
    .first<CuratedProductRow>();
  if (!existing) return null;

  const nowIso = new Date().toISOString();
  const nextAutoTrack =
    patch.auto_track !== undefined ? (patch.auto_track ? 1 : 0) : Number(existing.auto_track ?? 0);

  await env.DB.prepare(
    `UPDATE curated_products
     SET name = ?, category = ?, condition_scope = ?, status = ?, target_price = ?,
         specs = ?, pros = ?, cons = ?, verdict = ?, image_url = ?, is_featured = ?,
         auto_track = ?, updated_at = ?
     WHERE id = ?`
  )
    .bind(
      patch.name?.trim() || existing.name,
      patch.category ?? existing.category,
      patch.condition_scope ?? existing.condition_scope,
      patch.status ?? existing.status,
      patch.target_price !== undefined ? patch.target_price : existing.target_price,
      patch.specs !== undefined ? sanitizeSpecsText(patch.specs) : existing.specs,
      patch.pros !== undefined ? patch.pros : existing.pros,
      patch.cons !== undefined ? patch.cons : existing.cons,
      patch.verdict !== undefined ? patch.verdict : existing.verdict,
      patch.image_url !== undefined ? upgradeMarketplaceImageUrl(patch.image_url) : existing.image_url,
      patch.is_featured !== undefined ? (patch.is_featured ? 1 : 0) : existing.is_featured,
      nextAutoTrack,
      nowIso,
      id
    )
    .run();

  return env.DB.prepare("SELECT * FROM curated_products WHERE id = ?")
    .bind(id)
    .first<CuratedProductRow>();
}

export async function deleteCuratedProduct(id: string, env: Env): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM curated_products WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function addOfferToProduct(
  productId: string,
  input: CreateOfferInput,
  env: Env,
  options: { skipProductCheck?: boolean } = {}
): Promise<ProductOfferRow> {
  if (!options.skipProductCheck) {
    const exists = await env.DB.prepare("SELECT id FROM curated_products WHERE id = ?")
      .bind(productId)
      .first<{ id: string }>();
    if (!exists) throw new Error("Produto não encontrado.");
  }

  const parsedUrl = normalizePublicUrl(input.url);
  const detected = detectPlatform(parsedUrl);
  const platform = input.platform?.trim() || detected.platform;
  const condition = input.condition ?? detected.suggestedCondition;
  const offerId = crypto.randomUUID();
  const recDate = input.recorded_at || todayIsoDate();
  const nowIso = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO product_offers (
        id, product_id, platform, url, label, condition, current_price,
        original_price, shipping_info, location, coupon_code, payment_info,
        pix_price, installment_price, installment_count, installment_interest_free,
        shipping_type, shipping_cost, pickup_available,
        is_active, recorded_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    ).bind(
      offerId,
      productId,
      platform,
      parsedUrl.toString(),
      input.label?.trim() || null,
      condition,
      input.current_price,
      input.original_price ?? null,
      input.shipping_info?.trim() || null,
      input.location?.trim() || extractLocationFromUrl(parsedUrl),
      input.coupon_code?.trim().toUpperCase() || null,
      input.payment_info?.trim() || null,
      input.pix_price ?? null,
      input.installment_price ?? null,
      input.installment_count ?? null,
      input.installment_interest_free === true ? 1 : input.installment_interest_free === false ? 0 : null,
      input.shipping_type ?? null,
      input.shipping_cost ?? null,
      input.pickup_available === true ? 1 : 0,
      recDate,
      nowIso,
      nowIso
    ),
    env.DB.prepare(
      `INSERT INTO price_snapshots (
        id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      productId,
      offerId,
      platform,
      condition,
      input.current_price,
      recDate,
      input.label?.trim() || `Oferta adicionada (${platform})`,
      nowIso
    ),
    env.DB.prepare("UPDATE curated_products SET updated_at = ? WHERE id = ?").bind(nowIso, productId),
  ]);

  const row = await env.DB.prepare("SELECT * FROM product_offers WHERE id = ?")
    .bind(offerId)
    .first<ProductOfferRow>();
  if (!row) throw new Error("Erro ao recuperar oferta criada.");
  return row;
}

export async function updateOffer(
  offerId: string,
  patch: UpdateOfferInput,
  env: Env
): Promise<ProductOfferRow | null> {
  const existing = await env.DB.prepare("SELECT * FROM product_offers WHERE id = ?")
    .bind(offerId)
    .first<ProductOfferRow>();
  if (!existing) return null;

  const nowIso = new Date().toISOString();
  const nextUrl = patch.url ? normalizePublicUrl(patch.url).toString() : existing.url;
  const nextPlatform = patch.platform?.trim() || existing.platform;
  const nextCondition = patch.condition ?? existing.condition;
  const nextPrice = patch.current_price ?? existing.current_price;
  const nextDate = patch.recorded_at || todayIsoDate();

  const statements = [
    env.DB.prepare(
      `UPDATE product_offers
       SET platform = ?, url = ?, label = ?, condition = ?, current_price = ?,
           original_price = ?, shipping_info = ?, location = ?, coupon_code = ?,
           payment_info = ?, pix_price = ?, installment_price = ?, installment_count = ?,
           installment_interest_free = ?, shipping_type = ?, shipping_cost = ?, pickup_available = ?,
           is_active = ?, recorded_at = ?, updated_at = ?
       WHERE id = ?`
    ).bind(
      nextPlatform,
      nextUrl,
      patch.label !== undefined ? patch.label : existing.label,
      nextCondition,
      nextPrice,
      patch.original_price !== undefined ? patch.original_price : existing.original_price,
      patch.shipping_info !== undefined ? patch.shipping_info : existing.shipping_info,
      patch.location !== undefined ? patch.location : existing.location,
      patch.coupon_code !== undefined ? (patch.coupon_code?.trim().toUpperCase() || null) : existing.coupon_code,
      patch.payment_info !== undefined ? (patch.payment_info?.trim() || null) : existing.payment_info,
      patch.pix_price !== undefined ? patch.pix_price : (existing.pix_price ?? null),
      patch.installment_price !== undefined ? patch.installment_price : (existing.installment_price ?? null),
      patch.installment_count !== undefined ? patch.installment_count : (existing.installment_count ?? null),
      patch.installment_interest_free !== undefined
        ? patch.installment_interest_free === true
          ? 1
          : patch.installment_interest_free === false
          ? 0
          : null
        : (existing.installment_interest_free ?? null),
      patch.shipping_type !== undefined ? patch.shipping_type : (existing.shipping_type ?? null),
      patch.shipping_cost !== undefined ? patch.shipping_cost : (existing.shipping_cost ?? null),
      patch.pickup_available !== undefined
        ? patch.pickup_available
          ? 1
          : 0
        : (existing.pickup_available ?? 0),
      patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : existing.is_active,
      nextDate,
      nowIso,
      offerId
    ),
    env.DB.prepare("UPDATE curated_products SET updated_at = ? WHERE id = ?").bind(
      nowIso,
      existing.product_id
    ),
  ];

  // Auto-log a historical snapshot whenever the price changes
  if (patch.current_price !== undefined && patch.current_price !== existing.current_price) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO price_snapshots (
          id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        crypto.randomUUID(),
        existing.product_id,
        offerId,
        nextPlatform,
        nextCondition,
        nextPrice,
        nextDate,
        patch.snapshot_note?.trim() || `Atualização de preço (${nextPlatform})`,
        nowIso
      )
    );
  }

  await env.DB.batch(statements);
  return env.DB.prepare("SELECT * FROM product_offers WHERE id = ?")
    .bind(offerId)
    .first<ProductOfferRow>();
}

export async function deleteOffer(offerId: string, env: Env): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM product_offers WHERE id = ?").bind(offerId).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function addPriceSnapshot(
  productId: string,
  input: CreateSnapshotInput,
  env: Env
): Promise<PriceSnapshotRow> {
  const exists = await env.DB.prepare("SELECT id FROM curated_products WHERE id = ?")
    .bind(productId)
    .first<{ id: string }>();
  if (!exists) throw new Error("Produto não encontrado.");

  const snapshotId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO price_snapshots (
        id, product_id, offer_id, platform, condition, price, recorded_at, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      snapshotId,
      productId,
      input.offer_id ?? null,
      input.platform.trim(),
      input.condition ?? "used",
      input.price,
      input.recorded_at,
      input.note?.trim() || null,
      nowIso
    ),
    env.DB.prepare("UPDATE curated_products SET updated_at = ? WHERE id = ?").bind(nowIso, productId),
  ]);

  const row = await env.DB.prepare("SELECT * FROM price_snapshots WHERE id = ?")
    .bind(snapshotId)
    .first<PriceSnapshotRow>();
  if (!row) throw new Error("Erro ao recuperar snapshot de preço.");
  return row;
}

export async function deletePriceSnapshot(snapshotId: string, env: Env): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM price_snapshots WHERE id = ?")
    .bind(snapshotId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

const LEGACY_FILLER_TEXT = new Set([
  "Item acompanhado na curadoria multi-plataforma.",
  "Comparado entre plataformas na curadoria manual.",
  "Conferir frete, reputação e estado do anúncio.",
]);

/**
 * Cleans legacy records in D1:
 * - Canonicalizes tracking-heavy offer URLs (Amazon ASIN, Mercado Livre polycard, OLX ?lis=, utm_*)
 * - Backfills OLX UF location from subdomain when missing
 * - Upgrades OLX thumbs120x120/thumbs256x256 images to crisp thumbs700x500
 * - Sanitizes stripped-emoji '?' bullets in specs and clears legacy placeholder strings
 * - Applies smart hardware title-casing to slug/uncapitalized titles
 */
export async function canonicalizeExistingDatabaseRecords(env: Env): Promise<{
  offers_checked: number;
  offers_updated: number;
  products_checked: number;
  products_updated: number;
}> {
  const [offersRes, productsRes] = await Promise.all([
    env.DB.prepare("SELECT id, url, location FROM product_offers").all<{
      id: string;
      url: string;
      location: string | null;
    }>(),
    env.DB.prepare("SELECT id, name, specs, pros, cons, verdict, image_url FROM curated_products").all<{
      id: string;
      name: string;
      specs: string | null;
      pros: string | null;
      cons: string | null;
      verdict: string | null;
      image_url: string | null;
    }>(),
  ]);

  const nowIso = new Date().toISOString();
  const statements = [];
  let offersUpdated = 0;
  let productsUpdated = 0;

  for (const offer of offersRes.results) {
    try {
      const parsed = normalizePublicUrl(offer.url);
      const cleanUrl = parsed.toString();
      const nextLocation = offer.location?.trim() || extractLocationFromUrl(parsed);
      if (cleanUrl !== offer.url || nextLocation !== offer.location) {
        statements.push(
          env.DB.prepare("UPDATE product_offers SET url = ?, location = ?, updated_at = ? WHERE id = ?").bind(
            cleanUrl,
            nextLocation,
            nowIso,
            offer.id
          )
        );
        offersUpdated++;
      }
    } catch {
      // Leave unparseable URL untouched
    }
  }

  for (const prod of productsRes.results) {
    const isLowerSlugTitle =
      prod.name.split(/\s+/).length >= 4 && prod.name.slice(1) === prod.name.slice(1).toLowerCase();
    const hasHardwareCasingFix = /\b(I[3579]|Gtx\d*|Rtx\d*|Rx\d*|Ddr[45]|Asus|\d{4,5}[a-z])\b/.test(prod.name);
    const nextName = isLowerSlugTitle || hasHardwareCasingFix ? formatSmartTitle(prod.name) : prod.name;
    const nextSpecs = sanitizeSpecsText(prod.specs);
    const nextImage = upgradeMarketplaceImageUrl(prod.image_url);
    const nextPros = prod.pros && LEGACY_FILLER_TEXT.has(prod.pros.trim()) ? null : prod.pros;
    const nextCons = prod.cons && LEGACY_FILLER_TEXT.has(prod.cons.trim()) ? null : prod.cons;
    const nextVerdict =
      prod.verdict && LEGACY_FILLER_TEXT.has(prod.verdict.trim()) ? null : prod.verdict;

    if (
      nextName !== prod.name ||
      nextSpecs !== prod.specs ||
      nextImage !== prod.image_url ||
      nextPros !== prod.pros ||
      nextCons !== prod.cons ||
      nextVerdict !== prod.verdict
    ) {
      statements.push(
        env.DB.prepare(
          "UPDATE curated_products SET name = ?, specs = ?, pros = ?, cons = ?, verdict = ?, image_url = ?, updated_at = ? WHERE id = ?"
        ).bind(nextName, nextSpecs, nextPros, nextCons, nextVerdict, nextImage, nowIso, prod.id)
      );
      productsUpdated++;
    }
  }

  if (statements.length > 0) {
    await env.DB.batch(statements);
  }

  return {
    offers_checked: offersRes.results.length,
    offers_updated: offersUpdated,
    products_checked: productsRes.results.length,
    products_updated: productsUpdated,
  };
}
