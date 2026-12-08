/**
 * Delivers queued webhook alerts (migration 0162's webhook_outbox).
 *
 * Called by /api/webhooks/dispatch, which the database asks for whenever a
 * member with an active endpoint gets a new alert, and by a 15-minute safety
 * net while anything is waiting. Each call claims up to `BATCH` due rows for
 * `CLAIM_MS`, POSTs each alert signed with its endpoint's secret, and records
 * the answer.
 *
 * Timeliness: the alert was checked for freshness when the bell row was
 * written (the bell's own writers call the freshness contract); this path
 * re-sends that row, adding only an age cap: an alert older than
 * `WEBHOOK_MAX_AGE_MS` is given up, never sent late. The retry steps
 * (`RETRY_STEPS_MS`) all fit inside that cap.
 *
 * Three-question basis: 1. Method: none; a delivery channel for alerts the
 * method already produced. 2. No periodicity claim. 3. Cause and Effect: each
 * delivery's answer is written back to its row and endpoint, so a failure is
 * traced, retried in steps and, after repeated failure, the endpoint is
 * turned off rather than called forever. Law of Creation: alert ⊗ endpoint
 * creates a delivery record neither holds alone.
 */

import { request as httpsRequest } from "node:https";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptJson } from "@/lib/crypto";
import { ALERT_COLUMNS, API_VERSION, toApiAlert, type ApiAlert } from "@/lib/api/v1";
import { signWebhook } from "@/lib/webhooks/sign";
import { guardedLookup, validateWebhookUrl } from "@/lib/webhooks/urlGuard";

export const BATCH = 50;
/** Stop starting new sends this long after the call began (the route's budget is 60 s; one send takes at most POST_TIMEOUT_MS). */
export const SEND_DEADLINE_MS = 45_000;
export const CLAIM_MS = 2 * 60_000;
export const POST_TIMEOUT_MS = 5_000;
/** Waits after the 1st, 2nd, 3rd and 4th failed try; the 5th failure gives up. */
export const RETRY_STEPS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
export const MAX_ATTEMPTS = RETRY_STEPS_MS.length + 1;
export const WEBHOOK_MAX_AGE_MS = 30 * 60_000;
/** Consecutive failed tries (across alerts) that turn an endpoint off. */
export const DISABLE_AFTER_FAILURES = 20;

export interface WebhookPayload {
  id: string;
  type: "alert";
  apiVersion: string;
  alert: ApiAlert;
}

export interface PostResult {
  status: number | null;
  error: string | null;
}

export type Poster = (url: string, headers: Record<string, string>, body: string) => Promise<PostResult>;

/** POST over https with the private-address guard on the dialled address; no redirects followed. */
export const httpsPost: Poster = (url, headers, body) =>
  new Promise((resolve) => {
    const problem = validateWebhookUrl(url);
    if (problem) return resolve({ status: null, error: problem });
    let settled = false;
    const done = (r: PostResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const req = httpsRequest(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        lookup: guardedLookup as never,
        timeout: POST_TIMEOUT_MS,
      },
      (res) => {
        res.resume(); // drain and ignore the body
        res.on("end", () => done({ status: res.statusCode ?? null, error: null }));
        res.on("error", () => done({ status: res.statusCode ?? null, error: null }));
      },
    );
    // `timeout` above is the socket's idle time; this caps the whole exchange,
    // so an address that trickles its answer can't hold the call.
    const overall = setTimeout(() => {
      req.destroy();
      done({ status: null, error: "timed out" });
    }, POST_TIMEOUT_MS);
    req.on("close", () => clearTimeout(overall));
    req.on("timeout", () => {
      req.destroy();
      done({ status: null, error: "timed out" });
    });
    req.on("error", (e) => done({ status: null, error: e.message.slice(0, 200) }));
    req.end(body);
  });

interface OutboxRow {
  id: number;
  endpoint_id: string;
  notification_id: string;
  attempts: number;
}

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  active: boolean;
  consecutive_failures: number;
}

export interface DispatchSummary {
  claimed: number;
  delivered: number;
  failed: number;
  abandoned: number;
  /** Claimed but handed back unsent when the call ran out of time. */
  released: number;
}

function readSecret(stored: string): string | null {
  try {
    const s = decryptJson<string>(stored);
    return typeof s === "string" && s.length > 0 ? s : null;
  } catch {
    return null;
  }
}

export async function runWebhookDispatch(
  service: SupabaseClient,
  opts: { now?: () => Date; post?: Poster; deadlineMs?: number } = {},
): Promise<DispatchSummary> {
  const now = opts.now ?? (() => new Date());
  const post = opts.post ?? httpsPost;
  const summary: DispatchSummary = { claimed: 0, delivered: 0, failed: 0, abandoned: 0, released: 0 };
  const start = now();
  const nowIso = start.toISOString();

  const { data: due } = await service
    .from("webhook_outbox")
    .select("id")
    .is("delivered_at", null)
    .is("abandoned_at", null)
    .lte("next_attempt_at", nowIso)
    .or(`claimed_until.is.null,claimed_until.lt.${nowIso}`)
    .order("id", { ascending: true })
    .limit(BATCH);
  const dueIds = ((due ?? []) as { id: number }[]).map((r) => r.id);
  if (dueIds.length === 0) return summary;

  // Claim: only rows still unclaimed when the update lands, so two calls
  // running together never send the same row twice.
  const { data: claimedRows } = await service
    .from("webhook_outbox")
    .update({ claimed_until: new Date(start.getTime() + CLAIM_MS).toISOString() })
    .in("id", dueIds)
    .is("delivered_at", null)
    .or(`claimed_until.is.null,claimed_until.lt.${nowIso}`)
    .select("id, endpoint_id, notification_id, attempts");
  const rows = (claimedRows ?? []) as OutboxRow[];
  summary.claimed = rows.length;
  if (rows.length === 0) return summary;

  const endpointIds = [...new Set(rows.map((r) => r.endpoint_id))];
  const notificationIds = [...new Set(rows.map((r) => r.notification_id))];
  const [{ data: eps }, { data: notes }] = await Promise.all([
    service.from("webhook_endpoints").select("id, url, secret, active, consecutive_failures").in("id", endpointIds),
    service.from("in_app_notifications").select(ALERT_COLUMNS).in("id", notificationIds),
  ]);
  const endpoints = new Map(((eps ?? []) as EndpointRow[]).map((e) => [e.id, e]));
  const alerts = new Map(((notes ?? []) as Record<string, unknown>[]).map((n) => [String(n.id), toApiAlert(n)]));

  const abandon = async (row: OutboxRow, reason: string) => {
    summary.abandoned++;
    await service
      .from("webhook_outbox")
      .update({ abandoned_at: now().toISOString(), claimed_until: null, last_error: reason })
      .eq("id", row.id);
  };

  const deadline = start.getTime() + (opts.deadlineMs ?? SEND_DEADLINE_MS);
  for (const [i, row] of rows.entries()) {
    if (now().getTime() >= deadline) {
      // Hand the rest back now rather than leaving them claimed for CLAIM_MS.
      const rest = rows.slice(i).map((r) => r.id);
      await service.from("webhook_outbox").update({ claimed_until: null }).in("id", rest);
      summary.released = rest.length;
      break;
    }
    const ep = endpoints.get(row.endpoint_id);
    const alert = alerts.get(row.notification_id);
    if (!ep || !ep.active) {
      await abandon(row, "endpoint off");
      continue;
    }
    if (!alert) {
      await abandon(row, "alert gone");
      continue;
    }
    const age = now().getTime() - Date.parse(alert.createdAt);
    if (!Number.isFinite(age) || age > WEBHOOK_MAX_AGE_MS) {
      await abandon(row, "too old to send");
      continue;
    }
    const secret = readSecret(ep.secret);
    if (!secret) {
      await abandon(row, "endpoint secret unreadable");
      continue;
    }

    const payload: WebhookPayload = { id: alert.id, type: "alert", apiVersion: API_VERSION, alert };
    const body = JSON.stringify(payload);
    const ts = Math.floor(now().getTime() / 1000);
    const result = await post(
      ep.url,
      {
        "content-type": "application/json",
        "user-agent": "GSPS-Webhooks/1",
        "x-gsps-delivery": String(row.id),
        "x-gsps-timestamp": String(ts),
        "x-gsps-signature": signWebhook(secret, ts, body),
      },
      body,
    );
    const ok = result.status !== null && result.status >= 200 && result.status < 300;
    const at = now();
    const attempts = row.attempts + 1;

    if (ok) {
      summary.delivered++;
      await service
        .from("webhook_outbox")
        .update({ delivered_at: at.toISOString(), claimed_until: null, attempts, last_status: result.status, last_error: null })
        .eq("id", row.id);
      ep.consecutive_failures = 0;
      await service
        .from("webhook_endpoints")
        .update({ last_delivery_at: at.toISOString(), last_status: result.status, consecutive_failures: 0 })
        .eq("id", ep.id);
      continue;
    }

    summary.failed++;
    const error = result.error ?? `answered ${result.status}`;
    if (attempts >= MAX_ATTEMPTS) {
      summary.abandoned++;
      await service
        .from("webhook_outbox")
        .update({ abandoned_at: at.toISOString(), claimed_until: null, attempts, last_status: result.status, last_error: error })
        .eq("id", row.id);
    } else {
      await service
        .from("webhook_outbox")
        .update({
          next_attempt_at: new Date(at.getTime() + RETRY_STEPS_MS[attempts - 1]).toISOString(),
          claimed_until: null,
          attempts,
          last_status: result.status,
          last_error: error,
        })
        .eq("id", row.id);
    }
    ep.consecutive_failures += 1;
    const disable = ep.consecutive_failures >= DISABLE_AFTER_FAILURES;
    if (disable) ep.active = false;
    await service
      .from("webhook_endpoints")
      .update({
        last_delivery_at: at.toISOString(),
        last_status: result.status,
        consecutive_failures: ep.consecutive_failures,
        ...(disable ? { active: false, disabled_reason: `turned off after ${DISABLE_AFTER_FAILURES} failed deliveries in a row` } : {}),
      })
      .eq("id", ep.id);
  }
  return summary;
}
