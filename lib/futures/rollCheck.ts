/**
 * The roll test: would the same system, run alone on the new month's own
 * prices, hold the same side? ref: SRC-047, approved table of 2026-12-30
 * (R-34). One contract a unit, no limits and no account.
 */

import { SIDES, type HourBar, type PreparedContract, type Side, type System } from "./contract";
import { tenDayExit } from "./preparedMarket";
import { buyFill, Trade } from "./trade";

/** Whether this month's own last finished 20-day breakout won, step by step through each session's hours. Null: none has finished. */
function ownBreakoutWins(month: PreparedContract): { from: number; won: boolean | null }[][] {
  let won: boolean | null = null;
  let open: { side: Side; entry: number; stop: number } | null = null;
  return month.sessions.map((_, i) => {
    const steps = [{ from: 0, won }];
    const finish = (result: boolean, from: number) => {
      won = result;
      steps.push({ from, won });
    };
    const n = month.mondayN[i];
    const count = month.hours(i, "long").length;
    for (let k = 0; k < count; k++) {
      if (open) {
        const bar = month.hours(i, open.side)[k];
        const exit = tenDayExit(month, open.side, i);
        if (bar.low <= Math.max(open.stop, exit)) {
          finish(exit > open.stop && Math.min(bar.open, exit) > open.entry, k);
          open = null;
        }
      }
      if (open || !Number.isFinite(n)) continue;
      const hit = nearestHit(month, i, k, (side) => month.levels[side].entry20[i]);
      if (!hit) continue;
      const entry = Math.max(hit.level, hit.bar.open);
      const stop = entry - 2 * n;
      if (hit.bar.low <= Math.max(stop, tenDayExit(month, hit.side, i))) finish(false, k + 1);
      else open = { side: hit.side, entry, stop };
    }
    return steps;
  });
}

/** Of the sides whose level was reached in this hour, the one nearer the open; the long on a tie. */
function nearestHit(month: PreparedContract, i: number, k: number, levelOf: (side: Side) => number, except?: Side) {
  let best: { side: Side; level: number; bar: HourBar; distance: number } | null = null;
  for (const side of SIDES) {
    if (side === except) continue;
    const bar = month.hours(i, side)[k];
    const level = levelOf(side);
    const distance = Math.abs(level - bar.open);
    if (bar.high >= level && (!best || distance < best.distance)) best = { side, level, bar, distance };
  }
  return best;
}

/** The side the system would hold at each session's close, run alone on this month; null when flat. */
export function sidesHeldAlone(month: PreparedContract, system: System): (Side | null)[] {
  const wins = ownBreakoutWins(month);
  const lastWon = (i: number, k: number) => wins[i].filter((step) => step.from <= k).at(-1)!.won;
  let trade: Trade | null = null;

  /** Everything that can happen to the open trade in one hour. */
  const runHour = (open: Trade, bar: HourBar, i: number, justOpened: boolean) => {
    const channel = month.exitLevel(system, open.side, i);
    if (!justOpened) open.takeExits(bar, channel, month.tick);
    open.takeAdds(bar, (level) => {
      open.addUnit(buyFill(bar.open, level, month.tick), 1, month.sessions[i]);
      return true;
    });
    open.takeWorstCase(bar, channel, month.tick);
    return open.units.length > 0;
  };

  return month.sessions.map((date, i) => {
    const n = month.mondayN[i];
    trade?.newWeek(n);
    const count = month.hours(i, "long").length;
    for (let k = 0; k < count; k++) {
      let justClosed: Side | undefined;
      if (trade) {
        if (runHour(trade, month.hours(i, trade.side)[k], i, false)) continue;
        justClosed = trade.side;
        trade = null;
      }
      if (Number.isNaN(n)) continue;
      const won = system === "S2" ? true : lastWon(i, k);
      if (won === null) continue; // System 1 waits for a finished breakout here too
      const hit = nearestHit(
        month,
        i,
        k,
        (side) => (won ? month.levels[side].entry55[i] : month.levels[side].entry20[i]),
        justClosed,
      );
      if (!hit) continue;
      const opened: Trade = new Trade(hit.side, n, date);
      opened.addUnit(buyFill(hit.bar.open, hit.level, month.tick), 1, date);
      if (runHour(opened, hit.bar, i, true)) trade = opened;
    }
    return trade ? trade.side : null;
  });
}
