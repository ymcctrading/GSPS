/**
 * Setup cards — the one shape every "here is a setup" surface reads from.
 * -----------------------------------------------------------------------------
 * Project owner direction, 2026-09-30: the Trade Reviews card (Portfolio) — what
 * lined up, what didn't, one score — is the model for how Novice and Pro read a
 * setup, "all the information from the chart in one simple place". This module
 * turns a setup, from wherever it came (the daily market scan, a symbol scanned
 * on its own, the intraday scanner), into that card: a headline, a one-or-two
 * sentence synopsis, the four levels, and a plain list of what lined up.
 *
 * It is a pure presentation model. It scores nothing, gates nothing and reads
 * nothing the scan hadn't already published: the daily rows carry the same
 * pillar rollup `lib/scoring/public-summary.ts` already lets across the API
 * boundary (met / total per pillar — never which named condition decided it),
 * and the intraday alert's confidence factors were already on screen.
 *
 * Three-question basis (AGENTS.md):
 * 1. Gann: no new technique. The four levels are the scan's own trade plan
 *    (entry, stop, first target, master take profit); this only lays them out.
 * 2. Cycles: no periodicity claim; Dewey's checklist does not apply.
 * 3. Hermetic: Polarity, as in the Trade Reviews card it follows — the novice
 *    pole (one sentence, one score) and the expert pole (every pillar, every
 *    level) are one card at two depths, not a cut-down copy of the other. And
 *    Correspondence: the same card on the daily list, the tracked list and the
 *    intraday panel, so a setup reads the same wherever it turns up.
 *
 * "MTP" is the master take profit — the level the platform's chart, portfolio
 * and order rows already call MTP. It was "MP" on the chart and "Master" here;
 * one name everywhere (2026-09-30).
 */

import { SCORE_PILLAR_LABELS } from "@/lib/scoring/public-summary";
import type { PublicScoreSummary, ScorePillar, StratPattern } from "@/lib/types";
import type { PublicSignalSummary } from "@/lib/signals/publicSummary";
import { PATTERN_GLOSSARY_TERM } from "@/lib/education/patterns";
import { priceUsd } from "@/lib/strat/priceText";
import { tickerHref } from "@/lib/routes";
import { readResting, restingInputOfRow, restingNote, setupTier, type RestingRead } from "@/lib/setups/resting";
import type { BriefText, BriefVoice, SetupBrief } from "@/lib/setups/brief";

export type SetupSide = "buy" | "sell";

export interface SetupLevels {
  entry: number | null;
  /** The exit if the setup fails — the stop-loss. */
  stop: number | null;
  tp1: number | null;
  /** Master take profit. */
  mtp: number | null;
}

/** One line of "what lined up": a pillar of the scorecard, or an intraday confidence factor. */
export interface SetupCheck {
  label: string;
  state: "met" | "partial" | "missed";
  /** "3 of 4", or the factor's own one-line detail. */
  detail: string | null;
}

export interface SetupCardModel {
  symbol: string;
  side: SetupSide;
  /** Live or scan-time price; null when neither is known. */
  price: number | null;
  levels: SetupLevels;
  /** "Execute" | "Resting" | "Watch" | "Reject" — or the intraday signal's own label. */
  verdict: string;
  checks: SetupCheck[];
  /** Why the state sits below what the score alone implies, when the scan said so. */
  stateNote: string | null;
  /** "Monthly rising, weekly rising, daily falling", or null. */
  higherTimeframes: string | null;
  /** The approved plain-English name of the reversal pattern, or null. */
  patternLabel: string | null;
  /** True for a with-trend setup: it trades with the trend, where a reversion trades against it. */
  continuation: boolean;
  /**
   * Set when the setup is in the Resting tier (`setupTier`): its entry sits
   * more than a day's range from price, an order resting at its level, not a
   * trade to take today (`lib/setups/resting.ts`, owner 2026-10-21). Null for
   * every other tier, a Watch far from its entry included (2026-10-28).
   */
  resting: RestingRead | null;
  /**
   * Set when a buying point on the other side also armed and was set aside
   * (`chooseSessionEntry`): against the trend, or, since 2026-12-10, a sale
   * with the trend when the buy stands (`EntryAlignment.buyWhenBoth`). Null otherwise.
   */
  setAsideNote: string | null;
  /**
   * The setup brief (`lib/setups/brief.ts`, owner 2026-11-11): both sides,
   * each level's reason, timing, what proves it wrong, in two voices. Absent
   * on intraday cards and on rows stored before it existed.
   */
  brief?: SetupBrief | null;
  synopsis: string;
  tickerHref: string;
}

// ---------------------------------------------------------------------------
// Pillars -> checks
// ---------------------------------------------------------------------------

export function checksFromSummary(summary: PublicScoreSummary | null | undefined): SetupCheck[] {
  if (!summary) return [];
  return summary.pillars.map((p) => ({
    label: SCORE_PILLAR_LABELS[p.pillar as ScorePillar] ?? p.pillar,
    state: p.met >= p.total ? "met" : p.met <= 0 ? "missed" : "partial",
    detail: `${p.met} of ${p.total}`,
  }));
}

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------

/**
 * How far a target sits from the entry, as a multiple of the risk (entry to
 * stop). Null when any of the three prices is missing or the risk is zero.
 */
export function rewardToRisk(levels: SetupLevels, target: number | null): number | null {
  const { entry, stop } = levels;
  if (entry == null || stop == null || target == null) return null;
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return null;
  // A stop raised past the entry risks nothing, so nothing is a multiple of it.
  if ((entry - stop) * (target - entry) < 0) return null;
  return Math.abs(target - entry) / risk;
}

export function hasPlan(levels: SetupLevels): boolean {
  return levels.entry != null && levels.stop != null && levels.tp1 != null;
}

// ---------------------------------------------------------------------------
// Synopsis
// ---------------------------------------------------------------------------

const VERDICT_STATUS: Record<string, string> = {
  Execute: "ready to act on",
  Resting: "resting at its level",
  Watch: "worth watching",
};

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * One or two sentences, in this order: how strong it is and where it is weak,
 * then the plan. Never longer — the full card carries the rest.
 *
 * `scoreText` is the score as the viewer's tier displays it (half-point
 * rounding for Novice and Pro; `lib/scoring/display.ts`), so the sentence can
 * never disagree with the badge beside it.
 */
export function buildSetupSynopsis(args: {
  side: SetupSide;
  verdict: string;
  /** Null when the setup carries no score (a setup saved without one). */
  scoreText: string | null;
  scoreMax: number;
  checks: SetupCheck[];
  levels: SetupLevels;
  /** The price the card is read at, when known: says when it has run past the buying point. */
  price?: number | null;
  /** The resting read, when the entry is more than a day's range from price. */
  resting?: RestingRead | null;
}): string {
  const { side, verdict, scoreText, scoreMax, checks, levels, price, resting } = args;
  const status = VERDICT_STATUS[verdict] ?? "not yet at the Execute level";
  const noun = side === "buy" ? "buy" : "sell";

  const strong = checks.filter((c) => c.state === "met").map((c) => c.label.toLowerCase());
  const missing = checks.filter((c) => c.state === "missed").map((c) => c.label.toLowerCase());

  let first: string;
  if (scoreText == null) {
    first = `A ${noun} setup.`;
  } else {
    first = `A ${noun} setup ${status}: ${scoreText} of ${scoreMax} checks line up`;
    if (strong.length > 0) first += `, strongest on ${joinNames(strong.slice(0, 2))}`;
    if (missing.length > 0) first += `, still missing ${joinNames(missing.slice(0, 2))}`;
    first += ".";
  }

  if (!hasPlan(levels)) {
    return `${first} No trade plan has armed yet, so there are no levels to act on.`;
  }

  const r1 = rewardToRisk(levels, levels.tp1);
  const second =
    `Enter near ${priceUsd(levels.entry!)}, exit at ${priceUsd(levels.stop!)} if it fails, ` +
    `first target ${priceUsd(levels.tp1!)}` +
    (r1 != null ? ` (${r1.toFixed(1)}× the risk)` : "") +
    ".";
  // The buying point is the crossed level, bought on the reaction back to it
  // (the method's reaction buy, lib/gann/entryTrigger.ts). A price already
  // beyond it has not missed the plan; it has not reached it. Said plainly,
  // since the levels alone read as a plan to take at the market (2026-10-16:
  // SHEL listed at $106.67 against a $96.49 entry).
  // More than a day's range away it is a resting order (owner, 2026-10-21),
  // and the targets beyond price are said to count only once it fills.
  if (resting) return `${first} ${second} ${restingNote(resting, levels.entry!)}`;
  const ran = price != null && (side === "buy" ? price > levels.entry! : price < levels.entry!);
  const third = ran
    ? ` Price is already ${side === "buy" ? "above" : "below"} the entry at ${priceUsd(price)}: the plan waits for a reaction back to ${priceUsd(levels.entry!)} and is not taken here.`
    : "";
  return `${first} ${second}${third}`;
}

// ---------------------------------------------------------------------------
// Higher timeframes
// ---------------------------------------------------------------------------

const TIMEFRAME_WORD: Record<string, string> = {
  "1Year": "Yearly",
  "1Month": "Monthly",
  "1Week": "Weekly",
  "1Day": "Daily",
  "4Hour": "4-hour",
  "2Hour": "2-hour",
  "1Hour": "Hourly",
};

export function describeTrends(trends: { timeframe: string; direction: string }[] | null | undefined): string | null {
  if (!trends || trends.length === 0) return null;
  const named = trends
    .filter((t) => t.timeframe in TIMEFRAME_WORD && t.timeframe !== "1Hour")
    .map(
      (t) =>
        `${TIMEFRAME_WORD[t.timeframe]} ${t.direction === "sideways" ? "flat" : t.direction === "bullish" ? "rising" : "falling"}`,
    );
  return named.length > 0 ? named.join(", ") : null;
}

// ---------------------------------------------------------------------------
// Daily scan rows
// ---------------------------------------------------------------------------

/** The fields of a scan row the card reads — structural, so `ScanRow` satisfies it without this module importing a component. */
export interface DailySetupInput {
  symbol: string;
  score: number;
  outputState: string;
  direction: string;
  entry: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  masterProfit: number | null;
  patternName?: string | null;
  setupKind?: "reversion" | "continuation";
  currentPrice?: number | null;
  /** A day's range, for the resting-order read (`lib/setups/resting.ts`). */
  dayRange?: number | null;
  /** The scan's Resting tier flag (`setupTier`). */
  resting?: boolean | null;
  /** The buying point set aside against the trend, or in doubt with no trend, when both sides armed. */
  setAsideEntry?: { setupKind: "reversion" | "continuation"; direction: "bullish" | "bearish"; inDoubt?: boolean } | null;
  signal?: PublicSignalSummary | null;
  scoreSummary?: PublicScoreSummary | null;
  trends?: { timeframe: string; direction: string }[] | null;
  brief?: SetupBrief | null;
}

/**
 * The line a card shows when the session armed a buying point on each side
 * and took the one with the trend: "never buck the trend" (never-failing rule
 * 5, ref: SRC-007 pp. 43-45). Null when only one side armed.
 */
export function setAsideNoteOf(entry: DailySetupInput["setAsideEntry"]): string | null {
  if (!entry) return null;
  const side = entry.direction === "bearish" ? "sell" : "buy";
  // No trend on any chart and both sides armed (`twoSidedDoubt`): the shown
  // side is not the market's choice, so the card says the other one stands too.
  if (entry.inDoubt) {
    return `A ${side} point also stands, and no chart shows a trend, so the market has not picked a side yet. Wait for a definite trend.`;
  }
  // Since 2026-12-10 a buy that stands is the setup whatever the trend
  // (`EntryAlignment.buyWhenBoth`): the sale set aside is then the with-trend one.
  if (entry.setupKind === "continuation") {
    return `A ${side} point with the trend also armed and was set aside: the buy at its level comes first.`;
  }
  return `A ${side} point against the trend also armed and was set aside: the trade goes with the trend.`;
}

/** The row's tier (`setupTier`); a label the scan never writes is kept as it is. */
function tierOfRow(row: DailySetupInput): string {
  if (row.outputState !== "Execute" && row.outputState !== "Watch" && row.outputState !== "Reject") return row.outputState;
  return setupTier(restingInputOfRow(row));
}

export function buildDailyCardModel(
  row: DailySetupInput,
  opts: { scoreText: string | null; scoreMax: number; livePrice?: number | null },
): SetupCardModel {
  const side: SetupSide = row.direction === "bearish" ? "sell" : "buy";
  const levels: SetupLevels = {
    entry: row.entry,
    stop: row.stopLoss,
    tp1: row.takeProfit1,
    mtp: row.masterProfit,
  };
  const checks = checksFromSummary(row.scoreSummary);
  const price = opts.livePrice ?? (row.currentPrice != null && row.currentPrice > 0 ? row.currentPrice : null);
  const patternLabel =
    row.patternName && row.patternName in PATTERN_GLOSSARY_TERM
      ? PATTERN_GLOSSARY_TERM[row.patternName as StratPattern["name"]]
      : null;
  const tier = tierOfRow(row);
  // The resting read (the chip and its sentence) belongs to the Resting tier
  // alone, so a setup reads as one thing in one list (owner, 2026-10-28: HDB,
  // a Watch held for missing checks whose entry was far, showed "Watch" and
  // "Resting order" at once). A Watch far from its entry is still Watch.
  const resting = tier !== "Resting" ? null : readResting({
    side,
    price,
    entry: levels.entry,
    dayRange: row.dayRange,
    tp1: levels.tp1,
    mtp: levels.mtp,
  });

  return {
    symbol: row.symbol,
    side,
    price,
    levels,
    // The tier the lists show the row in, read at the scan-time price as
    // they are (`setupTier`), so the card and its list agree.
    verdict: tier,
    checks,
    stateNote: row.scoreSummary?.stateNote ?? null,
    higherTimeframes: describeTrends(row.trends),
    patternLabel,
    continuation: row.setupKind === "continuation",
    resting,
    setAsideNote: setAsideNoteOf(row.setAsideEntry),
    // A brief read for the other side (a row stored before a re-scan flipped
    // it) would contradict the card, so only one for the row's side is kept.
    brief: row.brief && row.brief.side === side && briefMatchesLevels(row.brief, levels) ? row.brief : null,
    synopsis: buildSetupSynopsis({
      side,
      verdict: tier,
      scoreText: opts.scoreText,
      scoreMax: opts.scoreMax,
      checks,
      levels,
      price,
      resting,
    }),
    tickerHref: tickerHref(row.symbol),
  };
}

// ---------------------------------------------------------------------------
// The brief's voice

/**
 * The voice a viewer reads the brief in: plain for Novice and Pro, full for
 * Expert and Wall Street (owner, 2026-11-11). Those are the same two groups
 * the policy's exact-score flag already splits (`lib/entitlements/policy.ts`:
 * false for Novice and Pro, true for Expert and Wall Street), so a surface
 * that has resolved one has resolved the other.
 */
export function briefVoiceOf(exactScoreDisplayEnabled: boolean): BriefVoice {
  return exactScoreDisplayEnabled ? "full" : "plain";
}

/** One line of the brief in the viewer's voice. Kept here, not in brief.ts, so a client never bundles the builder. */
export function voiced(t: BriefText, voice: BriefVoice): string {
  return voice === "full" ? t.full : t.plain;
}

/**
 * True when the brief prices exactly the levels a surface shows (entry, stop,
 * TP1 and MTP, to the cent), so its "wrong if" and reasons can't disagree
 * with the numbers beside them (review finding 1, 2026-11-11).
 */
export function briefMatchesLevels(
  brief: Pick<SetupBrief, "plan">,
  levels: { entry: number | null; stop: number | null; tp1: number | null; mtp: number | null },
): boolean {
  const at = (role: "entry" | "stop" | "tp1" | "mtp") => brief.plan.find((l) => l.role === role)?.price ?? null;
  const same = (a: number | null, b: number | null) => a != null && b != null && Math.round(a * 100) === Math.round(Number(b) * 100);
  return same(at("entry"), levels.entry) && same(at("stop"), levels.stop) && same(at("tp1"), levels.tp1) && same(at("mtp"), levels.mtp);
}
