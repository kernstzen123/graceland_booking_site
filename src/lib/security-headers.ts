/**
 * Security headers and the vercel.app → real domain redirect, read by
 * next.config.ts.
 *
 * They are config rather than a proxy (middleware) on purpose: Vercel applies
 * config headers and redirects in its routing layer, without starting a
 * function, so page views and images use no server CPU. (The site's pages are
 * static; a proxy ran a function for every request just to add these headers.)
 * Vercel itself sends http:// requests to https://.
 */

type Header = { key: string; value: string };

function supabaseOrigin() {
  try { return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL || '').origin; } catch { return ''; }
}

/**
 * Content-Security-Policy: what the pages may load and where they may send data.
 * - scripts: this site only ('unsafe-inline' for Next.js's inline bootstrap
 *   scripts; nonces would force every page to render dynamically), plus
 *   WebAssembly for the ticket scanner, Vercel's analytics script in dev and
 *   Google Analytics (loaded only after the visitor accepts cookies).
 * - connections: this site (including Sentry via /monitoring), Supabase (staff
 *   sign-in, proof uploads), Vercel analytics and Google Analytics.
 * - forms: this site and PayFast (the payment redirect).
 * - frame-ancestors 'none': no other site may embed these pages (clickjacking).
 */
export function contentSecurityPolicy(isProduction: boolean) {
  const supabase = supabaseOrigin();
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://va.vercel-scripts.com https://www.googletagmanager.com${isProduction ? '' : " 'unsafe-eval'"}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${supabase} https://*.google-analytics.com https://*.googletagmanager.com`.replace(/\s+/g, ' '),
    "font-src 'self' data:",
    `connect-src 'self' ${supabase} https://va.vercel-scripts.com https://vitals.vercel-insights.com https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com`.replace(/\s+/g, ' '),
    "media-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://*.payfast.co.za https://*.payfast.io",
    "frame-ancestors 'none'",
    ...(isProduction ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/** Headers for every response, and noindex for the staff portal, sign-in links and API. */
export function securityHeaders(isProduction: boolean) {
  const everywhere: Header[] = [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), payment=()' },
    { key: 'Content-Security-Policy', value: contentSecurityPolicy(isProduction) },
    // Older browsers that ignore frame-ancestors.
    { key: 'X-Frame-Options', value: 'DENY' },
    ...(isProduction ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains; preload' }] : []),
  ];
  // Keep the staff portal, sign-in links and API out of search results.
  const noindex: Header[] = [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }];
  return [
    { source: '/:path*', headers: everywhere },
    { source: '/:section(admin|auth|api)', headers: noindex },
    { source: '/:section(admin|auth|api)/:path*', headers: noindex },
  ];
}

/** The real domain's host name, or '' while NEXT_PUBLIC_APP_URL is still a vercel.app address. */
export function canonicalHostname(appUrl = process.env.NEXT_PUBLIC_APP_URL) {
  try {
    const host = new URL(appUrl || '').hostname;
    return host && !host.endsWith('.vercel.app') ? host : '';
  } catch { return ''; }
}

/**
 * One address for Google and customers: on the live deployment, send the old
 * *.vercel.app address to the real domain (NEXT_PUBLIC_APP_URL), keeping the
 * path and query. Preview deployments keep working on their own addresses.
 * /api/ is never redirected (PayFast does not follow redirects for its webhook).
 */
export function canonicalRedirects(vercelEnv = process.env.VERCEL_ENV, appUrl = process.env.NEXT_PUBLIC_APP_URL) {
  const canonicalHost = canonicalHostname(appUrl);
  if (vercelEnv !== 'production' || !canonicalHost) return [];
  return [{
    source: '/:path((?!api(?:/|$)).*)',
    has: [{ type: 'host' as const, value: '.*\\.vercel\\.app' }],
    destination: `https://${canonicalHost}/:path`,
    permanent: true,
  }];
}
