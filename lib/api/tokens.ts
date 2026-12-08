/**
 * A member's personal read-only API tokens (migration 0162, /api/v1).
 *
 * Format: `gsps_<id>_<secret>`, where `id` is 12 lowercase letters or digits
 * (stored in the clear, unique, used to find the row and to key the rate
 * limit) and `secret` is 32 random bytes in base64url. Only the secret's
 * SHA-256 is stored, compared in constant time; the full token is shown once.
 *
 * Three-question basis: 1. Method: none; access control. 2. No periodicity
 * claim. 3. Cause and Effect: a request is traced to the token, and the token
 * to its member. Law of Creation: a mixture (id + secret), nothing created.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { TOKEN_PREFIX } from "@/lib/api/tokenFormat";

export { TOKEN_PREFIX, bearerToken, parseToken } from "@/lib/api/tokenFormat";
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Most tokens a member may hold unrevoked at once (an engineering figure). */
export const MAX_ACTIVE_TOKENS = 5;

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function randomId(): string {
  const bytes = randomBytes(12);
  let out = "";
  // 256 % 36 = 4: the bias is under 2% per character and the id is not the
  // secret, so plain modulo is fine here.
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return out;
}

export interface NewToken {
  token: string;
  tokenId: string;
  tokenHash: string;
}

export function generateToken(): NewToken {
  const tokenId = randomId();
  const secret = randomBytes(32).toString("base64url");
  return { token: `${TOKEN_PREFIX}${tokenId}_${secret}`, tokenId, tokenHash: hashSecret(secret) };
}

/** Constant-time check of a presented secret against a stored hash. */
export function secretMatches(secret: string, storedHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
