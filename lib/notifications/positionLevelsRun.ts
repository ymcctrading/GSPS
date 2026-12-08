/**
 * GSPS — runs the open-trade level notices (`positionLevels.ts`). Server only.
 *
 * Reads every open trade the exit managers hold (`protocol_exits` working,
 * not merged into another line), the newest 5-minute bar of each symbol that
 * the feed's delay has released (`availableBars`; equities only in the
 * regular session, crypto at any hour), and writes the bell and one push a
 * member, deduplicated once a New York day per trade, level and state through
 * `notification_log`. Never email.
 *
 * Quiet hours: every level notice is the member's own money moving and is
 * pushed whatever the quiet hours, as every "Your trade" notice is
 * (`keyNotice.ts`). (Holding a target notice for the end of quiet hours would
 * need a delivery queue; the daily dedupe would otherwise drop it.)
 *
 * Called after the response (`after()`) of the intraday scan's system runs and
 * the price-alert sweep (both 13-21 UTC on weekdays today, so crypto trades
 * are read only then), so no scan waits on it. Cost: one database read of the
 * open trades, one batched bar read per asset class, and the log reads.
 */

import { after } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { MarketDataProvider } from "@/lib/data/provider";
import { syntheticDataRefusal } from "@/lib/data/feed-mode";
import { availableBars, resolveFeedPolicy } from "@/lib/data/timeliness";
import { isCryptoSymbol } from "@/lib/market/cryptoSymbol";
import { equitySession, etDateKey } from "@/lib/market/session";
import { readAllRows } from "@/lib/supabase/readAllRows";
import { checkNotificationFreshness } from "@/lib/notifications/freshness";
import { sendPushToProfile, vapidConfig } from "@/lib/notifications/web-push";
import {
  positionLevelBellRow,
  positionLevelEvidence,
  positionLevelHash,
  positionLevelPushMessage,
  readPositionLevels,
  type OpenTrade,
  type PositionLevelNotice,
} from "@/lib/notifications/positionLevels";
import type { AssetClass, Bar } from "@/lib/types";

const BAR_MINUTES = 5;
/** How far back the 5-minute read starts: enough to hold the latest released bar. */
const LOOKBACK_MS = 2 * 3600_000;
/** The bars whose range counts for "reached": the gap between the calling runs, with a bar to spare. */
const RANGE_WINDOW_MS = 20 * 60_000;

interface ExitRow {
  id: string;
  user_id: string;
  symbol: string;
  side: string;
  entry_price: number | string | null;
  stop_loss: number | string | null;
  applied_stop: number | string | null;
  take_profit_1: number | string | null;
  master_profit: number | string | null;
  take_profit_2?: number | string | null;
}

const num = (x: unknown): number | null => {
  const n = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** An exit row as an open trade, or null when it lacks an entry or a stop. Pure. */
export function toOpenTrade(row: ExitRow): OpenTrade | null {
  const side = row.side === "long" || row.side === "short" ? row.side : null;
  const entry = num(row.entry_price);
  const applied = num(row.applied_stop);
  const first = num(row.stop_loss);
  const stop = applied ?? first;
  if (!side || entry == null || stop == null) return null;
  return {
    id: row.id,
    userId: row.user_id,
    symbol: row.symbol.toUpperCase(),
    side,
    entry,
    stop,
    stopMoved: applied != null && first != null && applied !== first,
    tp1: num(row.take_profit_1),
    // TP2 is read once the exit rows carry it (the scale-out exit work).
    tp2: num(row.take_profit_2),
    mtp: num(row.master_profit),
  };
}

export interface PositionLevelRunResult {
  skipped?: string;
  trades?: number;
  notices?: number;
  bell?: number;
  push?: number;
}

export async function runPositionLevelCheck(
  service: SupabaseClient,
  provider: MarketDataProvider,
  now: Date = new Date(),
): Promise<PositionLevelRunResult> {
  try {
    if (syntheticDataRefusal("send open-trade level notices", provider)) return { skipped: "no market feed" };
    if (!provider.fetchBarsBatch) return { skipped: "provider has no batched bars" };
    const rows = await readAllRows<ExitRow>((f, t) =>
      service.from("protocol_exits").select("*").eq("status", "working").is("merged_into", null).order("id").range(f, t),
    );
    const trades = rows.map(toOpenTrade).filter((t): t is OpenTrade => t !== null);
    const equityOpen = equitySession(now) === "regular";
    const live = trades.filter((t) => isCryptoSymbol(t.symbol) || equityOpen);
    if (live.length === 0) return { trades: trades.length, notices: 0 };

    const reads = new Map<string, { price: number; at: string; high: number; low: number }>();
    const policies = new Map<AssetClass, ReturnType<typeof resolveFeedPolicy>>();
    for (const assetClass of ["us_equity", "crypto"] as const) {
      const symbols = [...new Set(live.filter((t) => isCryptoSymbol(t.symbol) === (assetClass === "crypto")).map((t) => t.symbol))];
      if (symbols.length === 0) continue;
      const feed = resolveFeedPolicy({ assetClass, isLive: provider.isLive, source: provider.name });
      policies.set(assetClass, feed);
      const end = new Date(now.getTime() - feed.contractualDelayMs - 60_000);
      const bars = await provider.fetchBarsBatch(symbols, "5Min", new Date(now.getTime() - LOOKBACK_MS), end, assetClass);
      for (const symbol of symbols) {
        const usable = availableBars(bars.get(symbol) ?? ([] as Bar[]), { timeframe: "5Min", assetClass, delayMs: feed.contractualDelayMs, evaluatedAt: now });
        const last = usable[usable.length - 1];
        if (last && last.c > 0 && Number.isFinite(last.c)) {
          // "Reached" reads the range of every released bar since the run
          // before could have (the calling runs are at most 15 minutes apart),
          // so a touch between runs is not missed; the daily dedupe keeps it
          // to one notice.
          const lastAt = Date.parse(last.t);
          const recent = usable.filter((b) => Date.parse(b.t) > lastAt - RANGE_WINDOW_MS && Number.isFinite(b.h) && Number.isFinite(b.l));
          const high = Math.max(last.c, ...recent.map((b) => b.h));
          const low = Math.min(last.c, ...recent.map((b) => b.l));
          reads.set(symbol, { price: last.c, high, low, at: new Date(lastAt + BAR_MINUTES * 60_000).toISOString() });
        }
      }
    }

    const notices = live.flatMap((t) => readPositionLevels(t, reads.get(t.symbol) ?? null));
    if (notices.length === 0) return { trades: trades.length, notices: 0 };

    const sessionKey = etDateKey(now);
    const deliverable = (n: PositionLevelNotice, at: Date): boolean => {
      const feed = policies.get(isCryptoSymbol(n.symbol) ? "crypto" : "us_equity");
      if (!feed) return false;
      return (
        checkNotificationFreshness(
          positionLevelEvidence(n, { evaluatedAt: now, feed: feed.entitlement, delayMs: feed.contractualDelayMs, barMinutes: BAR_MINUTES }),
          at,
        ).disposition !== "suppress"
      );
    };

    const byUser = new Map<string, PositionLevelNotice[]>();
    for (const n of notices) byUser.set(n.userId, [...(byUser.get(n.userId) ?? []), n]);
    const pushOn = vapidConfig() !== null;
    const pushUsers = new Set<string>();
    if (pushOn) {
      const prefs = await readAllRows<{ user_id: string; push_enabled: boolean | null }>((f, t) =>
        service.from("notification_preferences").select("user_id, push_enabled").in("user_id", [...byUser.keys()]).order("user_id").range(f, t),
      ).catch(() => []);
      for (const p of prefs) if (p.push_enabled) pushUsers.add(p.user_id);
    }

    let bell = 0;
    let push = 0;
    for (const [userId, mine] of byUser) {
      try {
        const hashes = mine.map((n) => positionLevelHash(n, sessionKey));
        const { data: logged, error } = await service.from("notification_log").select("signal_hash").eq("user_id", userId).in("signal_hash", hashes);
        // An unread log counts as sent, so a failed read never repeats a notice.
        if (error) continue;
        const done = new Set(((logged ?? []) as { signal_hash: string }[]).map((r) => r.signal_hash));
        const at = new Date();
        const due = mine.filter((n) => !done.has(positionLevelHash(n, sessionKey)) && deliverable(n, at));
        if (due.length === 0) continue;

        const { error: bellError } = await service.from("in_app_notifications").insert(due.map((n) => ({ profile_id: userId, transition_id: null, ...positionLevelBellRow(n) })));
        if (bellError) console.error("[position-levels] bell insert failed:", bellError.message);
        else bell += due.length;

        let pushed = false;
        let attempted = false;
        let pushError: string | null = null;
        if (pushUsers.has(userId)) {
          attempted = true;
          const result = await sendPushToProfile(service, userId, positionLevelPushMessage(due, sessionKey));
          pushed = result.success;
          pushError = result.success ? null : (result.error ?? null);
          if (result.success) push += 1;
        }
        // One log row a notice: the bell is written, so the notice is told
        // whether or not a push went out.
        const stamp = new Date().toISOString();
        const { error: logError } = await service.from("notification_log").insert(
          due.map((n) => ({
            user_id: userId,
            symbol: n.symbol,
            direction: n.side === "long" ? "bullish" : "bearish",
            score: 0,
            channel: "push",
            // Bell only (push off, quiet hours, or none attempted) is "skipped",
            // not a failure.
            status: pushed ? "sent" : attempted ? "failed" : "skipped",
            recipient: null,
            triggered_at: stamp,
            sent_at: pushed ? stamp : null,
            failed_at: !pushed && attempted ? stamp : null,
            error_message: pushed ? null : attempted ? (pushError ?? "push failed") : "bell only",
            signal_hash: positionLevelHash(n, sessionKey),
          })),
        );
        if (logError) console.error("[position-levels] could not log:", logError.message);
      } catch (err) {
        console.error("[position-levels] member skipped:", err);
      }
    }
    return { trades: trades.length, notices: notices.length, bell, push };
  } catch (err) {
    console.error("[position-levels] run failed:", err);
    return { skipped: `failed: ${String(err)}` };
  }
}

/** Runs the check after the calling route's response, so no scan waits on it. */
export function schedulePositionLevelCheck(caller: string, now: Date = new Date()): void {
  const run = async () => {
    const [{ createServiceClient }, { getMarketDataProvider }] = await Promise.all([import("@/lib/supabase/server"), import("@/lib/data/provider")]);
    const result = await runPositionLevelCheck(createServiceClient(), getMarketDataProvider(), now);
    console.info(`[position-levels] via ${caller}:`, JSON.stringify(result));
  };
  try {
    after(run);
  } catch {
    void run();
  }
}
