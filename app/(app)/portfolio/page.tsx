"use client";

import { Term } from "@/components/vocabulary";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { OrderLedger } from "@/components/portfolio/order-rows";
import { BlendedPositionGroup, type Closable, type Protectable, type Editable } from "@/components/portfolio/open-positions";
import { RejectedOrders } from "@/components/portfolio/rejected-orders";
import { StandingOrders } from "@/components/portfolio/standing-orders";
import { SyncBar } from "@/components/portfolio/sync-bar";
import { ExitActivity } from "@/components/portfolio/exit-activity";
import { AnalyticsDashboard } from "@/components/portfolio/analytics-dashboard";
import { TradeReviews } from "@/components/portfolio/trade-reviews";
import { TradeRecord } from "@/components/portfolio/trade-record";
import { RiskPanel } from "@/components/portfolio/risk-panel";
import { LiveAccountView } from "@/components/portfolio/live-account";
import type { ExitsState, OrderRow, Portfolio, SyncState } from "@/components/portfolio/types";
import { countOpenLegs, groupByDisposition, sectionOrders } from "@/lib/portfolio/sections";
import { formatUsd, formatPct, cn } from "@/lib/utils";
import { lastTradeNote } from "@/lib/portfolio/close-note";
import { OwnerTestTrades } from "@/components/portfolio/owner-test-trades";
import { resolvePartial, type PartialMode } from "@/lib/portfolio/partial-amount";
import { intradayChartPlan } from "@/lib/setups/intraday";
import { LEVEL_SOURCE_PLACED_ON } from "@/lib/trade/level-source";
import { intradayPlanForSide, planStopForEdit, swingPlanForSide, type PlanPick } from "@/lib/portfolio/plan-levels";

type AccountView = "paper" | "live";

/**
 * Portfolio, with a switch between the simulated paper account and the
 * member's own live account (owner, 2026-11-12). Paper is the default and
 * the page's own book; Live is read from the broker and only shows. Each
 * visit opens on Paper, so real money is never what the page shows by
 * surprise, and the live view says plainly that it is real money.
 */
export default function PortfolioPage() {
  const [view, setView] = useState<AccountView>("paper");
  const choose = setView;

  return (
    <div className="flex min-w-0 flex-col gap-4 sm:gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold sm:text-2xl">Portfolio</h1>
        <div role="group" aria-label="Account" className="inline-flex rounded-lg border border-border p-0.5 text-sm">
          {(["paper", "live"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => choose(v)}
              className={cn(
                "rounded-md px-3 py-1 font-medium",
                view === v ? (v === "live" ? "bg-bear text-white" : "bg-accent text-accent-foreground") : "text-muted hover:text-foreground",
              )}
            >
              {v === "paper" ? "Paper account" : "Live account"}
            </button>
          ))}
        </div>
      </div>
      {view === "live" ? <LiveAccountView /> : <PaperPortfolio />}
    </div>
  );
}

function PaperPortfolio() {
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null);
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [ordersLoaded, setOrdersLoaded] = useState(false);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [exits, setExits] = useState<ExitsState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [standingCount, setStandingCount] = useState(0);
  const [closing, setClosing] = useState<Closable | null>(null);
  const [protecting, setProtecting] = useState<Protectable | null>(null);
  const [editing, setEditing] = useState<Editable | null>(null);

  // Both loaders are promise chains rather than async functions on purpose:
  // every state write sits behind the fetch, so nothing can be set during the
  // render pass that kicked them off.
  const loadPortfolio = useCallback(
    () =>
      fetch("/api/portfolio")
        .then(async (res) => {
          const data = await res.json();
          if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
          setPortfolio((prev) => {
            if (JSON.stringify(prev) === JSON.stringify(data)) return prev;
            return data;
          });
          setError(null);
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err))),
    [],
  );

  /**
   * The orders fetch is where reconciliation happens server-side, so its
   * failure modes matter. A dropped request used to be swallowed whole — the
   * page kept the previous rows and said nothing, which is precisely how an
   * incomplete list gets read as a current one. Now the error surfaces and the
   * sync bar stops claiming a fresh timestamp.
   */
  const loadOrders = useCallback(
    () =>
      fetch("/api/orders")
        .then(async (res) => {
          const data = await res.json();
          if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
          setOrders((prev) => {
            if (JSON.stringify(prev) === JSON.stringify(data.orders ?? [])) return prev;
            return data.orders ?? [];
          });
          setSync((prev) => {
            const newSync = data.sync ?? null;
            if (JSON.stringify(prev) === JSON.stringify(newSync)) return prev;
            return newSync;
          });
          setExits((prev) => {
            const newExits = data.exits ?? null;
            if (JSON.stringify(prev) === JSON.stringify(newExits)) return prev;
            return newExits;
          });
          setOrdersError(null);
        })
        .catch((err) => {
          setOrdersError(
            err instanceof Error
              ? `Couldn't refresh orders: ${err.message}`
              : "Couldn't refresh orders.",
          );
          setSync((prev) => (prev ? { ...prev, syncedAt: null } : null));
        })
        .finally(() => setOrdersLoaded(true)),
    [],
  );

  // Both loaders close over nothing, so they are stable for the life of the
  // component and this effect subscribes once.
  useEffect(() => {
    loadPortfolio();
    loadOrders();

    // Positions carry live P/L and move continuously; orders change on broker
    // events, so they poll more slowly. Both are real server round trips.
    const portfolioInterval = setInterval(loadPortfolio, 10000);
    const ordersInterval = setInterval(loadOrders, 30000);

    return () => {
      clearInterval(portfolioInterval);
      clearInterval(ordersInterval);
    };
  }, [loadPortfolio, loadOrders]);

  /** Manual refresh — a real fetch of both endpoints, not a re-render. */
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadPortfolio(), loadOrders()]);
    } finally {
      setRefreshing(false);
    }
  }, [loadPortfolio, loadOrders]);

  // Null until the first snapshot lands, and it stays null if that fetch
  // failed — sectioning needs the difference between "nothing is held" and
  // "we don't know yet" to avoid reporting open positions as closed.
  const livePositions = portfolio?.blendedPositions ?? null;
  const blendedPositions = useMemo(() => livePositions ?? [], [livePositions]);
  // Open / Pending / Rejected / Closed / Canceled. Order status settles pending
  // vs. terminal; a `filled` order needs the live position list to know whether
  // the position it opened is still held. See lib/portfolio/sections.ts.
  const sections = useMemo(() => sectionOrders(orders, livePositions), [orders, livePositions]);
  const openLegCount = countOpenLegs(blendedPositions);
  const loading = portfolio === null && error === null;
  // Both loaders keep the previous object when nothing changed, so this moves
  // only when the positions or the exit plans did, and the Risk card reads
  // the book again with them (a trailed stop, a filled tranche).
  const riskKey = useMemo(() => ({ portfolio, exits }), [portfolio, exits]);

  return (
    <div className="flex min-w-0 flex-col gap-4 sm:gap-6">
      <div className="flex justify-end">
        <a
          href="/api/audit/orders"
          download
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          title="Every order you placed, the plan behind it, what the broker did and how it closed"
        >
          Download audit trail (CSV)
        </a>
      </div>

      {error && (
        <Card>
          <CardContent className="py-6 text-sm text-bear">{error}</CardContent>
        </Card>
      )}

      {portfolio && (
        <div data-tour="portfolio-account" className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Stat label="Equity" value={formatUsd(portfolio.account.equity)} />
          <Stat
            label="Today"
            value={formatPct(portfolio.account.dayPlPct)}
            tone={portfolio.account.dayPlPct >= 0 ? "bull" : "bear"}
          />
          <Stat label="Cash" value={formatUsd(portfolio.account.cash)} />
          <Stat label="Buying power" value={formatUsd(portfolio.account.buyingPower)} />
        </div>
      )}

      <ExitActivity exits={exits} />

      <RiskPanel refreshKey={riskKey} />

      <PositionSection
        id="open-positions"
        title="Open Positions"
        count={openLegCount}
        description="Live legs at the broker, grouped by ticker — shares and every option contract on the same underlying track separately, updated every 10 seconds. Each leg shows when it was first opened."
      >
        {blendedPositions.length === 0 ? (
          <EmptyState>
            {loading ? (
              "Loading positions…"
            ) : (
              <>
                No open positions. Find a setup in the{" "}
                <Link href="/scanner" className="text-accent hover:underline">
                  scanner
                </Link>{" "}
                and place a paper order.
              </>
            )}
          </EmptyState>
        ) : (
          <div className="flex flex-col gap-3">
            {blendedPositions.map((group) => (
              <BlendedPositionGroup
                key={`${(group.equity ?? group.options[0])?.mode ?? "paper"}:${group.underlying}`}
                group={group}
                onClose={setClosing}
                onProtect={setProtecting}
                onEdit={setEditing}
              />
            ))}
          </div>
        )}

        {sections.open.length > 0 && (
          <div className="mt-4 flex flex-col gap-2">
            <p className="text-xs uppercase tracking-wide text-muted">
              Entry orders ({sections.open.length})
            </p>
            <OrderLedger orders={sections.open} />
          </div>
        )}
      </PositionSection>

      <PositionSection
        id="standing-orders"
        title="Standing Orders"
        count={standingCount}
        description="Entries you set before they confirmed. GSPS holds each one and sends it at the market, with its stop and take profit, once a bar confirms it. Each stands until the close of the day it was set."
      >
        <StandingOrders onCount={setStandingCount} />
      </PositionSection>

      <PositionSection
        id="pending-positions"
        title="Pending Positions"
        count={sections.pending.length}
        description="Submitted or queued at the broker — not yet filled or confirmed. Newest first, by the time the broker accepted the order."
      >
        <SyncBar sync={sync} refreshing={refreshing} onRefresh={refresh} />

        {ordersError && (
          <p className="py-3 text-sm text-bear" role="alert">
            {ordersError}
          </p>
        )}

        {sections.pending.length === 0 ? (
          <EmptyState>
            {!ordersLoaded
              ? "Loading orders…"
              : ordersError
                ? "No pending orders in the last saved list — but the broker couldn't be reached, so there may be more."
                : "No pending positions. Orders you place appear here the moment they're submitted."}
          </EmptyState>
        ) : (
          <OrderLedger orders={sections.pending} onCanceled={refresh} />
        )}
      </PositionSection>

      <PositionSection
        id="rejected-orders"
        title="Rejected Orders"
        count={sections.rejected.length}
        description="The broker refused these outright, so nothing was traded. Each one shows why and links back to a corrected order."
      >
        {sections.rejected.length === 0 ? (
          <EmptyState>No rejected orders.</EmptyState>
        ) : (
          <RejectedOrders orders={sections.rejected} />
        )}
      </PositionSection>

      <PositionSection
        id="closed-positions"
        title="Closed Positions"
        count={sections.closed.length}
        description="Positions that were filled and have since been exited — the trade is settled."
        collapsible
      >
        {sections.closed.length === 0 ? (
          <EmptyState>No closed positions.</EmptyState>
        ) : (
          <OrderLedger orders={sections.closed} />
        )}
      </PositionSection>

      <PositionSection
        id="unfilled-orders"
        title="Canceled & Expired"
        count={sections.unfilled.length}
        description="Orders that ended without filling and without being refused, grouped by how each one ended — a cancellation is an order pulled after the broker accepted it, an expiry is one that ran out of time."
        collapsible
      >
        {sections.unfilled.length === 0 ? (
          <EmptyState>No canceled or expired orders.</EmptyState>
        ) : (
          <div className="flex flex-col gap-5">
            {groupByDisposition(sections.unfilled).map((group) => (
              <div key={group.disposition} className="flex flex-col gap-2">
                <div>
                  <p className="text-sm font-medium">
                    {group.label} ({group.orders.length})
                  </p>
                  <p className="text-xs text-muted">{group.description}</p>
                </div>
                <OrderLedger orders={group.orders} />
              </div>
            ))}
          </div>
        )}
      </PositionSection>

      <TradeRecord />

      <TradeReviews />

      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">Performance Analytics</h2>
        <p className="text-sm text-muted">
          Win/loss, Sharpe, drawdown, and P&L computed from your closed trades.
        </p>
      </div>
      <AnalyticsDashboard />

      <OwnerTestTrades onPlaced={refresh} />
      <ClosePositionModal position={closing} onClose={() => setClosing(null)} onClosed={refresh} />
      <ProtectPositionModal
        position={protecting}
        onClose={() => setProtecting(null)}
        onProtected={refresh}
      />
      <EditExitLevelsModal
        position={editing}
        onClose={() => setEditing(null)}
        onUpdated={refresh}
      />
    </div>
  );
}

/**
 * One of the Portfolio panels. Every section renders its header and count even
 * when it holds nothing, so an empty bucket reads as "none right now" rather
 * than vanishing from the page.
 *
 * `collapsible` sections start collapsed — Closed and Canceled are routine
 * history, not what the page is for; Closed also self-prunes after 24 hours
 * (see `lib/portfolio/prune.ts`), so it never grows unbounded the way it used
 * to. Pending and Rejected are never collapsible: both describe something the
 * user may need to act on, and a count behind a chevron is a count nobody
 * reads.
 * An empty collapsible section has nothing to hide, so it drops the toggle and
 * shows its empty state outright.
 */
function PositionSection({
  id,
  title,
  count,
  description,
  collapsible = false,
  children,
}: {
  id: string;
  title: string;
  count: number;
  description: string;
  collapsible?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = `${id}-body`;
  const togglable = collapsible && count > 0;
  const showBody = !togglable || expanded;

  const heading = (
    <>
      <div className="flex items-center gap-1.5">
        {togglable &&
          (expanded ? (
            <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
          ))}
        <CardTitle>
          {title} ({count})
        </CardTitle>
      </div>
      <CardDescription>{description}</CardDescription>
    </>
  );

  return (
    <Card>
      <CardHeader>
        {togglable ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-controls={bodyId}
            className="flex w-full cursor-pointer flex-col gap-1 text-left"
          >
            {heading}
          </button>
        ) : (
          heading
        )}
      </CardHeader>
      <div id={bodyId}>{showBody && <CardContent>{children}</CardContent>}</div>
    </Card>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-muted">{children}</p>;
}

function ClosePositionModal({
  position,
  onClose,
  onClosed,
}: {
  position: Closable | null;
  onClose: () => void;
  onClosed: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Set when an option leg closed at its last real trade rather than a live
  // quote, so the person sees which price was used before the dialog goes.
  const [closedNote, setClosedNote] = useState<string | null>(null);
  const [mode, setMode] = useState<"all" | PartialMode>("all");
  const [amount, setAmount] = useState("");

  // Retain the last target (rather than clearing to null with `position`) so
  // the confirmation stays legible while the modal plays its exit transition,
  // and clear the error at the same render-phase point — no effect needed for
  // either.
  const [active, setActive] = useState<Closable | null>(position);
  const [activeSymbol, setActiveSymbol] = useState(position?.symbol ?? null);
  if ((position?.symbol ?? null) !== activeSymbol) {
    setActiveSymbol(position?.symbol ?? null);
    if (position) {
      setActive(position);
      setErr(null);
      setClosedNote(null);
      setMode("all");
      setAmount("");
    }
  }

  // How much to close: everything, or a part said as shares, a percentage of
  // the shares, a percentage of the dollar value, or a dollar amount.
  const heldQty = active ? Math.abs(active.qty) : 0;
  const unitValue = active && heldQty > 0 ? Math.abs(active.marketValue) / heldQty : 0;
  const partial =
    mode === "all" || !active
      ? null
      : resolvePartial({
          mode,
          amount: Number(amount),
          held: heldQty,
          price: unitValue,
          fractional: active.symbol.includes("/"),
        });
  const blocked = mode !== "all" && (partial == null || partial.error != null);

  async function confirm() {
    if (!active) return;
    setSubmitting(true);
    setErr(null);
    try {
      const res = await fetch("/api/positions/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: active.symbol, ...(partial && !partial.all && partial.qty ? { qty: partial.qty } : {}) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      onClosed();
      const note = lastTradeNote(data);
      if (note) setClosedNote(note);
      else onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={Boolean(position)}
      onClose={onClose}
      title={active ? `Close ${active.symbol}` : ""}
      description={
        mode === "all"
          ? "Liquidates the whole position at market and cancels any resting orders on the symbol."
          : "Sells part of the position at market. Its exit plan keeps working on the shares you still hold."
      }
      footer={
        <div className="flex flex-col gap-2">
          {closedNote ? (
            <>
              <p className="text-sm text-muted">{closedNote}</p>
              <Button variant="outline" className="w-full" onClick={onClose}>
                Done
              </Button>
            </>
          ) : (
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={onClose} disabled={submitting}>
                Cancel
              </Button>
              <Button variant="bear" className="flex-1" onClick={confirm} disabled={submitting || blocked}>
                {submitting ? "Closing…" : mode === "all" || partial?.all ? "Close position" : "Close part"}
              </Button>
            </div>
          )}
          {err && <p className="text-sm text-bear">{err}</p>}
        </div>
      }
    >
      {active && (
        <div className="mb-3 flex flex-col gap-2 text-sm">
          <div className="flex gap-2">
            <select
              aria-label="How much to close"
              value={mode}
              onChange={(e) => setMode(e.target.value as "all" | PartialMode)}
              className="h-10 flex-1 rounded-lg border border-border bg-surface px-2 text-sm"
            >
              <option value="all">All of it</option>
              <option value="shares">Number of shares</option>
              <option value="pct_shares">Percent of shares</option>
              <option value="pct_value">Percent of dollar value</option>
              <option value="dollars">Dollar amount</option>
            </select>
            {mode !== "all" && (
              <Input
                aria-label="Amount to close"
                inputMode="decimal"
                placeholder={mode === "shares" ? "Shares" : mode === "dollars" ? "$" : "%"}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="flex-1"
              />
            )}
          </div>
          {partial && amount !== "" && (
            <p className={partial.error ? "text-bear" : "text-muted"}>
              {partial.error ??
                `${partial.all ? "All " : ""}${partial.qty} of ${heldQty} shares${partial.value != null ? `, about ${formatUsd(partial.value)}` : ""}${
                  partial.all ? "" : `. ${formatPct(((partial.qty ?? 0) / heldQty) * 100)} of the position.`
                }`}
            </p>
          )}
        </div>
      )}
      {active && (
        <dl className="flex flex-col gap-2 text-sm">
          <Line label="Quantity" value={`${active.qty} ${active.side}`} />
          <Line label="Entry" value={active.entryLabel} />
          <Line label="Current" value={active.currentLabel} />
          <Line label="Market value" value={formatUsd(active.marketValue)} />
          <Line
            label="Unrealized P/L"
            value={`${formatUsd(active.pl)} (${formatPct(active.plPct)})`}
            tone={active.pl >= 0 ? "bull" : "bear"}
          />
        </dl>
      )}
    </Modal>
  );
}

/**
 * Attach a stop-loss and take-profit to a position that's already open — the
 * conditional-order primitive place-order.ts's `attachLevels` only offers at
 * order submission. See lib/trade/attach-protocol-exit.ts / /api/positions/protect.
 * Both levels are required, same as attachLevels: a staged exit needs both a
 * floor and a target to mean anything (see lib/trade/protocol-exit.ts).
 */
function ProtectPositionModal({
  position,
  onClose,
  onProtected,
}: {
  position: Protectable | null;
  onClose: () => void;
  onProtected: () => void;
}) {
  const [stopLoss, setStopLoss] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [activeSymbol, setActiveSymbol] = useState(position?.symbol ?? null);
  if ((position?.symbol ?? null) !== activeSymbol) {
    setActiveSymbol(position?.symbol ?? null);
    setStopLoss("");
    setTakeProfit("");
    setErr(null);
  }

  async function submit() {
    if (!position) return;
    const stop = Number(stopLoss);
    const target = Number(takeProfit);
    if (!Number.isFinite(stop) || stop <= 0 || !Number.isFinite(target) || target <= 0) {
      setErr("Enter a stop-loss and a take-profit, both above zero.");
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      const res = await fetch("/api/positions/protect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: position.symbol, stopLoss: stop, takeProfit: target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      onProtected();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={Boolean(position)}
      onClose={onClose}
      title={position ? `Protect ${position.symbol}` : ""}
      description={
        position
          ? `${position.qty} shares, ${position.side}. Sets a staged stop-loss/take-profit exit, managed automatically the same way an order placed with protocol levels attached is.`
          : ""
      }
      footer={
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button className="flex-1" onClick={submit} disabled={submitting}>
              {submitting ? "Saving…" : "Attach levels"}
            </Button>
          </div>
          {err && <p className="text-sm text-bear">{err}</p>}
        </div>
      }
    >
      {position && (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-muted">Current price: {formatUsd(position.currentPrice)}</p>
          <label className="flex flex-col gap-1">
            <span className="text-muted">
              <Term id="stopLoss" />
            </span>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={stopLoss}
              onChange={(e) => setStopLoss(e.target.value)}
              placeholder={position.side === "long" ? "below current price" : "above current price"}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted">Take-profit</span>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={takeProfit}
              onChange={(e) => setTakeProfit(e.target.value)}
              placeholder={position.side === "long" ? "above current price" : "below current price"}
            />
          </label>
        </div>
      )}
    </Modal>
  );
}

/**
 * Manual increase/decrease of an already-working staged exit's stop-loss,
 * TP1, and/or master profit. See lib/trade/attach-protocol-exit.ts's
 * `updateProtocolExit` for the rules enforced server-side — most
 * importantly, the stop-loss field here is disabled until the position is
 * in profit, and once enabled only accepts a tightened value (the server is
 * the actual source of truth; this is a courtesy so the rejection isn't the
 * first the user hears of it).
 */
function EditExitLevelsModal({
  position,
  onClose,
  onUpdated,
}: {
  position: Editable | null;
  onClose: () => void;
  onUpdated: () => void;
}) {
  const [stopLoss, setStopLoss] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [masterProfit, setMasterProfit] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Which plan's levels were last put into the form, and what it said.
  const [loadingPlan, setLoadingPlan] = useState<"swing" | "intraday" | null>(null);
  const [planNote, setPlanNote] = useState<string | null>(null);
  // The symbol the form shows now, read by a plan reply that comes back late.
  const latestSymbol = useRef<string | null>(position?.symbol ?? null);
  useEffect(() => {
    latestSymbol.current = position?.symbol ?? null;
  }, [position?.symbol]);

  const [activeSymbol, setActiveSymbol] = useState(position?.symbol ?? null);
  if ((position?.symbol ?? null) !== activeSymbol) {
    setActiveSymbol(position?.symbol ?? null);
    setStopLoss(position?.stopLoss != null ? String(position.stopLoss) : "");
    setTakeProfit(position?.takeProfit != null ? String(position.takeProfit) : "");
    setMasterProfit(position?.masterProfit != null ? String(position.masterProfit) : "");
    setErr(null);
    setPlanNote(null);
    setLoadingPlan(null);
  }

  const inProfit = position
    ? position.side === "long"
      ? position.currentPrice > position.entryPrice
      : position.currentPrice < position.entryPrice
    : false;

  // The same choice the order ticket offers: the swing plan's levels, the
  // intraday plan's, or the person's own (the fields themselves). The trade
  // keeps the management it was placed under; only its levels change.
  async function takePlan(which: "swing" | "intraday") {
    if (!position) return;
    const forSymbol = position.symbol;
    // A reply for a position the form no longer shows is dropped.
    const stale = () => latestSymbol.current !== forSymbol;
    setLoadingPlan(which);
    setPlanNote(null);
    setErr(null);
    try {
      const sym = encodeURIComponent(position.symbol);
      let pick: PlanPick;
      if (which === "swing") {
        const res = await fetch(`/api/scan?ticker=${sym}`);
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
        pick = swingPlanForSide(data, position.side);
      } else {
        const res = await fetch(`/api/intraday-scan?budget=1&symbols=${sym}`);
        const data = await res.json().catch(() => null);
        if (res.status === 403) throw new Error(data?.error ?? "Intraday plans aren't included in your plan.");
        if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
        pick = intradayPlanForSide(intradayChartPlan(position.symbol, null, Array.isArray(data?.recent) ? data.recent : []), position.side);
      }
      if (stale()) return;
      if (!pick.ok) {
        setPlanNote(pick.reason);
        return;
      }
      const { stop, note } = planStopForEdit({
        planStop: pick.levels.stopLoss,
        currentStop: position.stopLoss,
        side: position.side,
        inProfit,
      });
      setStopLoss(stop != null ? String(stop) : "");
      setTakeProfit(String(pick.levels.takeProfit));
      setMasterProfit(pick.levels.masterProfit != null ? String(pick.levels.masterProfit) : "");
      const noMaster =
        pick.levels.masterProfit == null && position.masterProfit != null
          ? " The plan has no MTP, so saving removes yours unless you type one."
          : "";
      setPlanNote(
        `${which === "swing" ? "The swing plan's" : "The intraday plan's"} levels are in the form. Nothing changes until you save.${note ? ` ${note}` : ""}${noMaster}`,
      );
    } catch (e) {
      if (!stale()) setPlanNote(e instanceof Error ? e.message : String(e));
    } finally {
      if (!stale()) setLoadingPlan(null);
    }
  }

  async function submit() {
    if (!position) return;
    const body: { symbol: string; stopLoss?: number; takeProfit1?: number; masterProfit?: number | null } = {
      symbol: position.symbol,
    };

    if (inProfit && stopLoss.trim() !== "") {
      const stop = Number(stopLoss);
      if (!Number.isFinite(stop) || stop <= 0) {
        setErr("Enter a valid stop-loss above zero.");
        return;
      }
      if (position.stopLoss != null && stop !== position.stopLoss) body.stopLoss = stop;
    }
    if (takeProfit.trim() !== "") {
      const target = Number(takeProfit);
      if (!Number.isFinite(target) || target <= 0) {
        setErr("Enter a valid TP1 above zero.");
        return;
      }
      if (target !== position.takeProfit) body.takeProfit1 = target;
    }
    if (masterProfit.trim() !== "") {
      const master = Number(masterProfit);
      if (!Number.isFinite(master) || master <= 0) {
        setErr("Enter a valid MTP (master take profit) above zero.");
        return;
      }
      if (master !== position.masterProfit) body.masterProfit = master;
    } else if (position.masterProfit != null) {
      body.masterProfit = null;
    }

    if (body.stopLoss == null && body.takeProfit1 == null && body.masterProfit === undefined) {
      onClose();
      return;
    }

    setSubmitting(true);
    setErr(null);
    try {
      const res = await fetch("/api/positions/update-exit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      onUpdated();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={Boolean(position)}
      onClose={onClose}
      title={position ? `Edit ${position.symbol} exit levels` : ""}
      description={position ? `Entry ${formatUsd(position.entryPrice)} · Current ${formatUsd(position.currentPrice)}` : ""}
      footer={
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button className="flex-1" onClick={submit} disabled={submitting}>
              {submitting ? "Saving…" : "Save changes"}
            </Button>
          </div>
          {err && <p className="text-sm text-bear">{err}</p>}
        </div>
      }
    >
      {position && (
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-col gap-2">
            {position.levelSource && <p className="text-xs text-muted">{LEVEL_SOURCE_PLACED_ON[position.levelSource]}.</p>}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => takePlan("swing")} disabled={submitting || loadingPlan != null}>
                {loadingPlan === "swing" ? "Reading…" : "Use the swing plan"}
              </Button>
              <Button variant="outline" size="sm" onClick={() => takePlan("intraday")} disabled={submitting || loadingPlan != null}>
                {loadingPlan === "intraday" ? "Reading…" : "Use the intraday plan"}
              </Button>
            </div>
            <p className="text-xs text-muted">
              Or type your own levels below. The trade stays managed the way it was placed; only its levels change.
            </p>
            {planNote && <p className="text-xs">{planNote}</p>}
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-muted">
              <Term id="stopLoss" />
            </span>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={stopLoss}
              onChange={(e) => setStopLoss(e.target.value)}
              disabled={!inProfit}
            />
            <span className="text-xs text-muted">
              {inProfit
                ? position.side === "long"
                  ? "Can only be raised (tightened) from here — never lowered."
                  : "Can only be lowered (tightened) from here — never raised."
                : "Locked until the trade is in profit — moving a stop before then would only loosen risk already taken."}
            </span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted">
              <Term id="tp1" />
            </span>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={takeProfit}
              onChange={(e) => setTakeProfit(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted">
              <Term id="mtp" />
            </span>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={masterProfit}
              onChange={(e) => setMasterProfit(e.target.value)}
              placeholder="optional"
            />
          </label>
        </div>
      )}
    </Modal>
  );
}

function Line({ label, value, tone }: { label: string; value: string; tone?: "bull" | "bear" }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-muted">{label}</dt>
      <dd
        className={cn(
          "font-mono tabular-nums",
          tone === "bull" && "text-bull",
          tone === "bear" && "text-bear",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "bull" | "bear" }) {
  return (
    <Card>
      <CardContent className="p-4">
        <p className="text-xs text-muted">{label}</p>
        <p
          className={cn(
            "mt-1 font-mono text-lg font-semibold",
            tone === "bull" && "text-bull",
            tone === "bear" && "text-bear",
          )}
        >
          {value}
        </p>
      </CardContent>
    </Card>
  );
}
