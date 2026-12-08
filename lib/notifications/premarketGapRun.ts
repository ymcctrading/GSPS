/**
 * GSPS — runs the premarket gap notice (`premarketGap.ts`) for the members
 * who would care: those watching a symbol (watchlist or open monitor) or
 * holding a resting order on it. Called by the morning's existing runs
 * (`/api/market-scan`'s premarket run, `/api/intraday-scan`'s first run,
 * `/api/pre-open-lines`); does nothing outside 7:30 to 9:30 AM New York time
 * on a trading day. Server only.
 *
 * Reads: the audience's symbols, their standing plans (`loadDailyPlans`, as
 * the pre-open notice reads them), the latest lists' resting, expired and
 * retired flags, today's 5-minute premarket bars from 4:00 AM in one batched
 * request per 100 symbols, and the prior session's daily close. Writes the
 * bell and one push a member, both gated by tier as the session's line
 * notices are, by push setting, score floor and quiet hours, and both
 * deduplicated once a New York day per symbol, side and kind. Never email.
 *
 * Cost: a few database reads and two vendor requests per 100 watched
 * symbols, run after the calling route has answered (`after()`), so no scan
 * waits on it.
 */

import { after } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { MarketDataProvider } from "@/lib/data/provider";
import { syntheticDataRefusal } from "@/lib/data/feed-mode";
import { availableBars, resolveFeedPolicy } from "@/lib/data/timeliness";
import { getUserEntitlementPolicy } from "@/lib/entitlements/policy";
import { inQuietHours } from "@/lib/entitlements/delivery";
import { etDateKey } from "@/lib/market/session";
import { isCryptoSymbol } from "@/lib/market/cryptoSymbol";
import { chooseSweepBasis } from "@/lib/scan/universeSweep";
import { loadDailyPlans } from "@/lib/scanner/dailyPlans";
import { completedDailyBars } from "@/lib/scanner/priorClose";
import type { DailyPlanLevels } from "@/lib/scanner/intraday";
import { checkNotificationFreshness } from "@/lib/notifications/freshness";
import { sendPushToProfile, vapidConfig } from "@/lib/notifications/web-push";
import {
  inPremarketGapWindow,
  premarketGapBellRow,
  premarketGapEvidence,
  premarketGapHash,
  premarketGapPushMessage,
  premarketPrice,
  premarketStart,
  readPremarketGaps,
  type PremarketGap,
} from "@/lib/notifications/premarketGap";
import type { Bar } from "@/lib/types";

const CHUNK = 100;
/** Calendar days of daily bars read for the prior close: enough across a long weekend. */
const HISTORY_DAYS = 10;
const RESTING_ORDER = ["new", "accepted", "pending_new", "held"];

export interface PremarketGapRunResult {
  skipped?: string;
  symbols?: number;
  gaps?: number;
  bell?: number;
  push?: number;
}

/** Line notices reach members with intraday access, as the session's do. */
function hasLineNotices(policy: { intradayScansEnabled: boolean; proIntradayModuleEnabled: boolean }): boolean {
  return policy.intradayScansEnabled || policy.proIntradayModuleEnabled;
}

/** Members per symbol: watchlist items, open monitors and resting orders. */
export async function loadGapAudience(service: SupabaseClient): Promise<Map<string, Set<string>>> {
  const audience = new Map<string, Set<string>>();
  const add = (profile: string | null | undefined, symbol: string | null | undefined) => {
    if (!profile || !symbol) return;
    const s = symbol.toUpperCase();
    if (isCryptoSymbol(s)) return;
    const set = audience.get(profile) ?? new Set<string>();
    set.add(s);
    audience.set(profile, set);
  };
  // Every row, page by page: the API answers at most 1,000 rows a request, and
  // open monitors alone ran to 4,361 on 2026-12-08.
  const [items, monitors, orders] = await Promise.all([
    readAllRows<{ symbol: string; watchlists: { user_id: string } | { user_id: string }[] }>((f, t) =>
      service.from("watchlist_items").select("id, symbol, watchlists!inner(user_id)").order("id").range(f, t),
    ),
    readAllRows<{ profile_id: string; symbol: string }>((f, t) =>
      service.from("active_monitors").select("id, profile_id, symbol").in("state", ["WATCH", "EXECUTE"]).order("id").range(f, t),
    ),
    readAllRows<{ user_id: string; symbol: string }>((f, t) =>
      service.from("orders").select("id, user_id, symbol").in("status", RESTING_ORDER).order("id").range(f, t),
    ),
  ]);
  for (const row of items) {
    const owners = Array.isArray(row.watchlists) ? row.watchlists : [row.watchlists];
    for (const o of owners) add(o?.user_id, row.symbol);
  }
  for (const row of monitors) add(row.profile_id, row.symbol);
  for (const row of orders) add(row.user_id, row.symbol);
  return audience;
}

const PAGE = 1000;

/** Every row of a query, a page at a time. A failed page throws, so a partial audience is never read as whole. */
export async function readAllRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return out;
  }
}

/** The latest lists' resting, expired and retired flags, and each symbol's best score. */
async function readListFlags(service: SupabaseClient, symbols: string[]): Promise<{ skip: Set<string>; scores: Map<string, number> }> {
  const skip = new Set<string>();
  const scores = new Map<string, number>();
  const { data: latest } = await service.from("daily_scans").select("scan_date").order("scan_date", { ascending: false }).limit(1).maybeSingle();
  if (!latest?.scan_date) return { skip, scores };
  for (let i = 0; i < symbols.length; i += CHUNK) {
    const { data } = await service
      .from("daily_scans")
      .select("symbol, score, output_state, detail")
      .eq("scan_date", latest.scan_date)
      .in("symbol", symbols.slice(i, i + CHUNK));
    for (const r of (data ?? []) as { symbol: string; score: number | string | null; output_state: string | null; detail: Record<string, unknown> | null }[]) {
      if (r.output_state !== "Execute" && r.output_state !== "Watch") continue;
      const d = r.detail ?? {};
      if (d.resting === true || d.planExpired === true || d.retired === true) skip.add(r.symbol);
      const s = Number(r.score);
      if (Number.isFinite(s)) scores.set(r.symbol, Math.max(scores.get(r.symbol) ?? 0, s));
    }
  }
  return { skip, scores };
}

/**
 * Reads, decides and delivers the morning's premarket gap notices. Never
 * throws: a failure is logged and reported in the result.
 */
export async function runPremarketGapCheck(
  service: SupabaseClient,
  provider: MarketDataProvider,
  now: Date = new Date(),
  opts: { force?: boolean; dry?: boolean } = {},
): Promise<PremarketGapRunResult & { list?: PremarketGap[] }> {
  try {
    if (!opts.force && !inPremarketGapWindow(now)) return { skipped: "outside 7:30-9:30 AM ET on a trading day" };
    if (syntheticDataRefusal("send the premarket gap notice", provider)) return { skipped: "no market feed" };
    if (!provider.fetchBarsBatch) return { skipped: "provider has no batched bars" };

    const audience = await loadGapAudience(service);
    const symbols = [...new Set([...audience.values()].flatMap((s) => [...s]))].sort();
    if (symbols.length === 0) return { symbols: 0, gaps: 0 };

    const sweepBasis = await chooseSweepBasis(service, now).catch(() => null);
    const plans = new Map<string, DailyPlanLevels>();
    for (let i = 0; i < symbols.length; i += CHUNK) {
      const chunk = await loadDailyPlans(service, symbols.slice(i, i + CHUNK), null, { sweepBasis }).catch(() => new Map<string, DailyPlanLevels>());
      for (const [k, v] of chunk) plans.set(k, v);
    }
    if (plans.size === 0) return { symbols: symbols.length, gaps: 0 };
    const planned = [...plans.keys()];

    const feed = resolveFeedPolicy({ assetClass: "us_equity", isLive: provider.isLive, source: provider.name });
    const [intraday, daily] = await Promise.all([
      // The end sits past the feed's delay, as every equity chart read does
      // (`lib/data/provider.ts`); `availableBars` below is the binding check.
      provider.fetchBarsBatch(planned, "5Min", premarketStart(now), new Date(now.getTime() - feed.contractualDelayMs - 60_000), "us_equity"),
      provider.fetchBarsBatch(planned, "1Day", new Date(now.getTime() - HISTORY_DAYS * 86_400_000), null, "us_equity"),
    ]);
    const today = etDateKey(now);
    const prices = new Map<string, { price: number; at: string }>();
    const prevCloses = new Map<string, number>();
    for (const symbol of planned) {
      const usable = availableBars(intraday.get(symbol) ?? ([] as Bar[]), {
        timeframe: "5Min",
        assetClass: "us_equity",
        delayMs: feed.contractualDelayMs,
        evaluatedAt: now,
      });
      const read = premarketPrice(usable, now);
      if (read) prices.set(symbol, read);
      const done = completedDailyBars(daily.get(symbol) ?? [], today, false);
      const last = done[done.length - 1];
      if (last && last.c > 0) prevCloses.set(symbol, last.c);
    }

    const { skip, scores } = await readListFlags(service, planned);
    const gaps = readPremarketGaps(plans, prices, prevCloses, skip);
    if (opts.dry || gaps.length === 0) return { symbols: planned.length, gaps: gaps.length, list: gaps };

    const deliverable = (g: PremarketGap, at: Date) =>
      checkNotificationFreshness(premarketGapEvidence(g, { evaluatedAt: now, feed: feed.entitlement, delayMs: feed.contractualDelayMs }), at)
        .disposition !== "suppress";

    const sessionKey = today;
    let bell = 0;
    let push = 0;
    const pushOn = vapidConfig() !== null;
    const { data: prefRows } = pushOn
      ? await service.from("notification_preferences").select("user_id, push_enabled, min_score, quiet_hours_enabled")
      : { data: [] };
    const prefs = new Map(
      ((prefRows ?? []) as { user_id: string; push_enabled: boolean | null; min_score: number | null; quiet_hours_enabled: boolean | null }[]).map((p) => [p.user_id, p]),
    );

    for (const [profileId, watched] of audience) {
      const mine = gaps.filter((g) => watched.has(g.symbol));
      if (mine.length === 0) continue;
      try {
        const policy = await getUserEntitlementPolicy(service, profileId);
        if (!hasLineNotices(policy)) continue;
        bell += await writeBell(service, profileId, mine.filter((g) => deliverable(g, new Date())), today, now);
        const p = prefs.get(profileId);
        if (pushOn && p?.push_enabled) push += await sendPush(service, profileId, mine, scores, p, deliverable, sessionKey);
      } catch (err) {
        console.error("[premarket-gap] member skipped:", err);
      }
    }
    return { symbols: planned.length, gaps: gaps.length, bell, push };
  } catch (err) {
    console.error("[premarket-gap] run failed:", err);
    return { skipped: `failed: ${String(err)}` };
  }
}

async function writeBell(service: SupabaseClient, profileId: string, gaps: PremarketGap[], today: string, now: Date): Promise<number> {
  if (gaps.length === 0) return 0;
  const rows = gaps.map(premarketGapBellRow);
  const since = new Date(now.getTime() - 30 * 3600_000).toISOString();
  const { data: recent, error } = await service
    .from("in_app_notifications")
    .select("title, created_at")
    .eq("profile_id", profileId)
    .eq("verdict", "Intraday")
    .gte("created_at", since)
    .in("title", rows.map((r) => r.title));
  if (error) return 0;
  const seen = new Set(((recent ?? []) as { title: string; created_at: string }[]).filter((r) => etDateKey(new Date(r.created_at)) === today).map((r) => r.title));
  const due = rows.filter((r) => !seen.has(r.title));
  if (due.length === 0) return 0;
  const { error: insertError } = await service.from("in_app_notifications").insert(due.map((r) => ({ profile_id: profileId, transition_id: null, ...r })));
  if (insertError) {
    console.error("[premarket-gap] bell insert failed:", insertError.message);
    return 0;
  }
  return due.length;
}

async function sendPush(
  service: SupabaseClient,
  profileId: string,
  gaps: PremarketGap[],
  scores: Map<string, number>,
  p: { min_score: number | null; quiet_hours_enabled: boolean | null },
  deliverable: (g: PremarketGap, at: Date) => boolean,
  sessionKey: string,
): Promise<number> {
  const minScore = p.min_score ?? 5;
  // A protective notice (a stop gapped through) is never held back by the
  // score floor; an entry gap is, as the session's notices are. A plan read
  // only from a monitor or the sweep has no list score and is not held back.
  const mine = gaps.filter((g) => g.kind === "stop" || (scores.get(g.symbol) ?? minScore) >= minScore);
  if (mine.length === 0) return 0;
  if (p.quiet_hours_enabled && (await inQuietHours(service, profileId))) return 0;
  const hashes = mine.map((g) => premarketGapHash(g, sessionKey));
  const { data: logged, error } = await service
    .from("notification_log")
    .select("signal_hash")
    .eq("user_id", profileId)
    .eq("channel", "push")
    .in("signal_hash", hashes);
  // An unread log counts as sent, so a failed read never repeats the morning.
  if (error) return 0;
  const done = new Set(((logged ?? []) as { signal_hash: string }[]).map((r) => r.signal_hash));
  const at = new Date();
  const due = mine.filter((g) => !done.has(premarketGapHash(g, sessionKey)) && deliverable(g, at));
  if (due.length === 0) return 0;
  const result = await sendPushToProfile(service, profileId, premarketGapPushMessage(due, sessionKey));
  if (!result.success && result.skipped) return 0;
  const stamp = new Date().toISOString();
  const { error: logError } = await service.from("notification_log").insert(
    due.map((g) => ({
      user_id: profileId,
      symbol: g.symbol,
      direction: g.direction === "up" ? "bullish" : "bearish",
      score: Math.max(0, Math.min(9, Math.round(scores.get(g.symbol) ?? 0))),
      channel: "push",
      status: result.success ? "sent" : "failed",
      recipient: null,
      triggered_at: stamp,
      sent_at: result.success ? stamp : null,
      failed_at: result.success ? null : stamp,
      error_message: result.success ? null : (result.error ?? null),
      signal_hash: premarketGapHash(g, sessionKey),
    })),
  );
  if (logError) console.error("[premarket-gap] could not log push:", logError.message);
  return result.success ? 1 : 0;
}

/**
 * Schedules the check after the calling route's response (`after()`), so no
 * scan waits on it. Outside the window it returns at once and reads nothing.
 * Each of the morning's runs calls it; deduplication keeps one notice a day.
 */
export function schedulePremarketGapCheck(caller: string, now: Date = new Date()): void {
  if (!inPremarketGapWindow(now)) return;
  const run = async () => {
    const [{ createServiceClient }, { getMarketDataProvider }] = await Promise.all([
      import("@/lib/supabase/server"),
      import("@/lib/data/provider"),
    ]);
    const result = await runPremarketGapCheck(createServiceClient(), getMarketDataProvider(), now);
    console.info(`[premarket-gap] via ${caller}:`, JSON.stringify(result));
  };
  try {
    after(run);
  } catch {
    void run();
  }
}
