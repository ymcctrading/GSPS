"use client";

/**
 * A member's own raised stop (`lib/trade/raised-stop-setting.ts`): pick two
 * numbers, test them on past paper trades, then switch it on. The approved
 * rule table asks that the test is seen before saving, so the save button
 * waits for the test of the numbers picked. Off, and back to the tier's
 * numbers, are one tap.
 *
 * Basis: ref: SRC-005 ch. II for the rule; no periodicity claim. Cause and
 * Effect, and Mentalism: the member sees what a number does, then chooses.
 * Pair: a setting and its test on the member's own trades; a third only if
 * the choice rests on the result, which returns as their next trades' stop.
 */

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn, fetchWithTimeout } from "@/lib/utils";
import { RAISED_STOP_KEEPS, RAISED_STOP_STARTS, type RaisedStopNumbers } from "@/lib/trade/raised-stop-setting";
import type { RaisedStopTest } from "@/lib/reports/raisedStopTest";

const PATH = "/api/settings/raised-stop";
const FRACTION: Record<number, string> = { 0.25: "1/4", 0.5: "1/2", 0.75: "3/4", 1: "1" };
const same = (a: RaisedStopNumbers | null, b: RaisedStopNumbers | null) => a?.start === b?.start && a?.keep === b?.keep;
const inWords = (n: RaisedStopNumbers) => `starts at ${n.start === 1 ? "the full" : `${FRACTION[n.start]} of the`} daily range, keeps ${FRACTION[n.keep]} of the best gain`;
const pct = (n: number | null) => (n == null ? "None" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The route's answer, or its error as a sentence. */
async function call<T>(init: RequestInit | undefined, fallback: string, timeoutMs?: number): Promise<{ body: T } | { error: string }> {
  try {
    const res = await fetchWithTimeout(PATH, init, timeoutMs);
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    return res.ok ? { body } : { error: body.error ?? fallback };
  } catch {
    return { error: fallback };
  }
}
const send = (method: "PUT" | "POST", numbers: RaisedStopNumbers | null): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ numbers }),
});

export function RaisedStopSettings() {
  const [saved, setSaved] = useState<{ numbers: RaisedStopNumbers | null; tierNumbers: RaisedStopNumbers } | null>(null);
  const [picked, setPicked] = useState<RaisedStopNumbers>({ start: 0.5, keep: 0.5 });
  const [test, setTest] = useState<RaisedStopTest | null>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void call<{ numbers: RaisedStopNumbers | null; tierNumbers: RaisedStopNumbers }>(undefined, "Couldn't read this setting. Reload the page to try again.").then((r) => {
      if (cancelled) return;
      if ("error" in r) return setError(r.error);
      setSaved(r.body);
      setPicked(r.body.numbers ?? r.body.tierNumbers);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!saved) return <p className={cn("text-sm", error ? "text-bear" : "text-muted")}>{error ?? "Loading…"}</p>;

  const pick = (patch: Partial<RaisedStopNumbers>) => {
    setPicked({ ...picked, ...patch });
    setTest(null);
    setError(null);
  };
  const runTest = async () => {
    setBusy("test");
    setError(null);
    const r = await call<{ test: RaisedStopTest }>(send("POST", picked), "The test couldn't run. Try again in a moment.", 60_000);
    if ("error" in r) setError(r.error);
    else setTest(r.body.test);
    setBusy(null);
  };
  const save = async (numbers: RaisedStopNumbers | null) => {
    setBusy("save");
    setError(null);
    const r = await call<{ numbers: RaisedStopNumbers | null }>(send("PUT", numbers), "Couldn't save that. Try again in a moment.");
    if ("error" in r) setError(r.error);
    else {
      setSaved({ ...saved, numbers: r.body.numbers });
      if (r.body.numbers && !same(r.body.numbers, picked)) {
        setPicked(r.body.numbers);
        setTest(null);
      }
    }
    setBusy(null);
  };

  const on = saved.numbers;
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Your setting <Badge variant={on ? "bull" : "muted"}>{on ? "On" : "Off"}</Badge>
          </CardTitle>
          <CardDescription>
            {on ? `On: ${inWords(on)}.` : "Off. Your trades keep the stops they have today."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {on && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={busy != null} onClick={() => save(null)}>
                Turn off
              </Button>
              {!same(on, saved.tierNumbers) && (
                <Button size="sm" variant="outline" disabled={busy != null} onClick={() => save(saved.tierNumbers)}>
                  Use your tier&apos;s numbers ({FRACTION[saved.tierNumbers.start]} and {FRACTION[saved.tierNumbers.keep]})
                </Button>
              )}
            </div>
          )}
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
            <li>Paper trades only. A trade your live account copies keeps today&apos;s stop.</li>
            <li>It covers stocks you buy yourself, not options, futures, coins or short sales.</li>
            <li>A change applies to new trades. An open trade keeps the numbers it was bought with.</li>
            <li>The auto-trader keeps your tier&apos;s numbers on the trades it places.</li>
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Pick your two numbers</CardTitle>
          <CardDescription>
            The normal daily range is how far the stock usually moves in a day, averaged over the 14 sessions before you
            buy.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Choice
            label="Start"
            hint="How far ahead the trade must be before the stop moves, as a share of the stock's normal daily range."
            options={RAISED_STOP_STARTS}
            value={picked.start}
            disabled={busy != null}
            onPick={(start) => pick({ start })}
          />
          <Choice
            label="Share of the best gain kept"
            hint="Where the stop sits between your entry and the best price so far."
            options={RAISED_STOP_KEEPS}
            value={picked.keep}
            disabled={busy != null}
            onPick={(keep) => pick({ keep })}
          />
          <p className="text-xs text-muted">
            Example: you buy at $100 and the stock&apos;s normal daily range is $4. The stop first moves when price
            reaches ${(100 + 4 * picked.start).toFixed(2)}, up to ${(100 + 4 * picked.start * picked.keep).toFixed(2)}.
            If price goes on to $106, the stop is ${(100 + 6 * picked.keep).toFixed(2)}. It never moves down, it never
            sits less than $0.04 above your entry, and a higher stop from the usual rules still wins. If price falls
            back to it, the trade sells at the next available price, which can be lower.
          </p>
          <Button className="self-start" variant={test ? "outline" : "default"} disabled={busy != null} onClick={runTest}>
            {busy === "test" ? "Testing on your past trades…" : "Test on my past trades"}
          </Button>
        </CardContent>
      </Card>

      {error && <p role="alert" className="text-sm text-bear">{error}</p>}

      {test && (
        <Card>
          <CardHeader>
            <CardTitle>Your past trades, both ways</CardTitle>
            <CardDescription>
              {test.trades > 0
                ? `${count(test.trades, "past paper stock trade")}, followed from the same fills: ${test.placedByYou} placed by you, ${test.placedByAutoTrader} by the auto-trader.`
                : "You have no finished paper stock trades this test can follow yet, so there is nothing to compare. You can still turn it on."}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {test.trades > 0 && (
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-muted">
                  <tr>
                    <th scope="col" className="py-2 pr-2 font-medium"><span className="sr-only">Result</span></th>
                    <th scope="col" className="py-2 pr-2 text-right font-medium">Today&apos;s stops</th>
                    <th scope="col" className="py-2 text-right font-medium">Your numbers</th>
                  </tr>
                </thead>
                <tbody>
                  <Row label="Average net result a trade" today={pct(test.today.averageNetPct)} yours={pct(test.yours.averageNetPct)} />
                  <Row label="Trades closed in profit" today={test.today.closedInProfit} yours={test.yours.closedInProfit} />
                  <Row label="Good trades closed too early" today="Not applicable" yours={test.yours.goodTradesClosedEarly} />
                </tbody>
              </table>
            )}
            <p className="text-xs text-muted">
              {test.trades > 0 &&
                "A good trade closed too early is one your numbers sold while today's stops went on to a larger profit. "}
              {test.placedByAutoTrader > 0 && "Your setting acts only on trades you place, so it wouldn't change the auto-trader's. "}
              {test.trades > 0 && test.trades < 30 && "This is a small number of trades, so the result can easily be chance. "}
              {test.stillOpen > 0 && `${count(test.stillOpen, "trade")} would still be open with today's stops and ${test.stillOpen === 1 ? "isn't" : "aren't"} counted, so gains still running there don't show. `}
              {test.leftOut > 0 && `${count(test.leftOut, "trade")} couldn't be followed. `}
              {test.older > 0 && `${count(test.older, "older trade")} ${test.older === 1 ? "wasn't" : "weren't"} read. `}
              {test.trades > 0 &&
                "Results are after estimated costs. Shares you sold by hand aren't replayed, and a stop you moved counts from the start of the trade. Past trades don't tell you what the next one will do."}
            </p>
            <Button className="self-start" disabled={busy != null || same(on, picked)} onClick={() => save(picked)}>
              {same(on, picked) ? "These numbers are on" : busy === "save" ? "Saving…" : on ? "Save these numbers" : "Turn on with these numbers"}
            </Button>
          </CardContent>
        </Card>
      )}
    </>
  );
}

function Row({ label, today, yours }: { label: string; today: string | number; yours: string | number }) {
  return (
    <tr className="border-t border-border">
      <th scope="row" className="py-2 pr-2 font-normal">{label}</th>
      <td className="py-2 pr-2 text-right font-mono">{today}</td>
      <td className="py-2 text-right font-mono">{yours}</td>
    </tr>
  );
}

function Choice<T extends number>({ label, hint, options, value, disabled, onPick }: {
  label: string;
  hint: string;
  options: readonly T[];
  value: T;
  disabled: boolean;
  onPick: (v: T) => void;
}) {
  return (
    <fieldset disabled={disabled}>
      <legend className="text-sm font-medium">{label}</legend>
      <p className="text-xs text-muted">{hint}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {options.map((o) => (
          <label
            key={o}
            className={cn(
              "cursor-pointer rounded-lg border px-4 py-2 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent",
              o === value ? "border-accent bg-accent text-accent-foreground" : "border-border bg-surface",
            )}
          >
            <input type="radio" className="sr-only" name={label} checked={o === value} onChange={() => onPick(o)} />
            {FRACTION[o]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
