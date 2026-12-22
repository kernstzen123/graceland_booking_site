import { describe, expect, it, vi } from 'vitest';
import { canonicalRedirects, contentSecurityPolicy, securityHeaders } from '@/lib/security-headers';

vi.mock('@/lib/request-security', () => ({ checkRateLimit: async () => true }));
vi.mock('@/lib/price-store', () => ({ getCurrentPrices: async () => ({ 'day-no-water-adult': 100 }) }));
vi.mock('@/lib/closed-dates', () => ({ getClosedDates: async () => new Map(), applyClosure: () => ({ open: true }) }));
vi.mock('@/lib/specials-server', () => ({ specialsSoldOn: async () => new Map(), specialValidOnWeekday: () => true }));
vi.mock('@/lib/supabase', () => {
  const query = { select: () => query, eq: () => query, is: () => query, or: () => query, then: (resolve: (value: unknown) => void) => resolve({ data: [], error: null }) };
  return { supabase: { from: () => query } };
});

describe('security headers (applied by config, not by a proxy function)', () => {
  it('sends the same headers the proxy sent, on every path', () => {
    const [all, adminTop, adminDeep] = securityHeaders(true);
    expect(all.source).toBe('/:path*');
    const keys = all.headers.map(header => header.key);
    expect(keys).toEqual(['X-Content-Type-Options', 'Referrer-Policy', 'Permissions-Policy', 'Content-Security-Policy', 'X-Frame-Options', 'Strict-Transport-Security']);
    expect(adminTop.headers).toEqual([{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }]);
    expect(adminDeep.source).toBe('/:section(admin|auth|api)/:path*');
  });

  it('keeps HSTS and upgrade-insecure-requests to production, and eval to development', () => {
    expect(securityHeaders(false)[0].headers.some(header => header.key === 'Strict-Transport-Security')).toBe(false);
    expect(contentSecurityPolicy(true)).toContain('upgrade-insecure-requests');
    expect(contentSecurityPolicy(true)).not.toContain("'unsafe-eval'");
    expect(contentSecurityPolicy(false)).toContain("'unsafe-eval'");
    expect(contentSecurityPolicy(true)).toContain('form-action \'self\' https://*.payfast.co.za https://*.payfast.io');
  });
});

describe('vercel.app redirect', () => {
  it('only on the live deployment, once a real domain is set', () => {
    expect(canonicalRedirects('preview', 'https://graceland.example')).toEqual([]);
    expect(canonicalRedirects('production', 'https://graceland.vercel.app')).toEqual([]);
    expect(canonicalRedirects('production', '')).toEqual([]);
    const [redirect] = canonicalRedirects('production', 'https://graceland.example');
    expect(redirect.destination).toBe('https://graceland.example/:path');
    expect(redirect.permanent).toBe(true);
  });

  it('never redirects /api/ (the PayFast webhook)', () => {
    const [redirect] = canonicalRedirects('production', 'https://graceland.example');
    const pattern = new RegExp(`^/${redirect.source.slice('/:path('.length, -1)}$`);
    expect(pattern.test('/api/webhooks/payfast')).toBe(false);
    expect(pattern.test('/api')).toBe(false);
    expect(pattern.test('/')).toBe(true);
    expect(pattern.test('/terms-and-conditions')).toBe(true);
    expect(pattern.test('/apiary')).toBe(true);
  });
});

describe('public data is kept by the CDN for a minute, never by browsers', () => {
  const expectCached = (response: Response) => {
    expect(response.status).toBe(200);
    expect(response.headers.get('Vercel-CDN-Cache-Control')).toBe('max-age=60');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  };

  it('prices', async () => {
    const { GET } = await import('@/app/api/prices/route');
    expectCached(await GET(new Request('https://site.test/api/prices')));
  });

  it('opening days', async () => {
    const { GET } = await import('@/app/api/opening-info/route');
    expectCached(await GET(new Request('https://site.test/api/opening-info?from=2026-12&months=1')));
  });

  it('specials', async () => {
    const { GET } = await import('@/app/api/specials/route');
    expectCached(await GET(new Request('https://site.test/api/specials?date=2026-12-27')));
  });

  it('errors are not cached', async () => {
    const { GET } = await import('@/app/api/opening-info/route');
    const response = await GET(new Request('https://site.test/api/opening-info?from=bad'));
    expect(response.status).toBe(400);
    expect(response.headers.get('Vercel-CDN-Cache-Control')).toBeNull();
  });
});
