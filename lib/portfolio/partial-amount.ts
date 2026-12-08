/**
 * How much of a position to close, given the four ways a person can say it:
 * a number of shares, a percentage of the shares, a percentage of the
 * position's dollar value, or a total dollar amount. Everything resolves to a
 * share count, rounded down (whole shares; crypto keeps six decimals), never
 * above what is held and never below one share. `price` is the value of one
 * unit held (market value / quantity), so it works for an option contract too.
 */
export type PartialMode = "shares" | "pct_shares" | "pct_value" | "dollars";

export interface PartialResult {
  qty: number | null;
  /** True when the amount asks for everything held: close the whole position. */
  all: boolean;
  /** Dollar value of the part at `price`. */
  value: number | null;
  error: string | null;
}

export function resolvePartial(input: {
  mode: PartialMode;
  amount: number;
  held: number;
  price: number;
  fractional?: boolean;
}): PartialResult {
  const { mode, amount, held, price, fractional = false } = input;
  const fail = (error: string): PartialResult => ({ qty: null, all: false, value: null, error });
  if (!Number.isFinite(amount) || amount <= 0) return fail("Enter an amount above zero.");
  if (!Number.isFinite(held) || held <= 0) return fail("Nothing is held.");
  const needsPrice = mode === "pct_value" || mode === "dollars";
  if (needsPrice && (!Number.isFinite(price) || price <= 0)) return fail("No price to convert a dollar amount.");

  let raw: number;
  if (mode === "shares") raw = amount;
  else if (mode === "pct_shares") raw = (held * amount) / 100;
  else if (mode === "pct_value") raw = (held * amount) / 100; // every share is worth the same, so a share of the value is a share of the shares
  else raw = amount / price;
  if (mode !== "shares" && mode !== "dollars" && amount > 100) return fail("A percentage can't be above 100.");

  const step = fractional ? 1e6 : 1;
  const qty = Math.floor(raw * step + 1e-9) / step;
  if (qty < (fractional ? 1e-6 : 1)) return fail(fractional ? "That is too small to sell." : "That is less than one share. Enter a larger amount.");
  if (qty >= held - 1e-9) return { qty: held, all: true, value: Number.isFinite(price) ? held * price : null, error: null };
  return { qty, all: false, value: Number.isFinite(price) ? qty * price : null, error: null };
}
