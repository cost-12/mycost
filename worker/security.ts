import * as Sentry from "@sentry/cloudflare";
import type { Env } from "./env.d.ts";

export function redactSensitiveUrl(input: string): string {
  return input
    .replace(
      /(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/)[^/\s]+\/[^/\s?#]+/gi,
      "$1[REDACTED]"
    )
    .replace(/(https?:\/\/api\.telegram\.org\/bot)[^/\s]+/gi, "$1[REDACTED]")
    .replace(
      /([?&](?:token|api_token|apikey|api_key|key|secret|chat_id|sig|signature|auth)=)[^&\s]+/gi,
      "$1[REDACTED]"
    );
}

export function logInfo(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: "info", event, timestamp: new Date().toISOString(), ...data }));
}

export function logError(event: string, error: unknown, data: Record<string, unknown> = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ level: "error", event, error: message, timestamp: new Date().toISOString(), ...data }));
  try {
    if (Sentry.isInitialized()) {
      Sentry.logger.error(`${event}: ${message}`, { event, ...data });
    }
  } catch {
    // Never let telemetry logging break request handling.
  }
}

export function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const configured = (env.ALLOWED_ORIGIN || "*").trim();
  const requestOrigin = request.headers.get("Origin");
  let allowOrigin = "*";

  if (configured !== "*") {
    const allowedList = configured.split(",").map((s) => s.trim()).filter(Boolean);
    if (requestOrigin && allowedList.includes(requestOrigin)) {
      allowOrigin = requestOrigin;
    } else {
      allowOrigin = allowedList[0] || "*";
    }
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Secret, sentry-trace, baggage",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "SAMEORIGIN",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

export function applySecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonResponse(
  data: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
  corsHeaders: Record<string, string> = {}
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    ...corsHeaders,
    ...(init.headers || {}),
  });

  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers,
  });
}

export function errorResponse(
  message: string,
  status: number,
  corsHeaders: Record<string, string> = {},
  details?: unknown
): Response {
  return jsonResponse(
    details !== undefined ? { error: message, details } : { error: message },
    { status, headers: { "Cache-Control": "no-store" } },
    corsHeaders
  );
}

/**
 * Constant-time secret verification using SHA-256 fixed-length digests
 * to prevent length and byte-by-byte timing side-channels.
 */
export async function timingSafeSecretEqual(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
  }

  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Extracts admin credential from `Authorization: Bearer <secret>` or `X-Admin-Secret`.
 */
export async function verifyAdminRequest(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_SECRET) {
    return false;
  }

  let provided = "";
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    provided = authHeader.slice(7).trim();
  }

  if (!provided) {
    const headerSecret = request.headers.get("X-Admin-Secret");
    if (headerSecret) provided = headerSecret.trim();
  }

  if (!provided) return false;
  return timingSafeSecretEqual(provided, env.ADMIN_SECRET);
}
