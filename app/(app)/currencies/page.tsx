import { Suspense } from "react";
import { notFound } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { ownerOf } from "@/lib/auth/owner";
import { FOREX_MAJORS } from "@/lib/data/oandaCandles";
import { type OandaAccount, readOandaAccount } from "@/lib/data/oandaAccount";
import { sizeForex } from "@/lib/instruments/forexSizing";
import { formatPairPrice } from "@/lib/instruments/pips";
import { scanForexPair, type ForexSetup } from "@/lib/scan/forexScan";
import { createClient } from "@/lib/supabase/server";

/**
 * The owner's currency setups. Private: 404 to everyone else, so the page
 * discloses nothing, and no title is set for the same reason. Rendered on the
 * server with no client component, so no price reaches a script or a cache, and
 * nothing is stored. The shared setup card isn't used on purpose: it writes
 * dollars and cents and links to a ticker page that no pair has.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Percent of the practice account risked in the sizes shown. An engineering choice. */
const RISK_PCT = 1;

const time = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

function sizeLine(s: ForexSetup, account: OandaAccount | null): string {
  if (!s.plan || !s.side || !s.quote) return "";
  const marginRate = account?.marginRates[s.symbol];
  const size =
    account && marginRate
      ? sizeForex({ symbol: s.symbol, side: s.side, equity: account.equity, marginAvailable: account.marginAvailable, marginRate, riskPct: RISK_PCT, entry: s.plan.entry, stop: s.plan.stop, spread: s.quote.spread })
      : null;
  if (!size) return "Size not available: the practice account could not be read.";
  if (size.units < 1) return "No size fits the practice account.";
  return `${size.units.toLocaleString("en-US")} units risks ${usd(size.riskUsd)} over ${size.stopPips.toFixed(1)} pips, spread included. Margin ${usd(size.marginUsd)}.`;
}

async function Pair({ symbol, account }: { symbol: string; account: Promise<OandaAccount | null> }) {
  const [s, held] = await Promise.all([scanForexPair(symbol), account]);
  const price = (n: number) => formatPairPrice(symbol, n);
  return (
    <Card>
      <CardContent className="flex flex-col gap-2 pt-4 text-sm sm:pt-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="text-base font-semibold">{symbol}</h2>
          {s.quote && (
            <span className="font-mono text-muted">
              {price(s.quote.price)} at {time.format(new Date(s.quote.at))} ET
            </span>
          )}
        </div>
        {s.error ? (
          <p className="text-muted">{s.error}</p>
        ) : !s.side ? (
          <p className="text-muted">No setup.</p>
        ) : (
          <p>
            {s.side === "buy" ? "Buy" : "Sell"} setup, {s.tier}, {s.score?.toFixed(1)} of 9.{!s.plan && " No plan stands."}
          </p>
        )}
        {s.plan && (
          <>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
              {([["Entry", s.plan.entry], ["Stop", s.plan.stop], ["TP1", s.plan.tp1], ["MTP", s.plan.mtp]] as const).map(([label, value]) => (
                <div key={label}>
                  <dt className="text-muted">{label}</dt>
                  <dd className="font-mono">{price(value)}</dd>
                </div>
              ))}
            </dl>
            <p className="text-muted">{sizeLine(s, held)}</p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default async function CurrenciesPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!ownerOf(user)) notFound();

  const account = readOandaAccount(FOREX_MAJORS);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div>
        <h1 className="text-xl font-semibold sm:text-2xl">Currency setups</h1>
        <p className="text-sm text-muted">
          Only you can see this page. These setups are unproven: the scanner has not been tested on currencies. Nothing
          here places an order. Sizes risk {RISK_PCT}% of your practice account.
        </p>
      </div>
      {FOREX_MAJORS.map((symbol) => (
        <Suspense
          key={symbol}
          fallback={
            <Card>
              <CardContent className="pt-4 text-sm text-muted sm:pt-5">Reading {symbol}…</CardContent>
            </Card>
          }
        >
          <Pair symbol={symbol} account={account} />
        </Suspense>
      ))}
    </div>
  );
}
