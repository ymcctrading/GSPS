/**
 * A-RISK-16: the twenty-four never-failing rules (ref: SRC-003,
 * 1930, Ch. II pp. 18-28; repeated in ref: SRC-005
 * pp. 15-16; confirmed in the W005 and W009 reading notes, 2026-10-16).
 *
 * A check reading, not an order block: each rule records where GSPS already
 * carries it, or why it can't. Nothing here is imported by a placement path,
 * and `lib/risk/position-limits.ts` and `lib/risk/config.ts` are untouched.
 * The test beside it checks that every file named here exists, so a rule
 * can't quietly lose its home.
 *
 * Status:
 * - "enforced": a placement, sizing, exit or verdict path applies it.
 * - "differs": GSPS applies a related rule that isn't the same as this one.
 *   It's recorded for the owner and nothing is changed.
 * - "person": a rule about the trader's own conduct that no code can check.
 *
 * Three-question basis:
 * 1. Gann: as cited, Tier A.
 * 2. Cycles: no periodicity claim; Dewey does not apply.
 * 3. Hermetic: Cause and Effect (each rule names the cause of a loss it
 *    prevents) and Mentalism (half the list is the trader's own mind).
 */

export interface NeverFailingRule {
  n: number;
  rule: string;
  status: "enforced" | "differs" | "person";
  /** Repo-relative file that carries it, when enforced or differing. */
  where?: string;
  note?: string;
}

export const NEVER_FAILING_RULES: NeverFailingRule[] = [
  { n: 1, rule: "Keep the risk on any one trade small.", status: "enforced", where: "lib/risk/gannCapital.ts", note: "The per-trade risk limit (riskTenthRefusal) and the capital-per-share rule (CAPITAL_POINTS_PER_SHARE; NSTD p.46, Rule 1; PTC pp.29-30). Checked at placement, paper and live, and in Guided and portfolio-manager sizing; never on a protective order. The replay measures R per unit and sizes no position." },
  { n: 2, rule: "Use a stop-loss order on every trade.", status: "enforced", where: "lib/gann/pointScale.ts", note: "threePoints(), price-scaled, behind every stop." },
  { n: 3, rule: "Never overtrade.", status: "enforced", where: "lib/risk/gannCapital.ts", note: "Overtrading is trading beyond the capital rules (CAPITAL_POINTS_PER_SHARE, riskTenthRefusal, MAX_OPEN_STOCKS), at placement, paper and live, resting entries counted. The percent ceilings (lib/risk/position-limits.ts) hold Novice only since 2026-10-21." },
  { n: 4, rule: "Move the stop to break-even once the trade is well ahead.", status: "enforced", where: "lib/gann/exitRules.ts", note: "M-E6, threePoints() price-scaled." },
  { n: 5, rule: "Never buck the trend.", status: "enforced", where: "lib/scan/entrySelection.ts", note: "The trend is read at the level: a buying point that holds is the trend turning (ref: SRC-004 p.48), so since 2026-12-10 a buy that stands is the trade even against the weighted trend, and the with-trend sale is set aside (chooseSessionEntry, EntryAlignment.buyWhenBoth; measured on the six-year replay, those sales lost in every year). When only one side arms, it is the trade (D-04), and with no trend on any chart and no buying point the scan stands aside instead of defaulting to a short (applyStandAsideHold in lib/scoring/score.ts, D-05). The live scan and the replay share chooseSessionEntry; the replay trades only armed points, so it never reaches the stand-aside case." },
  { n: 6, rule: "When in doubt, get out, and don't get in when in doubt.", status: "enforced", where: "lib/scan/entrySelection.ts", note: "Don't get in: with no trend on any chart and a buying point on each side, the setup holds to Watch until a definite trend shows (twoSidedDoubt, applyTwoSidedDoubtHold; MC p.251, Commodities p.255), live and in the replay; with no trend and nothing armed the scan stands aside (applyStandAsideHold). Getting out of an open trade in doubt stays the person's call." },
  { n: 7, rule: "Trade only in active stocks.", status: "enforced", where: "lib/scan/liquidity.ts", note: "The platform-wide liquidity floor every scan applies." },
  { n: 8, rule: "Spread risk over several stocks.", status: "enforced", where: "lib/risk/gannCapital.ts", note: "At most 5 stocks open at once (owner, 2026-10-16; the owner's own two accounts 10 while testing, 2026-12-08); crypto keeps TTA pp.203-204's limit for other markets." },
  { n: 9, rule: "Never limit orders; buy and sell at the market.", status: "enforced", where: "lib/gann/entryTrigger.ts", note: "The reaction entry keeps its zone (W006 pp.20, 46-47) and drops the fixed price: once a closed bar trades into the zone the entry is a market order (gannBuyZone; Commodities rule 9 pp.43-45 and p.19). Placement, confirmation and the replay (next bar's open) read it. A limit a person prices themselves stays theirs." },
  { n: 10, rule: "Don't close a trade without a good reason; follow with a stop.", status: "enforced", where: "lib/gann/exitRules.ts", note: "Positions exit on stops and exit signals, not a fixed target." },
  { n: 11, rule: "Accumulate a surplus.", status: "person" },
  { n: 12, rule: "Never buy just to get a dividend.", status: "person" },
  { n: 13, rule: "Never average a loss.", status: "enforced", where: "lib/gann/pyramid.ts", note: "Adds only to a position in profit: the suggestion after a full step, and placement refuses any add to a position not in profit (averagingLossRefusal)." },
  { n: 14, rule: "Never get out of the market because you have lost patience, or in because you are anxious from waiting.", status: "person" },
  { n: 15, rule: "Avoid taking small profits and big losses.", status: "enforced", where: "lib/gann/exitRules.ts", note: "No fixed target; the stop trails on structure." },
  { n: 16, rule: "Never cancel a stop after placing it.", status: "enforced", where: "lib/trade/place-order.ts", note: "Protective orders are never blocked by any gate." },
  { n: 17, rule: "Avoid getting in and out too often.", status: "enforced", where: "lib/risk/lossSeries.ts", note: "Three losses in a row bring a stop-and-review warning; nothing is blocked (owner, 2026-12-16)." },
  { n: 18, rule: "Be just as willing to sell short as to buy.", status: "enforced", where: "lib/gann/entryTrigger.ts", note: "Every entry rule has its short mirror." },
  { n: 19, rule: "Never buy because a price is low or sell short because it is high.", status: "enforced", where: "lib/gann/entryTrigger.ts", note: "Entries need a crossing of an old level, not a price level alone." },
  { n: 20, rule: "Pyramid only after resistance levels are crossed.", status: "enforced", where: "lib/gann/pyramid.ts" },
  { n: 21, rule: "Pyramid longs in stocks with small capital and shorts in stocks with large capital.", status: "enforced", where: "lib/gann/pyramid.ts", note: "Adds read the stored share count: longs under 500 million shares, shorts at or above it (an engineering cutoff; the text gives none). Live suggestion and replay alike." },
  { n: 22, rule: "Never hedge.", status: "person", note: "GSPS never opens a hedge; a person can." },
  { n: 23, rule: "Never change position without a good reason.", status: "person" },
  { n: 24, rule: "Avoid increasing trading after a long run of success.", status: "enforced", where: "lib/risk/dynamic-risk.ts", note: "The trading unit is never raised on the gains of a long run of wins (gannRiskCapital, readWinningRun: three closed wins in a row, an engineering count), at placement and in the portfolio manager. The replay sizes no position." },
];
