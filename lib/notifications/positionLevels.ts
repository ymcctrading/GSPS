/**
 * GSPS — open-trade level notices: a member is told when an open trade nears
 * or reaches its stop, TP1, TP2 or MTP (owner, 2026-12-07: "Send alerts when
 * near s/l. Send alerts when near TP1, 2 and MTP"; free roadmap, Part 4b
 * step 2).
 *
 * The exit managers act on these levels (`lib/trade/exit-manager.ts`, owned by
 * the live-trading work), and the entry order records the first touch of TP1,
 * the MTP and the stop (`lib/trade/target-hits.ts`), but until now nothing told
 * the member. This module decides which notices a price reading calls for; it
 * places, moves and cancels nothing.
 *
 * "Near" is the method's own measure of near, not a chosen threshold: within
 * the 3-point allowance at the level (`threePoints`, ref: SRC-001, the same
 * reading the pre-open notice and the breakaway lines use), on the side the
 * price is coming from. "Reached" is at or through it. The stop read is the
 * stop the exit manager holds now (`applied_stop`, the trailed stop once the
 * trade is in profit), else the plan's first stop. A stop near or reached is
 * protective; a profit level is an observation.
 *
 * Mandate: 1. The method as above; nothing new is decided, the levels and the
 * allowance are the plan's. 2. No periodicity claim (the cycle standard,
 * SRC-032, N/A). 3. Design principles: Polarity (the floor that guards the
 * trade and the ceilings that bank it, long and short mirrored), Cause and
 * Effect (each notice names the level and the price that caused it).
 * Creation: the open trade ⊗ the live price gives the member's cue to act,
 * which neither holds alone.
 */

import { threePoints } from "@/lib/gann/pointScale";
import type { FreshnessEvidence } from "@/lib/notifications/freshness";
import type { PushMessage } from "@/lib/notifications/web-push";
import { tickerHref } from "@/lib/routes";

export type PositionLevelKey = "stop" | "tp1" | "tp2" | "mtp";
export type PositionLevelState = "near" | "reached";

export const LEVEL_NAMES: Record<PositionLevelKey, string> = {
  stop: "stop",
  tp1: "TP1",
  tp2: "TP2",
  mtp: "MTP",
};

export interface OpenTrade {
  /** The open trade's id (the exit row). */
  id: string;
  userId: string;
  symbol: string;
  side: "long" | "short";
  entry: number;
  /** The stop held now (trailed), else the first stop. */
  stop: number;
  /** True when `stop` is the exit manager's moved stop, not the first one. */
  stopMoved: boolean;
  tp1: number | null;
  tp2: number | null;
  mtp: number | null;
}

export interface PositionLevelNotice {
  tradeId: string;
  userId: string;
  symbol: string;
  side: "long" | "short";
  level: PositionLevelKey;
  state: PositionLevelState;
  levelPrice: number;
  price: number;
  /** The reading's data time (ISO). */
  priceAt: string;
  entry: number;
  stopMoved: boolean;
}

const finitePositive = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

/**
 * The notices one price reading calls for on one open trade. Pure.
 *
 * For each level: "reached" when the price is at or through it; "near" when
 * it is short of it by no more than the 3-point allowance at the level. Only
 * the farthest profit level reached is told (a gap through TP1 and TP2 at
 * once is one notice, at TP2), and a level is skipped when it sits on the
 * wrong side of the entry (a malformed plan says nothing about it).
 */
export function readPositionLevels(
  trade: OpenTrade,
  read: { price: number; at: string; high?: number | null; low?: number | null } | null,
): PositionLevelNotice[] {
  if (!read || !finitePositive(read.price) || !finitePositive(trade.entry)) return [];
  const up = trade.side === "long";
  // The bar's own range counts for "reached": a bar that traded through a
  // level and closed back still reached it. Near reads the close.
  const high = finitePositive(read.high) ? Math.max(read.high, read.price) : read.price;
  const low = finitePositive(read.low) ? Math.min(read.low, read.price) : read.price;
  const out: PositionLevelNotice[] = [];
  const base = {
    tradeId: trade.id,
    userId: trade.userId,
    symbol: trade.symbol,
    side: trade.side,
    price: read.price,
    priceAt: read.at,
    entry: trade.entry,
    stopMoved: trade.stopMoved,
  };

  // The stop: below the price for a long (above for a short). A moved stop
  // may sit past the entry on the profit side; it is still the floor.
  if (finitePositive(trade.stop)) {
    const gap = up ? read.price - trade.stop : trade.stop - read.price;
    const through = up ? low <= trade.stop : high >= trade.stop;
    if (through) out.push({ ...base, level: "stop", state: "reached", levelPrice: trade.stop });
    else if (gap <= threePoints(trade.stop)) out.push({ ...base, level: "stop", state: "near", levelPrice: trade.stop });
  }

  // Profit levels, nearest first, each on the profit side of the entry.
  const targets = (["tp1", "tp2", "mtp"] as const)
    .map((key) => ({ key, level: trade[key] }))
    .filter((t): t is { key: "tp1" | "tp2" | "mtp"; level: number } => finitePositive(t.level) && (up ? t.level > trade.entry : t.level < trade.entry))
    .sort((a, b) => (up ? a.level - b.level : b.level - a.level));
  let reached: { key: "tp1" | "tp2" | "mtp"; level: number } | null = null;
  let near: { key: "tp1" | "tp2" | "mtp"; level: number } | null = null;
  for (const t of targets) {
    const gap = up ? t.level - read.price : read.price - t.level;
    const through = up ? high >= t.level : low <= t.level;
    if (through) reached = t;
    else {
      if (gap <= threePoints(t.level)) near = t;
      break;
    }
  }
  if (reached) out.push({ ...base, level: reached.key, state: "reached", levelPrice: reached.level });
  if (near) out.push({ ...base, level: near.key, state: "near", levelPrice: near.level });
  return out;
}

/** The freshness evidence of a notice: the stop is protective, a profit level an observation. */
export function positionLevelEvidence(
  n: Pick<PositionLevelNotice, "symbol" | "level" | "priceAt">,
  args: { evaluatedAt: Date; feed: FreshnessEvidence["feed"]; delayMs: number; barMinutes: number },
): FreshnessEvidence {
  return {
    symbol: n.symbol,
    purpose: n.level === "stop" ? "protective" : "observation",
    feed: args.feed,
    delayMs: args.delayMs,
    dataAsOf: n.priceAt,
    evaluatedAt: args.evaluatedAt.toISOString(),
    barMinutes: args.barMinutes,
  };
}

function money(value: number): string {
  return value >= 1 ? value.toFixed(2) : value.toPrecision(4);
}

function clock(iso: string): string {
  return `${new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} ET`;
}

/** The bell's title: one a trade, level and state a New York day. */
export function positionLevelTitle(n: Pick<PositionLevelNotice, "symbol" | "side" | "level" | "state">): string {
  const what = n.state === "reached" ? `${LEVEL_NAMES[n.level]} reached` : `Near ${LEVEL_NAMES[n.level]}`;
  return `${n.symbol} ${n.side === "long" ? "long" : "short"}: ${what}`;
}

/** The bell row for one notice. Pure. */
export function positionLevelBellRow(n: PositionLevelNotice): { symbol: string; verdict: "Your trade"; title: string; body: string } {
  const name = LEVEL_NAMES[n.level];
  const stopWord = n.level === "stop" && n.stopMoved ? "trailing stop" : name;
  const when = clock(n.priceAt);
  let body: string;
  if (n.level === "stop") {
    body =
      n.state === "reached"
        ? `By ${when}, ${n.symbol} traded through your ${stopWord} at ${money(n.levelPrice)}; the last price read was ${money(n.price)}. The plan's exit rules close the trade there; check the position.`
        : `As of ${when}, ${n.symbol} traded at ${money(n.price)}, close to your ${stopWord} at ${money(n.levelPrice)} (entry ${money(n.entry)}). The stop stands where it is; moving it further away adds risk the plan did not take.`;
  } else {
    body =
      n.state === "reached"
        ? `By ${when}, ${n.symbol} reached ${name} ${money(n.levelPrice)} (entry ${money(n.entry)}); the last price read was ${money(n.price)}. Your exit settings decide what is sold there; check the position.`
        : `As of ${when}, ${n.symbol} traded at ${money(n.price)}, close to ${name} ${money(n.levelPrice)} (entry ${money(n.entry)}).`;
  }
  return { symbol: n.symbol, verdict: "Your trade", title: positionLevelTitle(n), body };
}

/** One push naming a member's notices, stops first. Pure. */
export function positionLevelPushMessage(notices: PositionLevelNotice[], sessionKey: string): PushMessage {
  const sorted = [...notices].sort((a, b) => Number(b.level === "stop") - Number(a.level === "stop") || a.symbol.localeCompare(b.symbol));
  const items = sorted.slice(0, 6).map((n) => `${n.symbol} ${n.state === "reached" ? "reached" : "near"} ${LEVEL_NAMES[n.level]} ${money(n.levelPrice)} (last ${money(n.price)})`);
  const more = sorted.length - Math.min(6, sorted.length);
  return {
    title: sorted.length === 1 ? positionLevelTitle(sorted[0]) : `${sorted.length} open trades at or near their levels`,
    body: `${items.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`,
    url: sorted.length === 1 ? tickerHref(sorted[0].symbol) : "/portfolio",
    tag: `position-levels-${sessionKey}`,
  };
}

/** The log key a notice is deduplicated on: once a New York day per trade, level and state. */
export function positionLevelHash(n: Pick<PositionLevelNotice, "tradeId" | "level" | "state">, sessionKey: string): string {
  return `${n.tradeId}-position_${n.level}_${n.state}-${sessionKey}`;
}
