"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatUsd } from "@/lib/utils";
import { tickerHref } from "@/lib/routes";
import { formatOpenedAt } from "@/lib/portfolio/opened-at";

/**
 * Standing orders: entries the member set before they confirmed. GSPS holds
 * each one and sends it at the market, with its stop and take profit, once a
 * bar confirms it (lib/trade/standing-orders.ts). Waiting ones can be
 * cancelled here; those that ended in the last day show how they ended.
 */

interface StandingRow {
  id: string;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  entry_price: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  status: "waiting" | "placing" | "placed" | "called_off" | "refused" | "expired" | "cancelled";
  note: string | null;
  expires_at: string;
  created_at: string;
}

const STATUS_LABEL: Record<StandingRow["status"], string> = {
  waiting: "Waiting for the entry to confirm",
  placing: "Going in now",
  placed: "Went in",
  called_off: "Called off: price closed through the stop",
  refused: "Stopped",
  expired: "Ended at the close without confirming",
  cancelled: "Cancelled",
};

export function StandingOrders({ refreshKey = 0, onCount }: { refreshKey?: number; onCount?: (waiting: number) => void }) {
  const [rows, setRows] = useState<StandingRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Kept apart from the list's own error, which the reload after a cancel clears.
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/standing-orders")
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (cancelled) return;
        const list: StandingRow[] = body.standing ?? [];
        setRows(list);
        onCount?.(list.filter((r) => r.status === "waiting" || r.status === "placing").length);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [onCount, refreshKey, reloadKey]);

  async function cancel(id: string) {
    setBusy(id);
    setCancelError(null);
    try {
      const res = await fetch(`/api/standing-orders?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const body = await res.json();
      if (!res.ok) setCancelError(body.error ?? `HTTP ${res.status}`);
      setReloadKey((k) => k + 1);
    } catch {
      setCancelError("Couldn't reach GSPS to cancel this order, so it may still be waiting. Try again.");
    } finally {
      setBusy(null);
    }
  }

  if (error && !rows) return <p className="text-sm text-bear" role="alert">{error}</p>;
  if (!rows) return <p className="text-sm text-muted">Loading standing orders…</p>;
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted">
        No standing orders. When you place an entry before it confirms, GSPS holds it here and sends it with its stop and take
        profit once a bar confirms it. You get an alert when it goes in.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {error && <p className="text-sm text-bear" role="alert">{error}</p>}
      {cancelError && <p className="text-sm text-bear" role="alert">{cancelError}</p>}
      {rows.map((r) => (
        <div key={r.id} className="rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-medium">
                <Link href={tickerHref(r.symbol)} className="hover:underline">
                  {r.side === "buy" ? "Buy" : "Sell"} {r.qty} {r.symbol}
                </Link>
                {r.entry_price != null && <span className="ml-1 font-normal text-muted">near {formatUsd(r.entry_price)}</span>}
              </p>
              <p className="text-xs text-muted">
                Stop {r.stop_loss != null ? formatUsd(r.stop_loss) : "—"} · Take profit {r.take_profit != null ? formatUsd(r.take_profit) : "—"} · Set{" "}
                {formatOpenedAt(r.created_at)}
              </p>
              <p className="mt-1 text-sm">{STATUS_LABEL[r.status]}</p>
              {r.note && r.status !== "placed" && <p className="text-xs text-muted">{r.note}</p>}
            </div>
            {r.status === "waiting" && (
              <button
                type="button"
                onClick={() => void cancel(r.id)}
                disabled={busy === r.id}
                className="min-h-9 shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-bear transition-colors hover:border-bear disabled:opacity-50"
              >
                {busy === r.id ? "Cancelling…" : "Cancel"}
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
