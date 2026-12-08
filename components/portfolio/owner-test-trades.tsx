"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

type Market = "fund" | "crypto" | "option";

const LABELS: { market: Market; label: string }[] = [
  { market: "option", label: "Test an option" },
  { market: "crypto", label: "Test a coin" },
  { market: "fund", label: "Test a commodity fund" },
];

/** The owner's paper test trades. Renders nothing for anyone else (the route answers 404). */
export function OwnerTestTrades({ onPlaced }: { onPlaced?: () => void }) {
  const [owner, setOwner] = useState(false);
  const [busy, setBusy] = useState<Market | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [record, setRecord] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/owner/test-trades")
      .then((r) => {
        if (live) setOwner(r.ok);
        return r.ok ? fetch("/api/owner/options-record").then((x) => x.json()) : null;
      })
      .then((d) => live && d && setRecord(typeof d.text === "string" ? d.text : "No record yet."))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  if (!owner) return null;

  async function run(market: Market) {
    setBusy(market);
    try {
      const res = await fetch("/api/owner/test-trades", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ market }),
      });
      const data = await res.json();
      setLines((l) => [data.message ?? data.error ?? `HTTP ${res.status}`, ...l].slice(0, 6));
      if (data.placed) onPlaced?.();
    } catch (e) {
      setLines((l) => [e instanceof Error ? e.message : String(e), ...l].slice(0, 6));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-lg border border-border p-3 text-sm">
      <p className="mb-2 font-medium">Paper test trades (owner)</p>
      <div className="flex flex-wrap gap-2">
        {LABELS.map(({ market, label }) => (
          <Button key={market} variant="outline" disabled={busy != null} onClick={() => run(market)}>
            {busy === market ? "Placing…" : label}
          </Button>
        ))}
      </div>
      {lines.map((l, i) => (
        <p key={i} className="mt-2 text-muted">
          {l}
        </p>
      ))}
      <p className="mb-1 mt-4 font-medium">The trader&apos;s own options today</p>
      <pre className="whitespace-pre-wrap text-muted">{record ?? "Loading…"}</pre>
    </div>
  );
}
