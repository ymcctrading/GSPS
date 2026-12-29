#!/usr/bin/env node
/**
 * The raised stop's paper record: every auto-trader paper stock buy that carries a
 * `profit_lock`, followed from its own fill with today's stops, with the 1/4
 * start and with the 1/2 start (`lib/reports/profitLockRecord.ts`). Read-only:
 * it writes no row and places no order.
 *
 * Usage (research environment; the proxy adds the Alpaca key):
 *   NODE_USE_ENV_PROXY=1 MARKET_DATA_PROVIDER=alpaca ALPACA_API_KEY=via-proxy ALPACA_API_SECRET=via-proxy \
 *   NEXT_PUBLIC_SUPABASE_URL=… SUPABASE_SECRET_KEY=… \
 *   node scripts/profit-lock-record.mjs [--end ISO] [--plans FILE]
 *
 *   --plans  read the trades from this JSON file instead of the database: an
 *            array of `protocol_exits` rows, each with `intraday`, `fast` and
 *            `protect_profits` booleans added. Whose trades they are isn't
 *            checked: leave out any placed by hand.
 *
 * Not modelled: a stop or target edited by hand, shares sold by hand, bad-news
 * offers and a reversal's cover. Candles are one minute.
 */
import { createServer } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const end = arg("end") ? new Date(arg("end")) : new Date();
if (!Number.isFinite(end.getTime())) {
  console.error(`profit-lock-record: --end is not a date: ${arg("end")}`);
  process.exit(2);
}
const server = await createServer({
  configFile: false,
  root,
  resolve: { alias: { "@": root } },
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "warn",
});
let exitCode = 0;
try {
  const { followTrade, summariseRecord, RECORD_ARMS } = await server.ssrLoadModule("/lib/reports/profitLockRecord.ts");
  const { readStoredProfile } = await server.ssrLoadModule("/lib/trade/exit-profile-plan.ts");
  const { readStoredProfitLock } = await server.ssrLoadModule("/lib/trade/profit-lock.ts");
  const { regularSessionBars } = await server.ssrLoadModule("/lib/gann/intradayExit.ts");
  const { getMarketDataProvider } = await server.ssrLoadModule("/lib/data/provider.ts");
  const { assertLiveMarketData } = await server.ssrLoadModule("/lib/data/feed-mode.ts");
  const { monthlyChartFrom } = await server.ssrLoadModule("/lib/scan/entrySelection.ts");
  const provider = getMarketDataProvider();
  assertLiveMarketData("follow paper trades", provider);

  let rows;
  if (arg("plans")) {
    rows = JSON.parse(await readFile(arg("plans"), "utf8"));
  } else {
    const { serviceRoleKey } = await server.ssrLoadModule("/lib/supabase/service-key.ts");
    const { createClient } = await server.ssrLoadModule("@supabase/supabase-js");
    const { autoTraderTrades } = await server.ssrLoadModule("/lib/trade/exit-manager-sim.ts");
    const { positionExitStyle, traderExitPrefs } = await server.ssrLoadModule("/lib/trade/exit-style.ts");
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, serviceRoleKey(), { auth: { persistSession: false } });
    const { data, error } = await db
      .from("protocol_exits")
      .select("id, user_id, symbol, entry_price, stop_loss, take_profit_1, master_profit, entry_order_id, exit_profile, profit_lock, created_at")
      .eq("mode", "paper")
      .is("merged_into", null)
      .not("profit_lock", "is", null)
      .order("created_at", { ascending: true })
      .limit(1000);
    if (error) throw new Error(`could not read protocol_exits: ${error.message}`);
    rows = [];
    for (const r of data) {
      // The auto-trader's trades only: the same reading the exit manager uses.
      const auto = await autoTraderTrades(db, [r]);
      if (!auto) throw new Error("could not read whose trades these are");
      if (!auto(r)) continue;
      const prefs = await traderExitPrefs(db, r.user_id);
      const { style } = await positionExitStyle(db, prefs.styleHistory, r.created_at, r.entry_order_id, "id", r.symbol);
      rows.push({ ...r, intraday: style === "intraday", fast: style === "fast", protect_profits: prefs.protectProfits });
    }
  }

  const results = [];
  for (const r of rows) {
    const lock = readStoredProfitLock(r.profit_lock);
    if (!lock) continue;
    const filled = new Date(r.created_at);
    const dailyFrom = new Date(filled.getTime() - 730 * 86_400_000);
    // Ten days before the fill, for the intraday trail's own swings.
    const [minutes, daily, monthly] = await Promise.all([
      provider.fetchBars(r.symbol, "1Min", new Date(filled.getTime() - (r.intraday ? 10 * 86_400_000 : 0)), end, "us_equity"),
      provider.fetchBars(r.symbol, "1Day", dailyFrom, end, "us_equity"),
      provider.fetchBars(r.symbol, "1Month", monthlyChartFrom(dailyFrom), end, "us_equity"),
    ]);
    const followed = followTrade(
      {
        symbol: r.symbol, openedAt: r.created_at, entry: Number(r.entry_price), stop: Number(r.stop_loss), lock,
        profile: readStoredProfile(r.exit_profile), intraday: r.intraday === true, fast: r.fast === true,
        protect: r.protect_profits ? { tp1: Number(r.take_profit_1), mtp: r.master_profit == null ? null : Number(r.master_profit) } : null,
      },
      regularSessionBars(minutes, false), daily, monthly,
    );
    if (!followed) {
      console.log(`${r.symbol} ${r.created_at}: no candle since the fill`);
      continue;
    }
    results.push(followed);
    console.log(`${r.symbol} ${r.created_at}: ` + RECORD_ARMS.map((a) => `${a} ${followed[String(a)].netPct.toFixed(2)}% ${followed[String(a)].reason}`).join(" | "));
  }
  const summary = summariseRecord(results);
  const et = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }).format(end);
  console.log(`\nTo ${et} ET. ${results.length} trade(s) followed; the figures count those every version has closed.`);
  for (const [arm, s] of Object.entries(summary)) {
    console.log(
      `${arm}: trades ${s.trades}, average net ${s.averageNetPct == null ? "NOT MEASURED" : `${s.averageNetPct.toFixed(3)}%`}, closed in profit ${s.closedInProfit}, good trades closed too early ${s.goodTradesClosedEarly}`,
    );
  }
} catch (err) {
  console.error(`profit-lock-record: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await server.close();
}
process.exit(exitCode);
