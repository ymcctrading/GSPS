"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn, formatPct, formatUsd } from "@/lib/utils";
import type { LiveAccountSnapshot } from "@/lib/portfolio/live-account";
import { useTerms } from "@/components/vocabulary";
import { longDate } from "@/lib/portfolio/long-date";

type State = { kind: "loading" } | { kind: "not_connected" } | { kind: "error"; message: string } | { kind: "ok"; data: LiveAccountSnapshot };

const usd = (v: number | null) => (v == null ? "—" : formatUsd(v));
const pct = (v: number | null) => (v == null ? "—" : formatPct(v * 100));
const tone = (v: number | null) => (v == null ? undefined : v >= 0 ? "text-bull" : "text-bear");

/**
 * The Portfolio page's Live view: the member's own Alpaca live account, read
 * from the broker. Real money: a buy goes through `/api/orders` (every risk
 * gate and the $18 cash floor) and a close through `/api/portfolio/live/close`,
 * each only after an explicit confirm step.
 */
export function LiveAccountView() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [notice, setNotice] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      fetch("/api/portfolio/live")
        .then(async (res) => {
          const text = await res.text();
          let body: Record<string, unknown> = {};
          try {
            body = text ? JSON.parse(text) : {};
          } catch {
            body = {};
          }
          if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `The live account couldn't be read (${res.status}).`);
          if (body.connected === false) setState({ kind: "not_connected" });
          else setState({ kind: "ok", data: body as unknown as LiveAccountSnapshot });
        })
        .catch((err) => setState({ kind: "error", message: err instanceof Error ? err.message : String(err) })),
    [],
  );

  async function closeIt(symbol: string) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/portfolio/live/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol, confirm: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setNotice({ tone: "bad", text: typeof body.error === "string" ? body.error : `The close failed (${res.status}).` });
      else setNotice({ tone: "ok", text: `Close sent for ${symbol}. It fills at market; the figures update within seconds.` });
    } catch (e) {
      setNotice({ tone: "bad", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
      setConfirmClose(null);
      load();
    }
  }

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  if (state.kind === "loading") return <p className="text-sm text-muted">Reading your live account…</p>;
  if (state.kind === "not_connected") {
    return (
      <Card>
        <CardContent className="flex flex-col gap-3 py-6 text-sm">
          <p>No live account is connected, or it is paused.</p>
          <div>
            <Link href="/settings">
              <Button variant="outline" size="sm">Connect it in Settings</Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    );
  }
  if (state.kind === "error") {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-bear">{state.message}</CardContent>
      </Card>
    );
  }

  const { account, positions, orders } = state.data;
  return (
    <div className="flex flex-col gap-4 sm:gap-6">
      <div role="note" className="rounded-lg border border-bear/40 bg-bear-soft/30 px-4 py-3 text-sm">
        <span className="font-semibold">Live account: real money.</span> These figures come straight from your broker. Orders and
        closes here are real and are sent only after you confirm them.
      </div>
      {notice && (
        <div role="status" className={cn("rounded-lg border px-4 py-3 text-sm", notice.tone === "ok" ? "border-bull/40" : "border-bear/40 text-bear")}>
          {notice.text}
        </div>
      )}
      <LiveOrderForm cash={account.cash} onDone={(n) => { setNotice(n); load(); }} />

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <LiveStat label="Equity" value={usd(account.equity)} />
        <LiveStat
          label="Today"
          value={account.dayPl == null ? "—" : `${usd(account.dayPl)} (${pct(account.dayPlPct)})`}
          className={tone(account.dayPl)}
        />
        <LiveStat label="Cash" value={usd(account.cash)} />
        <LiveStat label="Buying power" value={usd(account.buyingPower)} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Live positions ({positions.length})</CardTitle>
          <CardDescription>What the account holds now, at the broker&apos;s prices.</CardDescription>
        </CardHeader>
        <CardContent>
          {positions.length === 0 ? (
            <p className="text-sm text-muted">No open positions.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead className="text-left text-xs text-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Symbol</th>
                    <th className="py-2 pr-3 font-medium">Qty</th>
                    <th className="py-2 pr-3 font-medium">Entry</th>
                    <th className="py-2 pr-3 font-medium">Price</th>
                    <th className="py-2 pr-3 font-medium">Stop</th>
                    <th className="py-2 pr-3 font-medium">P/L</th>
                    <th className="py-2 pr-3 font-medium" />
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {positions.map((p) => (
                    <Fragment key={p.symbol}>
                    <tr className={cn("border-t border-border", p.option && "border-b-0")}>
                      <td className="py-2 pr-3 font-sans font-semibold">
                        {p.option ? (
                          <>
                            <span className="mr-2">{p.option.underlying}</span>
                            <Badge variant={p.option.kind === "call" ? "bull" : "bear"}>{p.option.kind === "call" ? "Call" : "Put"}</Badge>
                            <div className="mt-0.5 text-xs font-normal text-muted">
                              {`$${p.option.strike} strike, expires ${longDate(p.option.expiration)}`}
                            </div>
                            <div className="font-mono text-[11px] font-normal text-muted">{p.symbol}</div>
                          </>
                        ) : (
                          <>
                            {p.symbol} {p.side === "short" && <Badge variant="muted">short</Badge>}
                          </>
                        )}
                      </td>
                      <td className="py-2 pr-3">{p.qty ?? "—"}</td>
                      <td className="py-2 pr-3">{usd(p.avgEntryPrice)}</td>
                      <td className="py-2 pr-3">{usd(p.currentPrice)}</td>
                      <td className="py-2 pr-3">{p.stopPrice == null ? (
                          p.option ? (
                            <span className="font-sans text-xs text-muted" title="The broker can't rest a stop order on an option, so the app watches the stock and sells the contract at market when it reaches its stop.">
                              {p.option.watch ? p.option.watch.text : "No stop recorded"}
                            </span>
                          ) : (
                            <span className="font-sans text-bear">none resting</span>
                          )
                        ) : (
                          <>
                            {usd(p.stopPrice)} {p.stopPartial && <span className="font-sans text-bear">(part of the shares)</span>}
                          </>
                        )}</td>
                      <td className={cn("py-2 pr-3", tone(p.unrealizedPl))}>
                        {usd(p.unrealizedPl)} {p.unrealizedPlPct != null && `(${pct(p.unrealizedPlPct)})`}
                      </td>
                      <td className="py-2 pr-3 font-sans">
                        {confirmClose === p.symbol ? (
                          <span className="flex items-center gap-2">
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => closeIt(p.symbol)}>
                              {busy ? "Closing…" : "Confirm close"}
                            </Button>
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmClose(null)}>
                              Cancel
                            </Button>
                          </span>
                        ) : (
                          <Button size="sm" variant="outline" onClick={() => setConfirmClose(p.symbol)}>
                            Close
                          </Button>
                        )}
                      </td>
                    </tr>
                    {p.option && (
                      <tr>
                        <td colSpan={7} className="pb-3 pr-3 font-sans text-xs text-muted">
                          <OptionGreeks info={p.option} />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Working orders ({orders.length})</CardTitle>
          <CardDescription>Orders resting at the broker, protective stops included.</CardDescription>
        </CardHeader>
        <CardContent>
          {orders.length === 0 ? (
            <p className="text-sm text-muted">No working orders.</p>
          ) : (
            <ul className="flex flex-col gap-2 text-sm">
              {orders.map((o) => (
                <li key={o.id} className="flex flex-wrap items-center gap-2 border-t border-border pt-2 first:border-t-0 first:pt-0">
                  <span className="font-semibold">{o.symbol}</span>
                  <Badge variant="muted">
                    {o.side} {o.type}
                  </Badge>
                  <span className="font-mono">{o.qty ?? "—"} sh</span>
                  {o.stopPrice != null && <span className="font-mono">stop {usd(o.stopPrice)}</span>}
                  {o.limitPrice != null && <span className="font-mono">limit {usd(o.limitPrice)}</span>}
                  <span className="text-muted">{o.status}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function LiveStat({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <p className="text-xs text-muted">{label}</p>
        <p className={cn("mt-1 font-mono text-lg font-semibold", className)}>{value}</p>
      </CardContent>
    </Card>
  );
}

/** A live buy: symbol, shares, an optional limit, an optional stop and target (both or neither). Goes through the same placement path and risk gates as every order. */
function LiveOrderForm({ cash, onDone }: { cash: number | null; onDone: (n: { tone: "ok" | "bad"; text: string }) => void }) {
  const [symbol, setSymbol] = useState("");
  const [qty, setQty] = useState("");
  const [limit, setLimit] = useState("");
  const [stop, setStop] = useState("");
  const [target, setTarget] = useState("");
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  // Premarket and after-hours (lib/trade/extended-hours.ts): a limit only.
  const [extended, setExtended] = useState(false);

  const num = (v: string) => (v.trim() === "" ? undefined : Number(v));
  const q = Number(qty);
  const lim = num(limit), st = num(stop), tp = num(target);
  const levelsPartial = (st == null) !== (tp == null);
  const invalid =
    !symbol.trim() || !Number.isInteger(q) || q <= 0 ||
    [lim, st, tp].some((v) => v !== undefined && !(v > 0)) || levelsPartial || (extended && lim == null);

  async function send() {
    setBusy(true);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: symbol.trim().toUpperCase(),
          side: "buy",
          qty: q,
          mode: "live",
          ...(lim != null ? { limitPrice: lim, entryMode: "advised" } : { entryMode: "now" }),
          ...(st != null && tp != null ? { attachLevels: { stopLoss: st, takeProfit: tp } } : {}),
          ...(extended ? { extendedHours: true } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) onDone({ tone: "bad", text: typeof body.error === "string" ? body.error : `The order failed (${res.status}).` });
      else {
        // A losing streak warns and never blocks (owner, 2026-12-16): show any warning.
        const warning = typeof body.warning === "string" && body.warning ? ` ${body.warning}` : "";
        onDone({ tone: "ok", text: `Live buy sent: ${q} ${symbol.trim().toUpperCase()}.${warning}` });
        setSymbol(""); setQty(""); setLimit(""); setStop(""); setTarget("");
      }
    } catch (e) {
      onDone({ tone: "bad", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
      setArmed(false);
    }
  }

  const field = "w-full rounded-md border border-border bg-transparent px-2 py-1.5 font-mono text-sm";
  return (
    <Card>
      <CardHeader>
        <CardTitle>Place a live buy</CardTitle>
        <CardDescription>
          Whole shares. Leave the limit blank to buy at market. Add a stop and a target together to have them rest at the broker.
          The account keeps $18 of cash{cash != null ? ` (cash now ${usd(cash)})` : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <label className="text-xs text-muted">Symbol<input className={field} value={symbol} onChange={(e) => { setSymbol(e.target.value); setArmed(false); }} /></label>
          <label className="text-xs text-muted">Shares<input className={field} inputMode="numeric" value={qty} onChange={(e) => { setQty(e.target.value); setArmed(false); }} /></label>
          <label className="text-xs text-muted">Limit (optional)<input className={field} inputMode="decimal" value={limit} onChange={(e) => { setLimit(e.target.value); setArmed(false); }} /></label>
          <label className="text-xs text-muted">Stop<input className={field} inputMode="decimal" value={stop} onChange={(e) => { setStop(e.target.value); setArmed(false); }} /></label>
          <label className="text-xs text-muted">Target<input className={field} inputMode="decimal" value={target} onChange={(e) => { setTarget(e.target.value); setArmed(false); }} /></label>
        </div>
        {levelsPartial && <p className="text-xs text-bear">Enter both a stop and a target, or neither.</p>}
        <label className="flex items-start gap-2 text-xs text-muted">
          <input type="checkbox" className="mt-0.5" checked={extended} onChange={(e) => { setExtended(e.target.checked); setArmed(false); }} />
          <span>
            Extended hours: let this order work in the premarket and after-hours (4:00 AM to 8:00 PM ET). Needs a limit. The
            stop is placed once the shares are held.
          </span>
        </label>
        {extended && lim == null && <p className="text-xs text-bear">Extended hours needs a limit price.</p>}
        <div className="flex items-center gap-2">
          {!armed ? (
            <Button size="sm" disabled={invalid} onClick={() => setArmed(true)}>Review order</Button>
          ) : (
            <>
              <span className="text-sm">Buy {q} {symbol.trim().toUpperCase()} {lim != null ? `at ${usd(lim)} limit` : "at market"} with real money?</span>
              <Button size="sm" disabled={busy} onClick={send}>{busy ? "Sending…" : "Confirm buy"}</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setArmed(false)}>Cancel</Button>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const greekText = (v: number | null, digits: number) => (v == null ? "—" : v.toFixed(digits));

/** The contract's Greeks and the stock's price now, in plain words (feed values when sent, else modelled from the premium). */
function OptionGreeks({ info }: { info: NonNullable<LiveAccountSnapshot["positions"][number]["option"]> }) {
  const term = useTerms();
  const g = info.greeks;
  const source = g.source === "feed" ? "from the options feed" : g.source === "modelled" ? "modelled from the contract's price" : "not available right now";
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      <span>{info.underlying} now {info.stockPrice == null ? "—" : usd(info.stockPrice)}</span>
      <span title={term("delta")}>Delta {greekText(g.delta, 2)}</span>
      <span title={term("gamma")}>Gamma {greekText(g.gamma, 4)}</span>
      <span title={term("theta")}>Theta {greekText(g.theta, 2)} a day</span>
      <span title={term("vega")}>Vega {greekText(g.vega, 2)}</span>
      <span>IV {g.iv == null ? "—" : `${(g.iv * 100).toFixed(0)}%`}</span>
      <span>({source})</span>
    </div>
  );
}
