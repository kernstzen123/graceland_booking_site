import * as Sentry from "@sentry/nextjs";
import { scrubEvent } from "./src/lib/sentry-scrub";

// Does nothing until SENTRY_DSN is set in the environment.
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  enabled: Boolean(process.env.SENTRY_DSN),
  environment: process.env.VERCEL_ENV || process.env.NODE_ENV,
  // No performance tracing: errors are still reported. Tracing cost server CPU
  // and sent extra reports through /monitoring (a function) for 1 visit in 10.
  // Customer details must not end up in Sentry (see the privacy policy):
  // no user info, cookies, headers, request bodies or query strings.
  dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
  beforeSend: scrubEvent,
});
