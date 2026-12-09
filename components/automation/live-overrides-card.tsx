"use client";

/**
 * Your own controls over the live options plan's contracts (owner,
 * 2026-12-09): a loss cap per contract and a hold that keeps the plan from
 * selling it while that cap stands. Shown only to an account that qualifies
 * (`/api/automation/overrides`); hidden for everyone else.
 */

import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/gann/switch";

interface Contract {
  symbol: string;
  qty: number;
  avgEntry: number;
  current: number;
  capDollars: number | null;
  hold: boolean;
}

interface Answer {
  qualified: boolean;
  contracts: Contract[];
  note?: string;
}

export function LiveOverridesCard() {
  const [data, setData] = useState<Answer | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function read(): Promise<Answer | null> {
    const res = await fetch("/api/automation/overrides", { cache: "no-store" }).catch(() => null);
    if (!res || !res.ok) return null;
    return (await res.json().catch(() => null)) as Answer | null;
  }
  async function load() {
    const a = await read();
    if (a) setData(a);
  }
  useEffect(() => {
    let live = true;
    read().then((a) => {
      if (live && a) setData(a);
    });
    return () => {
      live = false;
    };
  }, []);

  async function send(symbol: string, change: { capDollars?: number; hold?: boolean }) {
    setBusy(symbol);
    setMessage(null);
    const res = await fetch("/api/automation/overrides", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol, ...change, confirm: true }),
    }).catch(() => null);
    const body = res ? ((await res.json().catch(() => ({}))) as { error?: string }) : { error: "No answer from the server." };
    setMessage(res?.ok ? `${symbol}: saved.` : `${symbol}: ${body.error ?? "not saved."}`);
    setBusy(null);
    await load();
  }

  if (!data || !data.qualified) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your overrides on live option contracts</CardTitle>
        <CardDescription>
          Set the most a contract may lose (its loss cap): it is sold at market once that loss is reached, checked every minute while the
          market is open. A gap at the open can fill past it. Hold keeps the plan from selling the contract on its own exits while your loss cap
          stands; a contract is still sold on its expiration day. Close a contract from the Live view.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {data.note && <p className="text-sm text-muted">{data.note}</p>}
        {!data.note && data.contracts.length === 0 && <p className="text-sm text-muted">No option contract is open in your live account.</p>}
        {data.contracts.map((c) => (
          <div key={c.symbol} className="flex flex-col gap-2 rounded-lg border border-border p-3">
            <div className="text-sm">
              <b>{c.symbol}</b> × {c.qty}, cost {c.avgEntry.toFixed(2)}, now {Number.isFinite(c.current) ? c.current.toFixed(2) : "n/a"}.{" "}
              {c.capDollars != null ? `Loss cap $${c.capDollars.toFixed(2)}.` : "No loss cap."}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-sm" htmlFor={`cap-${c.symbol}`}>
                Loss cap ($)
              </label>
              <input
                id={`cap-${c.symbol}`}
                type="number"
                min={0}
                step="0.01"
                className="w-24 rounded border border-border bg-transparent px-2 py-1 text-sm"
                value={draft[c.symbol] ?? (c.capDollars != null ? String(c.capDollars) : "")}
                onChange={(e) => setDraft({ ...draft, [c.symbol]: e.target.value })}
              />
              <Button
                size="sm"
                disabled={busy === c.symbol}
                onClick={() => {
                  const v = Number(draft[c.symbol] ?? c.capDollars ?? NaN);
                  if (!Number.isFinite(v) || v < 0) return setMessage(`${c.symbol}: enter a dollar amount, or 0 to remove the cap.`);
                  void send(c.symbol, { capDollars: v });
                }}
              >
                Save cap
              </Button>
              <span className="ml-2 text-sm">Hold</span>
              <Switch label={`Hold ${c.symbol}`} checked={c.hold} onChange={() => void send(c.symbol, { hold: !c.hold })} />
            </div>
          </div>
        ))}
        {message && <p className="text-sm">{message}</p>}
      </CardContent>
    </Card>
  );
}
