/**
 * Response headers for public, non-personal GET data (prices, opening days,
 * specials): Vercel's CDN keeps a copy for 60 seconds, so most visitors are
 * answered without starting a function. Browsers do not keep a copy.
 *
 * Changes staff make (prices, closed days, specials, stock) show on the booking
 * page within a minute. Every booking is still checked live on the server
 * (price, open day, special stock), so a stale copy can never charge a wrong
 * price or sell a closed day or sold-out special: the customer is told to
 * refresh instead. Never use this for anything that depends on who is asking.
 */
export const PUBLIC_CDN_CACHE_SECONDS = 60;

export const publicCdnCacheHeaders = {
  'Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': `max-age=${PUBLIC_CDN_CACHE_SECONDS}`,
};
