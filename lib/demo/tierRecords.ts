/**
 * Stage 1 records for the four tier paper accounts (owner, 2026-12-23):
 * every run's result, every fill with what was known at the time, and every
 * closed trade with its excursions and modeled costs (migration 0174). The
 * tables are append-only and server-only.
 *
 * Nothing here places, changes or closes anything, and a failure to record
 * never stops a run: each is logged, and the nightly reconciliation and the
 * run check report what is missing.
 *
 * Trades are grouped by `rules_hash`, the frozen rules in force when the order
 * was made. A change of rules starts a new sample; results are never pooled
 * across two. Trades entered before the first sample are not recorded.
 *
 * Basis: 1. The method keeps a full record of every trade, taken and refused
 * (private full text). 2. Cycles: no periodicity claim. 3. Cause and Effect:
 * each result is kept beside the plan and conditions that produced it.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { STRATEGY_REGISTRY } from "@/lib/automation/strategyRegistry";
import { STORED_STRATEGY_VERSION } from "@/lib/backtest/publicVersion";
import { fetchSnapshot } from "@/lib/data/alpaca";
import { getMarketDataProvider } from "@/lib/data/provider";
import { listPracticeAccounts } from "@/lib/demo/practice";
import { TIER_PAPER_FIGURES } from "@/lib/demo/tierFigures";
import { getEntitlementPolicy } from "@/lib/entitlements/policy";
import { resolveGannRulePrefs } from "@/lib/gann/traderPrefs";
import { DEFAULT_GUIDED_POLICY, resolveGuidedCaps } from "@/lib/guided/config";
import { barSession, etDateKey, etParts } from "@/lib/market/session";
import { DAILY_LOSS_LIMIT_PCT } from "@/lib/risk/dailyLossLimit";
import type { PlatformTier } from "@/lib/tiers";
import { EXECUTION_TIMEFRAME } from "@/lib/timeframe";
import { DEFAULT_COST_PER_SHARE_USD } from "@/lib/trade/friction";
import { PROFIT_LOCK_ATR_SESSIONS, PROFIT_LOCK_KEEP, PROFIT_LOCK_MIN_ABOVE_FILL } from "@/lib/trade/profit-lock";
import { LIVE_EXIT_RULE } from "@/lib/trade/protocol-exit";
import type { AssetClass, Bar } from "@/lib/types";

export type TierRunEngine = "guided" | "portfolio_manager";
export type TierRunOutcome = "traded" | "no_trade" | "blocked" | "not_run" | "error";

const warn = (what: string, message: string) => console.error(`[tier-records] ${what}: ${message}`);
const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

/* ------------------------------------------------------------------ rules */

/** Everything that decides what this account trades and how much. */
export async function readTierRules(service: SupabaseClient, userId: string, tier: PlatformTier): Promise<Record<string, unknown>> {
  const [settings, manager, account] = await Promise.all([
    service.from("settings").select("prefs").eq("user_id", userId).maybeSingle(),
    service
      .from("user_automation_profiles")
      .select("is_automation_enabled, risk_profile, directional_bias, volatility_trigger_type, volatility_trigger_value, max_trade_dollars")
      .eq("user_id", userId)
      .maybeSingle(),
    service.from("paper_accounts").select("starting_cash").eq("user_id", userId).maybeSingle(),
  ]);
  const failed = settings.error ?? manager.error ?? account.error;
  if (failed) throw new Error(failed.message);
  const prefs = (settings.data as { prefs?: unknown } | null)?.prefs ?? null;
  const tradeRules = resolveGannRulePrefs(prefs);
  return {
    tier,
    strategyVersion: STORED_STRATEGY_VERSION,
    // Which strategies may be traded, each with its code's own hash.
    strategies: STRATEGY_REGISTRY,
    executionTimeframe: EXECUTION_TIMEFRAME,
    exitRule: LIVE_EXIT_RULE,
    // The raised stop on the auto-trader's stock buys (lib/trade/profit-lock.ts).
    raisedStop: {
      start: getEntitlementPolicy(tier).profitLockStart,
      keep: PROFIT_LOCK_KEEP,
      minAboveFill: PROFIT_LOCK_MIN_ABOVE_FILL,
      atrSessions: PROFIT_LOCK_ATR_SESSIONS,
    },
    protectProfits: tradeRules.protectProfits,
    autoOrderRoundNumbers: tradeRules.autoOrderRoundNumbers,
    guidedPolicy: DEFAULT_GUIDED_POLICY,
    guidedCaps: resolveGuidedCaps(prefs),
    manager: manager.data ?? null,
    startingCash: num((account.data as { starting_cash?: unknown } | null)?.starting_cash),
    figures: TIER_PAPER_FIGURES[tier],
    dailyLossLimitPct: DAILY_LOSS_LIMIT_PCT,
  };
}

/** Keys sorted at every depth, so the same rules always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function rulesHashOf(rules: Record<string, unknown>): string {
  return createHash("sha256").update(canonical(rules)).digest("hex").slice(0, 16);
}

/** The hash in force, opening a new sample when the rules have changed. */
async function ensureTierSample(service: SupabaseClient, userId: string, tier: PlatformTier): Promise<string> {
  const rules = await readTierRules(service, userId, tier);
  const hash = rulesHashOf(rules);
  const { data, error } = await service
    .from("tier_paper_samples")
    .select("rules_hash")
    .eq("user_id", userId)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if ((data as { rules_hash?: string } | null)?.rules_hash === hash) return hash;
  const { error: insertError } = await service.from("tier_paper_samples").insert({ user_id: userId, tier, rules_hash: hash, rules });
  if (insertError) throw new Error(insertError.message);
  return hash;
}

/* ------------------------------------------------------------------- runs */

export interface TierRun {
  id: number | null;
}

/** Opens a run's record before anything trades. A run that dies leaves it unfinished, which the run check reports. */
export async function startTierRun(
  service: SupabaseClient,
  args: { tier: PlatformTier; userId: string | null; engine: TierRunEngine; now?: Date },
): Promise<TierRun> {
  const now = args.now ?? new Date();
  let rulesHash: string | null = null;
  try {
    if (args.userId) rulesHash = await ensureTierSample(service, args.userId, args.tier);
  } catch (err) {
    warn(`rules not read for ${args.tier}`, err instanceof Error ? err.message : String(err));
  }
  try {
    const { data, error } = await service
      .from("tier_paper_runs")
      .insert({
        user_id: args.userId,
        tier: args.tier,
        engine: args.engine,
        session_date: etDateKey(now),
        started_at: now.toISOString(),
        rules_hash: rulesHash,
      })
      .select("id")
      .maybeSingle();
    if (error) throw new Error(error.message);
    return { id: (data as { id?: number } | null)?.id ?? null };
  } catch (err) {
    warn(`run not opened for ${args.tier}`, err instanceof Error ? err.message : String(err));
    return { id: null };
  }
}

export async function finishTierRun(
  service: SupabaseClient,
  run: TierRun,
  done: { outcome: TierRunOutcome; reason?: string | null; result?: unknown },
): Promise<void> {
  if (run.id == null) return;
  try {
    const { error } = await service
      .from("tier_paper_runs")
      .update({ finished_at: new Date().toISOString(), outcome: done.outcome, reason: done.reason ?? null, result: done.result ?? null })
      .eq("id", run.id);
    if (error) throw new Error(error.message);
  } catch (err) {
    warn(`run ${run.id} not finished`, err instanceof Error ? err.message : String(err));
  }
}

/* ------------------------------------------------------------------ fills */

export interface MarketContext {
  spyClose: number | null;
  /** SPY's change over its last 20 completed sessions, in percent. */
  spyChange20Pct: number | null;
  spyTrend: "up" | "down" | null;
  /** Annualised volatility of those sessions' closes, in percent. */
  spyVolatility20Pct: number | null;
  /** No VIX feed exists on the free tier; SPY's own volatility stands beside it. */
  vix: null;
  minutesAfterMidnightEt: number;
  bid: number | null;
  ask: number | null;
  spread: number | null;
}

/** SPY's trend and volatility from sessions completed before `at` only. */
export function spyContext(dailyBars: readonly Bar[], at: Date): Pick<MarketContext, "spyClose" | "spyChange20Pct" | "spyTrend" | "spyVolatility20Pct"> {
  const day = etDateKey(at);
  const closes = dailyBars.filter((b) => etDateKey(new Date(b.t)) < day && b.c > 0).map((b) => b.c).slice(-21);
  if (closes.length < 21) return { spyClose: closes.at(-1) ?? null, spyChange20Pct: null, spyTrend: null, spyVolatility20Pct: null };
  const returns = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  const change = (closes[20] / closes[0] - 1) * 100;
  return {
    spyClose: closes[20],
    spyChange20Pct: round(change),
    spyTrend: change >= 0 ? "up" : "down",
    spyVolatility20Pct: round(Math.sqrt(variance * 252) * 100),
  };
}

const assetClassFor = (stored: string): AssetClass => (stored === "crypto" ? "crypto" : "us_equity");

interface SampleRow { rules_hash: string; started_at: string }
interface OrderRow {
  id: string; symbol: string; asset_class: string; side: string; qty: number | string; filled_qty: number | string | null;
  filled_avg_price: number | string | null; limit_price: number | string | null; stop_price: number | string | null;
  take_profit: number | string | null; master_profit: number | string | null; created_at: string; updated_at: string;
  exit_plan_id: string | null; source_plan_id: string | null; strategy_version: string | null;
}
interface ExitPlanRow {
  id: string; entry_order_id: string | null; stop_loss: number | string; take_profit_1: number | string; master_profit: number | string | null;
  applied_stop: number | string | null; applied_stop_reason: string | null; scale_out_fill_price: number | string | null;
  master_fill_price: number | string | null; runner_fill_price: number | string | null; lots: unknown; created_at: string;
  profit_lock?: unknown; stop_without_lock?: number | string | null;
}

/** The sample in force at a moment: the latest one opened by then. */
export function sampleAt(samples: readonly SampleRow[], at: string): SampleRow | null {
  const t = Date.parse(at);
  return [...samples].reverse().find((s) => Date.parse(s.started_at) <= t) ?? null;
}

/** What a guided run knew about an order it placed, by order id. */
export type GuidedSetups = ReadonlyMap<string, { plannedEntry: number; signalAt: string; setup: unknown }>;

async function rowsOf<T>(query: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []) as T[];
}

async function recordFills(
  service: SupabaseClient,
  userId: string,
  tier: PlatformTier,
  samples: SampleRow[],
  setups: GuidedSetups,
): Promise<number> {
  const orders = await rowsOf<OrderRow>(
    service
      .from("orders")
      .select("id, symbol, asset_class, side, qty, filled_qty, filled_avg_price, limit_price, stop_price, take_profit, master_profit, created_at, updated_at, exit_plan_id, source_plan_id, strategy_version")
      .eq("user_id", userId)
      .eq("mode", "paper")
      .eq("status", "filled")
      .gte("created_at", samples[0].started_at)
      .order("created_at", { ascending: false })
      .limit(200),
  );
  if (orders.length === 0) return 0;
  const known = new Set(
    (await rowsOf<{ order_id: string }>(service.from("tier_paper_fills").select("order_id").in("order_id", orders.map((o) => o.id)))).map((r) => r.order_id),
  );
  const fresh = orders.filter((o) => !known.has(o.id));
  if (fresh.length === 0) return 0;

  const planIds = fresh.map((o) => o.source_plan_id).filter((id): id is string => id != null);
  const [exits, plans] = await Promise.all([
    rowsOf<ExitPlanRow>(service.from("protocol_exits").select("*").eq("user_id", userId).in("entry_order_id", fresh.map((o) => o.id))),
    planIds.length === 0
      ? Promise.resolve([])
      : rowsOf<Record<string, unknown>>(service.from("trade_plans").select("*").eq("user_id", userId).in("plan_id", planIds)),
  ]);
  const exitBy = new Map(exits.map((e) => [e.entry_order_id, e]));
  const planBy = new Map(plans.map((p) => [String(p.plan_id), p]));

  const provider = getMarketDataProvider();
  const spy = await provider
    .fetchBars("SPY", "1Day", new Date(Date.now() - 45 * 86_400_000), new Date(), "us_equity")
    .catch((): Bar[] => []);

  let recorded = 0;
  for (const order of fresh) {
    const sample = sampleAt(samples, order.created_at);
    if (!sample) continue;
    const exit = exitBy.get(order.id);
    const plan = order.source_plan_id ? planBy.get(order.source_plan_id) : undefined;
    const guided = setups.get(order.id);
    const filledAt = exit?.created_at ?? order.updated_at;
    // A quote read now says nothing about a fill long past.
    const quoted = order.asset_class !== "option" && Date.now() - Date.parse(filledAt) < 5 * 60_000
      ? await fetchSnapshot(order.symbol, assetClassFor(order.asset_class)).then((s) => s.alertQuote).catch(() => null)
      : null;
    const bid = quoted?.bid ?? null;
    const ask = quoted?.ask ?? null;
    const context: MarketContext = {
      ...spyContext(spy, new Date(filledAt)),
      vix: null,
      minutesAfterMidnightEt: etParts(new Date(filledAt)).minutes,
      bid,
      ask,
      spread: bid != null && ask != null && ask >= bid ? round(ask - bid, 4) : null,
    };
    const { error } = await service.from("tier_paper_fills").upsert(
      {
        order_id: order.id,
        exit_plan_id: exit?.id ?? order.exit_plan_id,
        user_id: userId,
        tier,
        rules_hash: sample.rules_hash,
        strategy_version: order.strategy_version,
        symbol: order.symbol,
        asset_class: order.asset_class,
        side: order.side,
        qty: num(order.filled_qty) ?? num(order.qty),
        signal_at: guided?.signalAt ?? (plan ? String(plan.generated_at) : null),
        filled_at: filledAt,
        planned_entry: guided?.plannedEntry ?? num(plan?.entry_trigger) ?? num(order.limit_price),
        actual_entry: num(order.filled_avg_price),
        stop_loss: num(exit?.stop_loss) ?? num(order.stop_price),
        take_profit_1: num(exit?.take_profit_1) ?? num(order.take_profit),
        master_target: num(exit?.master_profit) ?? num(order.master_profit),
        setup: guided?.setup ?? (plan
          ? { signal: plan.signal_id, timeframe: plan.timeframe, entryKind: plan.entry_kind ?? null, regime: plan.regime, alignment: plan.alignment, confirmation: plan.entry_confirmation }
          : null),
        market_context: context,
      },
      { onConflict: "order_id", ignoreDuplicates: true },
    );
    if (error) throw new Error(error.message);
    recorded++;
  }
  return recorded;
}

/* ----------------------------------------------------------------- trades */

/**
 * The most a trade ran for and against its entry, in dollars a share. Reads
 * only bars that sit wholly inside the trade, with the entry and exit prices
 * themselves; a price on the entry's or the exit's own minute is not seen.
 */
export function excursions(args: { long: boolean; entry: number; exit: number | null; enteredAt: number; exitedAt: number; bars: readonly Bar[]; barMs: number }): { favorable: number; adverse: number } {
  let high = Math.max(args.entry, args.exit ?? args.entry);
  let low = Math.min(args.entry, args.exit ?? args.entry);
  for (const b of args.bars) {
    const start = Date.parse(b.t);
    if (start < args.enteredAt || start + args.barMs > args.exitedAt) continue;
    high = Math.max(high, b.h);
    low = Math.min(low, b.l);
  }
  const up = round(high - args.entry, 4);
  const down = round(args.entry - low, 4);
  return args.long ? { favorable: up, adverse: down } : { favorable: down, adverse: up };
}

/** A finer cause than the log's: which stop closed it, or which target. */
export function exitReasonOf(condition: string, exit: { stop: number | null; appliedStop: number | null } | null): string {
  if (condition !== "stop_loss" || !exit) return condition;
  const moved = exit.appliedStop != null && exit.stop != null && Math.abs(exit.appliedStop - exit.stop) > 0.005;
  return moved ? "moved_stop" : "initial_stop";
}

interface LogRow {
  id: string; symbol: string; asset_class: string; direction: string; quantity: number | string; entry_timestamp: string; entry_price: number | string;
  exit_timestamp: string; exit_price: number | string | null; profit_loss_dollars: number | string | null; exit_condition: string;
  exit_plan_id: string | null; strategy_version: string | null;
}

/** How long after its exit a trade is recorded. */
const SETTLE_MS = 20 * 60_000;

async function recordClosedTrades(service: SupabaseClient, userId: string, tier: PlatformTier, samples: SampleRow[]): Promise<number> {
  const logs = await rowsOf<LogRow>(
    service
      .from("trade_logs")
      .select("id, symbol, asset_class, direction, quantity, entry_timestamp, entry_price, exit_timestamp, exit_price, profit_loss_dollars, exit_condition, exit_plan_id, strategy_version")
      .eq("user_id", userId)
      .eq("mode", "paper")
      .not("exit_timestamp", "is", null)
      .gte("entry_timestamp", samples[0].started_at)
      // Settled first, so the trade's last minutes are in its bars.
      .lte("exit_timestamp", new Date(Date.now() - SETTLE_MS).toISOString())
      .order("exit_timestamp", { ascending: false })
      .limit(200),
  );
  if (logs.length === 0) return 0;
  const known = new Set(
    (await rowsOf<{ trade_log_id: string }>(service.from("tier_paper_trades").select("trade_log_id").in("trade_log_id", logs.map((l) => l.id)))).map((r) => r.trade_log_id),
  );
  const fresh = logs.filter((l) => !known.has(l.id));
  if (fresh.length === 0) return 0;

  const planIds = fresh.map((l) => l.exit_plan_id).filter((id): id is string => id != null);
  const [exits, fills] = planIds.length === 0
    ? [[], []]
    : await Promise.all([
        rowsOf<ExitPlanRow>(service.from("protocol_exits").select("*").eq("user_id", userId).in("id", planIds)),
        // Newest first, so the map keeps the oldest: a line's own entry, not a later add.
        rowsOf<{ id: number; exit_plan_id: string; rules_hash: string; strategy_version: string | null; planned_entry: number | string | null; stop_loss: number | string | null }>(
          service.from("tier_paper_fills").select("id, exit_plan_id, rules_hash, strategy_version, planned_entry, stop_loss").in("exit_plan_id", planIds).order("filled_at", { ascending: false }),
        ),
      ]);
  const exitBy = new Map(exits.map((e) => [e.id, e]));
  const fillBy = new Map(fills.map((f) => [f.exit_plan_id, f]));

  const provider = getMarketDataProvider();
  let recorded = 0;
  for (const log of fresh) {
    const exit = log.exit_plan_id ? exitBy.get(log.exit_plan_id) : undefined;
    const fill = log.exit_plan_id ? fillBy.get(log.exit_plan_id) : undefined;
    const rulesHash = fill?.rules_hash ?? sampleAt(samples, log.entry_timestamp)?.rules_hash;
    const entry = num(log.entry_price);
    const gross = num(log.profit_loss_dollars);
    const qty = num(log.quantity);
    if (!rulesHash || entry == null || gross == null || qty == null) {
      warn(`trade ${log.id} not recorded`, "its log is incomplete");
      continue;
    }
    const enteredAt = Date.parse(log.entry_timestamp);
    const exitedAt = Date.parse(log.exit_timestamp);
    const option = log.asset_class === "option";
    const asset = assetClassFor(log.asset_class);
    // Minute bars for a short trade; the execution bar for a long one.
    const minute = exitedAt - enteredAt <= 5 * 86_400_000;
    const bars = option
      ? null
      : await provider
          .fetchBars(log.symbol, minute ? "1Min" : "15Min", new Date(enteredAt), new Date(exitedAt), asset)
          .then((all) => all.filter((b) => asset === "crypto" || barSession(b.t, asset) === "regular"))
          .catch(() => null);
    const long = log.direction === "buy";
    const exitPrice = num(log.exit_price);
    // Not recorded without its bars unless they are still missing days later:
    // the table is append-only, so a passing data error must not blank a trade.
    if (bars == null && !option && Date.now() - exitedAt < 3 * 86_400_000) {
      warn(`trade ${log.id} waits`, "its bars could not be read");
      continue;
    }
    const run = bars ? excursions({ long, entry, exit: exitPrice, enteredAt, exitedAt, bars, barMs: minute ? 60_000 : 900_000 }) : null;
    // The stop as recorded at the fill: the plan's own row may move later.
    const stop = num(fill?.stop_loss) ?? num(exit?.stop_loss);
    const appliedStop = num(exit?.applied_stop);
    const cost = option ? null : round(DEFAULT_COST_PER_SHARE_USD * qty);
    const net = cost == null ? null : round(gross - cost);
    const risk = stop == null ? 0 : Math.abs(entry - stop) * qty;
    const { error } = await service.from("tier_paper_trades").upsert(
      {
        trade_log_id: log.id,
        fill_id: fill?.id ?? null,
        user_id: userId,
        tier,
        rules_hash: rulesHash,
        // Stamped at entry; the log's own is stamped at the close.
        strategy_version: fill?.strategy_version ?? log.strategy_version,
        symbol: log.symbol,
        asset_class: log.asset_class,
        direction: log.direction,
        qty,
        entered_at: log.entry_timestamp,
        exited_at: log.exit_timestamp,
        planned_entry: num(fill?.planned_entry),
        actual_entry: entry,
        stop_loss: stop,
        take_profit_1: num(exit?.take_profit_1),
        master_target: num(exit?.master_profit),
        exit_price: exitPrice,
        exit_reason: exitReasonOf(log.exit_condition, exit ? { stop, appliedStop } : null),
        exit_detail: exit
          ? {
              logged: log.exit_condition,
              appliedStop,
              appliedStopReason: exit.applied_stop_reason,
              // How far past the stop in force the exit printed, a share.
              pastStop: log.exit_condition === "stop_loss" && exitPrice != null && (appliedStop ?? stop) != null
                ? round((long ? 1 : -1) * ((appliedStop ?? stop)! - exitPrice), 4)
                : null,
              tp1Fill: num(exit.scale_out_fill_price),
              masterFill: num(exit.master_fill_price),
              runnerFill: num(exit.runner_fill_price),
              lots: exit.lots ?? null,
              raisedStop: exit.profit_lock ?? null,
              stopWithoutRaise: num(exit.stop_without_lock),
            }
          : { logged: log.exit_condition },
        gross_pl: gross,
        modeled_cost: cost,
        net_pl: net,
        r_multiple: net != null && risk > 0 ? round(net / risk, 3) : null,
        max_favorable: run?.favorable ?? null,
        max_adverse: run?.adverse ?? null,
        minutes_in_trade: Math.max(0, Math.round((exitedAt - enteredAt) / 60_000)),
      },
      { onConflict: "trade_log_id", ignoreDuplicates: true },
    );
    if (error) throw new Error(error.message);
    recorded++;
  }
  return recorded;
}

/** Records whatever the given account filled or closed since the last pass. */
export async function recordTierTrades(
  service: SupabaseClient,
  account: { userId: string; tier: PlatformTier },
  setups: GuidedSetups = new Map(),
): Promise<{ fills: number; trades: number; error: string | null }> {
  const out = { fills: 0, trades: 0, error: null as string | null };
  try {
    const samples = await rowsOf<SampleRow>(
      service.from("tier_paper_samples").select("rules_hash, started_at").eq("user_id", account.userId).order("id", { ascending: true }),
    );
    if (samples.length === 0) return out;
    out.fills = await recordFills(service, account.userId, account.tier, samples, setups);
    out.trades = await recordClosedTrades(service, account.userId, account.tier, samples);
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
    warn(`trades not recorded for ${account.tier}`, out.error);
  }
  return out;
}

/** The same for all four: the pass that manages exits closes trades for every account. */
export async function recordAllTierTrades(service: SupabaseClient): Promise<{ fills: number; trades: number; errors: string[] }> {
  const total = { fills: 0, trades: 0, errors: [] as string[] };
  for (const { userId, tier } of await listPracticeAccounts(service).catch(() => [])) {
    const one = await recordTierTrades(service, { userId, tier: tier.tier });
    total.fills += one.fills;
    total.trades += one.trades;
    if (one.error) total.errors.push(one.error);
  }
  return total;
}
