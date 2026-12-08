/**
 * The read-only API token's format, with no crypto import, so the request
 * proxy (proxy.ts) can read a token's public id to key its rate limit.
 * Format: `gsps_<12 lowercase letters or digits>_<43 base64url characters>`.
 */

export const TOKEN_PREFIX = "gsps_";
const TOKEN_RE = /^gsps_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

/** The token's id and secret, or null when it isn't a GSPS token. */
export function parseToken(token: string | null | undefined): { tokenId: string; secret: string } | null {
  if (!token) return null;
  const m = TOKEN_RE.exec(token.trim());
  return m ? { tokenId: m[1], secret: m[2] } : null;
}

/** The bearer token from an Authorization header, parsed; null otherwise. */
export function bearerToken(header: string | null | undefined): { tokenId: string; secret: string } | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? parseToken(m[1]) : null;
}

