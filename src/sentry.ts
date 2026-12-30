import * as Sentry from "@sentry/browser";

const dsn = (
  import.meta.env.VITE_SENTRY_DSN ||
  "https://011e813455d4af8d851c09d6f6ed1bf2@o4512691627819008.ingest.us.sentry.io/4512691646038016"
).trim();

const environment = (
  import.meta.env.VITE_SENTRY_ENVIRONMENT ||
  (import.meta.env.DEV ? "development" : "production")
).trim();

const release = (
  import.meta.env.VITE_SENTRY_RELEASE ||
  (typeof __SENTRY_RELEASE__ === "string" ? __SENTRY_RELEASE__ : "")
).trim();

if (dsn) {
  Sentry.init({
    dsn,
    environment,
    ...(release ? { release } : {}),
    // Route production/Worker envelopes through same-origin /api/sentry-tunnel
    // so ad blockers (e.g. uBlock Origin / Opera) do not drop browser telemetry.
    ...(!import.meta.env.DEV ? { tunnel: { path: "/api/sentry-tunnel" } } : {}),
    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration(),
    ],
    // 100% of traces locally for verification; 10% in production
    tracesSampleRate: import.meta.env.DEV ? 1.0 : 0.1,
    tracePropagationTargets: [
      "localhost",
      "127.0.0.1",
      /^https:\/\/mycost\.apps-6a2\.workers\.dev\/api/,
    ],
    replaysSessionSampleRate: 0.1,
    replaysOnErrorSampleRate: 1.0,
  });
}
