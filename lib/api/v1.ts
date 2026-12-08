/**
 * Authentication and shapes for the member's read-only API (/api/v1).
 *
 * A request carries `Authorization: Bearer gsps_<id>_<secret>`. The token's
 * row is found by its public id, the secret's hash compared in constant time,
 * and a revoked token refused. Every read is then scoped to that token's
 * member through the service client, so the routes select named columns and
 * filter by user id themselves (there is no session for RLS to read).
 *
 * The shapes are a neutral subset of the member's own rows: levels, state and
 * times they already see in the app, never a score breakdown, regime or
 * alignment detail.
 */

import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { bearerToken, secretMatches } from "@/lib/api/tokens";

export const API_VERSION = "v1";

/** last_used_at is written at most this often per token (an engineering figure). */
export const LAST_USED_WRITE_EVERY_MS = 5 * 60_000;

export type ApiAuth = { ok: true; userId: string; tokenRowId: string } | { ok: false; response: NextResponse };

function refuse(status: number, error: string): { ok: false; response: NextResponse } {
  return {
    ok: false,
    response: NextResponse.json({ error }, { status, headers: status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined }),
  };
}

export async function authenticateApiRequest(
  service: SupabaseClient,
  authorization: string | null,
  now: Date = new Date(),
): Promise<ApiAuth> {
  const parsed = bearerToken(authorization);
  if (!parsed) return refuse(401, "Missing or malformed API token.");
  const { data, error } = await service
    .from("api_tokens")
    .select("id, user_id, token_hash, revoked_at, last_used_at")
    .eq("token_id", parsed.tokenId)
    .maybeSingle();
  if (error) return refuse(503, "The API is unavailable. Try again shortly.");
  const row = data as
    | { id: string; user_id: string; token_hash: string; revoked_at: string | null; last_used_at: string | null }
    | null;
  if (!row || row.revoked_at || !secretMatches(parsed.secret, row.token_hash)) {
    return refuse(401, "Invalid or revoked API token.");
  }
  const last = row.last_used_at ? Date.parse(row.last_used_at) : NaN;
  if (!Number.isFinite(last) || now.getTime() - last >= LAST_USED_WRITE_EVERY_MS) {
    // Best effort: a failed stamp never refuses the read.
    await service
      .from("api_tokens")
      .update({ last_used_at: now.toISOString() })
      .eq("id", row.id)
      .then(
        () => undefined,
        () => undefined,
      );
  }
  return { ok: true, userId: row.user_id, tokenRowId: row.id };
}

/** `?limit=` clamped to 1..max, default `fallback`. */
export function clampLimit(raw: string | null, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

/** `?since=` as an ISO time, or null when absent or unreadable. */
export function parseSince(raw: string | null): string | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export const PLAN_COLUMNS =
  "plan_id, instrument, market, timeframe, direction, state, entry_trigger, invalidation, take_profit_1, take_profit_2, master_profit, approved_quantity, planned_dollar_risk, generated_at, expires_at, actual_entry_price, actual_entry_at, closed_at, close_reason, strategy_version, created_at, updated_at";

export interface ApiPlan {
  id: string;
  symbol: string;
  market: string;
  timeframe: string;
  direction: string;
  state: string;
  entry: number | null;
  stop: number | null;
  tp1: number | null;
  tp2: number | null;
  mtp: number | null;
  quantity: number | null;
  dollarRisk: number | null;
  generatedAt: string;
  expiresAt: string;
  filledPrice: number | null;
  filledAt: string | null;
  closedAt: string | null;
  closeReason: string | null;
  strategyVersion: string;
  updatedAt: string;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** One trade_plans row as the API shows it. Postgres numerics arrive as strings. */
export function toApiPlan(r: Record<string, unknown>): ApiPlan {
  return {
    id: String(r.plan_id),
    symbol: String(r.instrument),
    market: String(r.market),
    timeframe: String(r.timeframe),
    direction: String(r.direction),
    state: String(r.state),
    entry: num(r.entry_trigger),
    stop: num(r.invalidation),
    tp1: num(r.take_profit_1),
    tp2: num(r.take_profit_2),
    mtp: num(r.master_profit),
    quantity: num(r.approved_quantity),
    dollarRisk: num(r.planned_dollar_risk),
    generatedAt: String(r.generated_at),
    expiresAt: String(r.expires_at),
    filledPrice: num(r.actual_entry_price),
    filledAt: (r.actual_entry_at as string | null) ?? null,
    closedAt: (r.closed_at as string | null) ?? null,
    closeReason: (r.close_reason as string | null) ?? null,
    strategyVersion: String(r.strategy_version),
    updatedAt: String(r.updated_at),
  };
}

export const ALERT_COLUMNS = "id, symbol, verdict, title, body, created_at";

export interface ApiAlert {
  id: string;
  symbol: string;
  kind: string;
  title: string;
  body: string;
  createdAt: string;
}

export function toApiAlert(r: Record<string, unknown>): ApiAlert {
  return {
    id: String(r.id),
    symbol: String(r.symbol),
    kind: String(r.verdict),
    title: String(r.title),
    body: String(r.body),
    createdAt: String(r.created_at),
  };
}
