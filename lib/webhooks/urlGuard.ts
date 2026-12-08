/**
 * Which addresses a member's webhook may point at (migration 0162).
 *
 * A webhook makes GSPS's server call an address the member typed, so the
 * address is checked twice: when it is saved (`validateWebhookUrl`: https,
 * port 443, no credentials, no bare private address or local name) and at
 * the moment the socket connects (`guardedLookup`, passed to https.request as
 * its `lookup`), so a name that resolves, or later re-resolves, to a private,
 * loopback, link-local or metadata address is refused on the address actually
 * dialled.
 */

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/i;

function v4Parts(ip: string): number[] | null {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

/** True for any address a webhook must not reach. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const p = v4Parts(ip)!;
    const [a, b] = p;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && p[2] === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224 // multicast and reserved
    );
  }
  if (kind === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (/^::ffff:/.test(x)) return true; // hex-form mapped: refuse rather than parse
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8:");
  }
  return true; // not an address at all
}

/** Null when the address may be saved, otherwise a sentence saying why not. */
export function validateWebhookUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "Enter a full address starting with https://.";
  }
  if (url.protocol !== "https:") return "The address must start with https://.";
  if (url.username || url.password) return "The address can't contain a user name or password.";
  if (url.port && url.port !== "443") return "The address must use the standard https port.";
  if (raw.length > 500) return "The address is too long.";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPrivateAddress(host) ? "That address is private and can't receive webhooks." : null;
  if (!host.includes(".") || BLOCKED_NAMES.test(host)) return "Use a public internet address.";
  return null;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A `lookup` for https.request that refuses private addresses. Node passes
 * `all: true` on modern versions and expects an array back; both shapes are
 * served.
 */
export function guardedLookup(hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void {
  const all = typeof options === "object" && options !== null && options.all === true;
  dnsLookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err, all ? [] : "", undefined);
    const list = addresses as LookupAddress[];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (list.length === 0 || bad) {
      const e = new Error(`webhook address ${hostname} resolves to a private address`) as NodeJS.ErrnoException;
      e.code = "EWEBHOOKPRIVATE";
      return callback(e, all ? [] : "", undefined);
    }
    if (all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}
