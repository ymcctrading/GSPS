/**
 * The protocol's exit plan — how a position bought at the recommended levels
 * gets out of the trade without the user watching it.
 * -----------------------------------------------------------------------------
 * Until now, "attach protocol levels" meant one Alpaca bracket: the whole
 * position left at TP1, or the whole position left at the stop. That is not the
 * protocol. The protocol scales out, lets a remainder run, and tightens what it
 * is willing to give back as the trade proves itself.
 *
 * Four rules, in the order they bind:
 *
 *   1. Stop hit          → the user is completely out.
 *   2. TP1 hit           → 60% of the position is out.
 *   3. Master target hit → half of what is left is out (20% of the original).
 *      The last 20% keeps running until the user closes it, or until price
 *      pushes through the master target and then falls back through it, which
 *      closes the remainder.
 *   4. Once TP1 has been reached the stop can never sit below the entry again,
 *      and from there it trails the best price seen — so the trade cannot turn
 *      a proven winner back into a loss.
 *
 * Rules 1–3 are placed at the broker as resting orders (see `planProtocolExit`),
 * because a resting order works while the app is closed and a poll loop does
 * not. Rule 4 and the reversal half of rule 3 are *state-dependent* — they can
 * only be known once the trade has been somewhere — so they are expressed as a
 * single protective stop price that `planStopAdjustment` recomputes as the
 * trade moves, and that the exit manager pushes to the broker.
 *
 * Everything here is pure. The broker calls live in `lib/trade/exit-manager.ts`.
 *
 * Gann's exits are live (2026-09-28, project owner: "switch on Gann's exits")
 * ---------------------------------------------------------------------------
 * `LIVE_EXIT_RULE` is "structure". Under it, rules 3 and 4 above are replaced by
 * Gann's own (`lib/gann/exitRules.ts`, owner decisions 2 and 6):
 *   - 60% still leaves at TP1, which since C4 is a Gann/support-resistance
 *     level, not an R multiple (the runner option, owner-approved).
 *   - No master-target order is placed: Gann never fixes a profit objective,
 *     so everything after TP1 is the runner.
 *   - The stop moves on Gann's structure: break-even once the trade is 3
 *     price-scaled points ahead (M-E6, since 2026-10-16), then under each
 *     higher bottom, under the prior week's and month's extremes, and tighter
 *     in a campaign's final stage.
 *   - A Gann exit signal (failed hold test, three adverse closes, a trend
 *     change, a distribution week) closes the remainder at market.
 * The caller reads Gann's rules (`lib/trade/gann-exit-live.ts`) and passes the
 * reading in as `ExitState.gann`. With no reading this pass (no data), only the
 * stop already resting protects the trade, and nothing loosens.
 * The replay measures the same rule as `exitRule: "structure-runner"`.
 * "bracket" keeps the previous behaviour, for a revert.
 *
 * No fixed target either (2026-10-16, owner, "Switch all nine", Q14)
 * ------------------------------------------------------------------
 * `LIVE_EXIT_RULE` is now "structure": Gann never fixes a profit objective
 * ("never fix a target price", parity X4), so nothing leaves at TP1. The whole
 * position runs on Gann's stop and exit signals above, exactly as the replay's
 * `exitRule: "structure"` measures. TP1 stays on the plan as the level the card
 * names, but no order rests there. The 60%-at-TP1 rule above is kept as
 * "structure-runner", for a revert.
 *
 * Protect profits: the member's own switch (2026-11-11, project owner)
 * --------------------------------------------------------------------
 * "Give all our users an option to have master take profit be automatic", and
 * "once the equity goes in the profit, the stop should move up so that the
 * user never goes into the red". `protectProfits` (stored under
 * `settings.prefs.gannRules`, `lib/gann/traderPrefs.ts`) adds two rules on top
 * of the live rule, never in place of its stop:
 *   - **MTP exit.** The whole position leaves at the master take profit. At the
 *     broker the runner rests as an OCO (MTP limit plus the moving stop), so it
 *     works while the app is closed; a poll closes what is left while the
 *     price is at or through the MTP (`masterTakeProfitReached`). Paper,
 *     which rests nothing, fills a touch at the MTP (`mtpFillsOnTouch`).
 *   - **TP1 locks the entry.** Once the best price has reached TP1 the stop is
 *     never below the entry (above it, short), even when the 3-point
 *     break-even below has not fired yet.
 * Both read only prices since the switch applied to the trade, the later of
 * the fill and the moment it was turned on (`protectBest`), so turning it on
 * never acts on a touch from before (merge-queue review B2).
 * Default off. Gann's own rule stays the platform default: "never fix a
 * target price" (*Truth of the Stock Tape*; A02 in the memory bank) and wait
 * "for a change in trend before closing" (*New Stock Trend Detector* p. 8).
 * The switch is the owner's opt-in departure from that rule for a member who
 * wants the win banked; the replay measures it as `protectProfits`.
 * Three-question basis: Gann as above (the break-even step is his, *45 Years*
 * Rule 3 and *Truth of the Stock Tape*: break-even after a 3-point profit);
 * no periodicity claim, so Dewey's checklist does not apply; Polarity (the
 * ceiling that banks the win and the floor that protects it are one trade's
 * two poles) and Cause and Effect (each exit names its cause).
 */

import { snapToTick, tickSizeFor } from "@/lib/trade/tick-size";
import type { ExitReading, GannStopReason } from "@/lib/gann/exitRules";
import type { IntradayStopReason } from "@/lib/gann/intradayExit";

/** Which exit rules manage live and paper positions. See the header. */
export type LiveExitRule = "structure" | "structure-runner" | "bracket";
export const LIVE_EXIT_RULE: LiveExitRule = "structure";

/** Share of the position that leaves at TP1 under "structure-runner" and "bracket". */
export const SCALE_OUT_PCT = 0.6;

/** Share that leaves at TP1 under the live rule: none under "structure" (Q14). */
export function scaleOutPctFor(rule: LiveExitRule = LIVE_EXIT_RULE): number {
  return rule === "structure" ? 0 : SCALE_OUT_PCT;
}

/** Share of *what remains after TP1* that leaves at the master target. */
export const MASTER_SCALE_OUT_PCT = 0.5;

export interface ProtocolLevels {
  stopLoss: number;
  takeProfit1: number;
  /** The protocol's second target. Null when the signal didn't publish one. */
  masterProfit?: number | null;
}

/**
 * Which job a resting order is doing. Mirrored onto `orders.protocol_leg` so a
 * row in the Portfolio can say why it exists rather than looking like three
 * duplicate orders for one symbol.
 */
export type TrancheKey = "scale_out" | "master" | "runner" | "single";

export interface Tranche {
  key: TrancheKey;
  qty: number;
  /** Resting limit price for this tranche's exit. Null = no profit leg. */
  takeProfit: number | null;
  stopLoss: number;
  /** One sentence for the ticket and the order row. */
  label: string;
}

export interface ExitPlan {
  tranches: Tranche[];
  /**
   * False when the quantity is too small to follow the plan — under the
   * staged rules a single share can only be all-in or all-out, and pretending
   * otherwise would round 60% up to 100% without saying so. Always true under
   * "structure", which divides nothing.
   */
  splittable: boolean;
  scaleOutQty: number;
  masterQty: number;
  runnerQty: number;
  /** The share that actually leaves at TP1, after whole-share rounding. */
  scaleOutPct: number;
  /** What will happen, in one sentence, using the real quantities. */
  summary: string;
}

/**
 * Split a position into the tranches the protocol exits it in.
 *
 * Rounding favours the last tranche: `master` takes the floor of half the
 * remainder so the runner is never starved to zero by a rounding step. A
 * position of three shares therefore exits 2 / 0 / 1 rather than 2 / 1 / 0 —
 * the master target loses its leg before the trade loses its runner, because a
 * runner with nothing in it removes rules 3 and 4 entirely.
 */
const LIVE_EXIT_RULE_IS_STRUCTURE = (rule: LiveExitRule): boolean => rule === "structure";

export function planProtocolExit(
  qty: number,
  levels: ProtocolLevels,
  rule: LiveExitRule = LIVE_EXIT_RULE,
  options: { protectProfits?: boolean } = {},
): ExitPlan {
  // A coin is held in fractions (only crypto orders carry a fractional
  // quantity, `OrderSchema`): under the structure exit the one runner tranche
  // keeps the whole amount, to six decimals. Shares and contracts stay whole.
  const whole = LIVE_EXIT_RULE_IS_STRUCTURE(rule) && Number.isFinite(qty) && !Number.isInteger(qty) ? Math.floor(qty * 1e6 + 1e-6) / 1e6 : Math.floor(qty);
  // Under Gann's rules there is no fixed master target: the remainder runs.
  const mp = rule === "bracket" ? (levels.masterProfit ?? null) : null;

  // Non-finite or non-positive input (a cleared quantity field, a bad read from
  // the broker) has nothing to build a plan from. `Math.max(1, whole)` used to
  // sit here and turn that case into a qty-1 or qty-NaN tranche — an order for
  // a share that may not exist, or a broker call for `"NaN"` shares.
  if (!Number.isFinite(whole) || whole <= 0) {
    return {
      tranches: [],
      splittable: false,
      scaleOutQty: 0,
      masterQty: 0,
      runnerQty: 0,
      scaleOutPct: 0,
      summary: "No shares to exit.",
    };
  }

  // Q14: no target at all. One tranche, the whole position, runs on Gann's
  // stop and exit signals; a single share needs no split.
  if (rule === "structure") {
    // Protect profits: the runner rests with the MTP as its limit, so the
    // broker sells it there while the app is closed.
    const mtp = options.protectProfits ? validMasterTakeProfit(levels) : null;
    if (mtp != null) {
      return {
        tranches: [
          {
            key: "runner",
            qty: whole,
            takeProfit: mtp,
            stopLoss: levels.stopLoss,
            label: "Sells at the MTP, stop moved up as the trade gains",
          },
        ],
        splittable: true,
        scaleOutQty: 0,
        masterQty: 0,
        runnerQty: whole,
        scaleOutPct: 0,
        summary: `All ${whole} share${whole === 1 ? "" : "s"} sell automatically at the MTP (master take profit). Until then the stop is raised as the trade gains, and once TP1 is reached it never sits below your entry. The stop covers the whole position, so a stop-out closes the trade completely.`,
      };
    }
    return {
      tranches: [
        {
          key: "runner",
          qty: whole,
          takeProfit: null,
          stopLoss: levels.stopLoss,
          label: "Runs on until the trend changes, stop moved on the swings",
        },
      ],
      // Nothing to divide, and nothing lost by not dividing: the plan is
      // followed as written, which is what `splittable` tells the ticket.
      splittable: true,
      scaleOutQty: 0,
      masterQty: 0,
      runnerQty: whole,
      scaleOutPct: 0,
      summary: `All ${whole} share${whole === 1 ? "" : "s"} run on until the trend changes, with the stop raised under each higher bottom. No profit target is fixed. The stop covers the whole position, so a stop-out closes the trade completely.`,
    };
  }

  if (whole < 2) {
    return {
      tranches: [
        {
          key: "single",
          qty: whole,
          takeProfit: levels.takeProfit1,
          stopLoss: levels.stopLoss,
          label: "Exits whole at TP1 or at the stop",
        },
      ],
      splittable: false,
      scaleOutQty: whole,
      masterQty: 0,
      runnerQty: 0,
      scaleOutPct: 1,
      summary:
        "A single share can't be scaled out of, so this order exits whole — at TP1 or at the stop, whichever comes first. Buy two or more to trade the protocol's staged exit.",
    };
  }

  // Clamped to leave at least one share behind: a 60% scale-out that rounds to
  // the whole position is a full exit wearing the wrong name.
  const scaleOutQty = Math.min(Math.max(Math.round(whole * SCALE_OUT_PCT), 1), whole - 1);
  const remainder = whole - scaleOutQty;
  const masterQty = mp == null ? 0 : Math.floor(remainder * MASTER_SCALE_OUT_PCT);
  const runnerQty = remainder - masterQty;

  const tranches: Tranche[] = [
    {
      key: "scale_out",
      qty: scaleOutQty,
      takeProfit: levels.takeProfit1,
      stopLoss: levels.stopLoss,
      label: "Takes profit at TP1",
    },
  ];
  if (masterQty > 0 && mp != null) {
    tranches.push({
      key: "master",
      qty: masterQty,
      takeProfit: mp,
      stopLoss: levels.stopLoss,
      label: "Takes profit at the final target",
    });
  }
  if (runnerQty > 0) {
    tranches.push({
      key: "runner",
      qty: runnerQty,
      takeProfit: null,
      stopLoss: levels.stopLoss,
      label: rule === "bracket" ? "Runs on, protected by the trailing stop" : "Runs on until the trend changes, stop moved on the swings",
    });
  }

  const pct = scaleOutQty / whole;
  return {
    tranches,
    splittable: true,
    scaleOutQty,
    masterQty,
    runnerQty,
    scaleOutPct: pct,
    summary: buildSummary(whole, scaleOutQty, masterQty, runnerQty, pct, rule),
  };
}

function buildSummary(
  qty: number,
  scaleOut: number,
  master: number,
  runner: number,
  pct: number,
  rule: LiveExitRule,
): string {
  const share = `${scaleOut} of ${qty} shares (${Math.round(pct * 100)}%)`;
  const parts = [`${share} exit at TP1`];
  if (master > 0) parts.push(`${master} at the final target`);
  if (runner > 0) {
    parts.push(
      rule === "bracket"
        ? `${runner} run on behind a trailing stop`
        : `${runner} run on until the trend changes, with the stop raised under each higher bottom`,
    );
  }
  return `${parts.join(", ")}. The stop covers all ${qty} shares, so a stop-out closes the trade completely.`;
}

/** ---- The protective stop ------------------------------------------------ */

export type StopReason =
  /** The protocol's own stop, unchanged — the trade hasn't proved anything yet. */
  | "protocol"
  /** TP1 was reached, so the stop can no longer sit below the entry. */
  | "break_even"
  /** Trailing the best price seen by one unit of the original risk. */
  | "trailing"
  /** Price pushed through the master target; a fall back through it exits. */
  | "master_reversal"
  /** The user manually tightened the stop via /api/positions/update-exit. */
  | "manual";

export interface ExitState {
  /** Only long entries are bracketed by this app, but the maths is sided. */
  side: "long" | "short";
  /** The price actually filled at, once the broker reports one. */
  entryPrice: number;
  levels: ProtocolLevels;
  /** Best price the trade has seen since entry, as far as we have sampled it. */
  highWater: number | null;
  /** The current mark. Null when no live price is available this pass. */
  lastPrice: number | null;
  /** The stop currently resting at the broker, if we've placed one. */
  appliedStop: number | null;
  /** Which rule set applies. Defaults to `LIVE_EXIT_RULE`. */
  rule?: LiveExitRule;
  /**
   * Gann's reading for this position (`readGannExit`), under either Gann rule.
   * Null when it couldn't be read this pass: the resting stop stays.
   */
  gann?: ExitReading | null;
  /**
   * The member's "Protect profits" switch (see the header): leave the whole
   * position at the MTP, and keep the stop at or past the entry once TP1 has
   * been reached. Read under the Gann rules; "bracket" already does both.
   */
  protectProfits?: boolean;
  /**
   * Protect profits: the best price since the switch applied to this trade,
   * the later of the fill and the moment the member turned it on
   * (`protectProfitsSince`). A touch from before the switch never arms the
   * MTP exit or the TP1 lock (merge-queue review B2, 2026-11-11). Undefined
   * falls back to `highWater ?? lastPrice`.
   */
  protectBest?: number | null;
  /**
   * Protect profits: true where a touch of the MTP since the switch is a fill
   * at the MTP, as a resting limit's would be (the paper simulator, which
   * fills its master tranche the same way). False at a broker: a resting OCO
   * there fills on its own, so a poll closes only while the price is at or
   * through the MTP, never at a market that has fallen back from it.
   */
  mtpFillsOnTouch?: boolean;
}

export type ExitAction =
  /** The resting stop is already where it should be. */
  | { kind: "none"; stop: number; reason: StopReason }
  /** Move every remaining tranche's stop to `stop`. */
  | { kind: "replace_stop"; stop: number; reason: StopReason; explanation: string }
  /**
   * The level that should be protecting the trade is already on the wrong side
   * of the market — the move happened between two samples. A resting stop
   * placed here would be rejected or would fill at an arbitrary price, so the
   * remainder is closed at market instead.
   */
  | {
      kind: "close_all";
      stop: number;
      reason: StopReason;
      explanation: string;
      atMarket?: boolean;
      /**
       * The price a resting limit would have filled at, when the close is a
       * profit target reached (the MTP under Protect profits). A simulated
       * fill uses it; a broker closes at the market.
       */
      fillAt?: number;
    };

/**
 * The MTP, when it lies beyond TP1 in the trade's favour (the order ticket and
 * `updateProtocolExit` refuse one that doesn't); null otherwise.
 */
export function validMasterTakeProfit(levels: ProtocolLevels, side: "long" | "short" = levelsSide(levels)): number | null {
  const mtp = levels.masterProfit;
  if (mtp == null || !Number.isFinite(mtp) || mtp <= 0) return null;
  return (side === "long" ? mtp > levels.takeProfit1 : mtp < levels.takeProfit1) ? mtp : null;
}

/** A plan's side from its own levels: TP1 above the stop is a long. */
function levelsSide(levels: ProtocolLevels): "long" | "short" {
  return levels.takeProfit1 >= levels.stopLoss ? "long" : "short";
}

/**
 * Whether the best price since the fill has reached the MTP (a touch counts,
 * as a resting limit fills on one). False with no valid MTP or no price.
 */
export function masterTakeProfitReached(side: "long" | "short", best: number | null, levels: ProtocolLevels): boolean {
  const mtp = validMasterTakeProfit(levels, side);
  if (mtp == null || best == null || !Number.isFinite(best)) return false;
  return side === "long" ? best >= mtp : best <= mtp;
}

/**
 * Gann's stop reasons, mapped onto the stored `applied_stop_reason` values
 * (the column's check constraint). The explanation carries Gann's own reason.
 */
export function storedStopReason(reason: GannStopReason | IntradayStopReason): StopReason {
  switch (reason) {
    case "initial":
      return "protocol";
    case "break_even":
      return "break_even";
    default:
      return "trailing";
  }
}

/**
 * Where the stop should be, given everything the trade has done so far.
 *
 * One number rather than one rule per tranche: each rule only ever *raises* the
 * floor under a long (lowers the ceiling over a short), so the binding rule is
 * simply the tightest one, and applying the tightest to every remaining tranche
 * is what makes "a stop-out takes the user completely out" true.
 *
 * The stop never loosens. A high-water price that came from a sampled poll can
 * be stale, but it can never be too high, so a stop derived from it can only be
 * too loose — never tighter than the trade actually earned.
 */
export function planStopAdjustment(state: ExitState): ExitAction {
  const { levels, entryPrice, highWater, lastPrice, appliedStop } = state;
  const long = state.side === "long";
  const tick = tickSizeFor({ assetType: "EQUITY" }, entryPrice > 0 ? entryPrice : 1).size;

  // "Tighter" is upward for a long and downward for a short. Every comparison
  // below goes through this so the short case isn't a second code path.
  const isTighter = (a: number, b: number) => (long ? a > b : a < b);

  let stop = levels.stopLoss;
  let reason: StopReason = "protocol";
  const adopt = (candidate: number, next: StopReason) => {
    if (!Number.isFinite(candidate)) return;
    if (isTighter(candidate, stop)) {
      stop = candidate;
      reason = next;
    }
  };

  const best = highWater ?? lastPrice;
  const rule = state.rule ?? LIVE_EXIT_RULE;

  if (rule !== "bracket") {
    const g = state.gann ?? null;
    let gannReason: GannStopReason | IntradayStopReason | null = null;
    if (g) {
      const before = stop;
      adopt(g.stop, storedStopReason(g.stopReason));
      if (stop !== before) gannReason = g.stopReason;
    }
    // Protect profits: TP1 reached means the trade has proved itself, so the
    // stop never sits on the losing side of the entry again.
    let lockedAtTp1 = false;
    const pBest = state.protectBest === undefined ? best : state.protectBest;
    if (state.protectProfits && pBest != null && entryPrice > 0 && (long ? pBest >= levels.takeProfit1 : pBest <= levels.takeProfit1)) {
      const before = stop;
      adopt(entryPrice, "break_even");
      if (stop !== before) {
        lockedAtTp1 = true;
        gannReason = null;
      }
    }
    // Snapped toward the trade's favour when it is the entry floor, so tick
    // rounding never leaves it a tick on the losing side of the entry.
    stop = snapToTick(stop, tick, lockedAtTp1 ? (long ? "up" : "down") : long ? "down" : "up");
    if (appliedStop != null && isTighter(appliedStop, stop)) stop = appliedStop;
    // The MTP binds before any other exit: a resting limit there fills on the
    // first touch, which came before anything read now.
    if (
      state.protectProfits &&
      masterTakeProfitReached(state.side, pBest, levels) &&
      (state.mtpFillsOnTouch === true || masterTakeProfitReached(state.side, lastPrice, levels))
    ) {
      const mtp = validMasterTakeProfit(levels, state.side)!;
      return {
        kind: "close_all",
        stop,
        reason: "master_reversal",
        explanation: `The MTP (master take profit) at ${usdOf(mtp)} was reached, so the position is closed.`,
        atMarket: true,
        fillAt: mtp,
      };
    }
    if (g?.exit) {
      return { kind: "close_all", stop, reason, explanation: g.exit.note, atMarket: true };
    }
    const unchangedG = appliedStop != null && Math.abs(appliedStop - stop) < tick / 2;
    if (unchangedG) return { kind: "none", stop, reason };
    const explanationG = lockedAtTp1
      ? `TP1 was reached, so the stop moves to your entry (${usdOf(stop)}). The trade is now protected at your entry price.`
      : explainGann(gannReason, stop);
    if (lastPrice != null && (long ? lastPrice <= stop : lastPrice >= stop)) {
      return { kind: "close_all", stop, reason, explanation: explanationG };
    }
    return { kind: "replace_stop", stop, reason, explanation: explanationG };
  }

  // Reached counts a touch: the level was traded at or better, which is enough
  // to arm break-even and the trail — those only ever tighten the stop, so
  // arming a tick early costs nothing.
  const reached = (level: number | null | undefined): boolean => {
    if (level == null || best == null) return false;
    return long ? best >= level : best <= level;
  };
  // The reversal check needs more than a touch. The master tranche's own OCO
  // limit fills *at* the target, which would satisfy `reached` on the very tick
  // the tranche exits — arming a stop one tick inside the target at that instant
  // put the close trigger one tick from the fill price itself, so the runner was
  // liquidated on the next tick of ordinary noise. Requiring price to have
  // traded *past* the target, and setting the trigger *at* the target rather
  // than inside it, means the close only fires on a genuine round trip: up
  // through the level, then back down through it.
  const passedThrough = (level: number | null | undefined): boolean => {
    if (level == null || best == null) return false;
    return long ? best > level : best < level;
  };

  // Rule 4. TP1 reached is the threshold: from there the entry is the floor,
  // and the trade trails by the risk it was originally willing to take.
  if (reached(levels.takeProfit1)) {
    adopt(entryPrice, "break_even");
    const riskUnit = long ? entryPrice - levels.stopLoss : levels.stopLoss - entryPrice;
    if (riskUnit > 0 && best != null) {
      adopt(long ? best - riskUnit : best + riskUnit, "trailing");
    }
  }

  // Rule 3's reversal half. Armed only once price has genuinely traded through
  // the master target — not merely reached it — and the trigger sits at the
  // target itself, so the close needs an actual cross back through the level.
  if (passedThrough(levels.masterProfit)) {
    adopt(levels.masterProfit!, "master_reversal");
  }

  // Snap away from the market: a long's stop rounds down, a short's rounds up,
  // so tick rounding can never tighten a stop past where the rule put it.
  stop = snapToTick(stop, tick, long ? "down" : "up");

  // A stop that has already been placed is a promise. Ratchet only.
  if (appliedStop != null && isTighter(appliedStop, stop)) {
    return { kind: "none", stop: appliedStop, reason };
  }

  const unchanged = appliedStop != null && Math.abs(appliedStop - stop) < tick / 2;
  if (unchanged) return { kind: "none", stop, reason };

  const explanation = explain(reason, stop, long);

  // The market is already through the level we were about to rest an order at.
  if (lastPrice != null && (long ? lastPrice <= stop : lastPrice >= stop)) {
    return { kind: "close_all", stop, reason, explanation };
  }

  return { kind: "replace_stop", stop, reason, explanation };
}

function usdOf(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
}

function explain(reason: StopReason, stop: number, long: boolean): string {
  const usd = (n: number) =>
    n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
  switch (reason) {
    case "break_even":
      return `TP1 was reached, so the stop moves to the entry (${usd(stop)}). The trade can no longer end at a loss.`;
    case "trailing":
      return `The stop trails the best price seen to ${usd(stop)}, locking in part of the move.`;
    case "master_reversal":
      return `Price traded through the final target, so the remainder now exits if it falls back ${long ? "below" : "above"} it (${usd(stop)}).`;
    case "protocol":
    default:
      return `The protocol stop rests at ${usd(stop)}.`;
  }
}

function explainGann(reason: GannStopReason | IntradayStopReason | null, stop: number): string {
  const usd = (n: number) =>
    n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
  switch (reason) {
    case "break_even":
      return `The trade is far enough ahead, so the stop moves to the entry (${usd(stop)}).`;
    case "last_reaction":
      return `The stop moves under the latest higher bottom, to ${usd(stop)}.`;
    case "prior_week":
      return `The stop moves with the trade as it matures, to ${usd(stop)}.`;
    case "prior_month":
      return `The stop moves with the trade as it matures, to ${usd(stop)}.`;
    case "final_stage":
      return `The move is in its late stage, so the stop is kept close, at ${usd(stop)}.`;
    case "day_low":
      return `Fast trade: the stop follows the last completed day, just beyond its extreme, to ${usd(stop)}.`;
    case "reverse_signal":
      return `A reverse signal day marked a possible turn, so the stop moves just beyond that day's extreme, to ${usd(stop)}.`;
    case "boiling_point":
      return `The move has run a long time, so the stop now trails closer behind the best price, at ${usd(stop)}.`;
    case "intraday_swing":
      return `Intraday trade: the stop follows the last completed 15-minute swing, just beyond it, to ${usd(stop)}.`;
    default:
      return `The protocol stop rests at ${usd(stop)}.`;
  }
}

/** The best price seen, extended by the latest mark. */
export function extendHighWater(
  side: "long" | "short",
  highWater: number | null,
  price: number | null,
): number | null {
  if (price == null || !Number.isFinite(price)) return highWater;
  if (highWater == null) return price;
  return side === "long" ? Math.max(highWater, price) : Math.min(highWater, price);
}
