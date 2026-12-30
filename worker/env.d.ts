// ============================================================================
// Cloudflare Workers & Binding Types
// NOTE: After creating your D1 database and configuring database_id in
// wrangler.jsonc, run `npx wrangler types` to regenerate binding definitions.
// ============================================================================

export interface D1ResultMeta {
  changed_db?: boolean;
  changes?: number;
  duration?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1ResultMeta;
  error?: string;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

export interface AssetsFetcher {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkerScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}

export interface WorkerExportedHandler<E = Env> {
  fetch?(request: Request, env: E, ctx: WorkerExecutionContext): Response | Promise<Response>;
  scheduled?(
    controller: WorkerScheduledController,
    env: E,
    ctx: WorkerExecutionContext
  ): void | Promise<void>;
}

export interface WorkerVersionMetadata {
  readonly id: string;
  readonly tag?: string;
  readonly timestamp?: string;
}

export interface Env {
  DB: D1Database;
  ASSETS?: AssetsFetcher;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  ADMIN_SECRET: string;
  APIFY_API_TOKEN?: string;
  ALERT_WEBHOOK_URL?: string;
  ALERT_COOLDOWN_HOURS?: string;
  ALLOWED_ORIGIN?: string;
  PUBLIC_DEALS_CACHE_TTL?: string;
  SENTRY_DSN?: string;
  SENTRY_FRONTEND_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  SENTRY_TRACES_SAMPLE_RATE?: string;
}

declare global {
  interface SubtleCrypto {
    timingSafeEqual?(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
  }

  interface CacheStorage {
    readonly default?: Cache;
  }
}
