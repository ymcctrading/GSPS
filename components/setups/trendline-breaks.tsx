"use client";

/**
 * The trendline break setups, on the Dashboard and on a stock's own page. Each
 * opens the one setup card (components/setups/setup-card.tsx) by its name.
 *
 * Three-question basis: 1. Method: lib/setups/trendline/engine.ts. 2. Cycles:
 * no periodicity claim. 3. Hermetic: Correspondence, one card and one reader
 * on both pages; Cause and Effect, each setup says what turns it on and what
 * cancels it. Law of Creation: a mixture, so the section says it is unproven.
 */

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SetupCardPanel, SetupNameButton, useCardStage } from "@/components/setups/setup-card";
import { Term } from "@/components/vocabulary";
import { priceUsd } from "@/lib/strat/priceText";
import type { TrendlineBreakView } from "@/lib/setups/trendline/card";
import type { TrendlineBreaks as TrendlineBreaksData } from "@/lib/setups/trendline/read";

const ABOUT =
  "A stock that has fallen for a long time breaks up through its falling trendline with force. These setups are not scored, and they have not been shown to do better than chance: many breaks fail, so the stop matters.";

export function TrendlineBreaks({ data }: { data: TrendlineBreaksData }) {
  const { waiting, moreWaiting, bought, ended } = data;
  return (
    <Card data-testid="trendline-breaks">
      <CardHeader>
        <CardTitle>Trendline breaks</CardTitle>
        <CardDescription>{ABOUT}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {waiting.length === 0 ? (
          <p className="text-sm text-muted">No trendline break is waiting for a buy right now.</p>
        ) : (
          <Rows views={waiting} />
        )}
        {moreWaiting > 0 && (
          <p className="text-xs text-muted">
            {moreWaiting} more {moreWaiting === 1 ? "is" : "are"} waiting. Open a stock&apos;s own page to see its setup.
          </p>
        )}
        {bought.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">Already bought, still running ({bought.length})</summary>
            <div className="mt-2">
              <Rows views={bought} />
            </div>
          </details>
        )}
        {ended.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">Just ended ({ended.length})</summary>
            <div className="mt-2">
              <Rows views={ended} />
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

/** The same setups on the stock's own page. Nothing when there are none. */
export function TickerTrendlineBreaks({ views }: { views: TrendlineBreakView[] }) {
  if (views.length === 0) return null;
  return (
    <Card data-testid="ticker-trendline-break">
      <CardHeader>
        <CardTitle>Trendline break</CardTitle>
        <CardDescription>{ABOUT} It is separate from the daily plan on this page.</CardDescription>
      </CardHeader>
      <CardContent>
        <Rows views={views} openFirst />
      </CardContent>
    </Card>
  );
}

function Rows({ views, openFirst = false }: { views: TrendlineBreakView[]; openFirst?: boolean }) {
  return (
    <ul className="divide-y divide-border rounded-lg border border-border">
      {views.map((v, i) => (
        <li key={v.id}>
          <Row view={v} open={openFirst && i === 0} />
        </li>
      ))}
    </ul>
  );
}

function Row({ view, open }: { view: TrendlineBreakView; open: boolean }) {
  const { stage, setStage, toggleName } = useCardStage(open ? "full" : "closed");
  const cardId = `trendline-card-${view.id}`;
  const { levels } = view.model;
  return (
    <div className="flex flex-col gap-1.5 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <SetupNameButton symbol={view.model.symbol} stage={stage} controls={cardId} onToggle={toggleName} />
        <span className="text-xs text-bull">Buy</span>
        <Badge variant="muted">{view.statusLabel}</Badge>
        <span className="text-xs text-muted">{view.confirmed}</span>
        <span className="text-xs text-muted">{view.checked}</span>
      </div>
      {view.behind && <p className="text-xs text-warn">{view.behind}</p>}
      {view.status !== "ended" && (
        <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-muted">
          {levels.entry != null && (
            <span className="text-accent">
              Entry {priceUsd(levels.entry)}
              {view.entryOrLower && " or lower"}
            </span>
          )}
          {levels.stop != null && (
            <span className="text-bear">
              <Term id="stopLoss" /> {priceUsd(levels.stop)}
            </span>
          )}
          {levels.tp1 != null && (
            <span className="text-bull">
              <Term id="tp1" /> {priceUsd(levels.tp1)}
            </span>
          )}
        </div>
      )}
      {stage !== "closed" && (
        <SetupCardPanel
          id={cardId}
          model={view.model}
          headline={<Badge variant="muted">Trendline break · not scored</Badge>}
          stage={stage}
          onStageChange={setStage}
          extra={view.notes.map((n) => (
            <div key={n.title} className="flex flex-col gap-1">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">{n.title}</p>
              <ul className="flex list-disc flex-col gap-1 pl-4 text-sm">
                {n.items.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </div>
          ))}
        />
      )}
    </div>
  );
}
