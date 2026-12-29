/**
 * Driving the protocol's staged exit — simulated-broker version.
 * -----------------------------------------------------------------------------
 * `lib/trade/exit-manager.ts` drives the same four rules (stop / TP1 / master
 * target / trailing stop — see `lib/trade/protocol-exit.ts`) against a real
 * broker, where the profit tranches rest as orders and fill on their own. The
 * simulator has no external broker for them to rest at, so this module
 * evaluates all four rules itself, once per poll, and executes a tranche's
 * fill the instant its level is crossed rather than waiting for a resting
 * order to report back.
 *
 * That collapses most of what makes the real exit manager complex: there is
 * no "is the entry still filling" wait (a simulated entry fills synchronously,
 * before the plan even exists), no claim/replace/OCO bookkeeping (nothing
 * rests anywhere to race against), and no pending → settle two-step for the
 * trade log (the exit price is known the moment it happens). What's left is
 * the actual decision logic, reused unchanged from `protocol-exit.ts`, plus
 * bookkeeping for which of the three tranches has already fired.
 *
 * "Reached" is judged against `high_water` (extended every pass, same as the
 * stop side), not the single live quote sampled this pass — a price that
 * touched a level between polls and came back is still a touch, matching how
 * `planStopAdjustment` already reasons about the stop.
 */

import { executeFill, quotePrice, assetClassOf } from "@/lib/brokers/simulator";
import { equitySession } from "@/lib/market/session";
import { insertTradeLog } from "@/lib/portfolio/trade-log-insert";
import {
  extendHighWater,
  LIVE_EXIT_RULE,
  planStopAdjustment,
  type StopReason,
} from "@/lib/trade/protocol-exit";
import { handleAutomatedStopOut, reversalOffer } from "@/lib/automation/stop-out";
import type { ReversalCause } from "@/lib/gann/reverse";
import { completedDailyBars, readLiveBadNews, readLiveBestSinceFill, readLiveGannExit, readLiveRebuy } from "@/lib/trade/gann-exit-live";
import { planProfileSteps, readStoredProfile, stepTotals, withSteps, type StoredProfile } from "@/lib/trade/exit-profile-plan";
import { firstPartialConfirmed, trailedStop } from "@/lib/trade/exit-profiles";
import { lockInForce, profitLockApplies, profitLockFor, raiseStop, readStoredProfitLock, type StoredProfitLock } from "@/lib/trade/profit-lock";
import { badNewsOffer } from "@/lib/gann/badNews";
import { laterOf, positionExitStyle, traderExitPrefs } from "@/lib/trade/exit-style";
import type { TradeStyleChange } from "@/lib/gann/traderPrefs";
import { rebuyOffer } from "@/lib/gann/rebuy";
import { coverNote, coverReached, readRebuyCover } from "@/lib/automation/rebuy-cover";
import type { createClient } from "@/lib/supabase/server";
import { ledgerWriter } from "@/lib/supabase/ledger";
import { newTargetHits, recordTargetHits } from "@/lib/trade/target-hits";
import { readStoredLots, type PyramidLot } from "@/lib/gann/pyramid";

type Supabase = Awaited<ReturnType<typeof createClient>>;

export interface SimPlanRow {
  id: string;
  symbol: string;
  side: "long" | "short";
  qty: number;
  entry_price: number;
  stop_loss: number;
  take_profit_1: number;
  master_profit: number | null;
  scale_out_qty: number;
  master_qty: number;
  runner_qty: number;
  scale_out_order_id: string | null;
  master_order_id: string | null;
  runner_order_id: string | null;
  scale_out_fill_price: number | null;
  master_fill_price: number | null;
  runner_fill_price: number | null;
  /** The `orders` row this exit plan's entry came from — used to trace a stop-out back to its `trade_plans` row. See lib/automation/stop-out.ts. */
  entry_order_id: string | null;
  high_water: number | null;
  applied_stop: number | null;
  applied_stop_reason: StopReason | null;
  status: "working" | "closed";
  created_at: string;
  /**
   * The lots on a pyramided line, oldest first (migration 0111,
   * lib/automation/pyramid-adds.ts). Null on a line of one lot. On a pyramided
   * line `qty` is every lot and `entry_price` their blended cost, as the
   * position reads it; Gann's exit rules read the first lot's entry, as the
   * replay's `walkGannExit` does (`firstEntry`).
   */
  lots: PyramidLot[] | null;
  /**
   * The member's exit profile with its priced legs and the steps taken so far
   * (`lib/trade/exit-profile-plan.ts`, migration 0160). Null: the structure
   * exit alone. Shares sold by a step come out of `runner_qty`.
   */
  exit_profile: StoredProfile | null;
  /** The raised stop's start, read once for the fill (`lib/trade/profit-lock.ts`, migration 0177). Null: not a stock buy, or not read yet. */
  profit_lock: StoredProfitLock | null;
  /** The stop the other rules hold while the raised stop (`applied_stop`) is the tighter; null otherwise. What the live copy reads. */
  stop_without_lock: number | null;
}

/** The first lot's entry: what Gann's exit rules measure from, as the replay does. */
export function firstEntry(plan: Pick<SimPlanRow, "entry_price" | "lots">): number {
  const first = plan.lots?.[0]?.price;
  return first != null && first > 0 ? first : plan.entry_price;
}

export interface SimManageRun {
  managed: number;
  /** Tranche fills executed on this pass (across every plan). */
  filled: number;
  /** Plans that finished on this pass. */
  closed: number;
  notes: string[];
  error: string | null;
}

const idle = (): SimManageRun => ({ managed: 0, filled: 0, closed: 0, notes: [], error: null });

function reached(side: "long" | "short", best: number | null, level: number | null): boolean {
  if (level == null || best == null) return false;
  return side === "long" ? best >= level : best <= level;
}

/**
 * Advance every working simulated exit plan for this user by one pass.
 *
 * Scoped to `mode = 'paper'` — now that live plans exist too (written by
 * `lib/trade/place-order.ts`'s live branch, advanced by the real
 * `lib/trade/exit-manager.ts` instead), an unscoped read here would pick up a
 * live plan and try to advance it against nothing (this module has no broker
 * positions to check it against), misreading a live position as flat and
 * closing its plan.
 */
export async function manageSimulatedExits(
  supabase: Supabase,
  userId: string,
  /**
   * `planIds`: only these plans (the every-minute pass, which reads the trades
   * the raised stop covers). `outOfTime`: no further trade is started once true.
   */
  options: { planIds?: string[]; outOfTime?: () => boolean } = {},
): Promise<SimManageRun> {
  let read = supabase.from("protocol_exits").select("*").eq("user_id", userId).eq("mode", "paper").eq("status", "working");
  if (options.planIds) read = read.in("id", options.planIds);
  const { data, error } = await read.limit(options.planIds?.length ?? 50);

  if (error) return { ...idle(), error: error.message };
  const plans = (data ?? []).map(normalizePlan);
  if (plans.length === 0) return idle();

  const run: SimManageRun = { ...idle(), managed: plans.length };
  const { styleHistory, protectProfits, protectProfitsSince } = await traderExitPrefs(supabase, userId);
  // A pass cut short starts from a different trade the next minute.
  const first = options.outOfTime ? Math.floor(Date.now() / 60_000) % plans.length : 0;
  for (const plan of [...plans.slice(first), ...plans.slice(0, first)]) {
    if (options.outOfTime?.()) {
      run.error = "Out of time: the rest of this account's trades wait for the next pass.";
      break;
    }
    const held: LiveCopyHold = {};
    try {
      await advance(supabase, userId, plan, run, styleHistory, protectProfits, protectProfitsSince, held);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`exit-manager-sim: ${plan.symbol} plan ${plan.id} — ${detail}`);
      run.error = `The protocol's exit rules for ${plan.symbol} couldn't be advanced this pass (${detail}).`;
    } finally {
      await held.release?.().catch(() => undefined); // lapses by itself
    }
  }
  return run;
}

/**
 * One pass of `manageSimulatedExits` for every account with a working paper
 * exit plan. Until 2026-10-21 the simulator's exits only moved when their
 * owner opened the portfolio or orders page, so a paper stop or Gann exit
 * could go unread for days (NEE's plan was last managed 2026-10-16). The
 * scheduled portfolio-manager run calls this every pass, before it opens
 * anything new, so a stop is read on the same cadence an entry is.
 */
export async function manageAllSimulatedExits(supabase: Supabase): Promise<{ accounts: number; filled: number; closed: number; errors: string[] }> {
  const out = { accounts: 0, filled: 0, closed: 0, errors: [] as string[] };
  const { data, error } = await supabase
    .from("protocol_exits")
    .select("user_id")
    .eq("mode", "paper")
    .eq("status", "working")
    .limit(500);
  if (error) {
    out.errors.push(`Could not list working paper exits: ${error.message}`);
    return out;
  }
  const users = [...new Set(((data ?? []) as { user_id: string }[]).map((r) => r.user_id))];
  for (const userId of users) {
    out.accounts++;
    const run = await manageSimulatedExits(supabase, userId).catch((err: unknown) => ({
      ...idle(),
      error: err instanceof Error ? err.message : String(err),
    }));
    out.filled += run.filled;
    out.closed += run.closed;
    if (run.error) out.errors.push(`${userId}: ${run.error}`);
  }
  return out;
}

/** The every-minute pass starts no new account after this, so it answers inside its caller's wait. */
export const PAPER_STOPS_BUDGET_MS = 12_000;

/**
 * The every-minute pass on the paper stock buys that carry a raised stop
 * (owner, 2026-12-28: it is read each minute of the regular session): the
 * auto-trader's, and those whose owner had their own setting on at the fill
 * (`StoredProfitLock.own`). No other trade is read here. The same exit rules as
 * `manageAllSimulatedExits`, on the trades the raised stop covers only; the
 * 30-minute pass still reads every trade. Reads nothing outside the session.
 */
export async function managePaperStockStops(supabase: Supabase, now: () => number = Date.now): Promise<{ accounts: number; filled: number; closed: number; errors: string[] }> {
  const out = { accounts: 0, filled: 0, closed: 0, errors: [] as string[] };
  if (equitySession() !== "regular") return out;
  const deadline = now() + PAPER_STOPS_BUDGET_MS;
  const { data, error } = await supabase
    .from("protocol_exits")
    .select("id, user_id, symbol, side, entry_order_id, profit_lock")
    .eq("mode", "paper")
    .eq("status", "working")
    .eq("side", "long")
    .or("entry_order_id.not.is.null,profit_lock->own.not.is.null") // levels attached by hand carry no order
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) {
    out.errors.push(`Could not list working paper exits: ${error.message}`);
    return out;
  }
  const buys = ((data ?? []) as { id: string; user_id: string; symbol: string; side: "long" | "short"; entry_order_id: string | null; profit_lock: unknown }[]).filter((r) => profitLockApplies(r.symbol, r.side));
  const auto = await autoTraderTrades(supabase, buys);
  if (!auto) {
    out.errors.push("Could not read which trades the auto-trader placed.");
    return out;
  }
  const rows = buys.filter((r) => auto(r) || readStoredProfitLock(r.profit_lock)?.own != null);
  const users = [...new Set(rows.map((r) => r.user_id))].sort();
  // A pass cut short starts from a different account the next minute.
  const from = users.length > 0 ? Math.floor(now() / 60_000) % users.length : 0;
  const order = [...users.slice(from), ...users.slice(0, from)];
  for (const userId of order) {
    if (now() > deadline) {
      out.errors.push(`${order.length - out.accounts} account(s) not read this minute: out of time.`);
      break;
    }
    out.accounts++;
    const ids = rows.filter((r) => r.user_id === userId).map((r) => r.id);
    const at = ids.length > ID_CHUNK ? Math.floor(now() / 60_000) % ids.length : 0; // more than one request names: a different part each minute
    const run = await manageSimulatedExits(supabase, userId, { planIds: [...ids.slice(at), ...ids.slice(0, at)].slice(0, ID_CHUNK), outOfTime: () => now() > deadline }).catch((err: unknown) => ({
      ...idle(),
      error: err instanceof Error ? err.message : String(err),
    }));
    out.filled += run.filled;
    out.closed += run.closed;
    if (run.error) out.errors.push(`${userId}: ${run.error}`);
  }
  return out;
}

/** Rows one request names by id. */
const ID_CHUNK = 100;

interface OpenedTrade {
  user_id: string;
  entry_order_id: string | null;
}

/**
 * Tells the auto-trader's trades from the rest, or null when that can't be
 * read. The tier's raised stop covers its trades only (owner, 2026-12-29: "I
 * meant only the auto trader."); any other trade runs on its owner's own
 * setting, or on none (`lockInForce`). They are the trades opened with nobody pressing the
 * button (`lib/automation/strategyRegistry.ts`): an entry order that carries
 * the plan it came from (`orders.source_plan_id`, which a ticket or Guided
 * Mode order never does), and every entry on a tier practice account, where no
 * person can place an order (`lib/demo/practice.ts#practiceWriteRefused`).
 */
export async function autoTraderTrades(supabase: Supabase, trades: readonly OpenedTrade[]): Promise<((t: OpenedTrade) => boolean) | null> {
  const orders = [...new Set(trades.map((t) => t.entry_order_id).filter((id): id is string => id != null))];
  const users = [...new Set(trades.map((t) => t.user_id))];
  const planned = new Set<string>();
  const practice = new Set<string>();
  for (let i = 0; i < orders.length; i += ID_CHUNK) {
    const { data, error } = await supabase.from("orders").select("id, source_plan_id").in("id", orders.slice(i, i + ID_CHUNK));
    if (error || !data) return null;
    for (const o of data as { id: string; source_plan_id: string | null }[]) if (o.source_plan_id != null) planned.add(o.id);
  }
  for (let i = 0; i < users.length; i += ID_CHUNK) {
    const { data, error } = await supabase.from("profiles").select("id, is_demo").in("id", users.slice(i, i + ID_CHUNK));
    if (error || !data) return null;
    for (const p of data as { id: string; is_demo: boolean | null }[]) if (p.is_demo === true) practice.add(p.id);
  }
  return (t) => t.entry_order_id != null && (planned.has(t.entry_order_id) || practice.has(t.user_id));
}

/** When a plan's shares were bought: its own time, or the position's for levels attached by hand, so a setting switched on in between never counts. */
async function boughtAt(supabase: Supabase, userId: string, plan: { symbol: string; entry_order_id: string | null; created_at: string }): Promise<Date> {
  if (plan.entry_order_id != null) return new Date(plan.created_at);
  const { data } = await supabase
    .from("positions")
    .select("opened_at")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("closed", false)
    .eq("symbol", plan.symbol.toUpperCase())
    .order("opened_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  // Unread: an invalid date reads no lock, so the next pass tries again.
  return new Date(String((data as { opened_at?: string } | null)?.opened_at));
}

/**
 * Whether the live account holds something that follows this paper position,
 * or null when that can't be read: a share or coin line
 * (`lib/brokers/paper-mirror.ts`), or a contract bought on it
 * (`lib/brokers/option-plan.ts`, whose contract is sold when the paper trade
 * closes). Such a trade keeps today's stop on paper too, so the raised stop
 * never reaches the live account, until the owner says yes to it there. A
 * copy counts for the paper trade's whole life, sold or not; a line the live
 * account passed over ("missed") is no copy.
 */
async function copiedLive(supabase: Supabase, userId: string, symbol: string): Promise<boolean | null> {
  const { data: held, error } = await supabase
    .from("positions")
    .select("id")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("closed", false)
    .eq("symbol", symbol.toUpperCase());
  if (error || !held) return null;
  const ids = (held as { id: string }[]).map((p) => p.id);
  if (ids.length === 0) return null; // the plan's position isn't there to check
  const [lines, contracts] = await Promise.all([
    supabase.from("paper_mirror_lines").select("position_id").eq("mode", "live").neq("status", "missed").in("position_id", ids).limit(1),
    supabase.from("paper_mirror_events").select("position_id").eq("mode", "live").in("action", ["plan_claim", "plan_open"]).in("position_id", ids).limit(1),
  ]);
  if (lines.error || contracts.error || !lines.data || !contracts.data) return null;
  return lines.data.length > 0 || contracts.data.length > 0;
}

/** How long a close on the raised stop may hold the live copy off; it is released as soon as the close is written. */
const LIVE_COPY_HOLD_MS = 30_000;
/** The close is written only with this much of the hold left; otherwise it waits for the next pass. */
const LIVE_COPY_HOLD_LEFT_MS = 10_000;
/** The live copy held off for a close on the raised stop, and until when (epoch ms). */
interface LiveCopyHold {
  release?: () => Promise<void>;
  until?: number;
}

/**
 * Holds the live copy off while a trade of the owner's closes on the raised
 * stop, so no live copy can open on a paper trade that is closing. Returns
 * the release, or null when the copy is running now (the close waits for the
 * next pass). Only the owner's account is copied; anyone else's needs no hold.
 */
async function holdLiveCopy(supabase: Supabase, userId: string): Promise<(() => Promise<void>) | null> {
  const { LIVE_MIRROR_LOCK_ID, ownerUserId } = await import("@/lib/brokers/paper-mirror");
  const owner = await ownerUserId(supabase as unknown as Parameters<typeof ownerUserId>[0]).catch(() => null);
  if (owner && owner !== userId) return async () => undefined;
  const until = new Date(Date.now() + LIVE_COPY_HOLD_MS).toISOString();
  const { data, error } = await supabase
    .from("paper_mirror_lock")
    .update({ held_until: until })
    .eq("id", LIVE_MIRROR_LOCK_ID)
    .lt("held_until", new Date().toISOString())
    .select("id");
  if (error || !data || data.length === 0) return null;
  return async () => {
    // Only this hold is released: a copy that took the lock after it lapsed keeps its own.
    await supabase.from("paper_mirror_lock").update({ held_until: new Date(0).toISOString() }).eq("id", LIVE_MIRROR_LOCK_ID).eq("held_until", until);
  };
}

function normalizePlan(row: Record<string, unknown>): SimPlanRow {
  const num = (v: unknown): number => Number(v);
  const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    side: row.side === "short" ? "short" : "long",
    qty: num(row.qty),
    entry_price: num(row.entry_price),
    stop_loss: num(row.stop_loss),
    take_profit_1: num(row.take_profit_1),
    master_profit: numOrNull(row.master_profit),
    scale_out_qty: num(row.scale_out_qty),
    master_qty: num(row.master_qty),
    runner_qty: num(row.runner_qty),
    scale_out_order_id: (row.scale_out_order_id as string | null) ?? null,
    master_order_id: (row.master_order_id as string | null) ?? null,
    runner_order_id: (row.runner_order_id as string | null) ?? null,
    scale_out_fill_price: numOrNull(row.scale_out_fill_price),
    master_fill_price: numOrNull(row.master_fill_price),
    runner_fill_price: numOrNull(row.runner_fill_price),
    entry_order_id: (row.entry_order_id as string | null) ?? null,
    high_water: numOrNull(row.high_water),
    applied_stop: numOrNull(row.applied_stop),
    applied_stop_reason: (row.applied_stop_reason as StopReason | null) ?? null,
    status: row.status === "closed" ? "closed" : "working",
    created_at: String(row.created_at),
    lots: readStoredLots(row.lots),
    exit_profile: readStoredProfile(row.exit_profile),
    profit_lock: readStoredProfitLock(row.profit_lock),
    stop_without_lock: numOrNull(row.stop_without_lock),
  };
}


interface Tranche {
  key: "scale_out" | "master" | "runner";
  qty: number;
  orderId: string | null;
  fillPrice: number | null;
}

function tranches(plan: SimPlanRow): Tranche[] {
  const all: Tranche[] = [
    { key: "scale_out", qty: plan.scale_out_qty, orderId: plan.scale_out_order_id, fillPrice: plan.scale_out_fill_price },
    { key: "master", qty: plan.master_qty, orderId: plan.master_order_id, fillPrice: plan.master_fill_price },
    { key: "runner", qty: plan.runner_qty, orderId: plan.runner_order_id, fillPrice: plan.runner_fill_price },
  ];
  return all.filter((t) => t.qty > 0);
}

/**
 * Decide what should fill this pass, claim it with a conditional write, and
 * only then execute the position/cash mutation. The claim is what stops two
 * overlapping polls (a second tab, a request that outlived the interval) from
 * both seeing the same "TP1 reached" state and each debiting/crediting the
 * fill twice: the update below only succeeds if the tranche columns it's
 * claiming are still null, so the loser of the race gets zero rows back and
 * walks away having mutated nothing.
 */
async function advance(
  supabase: Supabase,
  userId: string,
  plan: SimPlanRow,
  run: SimManageRun,
  styleHistory: readonly TradeStyleChange[] = [],
  /** The member's Protect profits switch (`protocol-exit.ts`): MTP exit and the entry locked at TP1. */
  protectProfits = false,
  /** When the switch was turned on (ISO): prices before it never act. */
  protectProfitsSince: string | null = null,
  /** The live copy held off for a close on the raised stop; the caller releases it (`holdLiveCopy`). */
  held: LiveCopyHold = {},
): Promise<void> {
  // Paper keeps live's hours (owner, 2026-12-10): a stop or target at the
  // broker acts only in the regular session, so a paper one does too.
  if (assetClassOf(plan.symbol) !== "crypto" && equitySession() !== "regular") return;
  const price = await quotePrice(plan.symbol, assetClassOf(plan.symbol));
  if (price == null) return; // no data this pass; try again next poll

  // The best price since the fill: the quote seen now and every closed
  // 15-minute bar's extreme since the fill, as the replay reads it, so a
  // spike between two passes still counts (readLiveBestSinceFill).
  const sessionBest = await readLiveBestSinceFill({ symbol: plan.symbol, side: plan.side, openedAt: plan.created_at });
  const highWater = extendHighWater(plan.side, extendHighWater(plan.side, plan.high_water, price), sessionBest);
  const generatedId = () => `sim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // ---- The member's exit profile: reductions in steps (owner, 2026-12-08). --
  // Each step the best price has reached is sold at its level, out of the
  // runner's shares; the stop moves to the entry once the lock level is
  // reached and the MTP closes the rest (below, through `protectProfits`).
  // A step skipped on confirmation moves the stop to its level instead.
  const profile = plan.exit_profile;
  const runnerBefore = plan.runner_qty;
  let steps: Awaited<ReturnType<typeof planProfileSteps>> = [];
  let profileAfter: StoredProfile | null = null;
  if (profile) {
    steps = await planProfileSteps({
      profile,
      side: plan.side,
      best: highWater,
      origQty: plan.qty,
      runnerQty: plan.runner_qty,
      // Closed daily sessions only: no bar of the session being traded.
      confirmed: async () => {
        try {
          return firstPartialConfirmed((await completedDailyBars(plan.symbol, new Date())).bars);
        } catch {
          return false; // unreadable: the partial is taken, the conservative choice
        }
      },
    });
    if (steps.length > 0) profileAfter = withSteps(profile, steps, new Date().toISOString());
  }
  const reducedQty = steps.reduce((n, a) => n + (a.kind === "reduce" ? a.qty : 0), 0);
  // The plan as it stands after this pass's reductions: the runner is what is left.
  plan = reducedQty > 0 ? { ...plan, runner_qty: plan.runner_qty - reducedQty } : plan;
  const skipLevel = steps.find((a) => a.kind === "skip")?.price ?? null;

  // ---- The raised stop (owner, 2026-12-28; lib/trade/profit-lock.ts). ------
  // The other rules run on the stop they hold themselves (`baseStop`); the
  // raised stop sits on top, and the tighter of the two is the stop in force.
  const covered = profitLockApplies(plan.symbol, plan.side);
  const baseStop = plan.stop_without_lock ?? plan.applied_stop;
  const stored = !covered
    ? null
    : (plan.profit_lock ?? (await profitLockFor(supabase, userId, { symbol: plan.symbol, side: plan.side, filledAt: await boughtAt(supabase, userId, plan) })));
  // The raised stop already in force, which never moves down.
  let raisedStop = plan.stop_without_lock != null ? plan.applied_stop : null;
  // Whose trade it is, read only once there is a raised stop on it: the
  // auto-trader's runs on the tier's start, one placed by hand on its owner's
  // own numbers or on none. One the live account copies keeps today's stop.
  // Unread (null): the raised stop neither moves nor closes this pass.
  const earns = (l: StoredProfitLock | null) => raiseStop(raisedStop, { entry: plan.entry_price, best: highWater, lock: l }) != null;
  const opened = { user_id: userId, entry_order_id: plan.entry_order_id };
  const raising = earns(lockInForce(stored, true)) || earns(lockInForce(stored, false));
  const auto = raising ? await autoTraderTrades(supabase, [opened]) : null;
  const acting = auto == null ? null : lockInForce(stored, auto(opened));
  const uncovered = auto == null || stored == null ? null : acting == null;
  // A trade the rule reads for the first time after price already came back
  // through its raised stop starts from the price now (`StoredProfitLock.since`).
  const fresh = acting != null && !plan.profit_lock && (raiseStop(raisedStop, { entry: plan.entry_price, best: highWater, lock: acting }) ?? -Infinity) >= price;
  // What the trade stores. A first reading waits while whose trade it is can't be read.
  const lock: StoredProfitLock | null = stored && fresh ? { ...stored, since: new Date().toISOString() } : raising && auto == null ? plan.profit_lock : stored;
  const lockBest = !lock?.since
    ? highWater
    : extendHighWater(plan.side, price, plan.profit_lock ? await readLiveBestSinceFill({ symbol: plan.symbol, side: plan.side, openedAt: lock.since }) : null);
  const earned = acting ? raiseStop(raisedStop, { entry: plan.entry_price, best: lockBest, lock: acting }) : null;
  const copied = uncovered === false && earned != null ? await copiedLive(supabase, userId, plan.symbol) : null;
  if (uncovered === true || copied === true) raisedStop = null;
  else if (copied === false) raisedStop = earned;

  const list = tranches(plan);
  const scaleOut = list.find((t) => t.key === "scale_out");
  const master = list.find((t) => t.key === "master");

  // ---- Decide, from the row as read at the top of this pass. -----------
  const toFill: { key: "scale_out" | "master" | "runner"; qty: number; price: number }[] = [];
  if (scaleOut && !scaleOut.orderId && reached(plan.side, highWater, plan.take_profit_1)) {
    toFill.push({ key: "scale_out", qty: scaleOut.qty, price: plan.take_profit_1 });
  }
  if (master && !master.orderId && plan.master_profit != null && reached(plan.side, highWater, plan.master_profit)) {
    toFill.push({ key: "master", qty: master.qty, price: plan.master_profit });
  }
  const stillOpenAfterTargets = tranches(plan).filter(
    (t) => !t.orderId && !toFill.some((f) => f.key === t.key),
  );
  const remainingQty = stillOpenAfterTargets.reduce((n, t) => n + t.qty, 0);

  let stopAction: ReturnType<typeof planStopAdjustment> | null = null;
  // The raised stop closed the trade this pass.
  let lockClosed = false;
  // Why the other rules' stop is where it is. Under a raised stop the stored
  // reason is the raised stop's, so theirs is read from where their stop sits.
  const baseReason: StopReason | null =
    plan.stop_without_lock == null ? plan.applied_stop_reason : plan.stop_without_lock === plan.stop_loss ? "protocol" : "trailing";
  // Why the trade is leaving this pass, for the reversal (lib/gann/reverse.ts).
  let caught: ReversalCause | null = null;
  // The level that broke, for the reversal: the stop, or the price a signal left at.
  let brokenLevel: number | null = null;
  if (remainingQty > 1e-9) {
    const gann =
      LIVE_EXIT_RULE !== "bracket"
        ? await readLiveGannExit({
            symbol: plan.symbol,
            side: plan.side,
            entryPrice: firstEntry(plan),
            initialStop: plan.stop_loss,
            openedAt: plan.created_at,
            best: highWater,
            // A paper exit row is written at the fill, so `created_at` is the day bought.
            ...(await positionExitStyle(supabase, styleHistory, plan.created_at, plan.entry_order_id, "id", plan.symbol)),
          })
        : null;
    // Protect profits reads only prices since the switch applied to this
    // trade (the later of the fill and the switch): a touch from before never
    // fills at the MTP or locks the entry (merge-queue review B2).
    let protectBest: number | null | undefined;
    if (protectProfits && protectProfitsSince) {
      const from = laterOf(plan.created_at, protectProfitsSince);
      protectBest =
        from === plan.created_at
          ? highWater
          : extendHighWater(plan.side, price, await readLiveBestSinceFill({ symbol: plan.symbol, side: plan.side, openedAt: from }));
    }
    // A profile's lock level and MTP replace the member's Protect profits
    // switch: the entry is locked at the lock level, the MTP closes the rest.
    const protect = profile?.legs.protect ?? null;
    stopAction = planStopAdjustment({
      side: plan.side,
      entryPrice: plan.entry_price,
      levels: protect
        ? { stopLoss: plan.stop_loss, takeProfit1: protect.tp1, masterProfit: protect.mtp }
        : { stopLoss: plan.stop_loss, takeProfit1: plan.take_profit_1, masterProfit: plan.master_profit },
      highWater,
      lastPrice: price,
      appliedStop: baseStop,
      gann,
      protectProfits: protect ? true : protectProfits && protectBest !== undefined,
      protectBest: protect ? highWater : protectBest,
      // Nothing rests on paper: a touch since the switch fills at the MTP, as
      // the master tranche fills at its level.
      mtpFillsOnTouch: true,
    });
    // `planStopAdjustment` answers "none" once the stop it would place is the
    // one already applied. For a real broker that's right: the stop rests there
    // as an order and fills on its own. Nothing rests in the simulator, so a
    // crossed stop that hasn't moved has to be enforced here or it never fires.
    // This covers a manual stop (`updateProtocolExit` writes `applied_stop`) and
    // any stop an earlier pass placed. It fills at the market price seen now,
    // as a triggered stop-market order would, not at the stop itself.
    if (stopAction.kind === "none" && (plan.side === "long" ? price <= stopAction.stop : price >= stopAction.stop)) {
      stopAction = {
        kind: "close_all",
        stop: stopAction.stop,
        reason: baseReason ?? stopAction.reason,
        explanation: `Price traded through the stop at ${stopAction.stop.toFixed(2)}, so the position closed at the market.`,
        atMarket: true,
      };
    }
    // An automated reversal is covered at the re-buy's level (A-PYRAMID-07,
    // lib/automation/rebuy-cover.ts), as the replay's `coverAt` covers it.
    let rebuyCovered = false;
    if (stopAction.kind !== "close_all") {
      const cover = await readRebuyCover(supabase, userId, plan.entry_order_id, "id");
      if (cover != null && coverReached(plan.side, price, cover)) {
        rebuyCovered = true;
        stopAction = {
          kind: "close_all",
          stop: stopAction.stop,
          reason: baseReason ?? stopAction.reason,
          explanation: coverNote(plan.symbol, cover),
          atMarket: true,
        };
      }
    }
    // The raised stop, when none of the other rules closes the trade. The live
    // copy is held off and read again first, so none can open on this trade
    // between the check and the close.
    if (stopAction.kind !== "close_all" && raisedStop != null && copied === false && raisedStop > stopAction.stop && price <= raisedStop) {
      held.until = Date.now() + LIVE_COPY_HOLD_MS;
      const release = await holdLiveCopy(supabase, userId);
      if (!release) return;
      held.release = release;
      if ((await copiedLive(supabase, userId, plan.symbol).catch(() => null)) !== false) {
        return;
      }
      lockClosed = true;
      stopAction = {
        kind: "close_all",
        stop: raisedStop,
        reason: "trailing",
        explanation: `Price came back to the raised stop at ${raisedStop.toFixed(2)}, so the position closed at the market.`,
        atMarket: true,
      };
    }
    if (stopAction.kind === "close_all") {
      // A stop still at the initial ("protocol") is the initial stop: it
      // reverses, but it never re-buys (lib/gann/rebuy.ts), as the replay
      // reads the finer reason.
      // The MTP reached under Protect profits (`fillAt` set) is a win
      // banked, never a caught trade: it is neither reversed nor re-bought.
      // Nor is a close on the raised stop, even one a gap filled at a loss:
      // the other rules would still hold the trade.
      caught = stopAction.fillAt != null || lockClosed
        ? null
        : rebuyCovered
        ? "covered"
        : gann?.exit && stopAction.atMarket
          ? gann.exit.reason
          : stopAction.reason === "protocol"
            ? "initial"
            : "stop";
      // Every close here happens with the market already through the stop (or
      // on a Gann signal), so it fills at the price seen now, as the broker
      // exit manager's market close does. Filling a stop the price had already
      // passed at the stop itself paid the trade a better price than the
      // market offered (review finding R-010).
      // The MTP under Protect profits fills where its resting limit would
      // have: at the MTP, which the best price since the fill has touched.
      const fillAt = stopAction.fillAt ?? price;
      // The level that broke, for the reversal. A stop reverses at the stop
      // itself, as the replay (`done(stop, ...)`) and the broker exit manager
      // do, even when the quote gapped through it and the fill came at the
      // market (lib/gann/reverse.ts: "the stop that was hit"). A Gann exit
      // signal reverses where the last shares left. Never the blended exit:
      // after a TP1 scale-out the blend is no price the position left at
      // (2026-10-21).
      brokenLevel = caught === "stop" || caught === "initial" ? stopAction.stop : fillAt;
      for (const t of stillOpenAfterTargets) toFill.push({ key: t.key, qty: t.qty, price: fillAt });
    }
  }

  // Cover shorts on bad news (A-EXIT-04): offered while the short stays open.
  if (remainingQty > 1e-9 && !caught && plan.side === "short") {
    const news = await readLiveBadNews({ symbol: plan.symbol, side: plan.side, entryPrice: firstEntry(plan) });
    if (news) run.notes.push(badNewsOffer(plan.symbol, news));
  }

  // ---- Claim: a single conditional write, before anything is mutated. --
  const patch: Record<string, unknown> = {};
  for (const f of toFill) {
    patch[`${f.key}_order_id`] = generatedId();
    patch[`${f.key}_fill_price`] = f.price;
  }
  if (stopAction && stopAction.kind !== "none") {
    patch.applied_stop = stopAction.stop;
    patch.applied_stop_reason = stopAction.reason;
  }
  // A first reduction skipped on confirmation: the stop moves to that level on
  // the whole position (only ever tighter than the stop in force).
  if (skipLevel != null && (!stopAction || stopAction.kind === "none")) {
    const inForce = baseStop ?? plan.stop_loss;
    if (plan.side === "long" ? skipLevel > inForce : skipLevel < inForce) {
      patch.applied_stop = skipLevel;
      patch.applied_stop_reason = "trailing";
      run.notes.push(`${plan.symbol}: volume and volatility confirm, so the first reduction is skipped and the stop locks at ${skipLevel.toFixed(2)}.`);
    }
  }
  // A profile's weekly trail (Goldilocks Zone, aggressive; owner, 2026-12-08): once
  // the stop in force is at or past the entry, it moves under the lowest low
  // of the last completed sessions, as the replay's walker moves it. Only
  // ever tighter; never on a pass that is already closing the position.
  const trail = profile?.legs.trail;
  if (trail && remainingQty > 1e-9 && (!stopAction || stopAction.kind !== "close_all")) {
    const inForce = typeof patch.applied_stop === "number" ? patch.applied_stop : baseStop ?? plan.stop_loss;
    try {
      const next = trailedStop(plan.side === "long", plan.entry_price, inForce, (await completedDailyBars(plan.symbol, new Date())).bars, trail);
      if (next != null) {
        patch.applied_stop = next;
        patch.applied_stop_reason = "trailing";
      }
    } catch {
      // Unreadable sessions: the stop in force stays.
    }
  }
  // The tighter of the raised stop and the other rules' own (`patch.applied_stop`
  // up to here) is the stop in force; theirs is kept beside it for the live copy.
  if (remainingQty > 1e-9 && stopAction?.kind !== "close_all") {
    const own = typeof patch.applied_stop === "number" ? patch.applied_stop : baseStop ?? plan.stop_loss;
    if (raisedStop != null && raisedStop > own) {
      if (raisedStop !== plan.applied_stop) {
        patch.applied_stop = raisedStop;
        patch.applied_stop_reason = "trailing";
        run.notes.push(`${plan.symbol}: the trade is ahead, so the stop moves up to ${raisedStop.toFixed(2)}, above your entry.`);
      } else {
        delete patch.applied_stop;
        delete patch.applied_stop_reason;
      }
      if (own !== plan.stop_without_lock) patch.stop_without_lock = own;
    } else if (plan.stop_without_lock != null) {
      patch.applied_stop = own;
      patch.applied_stop_reason ??= own === plan.stop_loss ? "protocol" : "trailing";
      patch.stop_without_lock = null;
    }
  }
  if (lock && !plan.profit_lock) patch.profit_lock = lock;
  if (lockClosed && lock) {
    // Today's stop as it stood: the live account buys no setup in this stock
    // until price has traded there (`lib/brokers/paper-mirror.ts`).
    patch.profit_lock = { ...lock, closed: true };
    patch.stop_without_lock = baseStop ?? plan.stop_loss;
  }
  if (profileAfter) {
    patch.exit_profile = profileAfter;
    if (reducedQty > 0) patch.runner_qty = runnerBefore - reducedQty;
  }
  if (highWater !== plan.high_water) patch.high_water = highWater;

  if (Object.keys(patch).length === 0) return; // nothing to do this pass
  if (lockClosed && (held.until ?? 0) - Date.now() < LIVE_COPY_HOLD_LEFT_MS) return; // the hold is running out

  let query = ledgerWriter(supabase)
    .from("protocol_exits")
    .update({ ...patch, last_managed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", plan.id)
    .eq("user_id", userId)
    .eq("status", "working")
    // A pyramid add joined the line after this pass read it
    // (lib/automation/pyramid-adds.ts): the quantity and stop read here are
    // stale, so this pass loses and the next reassesses the whole line.
    .eq("qty", plan.qty);
  // A reduction is claimed against the shares the pass read, so two passes
  // can't sell the same step twice.
  if (profileAfter) query = query.eq("runner_qty", runnerBefore);
  // A pass that read an older stop never writes over a newer one: the stop
  // only rises, and the every-minute pass can overlap the 30-minute one.
  query = plan.applied_stop == null ? query.is("applied_stop", null) : query.eq("applied_stop", plan.applied_stop);
  for (const f of toFill) query = query.is(`${f.key}_order_id`, null);

  const { data: claimed, error: claimError } = await query.select("id").maybeSingle();
  if (claimError) throw new Error(`exit not recorded: ${claimError.message}`);
  if (!claimed) return; // lost the race, or the plan finished under us — next pass reassesses

  // ---- Only the claim's winner executes the actual fills. ---------------
  for (const a of steps) {
    if (a.kind === "reduce") await executeTrancheFill(supabase, userId, plan, a.qty, a.price);
  }
  for (const f of toFill) {
    await executeTrancheFill(supabase, userId, plan, f.qty, f.price);
  }
  // The entry order records the first time TP1, the MTP or the stop was hit
  // (lib/trade/target-hits.ts), so the orders page shows it as hit.
  const hits = newTargetHits(plan.side, plan.high_water, highWater, {
    takeProfit1: plan.take_profit_1,
    masterProfit: plan.master_profit,
  });
  const stopHit = caught === "stop" || caught === "initial";
  if (hits.tp1 || hits.mp || stopHit) {
    await recordTargetHits(supabase, userId, { column: "id", value: plan.entry_order_id }, { ...hits, sl: stopHit });
  }
  if (toFill.length > 0 || reducedQty > 0) run.filled++;
  for (const a of steps) {
    if (a.kind === "reduce") {
      run.notes.push(`${plan.symbol}: reduced by ${a.qty} shares at ${a.price.toFixed(2)}, a reaction zone, and the rest stays in.`);
    }
  }
  for (const f of toFill) {
    const label =
      f.key === "scale_out"
        ? "TP1"
        : f.key === "master" || (stopAction?.kind === "close_all" && stopAction.fillAt != null)
          ? "master target"
          : "stop";
    run.notes.push(`${plan.symbol}: ${label} reached — took ${f.qty} shares at ${f.price.toFixed(2)}.`);
  }
  if (stopAction && stopAction.kind === "replace_stop" && (raisedStop == null || stopAction.stop >= raisedStop)) {
    run.notes.push(`${plan.symbol}: ${stopAction.explanation}`);
  }

  // Finished once every tranche carries a fill.
  const finalPlan = { ...plan, ...patch } as SimPlanRow;
  const done = tranches(finalPlan).every((t) => t.orderId);
  if (done) {
    await finish(supabase, userId, finalPlan, run, caught, brokenLevel, false, lockClosed);
  }
}

/**
 * Execute one tranche's simulated fill — the position/cash mutation only,
 * via the same atomic `executeFill` every other simulated fill goes
 * through (migration `0012` locks the position row for the length of the
 * fill, so this can't race a concurrent poll or a manual close). Trade-log
 * writing happens once in `finish`, after every tranche is in, so the log
 * carries one blended exit price for the whole trade rather than one row
 * per tranche — `executeFill`'s own closed-fill result is intentionally
 * discarded here rather than logged.
 */
async function executeTrancheFill(
  supabase: Supabase,
  userId: string,
  plan: SimPlanRow,
  qty: number,
  price: number,
): Promise<void> {
  const closingSide: "buy" | "sell" = plan.side === "long" ? "sell" : "buy";
  await executeFill(supabase, userId, {
    symbol: plan.symbol,
    assetClass: assetClassOf(plan.symbol),
    side: closingSide,
    qty,
    price,
  });
}

/** Blended exit price across whichever tranches actually filled. */
function blendedExit(plan: SimPlanRow): { price: number; qty: number } {
  const filled = tranches(plan).filter((t) => t.fillPrice != null);
  // Shares a profile's steps already sold at their levels count in the blend.
  const taken = stepTotals(plan.exit_profile);
  const qty = filled.reduce((n, t) => n + t.qty, taken.qty);
  const notional = filled.reduce((n, t) => n + t.qty * (t.fillPrice as number), taken.notional);
  return { price: qty > 0 ? notional / qty : plan.entry_price, qty };
}

async function finish(
  supabase: Supabase,
  userId: string,
  plan: SimPlanRow,
  run: SimManageRun,
  caught: ReversalCause | null = null,
  /** Where the last of the position left on a stop or signal; the blended price otherwise. */
  brokenLevel: number | null = null,
  /** The person closed the position by hand: logged as such, and never reversed. */
  manual = false,
  /** The raised stop closed it (`lib/trade/profit-lock.ts`): the other rules would still hold it, so the plan ends with no reversal and no re-buy. */
  banked = false,
): Promise<void> {
  const { price: exitPrice, qty: exitQty } = blendedExit(plan);
  const direction: "buy" | "sell" = plan.side === "long" ? "buy" : "sell";
  const perShare = direction === "buy" ? exitPrice - plan.entry_price : plan.entry_price - exitPrice;
  const dollars = round2(perShare * exitQty);
  const percent = plan.entry_price === 0 ? null : round2((perShare / plan.entry_price) * 100);
  // The protective stop only ever moves (and its reason is only ever set)
  // when `planStopAdjustment` actually closed something — a stop hit before
  // TP1 ("protocol"), the trailing/break-even stop, or the master-reversal
  // close. Any of those means the *last* thing to happen was a stop-driven
  // close, whichever tranches it covered. No stop reason at all means the
  // plan finished purely on tranches reaching their own targets.
  //
  // A close by hand is "manual" whatever the stop had trailed to. Read from
  // the stop reason alone, it logged as a stop-loss once the stop had moved
  // even once, and an automated trade closed by hand (or by the close-all
  // button) was then reversed as if caught (review finding R-009).
  const exitCondition: "tp1" | "master_target" | "stop_loss" | "manual" = manual
    ? "manual"
    : plan.applied_stop_reason === "master_reversal"
      ? "master_target"
      : plan.applied_stop_reason === "trailing" ||
          plan.applied_stop_reason === "break_even" ||
          plan.applied_stop_reason === "protocol" ||
          plan.applied_stop_reason === "manual"
        ? "stop_loss"
        : plan.master_order_id
          ? "master_target"
          : "tp1";

  const { error: logError } = await insertTradeLog(supabase, "paper", {
    user_id: userId,
    symbol: plan.symbol.toUpperCase(),
    asset_class: assetClassOf(plan.symbol),
    direction,
    quantity: exitQty,
    entry_timestamp: plan.created_at,
    entry_price: plan.entry_price,
    exit_timestamp: new Date().toISOString(),
    exit_price: exitPrice,
    outcome: dollars >= 0 ? "profit" : "loss",
    profit_loss_dollars: dollars,
    profit_loss_percent: percent,
    exit_condition: exitCondition,
    signal_called: describeSimSignal(plan),
    signal_adherence: "yes",
    exit_plan_id: plan.id,
    // The order that opened the trade, so the record reaches back from the
    // outcome to the order (review finding S-07).
    order_id: plan.entry_order_id,
  });
  if (logError) {
    console.error(`exit-manager-sim: trade log for plan ${plan.id} not written — ${logError.message}`);
  }

  await ledgerWriter(supabase)
    .from("protocol_exits")
    .update({ status: "closed", closed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", plan.id)
    .eq("user_id", userId)
    .eq("status", "working");

  // A real stop-loss (not TP1, not the master target) ends the automated
  // plan's lifecycle (lib/automation/stop-out.ts), and a trade the rules
  // reverse on (lib/gann/reverse.ts, Q15) is reversed: automatically for a
  // trade automation placed, offered in a note for one a person placed.
  if (exitCondition === "stop_loss") {
    const cause: ReversalCause | null = banked ? null : caught ?? "stop";
    const extreme = plan.high_water ?? firstEntry(plan);
    let sourcePlanId: string | null = null;
    // An intraday trade (lib/gann/intradayExit.ts) ends on the session's
    // rules: it is neither reversed nor re-bought at the daily geometry.
    let intraday = false;
    if (plan.entry_order_id) {
      const { data: orderRow } = await supabase
        .from("orders")
        .select("source_plan_id, intraday_sourced")
        .eq("id", plan.entry_order_id)
        .maybeSingle();
      sourcePlanId = (orderRow?.source_plan_id as string | null) ?? null;
      intraday = orderRow?.intraday_sourced === true;
    }
    if (intraday) {
      // Nothing to offer.
    } else if (sourcePlanId) {
      await handleAutomatedStopOut(supabase, userId, {
        planId: sourcePlanId,
        entryFillPrice: firstEntry(plan),
        stoppedAt: new Date().toISOString(),
        exitPrice,
        cause,
        brokenLevel: brokenLevel ?? exitPrice,
        extreme,
      }).catch((err) => {
        console.error(`exit-manager-sim: stop-out handling for plan ${sourcePlanId} failed — ${String(err)}`);
      });
    } else {
      const offer = reversalOffer({ symbol: plan.symbol, side: plan.side, cause, brokenLevel: brokenLevel ?? exitPrice, extreme });
      if (offer) run.notes.push(offer);
      // A-PYRAMID-07: a trailing stop while the trend still runs this way is
      // bought again on the reaction (lib/gann/rebuy.ts). A person's trade is
      // offered it in a note; automation's is seeded a plan by the stop-out
      // handling above (since 2026-10-22).
      const rebuy = await readLiveRebuy({ symbol: plan.symbol, side: plan.side, cause, extreme, entryPrice: firstEntry(plan) });
      if (rebuy) run.notes.push(rebuyOffer(plan.symbol, rebuy));
    }
  }

  run.closed++;
  run.notes.push(`${plan.symbol}: exit plan finished — logged at ${exitPrice.toFixed(2)}.`);
}

export function describeSimSignal(plan: Pick<SimPlanRow, "stop_loss" | "take_profit_1" | "master_profit">): string {
  const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
  const master = plan.master_profit != null ? `, master ${usd(plan.master_profit)}` : "";
  return `Protocol levels — stop ${usd(plan.stop_loss)}, TP1 ${usd(plan.take_profit_1)}${master}`;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * End a plan because the user closed the position by hand (the manual escape
 * hatch — mirrors `closePlanForSymbol` in the real exit manager). Whatever
 * tranches never got the chance to fill are attributed to this close instead.
 */
export async function closeSimPlanForSymbol(
  supabase: Supabase,
  userId: string,
  symbol: string,
  exitPrice: number,
): Promise<SimPlanRow | null> {
  // Scoped to mode = 'paper' — a live plan for the same symbol (a user can
  // hold both a paper and a live position in the same name) must not be
  // matched and closed by a paper close action.
  const { data } = await supabase
    .from("protocol_exits")
    .select("*")
    .eq("user_id", userId)
    .eq("symbol", symbol.toUpperCase())
    .eq("mode", "paper")
    // An add merged into its line (lib/automation/pyramid-adds.ts) is closed
    // and newer than the line; the line is the one to close.
    .is("merged_into", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;

  const plan = normalizePlan(data);
  if (plan.status !== "working") return plan;

  const generatedId = () => `sim_manual_${Date.now()}`;
  const patch: Record<string, unknown> = {};
  for (const t of tranches(plan)) {
    if (!t.orderId) {
      patch[`${t.key}_order_id`] = generatedId();
      patch[`${t.key}_fill_price`] = exitPrice;
    }
  }
  const finalPlan = { ...plan, ...patch } as SimPlanRow;
  const run = idle();
  await finish(supabase, userId, finalPlan, run, null, null, true);
  return finalPlan;
}

/**
 * A part of a managed paper position was sold by hand at `exitPrice`: take
 * those shares out of the working plan(s) so each keeps managing only what is
 * still held, and log the part sold as its own manual trade. The newest plan
 * gives up shares first, and within a plan the runner before the master before
 * TP1's share, so the nearer exits stay as planned. A line with merged lots
 * isn't trimmed (its lots would no longer match); it returns `refused`.
 * Call it after the sale, so a failed sale leaves the plans untouched.
 */
export async function trimSimPlansForSymbol(
  supabase: Supabase,
  userId: string,
  symbol: string,
  qty: number,
  exitPrice: number,
): Promise<{ trimmed: number; logged: boolean }> {
  const { data } = await supabase
    .from("protocol_exits")
    .select("*")
    .eq("user_id", userId)
    .eq("symbol", symbol.toUpperCase())
    .eq("mode", "paper")
    .eq("status", "working")
    .is("merged_into", null)
    .order("created_at", { ascending: false });
  let left = qty;
  let trimmed = 0;
  let logged = true;
  for (const row of data ?? []) {
    if (left <= 1e-9) break;
    const plan = normalizePlan(row as Record<string, unknown>);
    const open = (["runner", "master", "scale_out"] as const)
      .map((key) => ({ key, qty: plan[`${key}_qty` as const], filled: plan[`${key}_order_id` as const] != null }))
      .filter((t) => !t.filled && t.qty > 0);
    const patch: Record<string, number> = {};
    let take = 0;
    for (const t of open) {
      const part = Math.min(t.qty, left - take);
      if (part <= 1e-9) continue;
      patch[`${t.key}_qty`] = round6(t.qty - part);
      take += part;
    }
    if (take <= 1e-9) continue;
    patch.qty = round6(plan.qty - take);
    const { data: claimed } = await ledgerWriter(supabase)
      .from("protocol_exits")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", plan.id)
      .eq("user_id", userId)
      .eq("status", "working")
      .eq("qty", plan.qty)
      .select("id");
    if (!claimed || claimed.length === 0) continue; // the plan moved under us; the next pass reads the position as it is
    left -= take;
    trimmed += take;
    const direction: "buy" | "sell" = plan.side === "long" ? "buy" : "sell";
    const perShare = direction === "buy" ? exitPrice - plan.entry_price : plan.entry_price - exitPrice;
    const dollars = round2(perShare * take);
    const { error } = await insertTradeLog(supabase, "paper", {
      user_id: userId,
      symbol: plan.symbol.toUpperCase(),
      asset_class: assetClassOf(plan.symbol),
      direction,
      quantity: take,
      entry_timestamp: plan.created_at,
      entry_price: plan.entry_price,
      exit_timestamp: new Date().toISOString(),
      exit_price: exitPrice,
      outcome: dollars >= 0 ? "profit" : "loss",
      profit_loss_dollars: dollars,
      profit_loss_percent: plan.entry_price === 0 ? null : round2((perShare / plan.entry_price) * 100),
      exit_condition: "manual",
      signal_called: describeSimSignal(plan),
      signal_adherence: "yes",
      exit_plan_id: plan.id,
      order_id: plan.entry_order_id,
    });
    if (error) {
      logged = false;
      console.error(`exit-manager-sim: trade log for part of plan ${plan.id} not written — ${error.message}`);
    }
  }
  return { trimmed, logged };
}
