/**
 * Which option contracts a member's tier may open (`optionsPlanMode`,
 * `lib/entitlements/policy.ts`; owner, 2026-12-08, built 2026-12-09).
 * -----------------------------------------------------------------------------
 * - `strict` (Novice): only a contract with at least the 30-day term left
 *   (ref: SRC-001 Ch. 19A, "buying PUTS and CALLS good 30 days";
 *   `GANN_OPTION_DAYS`). No same-day contract.
 * - `same_day_paper` (Pro): the same term, and a contract expiring today
 *   only on paper, as practice.
 * - `same_day_live` (Expert, Wall Street): any listed expiration, paper or
 *   live. Live options for members still have no order path
 *   (`place-order.ts` refuses them), so today this opens the paper book only.
 *
 * Days are counted on New York calendar dates, so the answer does not move
 * within a trading day. The owner's own accounts are not held here: their
 * cheap-contract plan runs under its own rules (`option-plan.ts`,
 * `sim-option-trader.ts`), which this field does not change; the caller
 * passes `owner` for them.
 *
 * Pure and client-safe: the order ticket greys out what the server would
 * refuse, with the same words. No source is named in any string here.
 *
 * Three-question basis: 1. The term is the cited one (tier A, his own
 * course). 2. The 30 days is a holding term, not a cycle claim; the
 * periodicity checklist does not apply. 3. Polarity: the strict term and the
 * same-day contract are the two poles of one rule, opened tier by tier;
 * creation: the tier (who) and the contract's term (how long) join into the
 * set of contracts this member may open, which neither gives alone, and it
 * re-enters on the ticket as the expirations offered.
 */

export type OptionsPlanMode = "strict" | "same_day_paper" | "same_day_live";
export type OptionAccount = "paper" | "live";

/**
 * The fewest days a contract needs left on the strict term: the cited 30-day
 * term, kept equal to `GANN_OPTION_DAYS` by a test rather than imported, so
 * the rule module stays out of the browser bundle.
 */
export const STRICT_OPTION_DAYS = 30;

const DAY_MS = 86_400_000;

/** The New York calendar date, YYYY-MM-DD. */
export function nyDateOf(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

/** Whole calendar days from `today` to `expiration` (both YYYY-MM-DD); NaN when either is malformed. */
export function daysToExpiration(expiration: string, today: string): number {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(expiration) || !re.test(today)) return NaN;
  const a = Date.parse(`${expiration}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
  return Math.round((a - b) / DAY_MS);
}

export type OptionTermHold = { code: "option_expired" | "option_same_day" | "option_short_term"; message: string };

/**
 * Why this tier may not open a contract expiring on `expiration`, or null when
 * it may. Fails closed: an unreadable expiration is held.
 */
export function optionTermHold(q: {
  mode: OptionsPlanMode;
  account: OptionAccount;
  expiration: string;
  now: number;
  owner?: boolean;
}): OptionTermHold | null {
  const days = daysToExpiration(q.expiration, nyDateOf(q.now));
  if (!Number.isFinite(days) || days < 0) {
    return { code: "option_expired", message: "This contract has expired or its expiration couldn't be read. Nothing was placed." };
  }
  if (q.owner) return null;
  if (q.mode === "same_day_live") return null;
  if (days >= STRICT_OPTION_DAYS) return null;
  if (days === 0 && q.mode === "same_day_paper" && q.account === "paper") return null;
  if (days === 0) {
    return {
      code: "option_same_day",
      message:
        q.mode === "same_day_paper"
          ? "Contracts that expire today are for paper practice on your plan. Pick one at least 30 days out, or place this one on paper. Nothing was placed."
          : `Your plan trades contracts with at least ${STRICT_OPTION_DAYS} days left, not ones that expire today. Pick a later expiration. Nothing was placed.`,
    };
  }
  return {
    code: "option_short_term",
    message: `Your plan trades contracts with at least ${STRICT_OPTION_DAYS} days left; this one has ${days}. Pick a later expiration. Nothing was placed.`,
  };
}

/** The same rule as a yes/no, for greying out an expiration in a picker. */
export function optionExpirationOpen(q: Parameters<typeof optionTermHold>[0]): boolean {
  return optionTermHold(q) === null;
}
