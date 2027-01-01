/**
 * The app's futures rules against the separately written reference version
 * (lib/research/src047p), trade for trade, on made-up prices. The answers in
 * the fixture come from that version:
 *
 *   cd lib/research && python3 -m src047p.tests.made_up fixture \
 *     ../futures/__tests__/fixtures/reference-answers.json
 *
 * FUTURES_PARITY_FILE=<file> checks a wider set made with `wide` instead.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FuturesPrices, PracticeAccount } from "../account";
import type { System } from "../contract";
import { checksum, madeUpMarket } from "./madeUp";

type Row = (string | number | boolean | null)[];

interface Answer {
  system: System;
  closed: Row[];
  refused: Row[];
  rolls: Row[];
  sizes: Row[];
  days: Row[];
}

interface Case {
  seed: number;
  markets: string[];
  startEquity: number;
  start: string | null;
  checksum: Record<string, number>;
  answers: Answer[];
}

const file = process.env.FUTURES_PARITY_FILE ?? path.join(__dirname, "fixtures", "reference-answers.json");
const cases = JSON.parse(readFileSync(file, "utf8")) as Case[];

/** Same rows in the same order; numbers to a part in a hundred million (a tenth of a cent on $100,000). */
function expectSameRows(got: Row[], want: Row[], what: string): void {
  got.forEach((row, i) => {
    const other = want[i];
    const same =
      other?.length === row.length &&
      row.every((x, k) => {
        const y = other[k];
        if (typeof x !== "number" || typeof y !== "number") return x === y;
        return Math.abs(x - y) <= 1e-8 * Math.max(1, Math.abs(y));
      });
    if (!same) expect(row, `${what}, row ${i}`).toEqual(other);
  });
  expect(got.length, `${what}, number of rows`).toBe(want.length);
}

const signed = (side: "long" | "short") => (side === "long" ? 1 : -1);

describe.each(cases)("made-up markets, seed $seed", (c) => {
  const markets = c.markets.map((symbol) => madeUpMarket(symbol, c.seed));
  const prices = new FuturesPrices(markets);

  it("builds the same prices as the reference version", () => {
    for (const m of markets) {
      const want = c.checksum[m.spec.symbol];
      expect(Math.abs(checksum(m.contracts) - want)).toBeLessThanOrEqual(1e-9 * Math.abs(want));
    }
  });

  it.each(c.answers)("$system gives the same trades, refusals, rolls, cuts and equity", (want) => {
    const account = new PracticeAccount(prices, {
      system: want.system,
      startEquity: c.startEquity,
      start: c.start ?? undefined,
    }).run();
    expectSameRows(
      account.closedUnits.map((t) => [
        t.symbol, signed(t.side), t.tradeId, t.tradeOpenedOn, t.entryDate, t.exitDate,
        t.entry, t.exit, t.contracts, t.n, t.profit, t.costs, t.movedN, t.reason,
      ]),
      want.closed,
      "closed units",
    );
    expectSameRows(account.refusals.map((r) => [r.date, r.symbol, signed(r.side), r.kind, r.reason]), want.refused, "refusals");
    expectSameRows(account.rolls.map((r) => [r.date, r.symbol, r.from, r.to, r.taken]), want.rolls, "rolls");
    expectSameRows(account.sizeChanges.map((s) => [s.date, s.accountSize, s.kind]), want.sizes, "account size");
    const days = new Map(account.days.map((d) => [d.date, d]));
    expectSameRows(
      want.days.map(([date]) => {
        const d = days.get(date as string)!;
        return [d.date, d.closed, d.equity, d.accountSize, d.gross, d.units];
      }),
      want.days,
      "days",
    );
  });
});
