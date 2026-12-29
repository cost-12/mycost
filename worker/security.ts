import type { Env } from "./env.d.ts";

export function logInfo(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: "info", event, timestamp: new Date().toISOString(), ...data }));
}

export function logError(event: string, error: unknown, data: Record<string, unknown> = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ level: "error", event, error: message, timestamp: new Date().toISOString(), ...data }));
}

export function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const configured = (env.ALLOWED_ORIGIN || "*").trim();
  const requestOrigin = request.headers.get("Origin");
  let allowOrigin = configured;

  if (configured !== "*" && requestOrigin) {
    const allowedList = configured.split(",").map((s) => s.trim()).filter(Boolean);
    allowOrigin = allowedList.includes(requestOrigin) ? requestOrigin : allowedList[0] || "*";
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Secret",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

export function jsonResponse(
  data: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
  corsHeaders: Record<string, string> = {}
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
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
 * Extracts admin credential from `Authorization: Bearer <secret>`,
 * `X-Admin-Secret`, or optional `?admin_key=<secret>` (for browser redirects like OAuth login).
 */
export async function verifyAdminRequest(
  request: Request,
  env: Env,
  options: { allowQueryParam?: boolean } = {}
): Promise<boolean> {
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

  if (!provided && options.allowQueryParam) {
    const url = new URL(request.url);
    const querySecret = url.searchParams.get("admin_key");
    if (querySecret) provided = querySecret.trim();
  }

  if (!provided) return false;
  return timingSafeSecretEqual(provided, env.ADMIN_SECRET);
}

export function generateSecureHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64UrlEncode(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const verifier = base64UrlEncode(randomBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(digest);
  return { verifier, challenge };
}
