/**
 * Close one live position at market from the Portfolio page's Live view.
 *
 * A resting protective stop holds the shares it covers, so the broker refuses
 * a close while it works. The order is: cancel the symbol's resting exit
 * orders, close at market, and if the close fails put the stop back, so a
 * failed close never leaves a position without its stop. Broker calls are
 * passed in, so the sequence is tested without one. Real money: a caller
 * reaches this only from an explicit, confirmed click.
 */

export interface LiveCloseBroker {
  positions: () => Promise<{ symbol: string; side?: string; qty: string }[]>;
  openOrders: () => Promise<
    { id: string; symbol: string; side: "buy" | "sell"; type: string; qty: string | null; stop_price?: string | null; limit_price?: string | null }[]
  >;
  cancel: (orderId: string) => Promise<unknown>;
  close: (symbol: string) => Promise<unknown>;
  restoreStop: (o: { symbol: string; side: "buy" | "sell"; qty: number; stopLoss: number }) => Promise<unknown>;
}

export type LiveCloseResult =
  | { ok: true; symbol: string; closedQty: number; cancelledOrders: number }
  | { ok: false; status: number; error: string; code: string };

export async function closeLivePosition(broker: LiveCloseBroker, rawSymbol: string): Promise<LiveCloseResult> {
  const symbol = rawSymbol.trim().toUpperCase();
  let positions;
  try {
    positions = await broker.positions();
  } catch {
    return { ok: false, status: 502, code: "positions_unreadable", error: "Your live positions couldn't be read from the broker, so nothing was closed." };
  }
  const held = positions.find((p) => p.symbol.toUpperCase() === symbol);
  const qty = held ? Math.abs(Number(held.qty)) : 0;
  if (!held || !(qty > 0)) {
    return { ok: false, status: 409, code: "no_position", error: `The live account holds no ${symbol} position, so nothing was closed.` };
  }
  const exitSide: "buy" | "sell" = held.side === "short" ? "buy" : "sell";

  let orders;
  try {
    orders = await broker.openOrders();
  } catch {
    return { ok: false, status: 502, code: "orders_unreadable", error: "The account's resting orders couldn't be read, so nothing was closed." };
  }
  const resting = orders.filter((o) => o.symbol.toUpperCase() === symbol && o.side === exitSide);

  const cancelled: typeof resting = [];
  for (const o of resting) {
    try {
      await broker.cancel(o.id);
      cancelled.push(o);
    } catch {
      await restore(broker, cancelled, exitSide);
      return { ok: false, status: 502, code: "cancel_failed", error: `A resting ${symbol} order couldn't be cancelled, so the position was not closed and its stops are back in place.` };
    }
  }

  try {
    await broker.close(symbol);
  } catch (err) {
    const restored = await restore(broker, cancelled, exitSide);
    const why = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 502,
      code: "close_failed",
      error: `The broker refused the close (${why}). ${
        cancelled.length === 0 ? "No stop was resting." : restored ? "The stop was put back." : "The stop could NOT be put back: set one at your broker now."
      }`,
    };
  }
  return { ok: true, symbol, closedQty: qty, cancelledOrders: cancelled.length };
}

/** Re-place each cancelled stop. True when every one went back (or none needed to). */
async function restore(
  broker: LiveCloseBroker,
  cancelled: { symbol: string; qty: string | null; stop_price?: string | null }[],
  side: "buy" | "sell",
): Promise<boolean> {
  let all = true;
  for (const o of cancelled) {
    const stop = Number(o.stop_price);
    const q = Number(o.qty);
    if (!(stop > 0) || !(q > 0)) continue; // a plain limit exit has no stop to restore
    try {
      await broker.restoreStop({ symbol: o.symbol, side, qty: q, stopLoss: stop });
    } catch {
      all = false;
    }
  }
  return all;
}
