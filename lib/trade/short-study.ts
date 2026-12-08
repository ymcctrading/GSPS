/**
 * Stock shorts are for study only (owner, 2026-12-08: "Keep showing short
 * setups for study, but no alerts or auto-trade until they are understood";
 * "we will forgo shorts (outside of option puts) until we better understand
 * them").
 *
 * Why: the six-year replay (832 large caps, 2020-10-30 to 2026-12) lost on
 * the short side, -2,431R over 31,052 trades, while buys made +1,095R, and the
 * forward record since 2026-11-11 agrees (paper shorts -73.5R over 108).
 * Method: "when in doubt, keep out" (ref: SRC-007 p.255).
 *
 * What it does, on every surface it fits:
 * - Scans (daily and intraday), the setup card, the ticker page and the
 *   replay keep showing a short setup, labelled with `SHORT_STUDY_HOLD`.
 * - No alert, push, email, digest or pre-open notice is sent for a short
 *   setup (`isStudyOnlyShort`).
 * - Nothing automated opens a short in shares: an order from a plan
 *   (`sourcePlanId` or `automated`: the portfolio manager, Guided Mode, the demo
 *   account, pyramid adds, the autonomous engine)
 *   that would open a short is refused (`studyOnlyShortRefusal`).
 * - A member's own short on the order ticket still goes, with
 *   `SHORT_STUDY_WARNING`; buying a put (an option) is untouched.
 * - A short already open keeps its stop, its exits and its level notices: those
 *   manage risk on a position, they don't open one.
 *
 * Revert: set `STOCK_SHORTS_STUDY_ONLY` to false once the owner decides shorts
 * are understood. Client-safe and pure.
 */

/** The owner's switch. True: stock shorts are shown for study, never alerted or auto-traded. */
export const STOCK_SHORTS_STUDY_ONLY = true;

/** The label a short setup carries wherever it is shown. */
export const SHORT_STUDY_HOLD =
  "Short setup: shown for study only. Short setups are not alerted or traded automatically while they are being studied. A put option is one way to act on a sell.";

/** The warning a member's own short order on the ticket goes with. */
export const SHORT_STUDY_WARNING =
  "Short setups are for study only right now: GSPS doesn't alert or auto-trade them. This short is your own call; a put option is one way to act on a sell with the loss capped at the premium.";

/** Every spelling of a short direction the platform uses. */
const SHORT_WORDS: ReadonlySet<string> = new Set([
  "bearish",
  "down",
  "short",
  "sell",
]);

/** True when a setup or alert in this direction is a short (any spelling the platform uses). */
export function isShortDirection(
  direction: string | null | undefined,
): boolean {
  return direction != null && SHORT_WORDS.has(direction.toLowerCase());
}

/**
 * True when a setup in this direction is held for study: a short while the
 * switch is on. An option (a put is bought, not shorted) is never held.
 */
export function isStudyOnlyShort(
  direction: string | null | undefined,
  assetClass?: string | null,
): boolean {
  if (!STOCK_SHORTS_STUDY_ONLY) return false;
  if (assetClass === "option") return false;
  return isShortDirection(direction);
}

export interface StudyOnlyShortRefusal {
  status: number;
  body: { error: string; code: "short_study_only" };
}

/**
 * The refusal for an automated order (one from a plan, Guided Mode, the demo
 * account or a pyramid add) that would open or grow a short in shares, or null. `opensShort` is `short-eligibility.ts#opensShort`'s answer.
 */
export function studyOnlyShortRefusal(
  input: { symbol: string; assetClass?: string | null; automated: boolean },
  opensShort: boolean,
): StudyOnlyShortRefusal | null {
  if (
    !STOCK_SHORTS_STUDY_ONLY ||
    !opensShort ||
    !input.automated ||
    input.assetClass === "option"
  )
    return null;
  return {
    status: 409,
    body: {
      error: `${input.symbol.toUpperCase()}: short setups are for study only, so nothing automated opens a short. Nothing was placed.`,
      code: "short_study_only",
    },
  };
}

/** The ticket's warning for a member's own short, or null. */
export function studyOnlyShortWarning(
  input: { assetClass?: string | null; automated: boolean },
  opensShort: boolean,
): string | null {
  if (
    !STOCK_SHORTS_STUDY_ONLY ||
    !opensShort ||
    input.automated ||
    input.assetClass === "option"
  )
    return null;
  return SHORT_STUDY_WARNING;
}
