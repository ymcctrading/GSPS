/**
 * For each futures market, what the rules know going into a session: the
 * contract month, N, the entry and exit levels and System 1's skip answer, or
 * the reason one of them is missing. ref: SRC-047, approved table of
 * 2026-12-30 (stage 3; R-05, R-17, R-18, R-21, R-27, R-28, D-16).
 */

import { SIDES, sign, type ContractMonth, type Side } from "./contract";
import type { FuturesMarketSpec } from "./markets";
import { PreparedMarket } from "./preparedMarket";
import { withComingSession } from "./sessions";

export type NotReady =
  /** The feed gave nothing for this market. */
  | "no_prices"
  /** The newest finished session is older than the one before the coming session. */
  | "prices_stopped"
  /** No month with enough volume has the sessions a new trade needs. */
  | "too_little_history"
  /** N isn't a positive number. */
  | "no_n"
  /** No 20-day breakout has finished yet, so System 1 waits here. System 2 doesn't. */
  | "no_finished_breakout";

/** One side of a market, in quoted prices, not rounded for display. */
export interface SideLevels {
  contract: string;
  n: number;
  entry20: number;
  entry55: number;
  exit10: number;
  exit20: number;
}

export interface MarketReadiness {
  symbol: string;
  session: string;
  long: SideLevels | null;
  short: SideLevels | null;
  /** The last finished 20-day breakout. System 1 skips the next one when it won. */
  lastBreakout: { side: Side; won: boolean } | null;
  system1: NotReady | null;
  system2: NotReady | null;
}

/** `previousSession` is the session that must already be in the prices. */
export function marketReadiness(
  spec: FuturesMarketSpec,
  contracts: ContractMonth[],
  session: string,
  previousSession: string,
): MarketReadiness {
  const out: MarketReadiness = {
    symbol: spec.symbol,
    session,
    long: null,
    short: null,
    lastBreakout: null,
    system1: null,
    system2: null,
  };
  const blocked = (reason: NotReady) => ({ ...out, system1: reason, system2: reason });
  if (contracts.length === 0) return blocked("no_prices");
  // A month that has stopped getting prices can't be read as if it were quiet.
  const current = contracts.filter((c) => c.sessions.includes(previousSession) || c.lastTrade <= previousSession);
  if (!current.some((c) => c.sessions.at(-1)! >= previousSession)) return blocked("prices_stopped");

  const market = new PreparedMarket(
    spec,
    current.map((c) => (c.sessions.at(-1)! >= previousSession ? withComingSession(c, session) : c)),
  );
  if (!market.hasSession(session)) return blocked("prices_stopped");
  for (const side of SIDES) {
    const month = market.monthFor(side, session);
    if (!month) return blocked("too_little_history");
    const i = month.at(session)!;
    const n = month.mondayN[i];
    if (!(n > 0)) return blocked("no_n");
    const quoted = (facing: number) => sign(side) * facing;
    const levels = month.levels[side];
    out[side] = {
      contract: month.name,
      n,
      entry20: quoted(levels.entry20[i]),
      entry55: quoted(levels.entry55[i]),
      exit10: quoted(levels.exit10[i]),
      exit20: quoted(levels.exit20[i]),
    };
  }
  out.lastBreakout = market.lastBreakout(session, Infinity);
  if (!out.lastBreakout) out.system1 = "no_finished_breakout";
  return out;
}

