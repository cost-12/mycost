import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { evaluatePriceAlertCandidate } from "../worker/alerts.ts";
import { detectPlatform, normalizePublicUrl, upgradeMarketplaceImageUrl } from "../worker/link-parser.ts";
import { DEAL_CATEGORIES, isValidCategory } from "../worker/types.ts";

const EMPTY_STATS = {
  best_price: null,
  max_price: null,
  lowest_history_price: null,
  highest_history_price: null,
  avg_history_price: null,
  savings_vs_max_pct: 0,
  official_discount_pct: 0,
  has_official_promo: false,
  below_target: false,
  platform_count: 1,
};

test("DEAL_CATEGORIES includes all 9 expected categories", () => {
  assert.equal(DEAL_CATEGORIES.length, 9);
  assert.equal(isValidCategory("Monitores"), true);
  assert.equal(isValidCategory("Armazenamento"), true);
  assert.equal(isValidCategory("Bolsas & Cases"), true);
  assert.equal(isValidCategory("Inexistente"), false);
});

test("triggers price_increase alert on upward price change (Galaxy A27 regression)", () => {
  const res = evaluatePriceAlertCandidate(
    { target_price: 1200, last_alerted_at: null, last_alerted_price: null, stats: EMPTY_STATS },
    1427,
    1255,
    { cooldownHours: 24, offerLastAlertedAt: null, offerLastAlertedPrice: null }
  );
  assert.equal(res.shouldAlert, true);
  assert.equal(res.alertType, "price_increase");
  assert.equal(res.direction, "up");
  assert.equal(res.dropPct, 14);
});

test("triggers price_drop alert on moderate downward change (-6%)", () => {
  const res = evaluatePriceAlertCandidate(
    { target_price: 800, last_alerted_at: null, last_alerted_price: null, stats: EMPTY_STATS },
    940,
    1000,
    { cooldownHours: 24, offerLastAlertedAt: null, offerLastAlertedPrice: null }
  );
  assert.equal(res.shouldAlert, true);
  assert.equal(res.alertType, "price_drop");
  assert.equal(res.direction, "down");
  assert.equal(res.dropPct, 6);
});

test("ignores tiny sub-1% / sub-R$1 rounding noise", () => {
  const res = evaluatePriceAlertCandidate(
    { target_price: 800, last_alerted_at: null, last_alerted_price: null, stats: EMPTY_STATS },
    1000.4,
    1000,
    { cooldownHours: 24, offerLastAlertedAt: null, offerLastAlertedPrice: null }
  );
  assert.equal(res.shouldAlert, false);
  assert.equal(res.reason, "no_trigger");
});

test("prioritizes target_reached over official_promo when price drops to or below target", () => {
  const res = evaluatePriceAlertCandidate(
    { target_price: 760, last_alerted_at: null, last_alerted_price: null, stats: EMPTY_STATS },
    755.25,
    850,
    { cooldownHours: 24, originalPrice: 1199, offerLastAlertedAt: null, offerLastAlertedPrice: null }
  );
  assert.equal(res.shouldAlert, true);
  assert.equal(res.alertType, "target_reached");
});

test("triggers official_promo when discount >= 15% on first check", () => {
  const res = evaluatePriceAlertCandidate(
    { target_price: 700, last_alerted_at: null, last_alerted_price: null, stats: EMPTY_STATS },
    755.25,
    755.25,
    { cooldownHours: 24, originalPrice: 1199, offerLastAlertedAt: null, offerLastAlertedPrice: null }
  );
  assert.equal(res.shouldAlert, true);
  assert.equal(res.alertType, "official_promo");
  assert.equal(res.dropPct, 37);
});

test("enforces per-offer cooldown without blocking another store on the same product", () => {
  const now = new Date("2026-12-30T17:00:00Z");
  const recent = "2026-12-30T16:30:00Z";

  // Store A alerted 30min ago and changed only +1%: blocked by cooldown
  const storeA = evaluatePriceAlertCandidate(
    { target_price: 1200, last_alerted_at: recent, last_alerted_price: 1427, stats: EMPTY_STATS },
    1442,
    1427,
    { now, cooldownHours: 24, offerLastAlertedAt: recent, offerLastAlertedPrice: 1427 }
  );
  assert.equal(storeA.shouldAlert, false);
  assert.equal(storeA.reason, "cooldown_active");

  // Store B on the same product never alerted before: NOT blocked by Store A!
  const storeB = evaluatePriceAlertCandidate(
    { target_price: 1200, last_alerted_at: recent, last_alerted_price: 1427, stats: EMPTY_STATS },
    1887.78,
    1793,
    { now, cooldownHours: 24, offerLastAlertedAt: null, offerLastAlertedPrice: null }
  );
  assert.equal(storeB.shouldAlert, true);
  assert.equal(storeB.alertType, "price_increase");
  assert.equal(storeB.dropPct, 5);

  // Store A jumps >= 5% during cooldown: breaks cooldown immediately!
  const storeABigSwing = evaluatePriceAlertCandidate(
    { target_price: 1200, last_alerted_at: recent, last_alerted_price: 1427, stats: EMPTY_STATS },
    1520,
    1427,
    { now, cooldownHours: 24, offerLastAlertedAt: recent, offerLastAlertedPrice: 1427 }
  );
  assert.equal(storeABigSwing.shouldAlert, true);
  assert.equal(storeABigSwing.alertType, "price_increase");
});

test("link-parser canonicalizes marketplace URLs and upgrades OLX thumbnails", () => {
  const amz = normalizePublicUrl("https://www.amazon.com.br/Monitor-LG/dp/B0D8DPT7ZY/ref=sr_1_1?qid=123");
  assert.equal(amz.toString(), "https://www.amazon.com.br/dp/B0D8DPT7ZY");
  assert.equal(detectPlatform(amz).platform, "Amazon");

  const upgraded = upgradeMarketplaceImageUrl("https://img.olx.com.br/thumbs120x120/12/12345.jpg");
  assert.equal(upgraded, "https://img.olx.com.br/thumbs700x500/12/12345.jpg");
});

test("inline scripts in index.html parse cleanly with Node vm", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((code) => code.trim().length > 0);
  assert.ok(scripts.length >= 2, "Expected at least 2 inline scripts");
  scripts.forEach((code, idx) => {
    new vm.Script(code, { filename: `index.html#script${idx}` });
  });
});
