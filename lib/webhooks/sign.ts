/**
 * Webhook signatures: `X-GSPS-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>`
 * with `X-GSPS-Timestamp: <unix seconds>`. The receiver recomputes it with the
 * secret it was shown once and rejects a timestamp more than five minutes
 * old (docs/API.md).
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SIGNATURE_VERSION = "v1";

export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function signWebhook(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return `${SIGNATURE_VERSION}=${mac}`;
}

/** The receiver's check, exported for tests and the docs' example. */
export function verifyWebhook(secret: string, timestamp: number, body: string, signature: string, nowSec: number, toleranceSec = 300): boolean {
  if (!Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > toleranceSec) return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
