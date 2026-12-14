/**
 * The handheld (keyboard-mode) QR scanner. Wireless scanners such as the BS220
 * "type" what they read very fast and press Enter, like a keyboard. These
 * helpers turn those key presses back into scans and tell a real scan from a
 * garbled one (the usual cause is the scanner or the tablet keyboard not being
 * set to English (US), which changes characters such as : / ? and =).
 *
 * A booking QR code holds a link of about 280 characters, and every one of them
 * has to be "typed" correctly. Over Bluetooth the tablet now and then misses the
 * Shift key on one of them, so a capital letter arrives as a small one or _ as
 * -, or a character goes missing. The camera reads the picture itself and never
 * does this. Such a scan still names its booking: the server compares it with
 * the codes it issued, ignoring case and - / _, allowing a few missing or extra
 * characters (see bestScanMatch).
 */

/** Longest pause between two characters of one scan; a slower key starts a new scan. Bluetooth can pause briefly mid-scan. */
export const SCAN_KEY_GAP_MS = 800;
/** Shortest value treated as a scan (a ticket ID is about 12 characters). */
export const MIN_SCAN_LENGTH = 6;
/** Shortest unreadable code still worth sending to be recognised (issued codes are over 200 characters). */
export const MIN_DAMAGED_CODE_LENGTH = 100;
/** How many characters of a scanned code may be missing, extra or wrong (after case and - / _ are set aside). */
export const MAX_SCAN_EDITS = 3;

export type ScanBuffer = {
  /** Feed a key press. Returns the scanned value when Enter ends a scan, else null. */
  key(key: string, at: number): string | null;
  /** Whether a scan is being typed right now (Enter must then not press a focused button). */
  active(at: number): boolean;
  clear(): void;
};

export function createScanBuffer(): ScanBuffer {
  let value = '';
  let last = 0;
  let ended = -Infinity;
  return {
    key(key, at) {
      if (value && at - last > SCAN_KEY_GAP_MS) value = '';
      last = at;
      if (key === 'Enter' || key === 'Tab') {
        const scanned = value;
        value = '';
        if (scanned.length >= MIN_SCAN_LENGTH) { ended = at; return scanned; }
        return null;
      }
      if (key.length === 1) value += key;
      return null;
    },
    active(at) {
      // Also just after a scan: some scanners end with Enter and a second key (e.g. CR LF), which must not press a button either.
      return (value.length > 0 && at - last <= SCAN_KEY_GAP_MS) || at - ended <= SCAN_KEY_GAP_MS;
    },
    clear() {
      value = '';
    },
  };
}

/**
 * The signed code inside a scanned value: the QR codes hold the scanner link with ?token=…,
 * typed values are used as they are. When the link part came through wrong (e.g. ? arrived
 * as /), the code itself is still taken out of it.
 */
export function scannedToken(raw: string): string {
  const value = raw.trim();
  try {
    for (const [key, token] of new URL(value).searchParams) if (key.toLowerCase() === 'token' && token) return token;
  } catch { /* not a link, or its first characters came through wrong */ }
  const runs = value.match(/[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g);
  return runs ? runs.reduce((longest, run) => (run.length > longest.length ? run : longest)) : value;
}

/** The details a signed code carries, when they came through readable (they are not trusted until the server checks the code). */
export function readScanClaims(token: string): { type?: string; bid?: string } | null {
  const match = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(token);
  if (!match) return null;
  try {
    const padded = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), '=')));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

export type ScanKind = 'code' | 'meal' | 'garbled';

/** What a scanned value is: a booking or ticket code (or ID / reference), a meal voucher, or something garbled. */
export function classifyScan(raw: string): ScanKind {
  const value = raw.trim();
  if (/^MEAL-/i.test(value)) return 'meal';
  if (/^(TKT|BK)-[A-Z0-9-]+$/i.test(value)) return 'code';
  const token = scannedToken(value);
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return 'garbled';
  const claims = readScanClaims(token);
  if (claims) return claims.type === 'meal' ? 'meal' : 'code';
  // Not readable, but long enough to be an issued code with a few characters changed on the way in: the server can still recognise it.
  return token.length >= MIN_DAMAGED_CODE_LENGTH ? 'code' : 'garbled';
}

/** A code as it is compared after a handheld scan: case and - / _ set aside (the characters a missed Shift changes). */
export function scanKey(token: string) {
  return token.toLowerCase().replace(/_/g, '-');
}

/** Edit distance between two codes, or max + 1 as soon as it is known to be more than max. */
export function scanDistance(a: string, b: string, max: number): number {
  const over = max + 1;
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > max) return over;
  let prev: number[] = new Array(m + 1).fill(over);
  let cur: number[] = new Array(m + 1).fill(over);
  for (let j = 0; j <= Math.min(m, max); j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const lo = Math.max(0, i - max);
    const hi = Math.min(m, i + max);
    if (lo > 0) cur[lo - 1] = over;
    let rowBest = over;
    for (let j = lo; j <= hi; j++) {
      const value = j === 0 ? i : Math.min(prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j] + 1, cur[j - 1] + 1);
      cur[j] = Math.min(value, over);
      if (cur[j] < rowBest) rowBest = cur[j];
    }
    if (hi < m) cur[hi + 1] = over;
    if (rowBest > max) return over;
    [prev, cur] = [cur, prev];
  }
  return Math.min(prev[m], over);
}

/**
 * The issued code a damaged handheld scan was read from: the one that matches once case and
 * - / _ are set aside, else the single closest one within MAX_SCAN_EDITS characters. Only codes
 * this system issued are candidates, so a made-up code matches nothing. Returns null when no
 * code is close enough, or two different ones are equally close.
 */
export function bestScanMatch<T>(scanned: string, candidates: Array<{ token: string | null | undefined; target: T }>, sameTarget: (a: T, b: T) => boolean = (a, b) => a === b): { target: T; token: string; edits: number } | null {
  if (scanned.length < MIN_DAMAGED_CODE_LENGTH) return null;
  const key = scanKey(scanned);
  let best: { target: T; token: string; edits: number } | null = null;
  let tied = false;
  for (const candidate of candidates) {
    if (!candidate.token) continue;
    const edits = scanDistance(key, scanKey(candidate.token), MAX_SCAN_EDITS);
    if (edits > MAX_SCAN_EDITS) continue;
    if (!best || edits < best.edits) { best = { target: candidate.target, token: candidate.token, edits }; tied = false; }
    else if (edits === best.edits && !sameTarget(best.target, candidate.target)) tied = true;
  }
  return best && !tied ? best : null;
}
