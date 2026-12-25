/**
 * The strategy registry: which strategies an auto-trader may trade, from which
 * tier, and on which kind of account (owner, 2026-12-23, build 1 of the tier
 * strategies and risk rules).
 *
 * The owner's instruction: "Build a registry: strategy, version hash, lesson
 * where taught, lowest tier allowed to auto-trade it. Higher tiers include
 * everything below." and "Mark anything untested or untaught (for example the
 * VIX stand-down and the wheel) as NOT AVAILABLE to any auto-trader until
 * tested and taught."
 *
 * One strategy is available: the GSPS structural plan, on paper only, from
 * Novice up. Everything else is listed with the reason it is not. A strategy
 * that is not on the list at all is refused too (`autoTradeRefusal` fails closed).
 *
 * Who asks it: every path that opens a trade for a member or a tier account
 * with nobody pressing the button.
 * - the tier practice accounts (`lib/demo/auto-trade.ts`);
 * - a member's plan automation and the Portfolio Manager, which activates and
 *   places through it (`lib/automation/service.ts`);
 * - automated adds to a winner (`lib/automation/pyramid-adds.ts`).
 *
 * Who doesn't, on purpose:
 * - A person's own trade, Guided Mode's button included. People are never
 *   restricted (owner, 2026-12-16).
 * - Exits, stops and targets. They manage risk already on.
 * - Strategy Modes and custom scripts viewed on a chart or ticket. A person
 *   picks those, and no automated order reads them.
 * - The owner's private option tests and his own accounts' copiers
 *   (`lib/trade/sim-option-trader.ts`, `lib/brokers/*`). They run under their
 *   own written rules, on his word, and are no tier's auto-trader.
 *
 * `code` pins each strategy's file by the first 12 characters of its SHA-256.
 * The test recomputes them, so editing a strategy's file fails the suite until
 * its entry here is read again and updated. The structural plan also carries
 * `STRATEGY_VERSION`, the version of its rules as a whole.
 *
 * The `tested` notes on the nine built-in techniques come from one read, each
 * with its own entry, stop and first target, on 248 held-out stocks, daily bars
 * 2018-07 to 2026-10 (GC1, 2026-11-10), against the same distances bought on
 * random days.
 *
 * Server-side. The refusals are readable by the member, so they stay neutral.
 */

import { STRATEGY_VERSION } from "@/lib/backtest/strategyVersion";
import { SELL_SETUP_LESSON_ID } from "@/lib/education/sellSetupHelp";
import { tierRank, type PlatformTier } from "@/lib/tiers";

export type AutoTradeStatus = "paper_only" | "not_available";

export interface RegisteredStrategy {
  label: string;
  /** Lesson ids in `lib/school/curriculum.ts`; empty when it is not taught. */
  lessons: readonly string[];
  /** The tier whose School program first teaches it, or null when untaught. */
  taughtFrom: PlatformTier | null;
  /** Its code and pinned hash, or null when no code implements it. */
  code: { file: string; sha: string } | null;
  /** The rules version, where the strategy has one of its own. */
  version?: string;
  /** What the test record says. "Tested" means a run exists, not that it passed. */
  tested: string;
  status: AutoTradeStatus;
  /** The lowest tier whose auto-trader may trade it, or null for none. */
  lowestAutoTier: PlatformTier | null;
}

const NONE = { status: "not_available", lowestAutoTier: null } as const;
const UNTAUGHT = { lessons: [], taughtFrom: null, ...NONE } as const;

const A6 = "academy-6/method-rules";

export const STRATEGY_REGISTRY = {
  structuralPlan: {
    label: "GSPS structural plan",
    lessons: ["academy-2/mechanics/entry-confirmation", "academy-4/reading-the-swings/breakouts-and-stops"],
    taughtFrom: "PRACTICE",
    code: { file: "lib/gann/entryTrigger.ts", sha: "151e303a5a30" },
    version: STRATEGY_VERSION,
    tested: "Yes. The go-live check fails, so paper only.",
    status: "paper_only",
    lowestAutoTier: "PRACTICE",
  },

  // Taught, and not available on their own.
  trendFollowing: {
    label: "Trend following",
    lessons: ["academy-2/simple-rules/trend-and-levels"],
    taughtFrom: "PRACTICE",
    code: { file: "lib/gann/mainTrend.ts", sha: "1d7756ad8f41" },
    tested: "Not on its own; it is part of the structural plan.",
    ...NONE,
  },
  pullback: {
    label: "Pullback to support or the 50% point",
    lessons: ["academy-2/simple-rules/halfway-and-round-numbers"],
    taughtFrom: "PRACTICE",
    code: { file: "lib/gann/retracement.ts", sha: "07aaf99810bb" },
    tested: "Not on its own; it is part of the structural plan.",
    ...NONE,
  },
  shortSale: {
    label: "Short sale",
    lessons: [SELL_SETUP_LESSON_ID],
    taughtFrom: "PRACTICE",
    code: { file: "lib/gann/entryTrigger.ts", sha: "151e303a5a30" },
    tested: "Yes, and it lost (lib/trade/short-study.ts). Shown for study.",
    ...NONE,
  },
  putOnSellSetup: {
    label: "Buying a put on a sell setup",
    lessons: [SELL_SETUP_LESSON_ID],
    taughtFrom: "PRACTICE",
    code: null,
    tested: "Forward paper tests are still running.",
    ...NONE,
  },
  inverseFund: {
    label: "Inverse fund on a sell setup",
    lessons: [SELL_SETUP_LESSON_ID],
    taughtFrom: "PRACTICE",
    code: null,
    tested: "No.",
    ...NONE,
  },
  barPatterns: {
    label: "Reversal and continuation bar patterns",
    lessons: ["academy-4/structure/strat-fundamentals"],
    taughtFrom: "STANDARD",
    code: { file: "lib/strategies/saraStrat.ts", sha: "9d53909e479c" },
    tested: "Yes, not passed: it did worse than random days.",
    ...NONE,
  },
  breakAndRetest: {
    label: "Break and retest, on its own",
    lessons: ["academy-4/reading-the-swings/breakouts-and-stops"],
    taughtFrom: "STANDARD",
    code: { file: "lib/lifecycle/confirmNow.ts", sha: "a1f54da5be38" },
    tested: "Not on its own; the structural plan confirms its entry this way.",
    ...NONE,
  },
  rangeEvents: {
    label: "Trading-range events: spring, upthrust, climax",
    lessons: ["academy-4/reading-the-swings/three-closes-and-volume"],
    taughtFrom: "STANDARD",
    code: null,
    tested: "No.",
    ...NONE,
  },
  trailingStop: {
    // An exit, not an entry: it follows the trade it manages and is never gated.
    label: "Trailing stop and selling in parts",
    lessons: ["academy-4/reading-the-swings/managing-a-winner"],
    taughtFrom: "STANDARD",
    code: { file: "lib/trade/exit-profiles.ts", sha: "babbe1c3e041" },
    tested: "Yes, as an exit. It opens nothing.",
    ...NONE,
  },
  waveThree: {
    label: "Elliott wave 3 entry",
    lessons: [`${A6}/swing-charts-and-trend`, `${A6}/volume-and-the-trader`],
    taughtFrom: "INVESTOR_MODE",
    code: { file: "lib/strategies/elliottWave.ts", sha: "566ea8309ff1" },
    tested: "Yes, not passed: random days did better.",
    ...NONE,
  },
  waveFive: {
    label: "Elliott wave 5 entry",
    lessons: [`${A6}/volume-and-the-trader`],
    taughtFrom: "INVESTOR_MODE",
    code: null,
    tested: "No.",
    ...NONE,
  },
  fibonacciPullback: {
    label: "Fibonacci pullback",
    lessons: [`${A6}/entries-and-exits`],
    taughtFrom: "INVESTOR_MODE",
    code: null,
    tested: "No.",
    ...NONE,
  },
  addToWinner: {
    label: "Adding to a winner",
    lessons: [`${A6}/pyramiding`],
    taughtFrom: "INVESTOR_MODE",
    code: { file: "lib/gann/pyramid.ts", sha: "5baf2e95e32e" },
    tested: "Yes. The pre-registered test (PY1) failed.",
    ...NONE,
  },
  marketStages: {
    label: "The four market stages",
    lessons: [`${A6}/seven-zones`],
    taughtFrom: "INVESTOR_MODE",
    code: null,
    tested: "No.",
    ...NONE,
  },
  seasonality: {
    label: "Seasonality",
    lessons: [`${A6}/time`],
    taughtFrom: "INVESTOR_MODE",
    code: null,
    tested: "No. The lesson says never to trade on it alone.",
    ...NONE,
  },

  // Coded, not taught: a person may view these, no auto-trader trades them.
  macdMomentum: {
    label: "MACD momentum",
    code: { file: "lib/strategies/macdMomentum.ts", sha: "d9221e30e279" },
    tested: "Yes, not passed: random days did better.",
    ...UNTAUGHT,
  },
  rsiReversal: {
    label: "RSI reversal",
    code: { file: "lib/strategies/rsiReversal.ts", sha: "a2b64d12f7f1" },
    tested: "Yes, and it passed: +0.123R over random days, before costs. Not taught, so not available.",
    ...UNTAUGHT,
  },
  maCrossover: {
    label: "Moving-average crossover",
    code: { file: "lib/strategies/maCrossover.ts", sha: "128ee7ea11f0" },
    tested: "Yes, not passed: random days did better.",
    ...UNTAUGHT,
  },
  vwap: {
    label: "VWAP reclaim",
    code: { file: "lib/strategies/vwap.ts", sha: "4f0c79d2bf74" },
    tested: "Not this exact rule.",
    ...UNTAUGHT,
  },
  psarSupertrend: {
    label: "PSAR and Supertrend",
    code: { file: "lib/strategies/psarSupertrend.ts", sha: "bd5568b9e1f5" },
    tested: "Yes, not passed: random days did better.",
    ...UNTAUGHT,
  },
  bollinger: {
    label: "Bollinger bands",
    code: { file: "lib/strategies/bollinger.ts", sha: "fccc850ac3ed" },
    tested: "Yes, not passed: no clear gain over random days.",
    ...UNTAUGHT,
  },
  stochastic: {
    label: "Stochastic",
    code: { file: "lib/strategies/stochastic.ts", sha: "d537f959719b" },
    tested: "Yes, not passed: no clear gain over random days.",
    ...UNTAUGHT,
  },
  donchian: {
    label: "Donchian breakout",
    code: { file: "lib/strategies/donchian.ts", sha: "535e73c3a026" },
    tested: "Yes, not passed: random days did better.",
    ...UNTAUGHT,
  },
  customScript: {
    // One hash per script, kept with the script; none is pinned here.
    label: "A member's custom script",
    code: null,
    tested: "Each script's own backtest only.",
    ...UNTAUGHT,
  },

  // Neither taught nor offered.
  vixStandDown: { label: "VIX stand-down", code: null, tested: "No.", ...UNTAUGHT },
  wheel: { label: "The wheel", code: null, tested: "No.", ...UNTAUGHT },
  optionSpreads: {
    label: "Iron condors, credit spreads and the small-account option test",
    code: null,
    tested: "The owner's private paper tests.",
    ...UNTAUGHT,
  },
} as const satisfies Record<string, RegisteredStrategy>;

export type RegisteredStrategyId = keyof typeof STRATEGY_REGISTRY;

/** The registry's row for an id, or null when it is not on the list. */
export function registeredStrategy(id: string): RegisteredStrategy | null {
  return Object.hasOwn(STRATEGY_REGISTRY, id) ? STRATEGY_REGISTRY[id as RegisteredStrategyId] : null;
}

/**
 * The strategy an automated entry in this direction trades. Every plan and
 * recommendation comes from the scan's structural plan (its re-buy and
 * stop-and-reverse follow-ons included); a sell in shares is the short sale.
 */
export function planStrategy(direction: "bullish" | "bearish"): RegisteredStrategyId {
  return direction === "bullish" ? "structuralPlan" : "shortSale";
}

/**
 * Why an auto-trader may not open this trade, or null when it may. Fails
 * closed: an unknown strategy is refused, and so is any mode but paper.
 */
export function autoTradeRefusal(args: { strategy: string; tier: PlatformTier; mode: "paper" | "live" }): string | null {
  const row = registeredStrategy(args.strategy);
  if (!row) return "This strategy is not on the approved list, so it can't be traded automatically.";
  if (row.status !== "paper_only" || row.lowestAutoTier == null) {
    return `${row.label} is not available to automated trading.`;
  }
  if (tierRank(args.tier) < tierRank(row.lowestAutoTier)) return `${row.label} is not available to automated trading on this tier.`;
  if (args.mode !== "paper") return "Automated trading runs on paper only for now.";
  return null;
}
