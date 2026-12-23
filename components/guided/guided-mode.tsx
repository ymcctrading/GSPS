"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { GuidedCard } from "@/components/guided/guided-card";
import { NearMissCard } from "@/components/guided/near-miss-card";
import type { NearMiss } from "@/lib/guided/near-miss";
import { formatUsd } from "@/lib/utils";
import { MAX_OPEN_STOCKS } from "@/lib/risk/gannCapital";
import { GUIDED_DISCLOSURE } from "@/lib/guided/config";
import type { Recommendation } from "@/lib/guided/service";
import { useTradeRulePrefs } from "@/components/gann/use-gann-rule-prefs";

interface GuidedResponse {
  enabled: boolean;
  blockedReason: string | null;
  disclosure: string;
  recommendations: Recommendation[];
  /**
   * The closest candidate when `recommendations` is empty. A distinct type from
   * `Recommendation` on purpose: it has no size, risk or reward, so no render
   * path can carry one into the confirm dialog.
   */
  nearMiss?: NearMiss | null;
  standAside?: boolean;
  caps?: { riskPct: number };
  usage?: { openMarkets: string[] };
  error?: string;
}

/**
 * Guided Decision Mode, client side.
 *
 * Deliberately plain: a list of at most three cards, each with one action. Two
 * things it does not do, both on purpose — it does not auto-refresh into a new
 * set of recommendations after an execution (that is a slot machine), and it
 * does not collapse the confirmation step for a strong setup (the human tap is
 * a checkpoint, and a checkpoint you can skip is not one).
 */
export function GuidedMode() {
  const router = useRouter();
  const [data, setData] = useState<GuidedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState<Recommendation | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<string | null>(null);

  // Bumping this re-runs the request. The effect below owns every state change
  // the load produces, so nothing is set synchronously from inside it.
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    setReloadKey((k) => k + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/guided")
      .then(async (res) => {
        const body: GuidedResponse = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        return body;
      })
      .then((body) => {
        if (cancelled) return;
        setData(body);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  async function dismiss(rec: Recommendation) {
    if (!rec.id) return;
    setBusyId(rec.id);
    try {
      await fetch("/api/guided", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: rec.id }),
      });
      setData((d) =>
        d ? { ...d, recommendations: d.recommendations.filter((r) => r.id !== rec.id) } : d,
      );
    } finally {
      setBusyId(null);
    }
  }

  async function execute(rec: Recommendation) {
    if (!rec.id) return;
    setBusyId(rec.id);
    setError(null);
    try {
      const res = await fetch("/api/guided/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: rec.id }),
      });
      const body: { error?: string; code?: string; warning?: string; order?: { status?: string }; standing?: { id: string }; message?: string } = await res.json();
      if (!res.ok) {
        setError(body.error ?? `HTTP ${res.status}`);
        // Waiting on entry confirmation leaves the recommendation open, so its
        // card stays: the person can tap again once the market confirms.
        if (body.code === "awaiting_confirmation" || body.code === "confirmation_unavailable") {
          setConfirming(null);
          return;
        }
        // Anything else refused at submission has also been resolved
        // server-side, so the card on screen is stale.
        setData((d) =>
          d ? { ...d, recommendations: d.recommendations.filter((r) => r.id !== rec.id) } : d,
        );
        return;
      }
      setConfirming(null);
      // Held as a standing order until the entry confirms (lib/trade/standing-orders.ts).
      if (body.standing) {
        setData((d) =>
          d ? { ...d, recommendations: d.recommendations.filter((r) => r.id !== rec.id) } : d,
        );
        setPlaced(body.message ?? "Order set. It goes in once the entry confirms.");
        setTimeout(() => router.push("/portfolio#standing-orders"), 6000);
        return;
      }
      // A guided order goes in as a limit at the protocol's entry price, so it
      // fills now only if the market is already there — otherwise it rests until
      // price pulls back to it (the reaction buy). Saying "bought" for an order that has not
      // filled is the precise kind of thing this mode must not do, so the
      // wording comes from the status the server actually reported.
      const filled = body.order?.status === "filled";
      const opened = rec.action === "sell" ? "sold short" : "bought";
      const message = filled
        ? `${rec.qty} ${rec.symbol} ${opened}. Taking you to your portfolio…`
        : `Order placed for ${rec.qty} ${rec.symbol}. It's waiting at the entry price and will fill if ${rec.symbol} pulls back to it — you'll find it in your portfolio.`;
      // A close-out reminder (the away or rest window) comes back on the order
      // itself; show it before moving on so it is read, not flashed.
      const warning = typeof body.warning === "string" && body.warning ? body.warning : null;
      setPlaced(warning ? `${message} ${warning}` : message);
      // Straight to Portfolio with the new position and its real bracket
      // levels — not back to a screen offering the next trade.
      if (warning) setTimeout(() => router.push("/portfolio"), 6000);
      else router.push("/portfolio");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  if (loading) return <p className="text-sm text-muted">Checking today&apos;s setups…</p>;

  if (error && !data) {
    return (
      <Notice title="Guided Mode couldn't load">
        {error} <button onClick={reload} className="text-accent hover:underline cursor-pointer">Try again</button>
      </Notice>
    );
  }

  if (data && !data.enabled) {
    return <Notice title="Guided Mode is off right now">{data.blockedReason}</Notice>;
  }

  const recs = data?.recommendations ?? [];

  return (
    <div className="flex flex-col gap-4">
      {placed && <Notice title="Order placed">{placed}</Notice>}
      {error && <Notice title="That didn't go through">{error}</Notice>}

      {data?.caps && data.usage && (
        <p className="text-sm text-muted">
          Risking {data.caps.riskPct}% of your paper equity per trade · {data.usage.openMarkets.length} of{" "}
          {MAX_OPEN_STOCKS} stocks open.
        </p>
      )}

      {recs.length === 0 ? (
        // A near miss when the scan found something close, and the plain notice
        // when it genuinely found nothing at all — a brand-new account before
        // the first scan, or a provider outage. Both are honest; only one of
        // them has anything to show.
        data?.nearMiss ? (
          <NearMissCard nearMiss={data.nearMiss} />
        ) : (
          <Notice title={"No setup meets Guided's bar right now"}>
            No setup cleared today&apos;s bar. Standing aside is a position — the{" "}
            <Link href="/dashboard" className="text-accent hover:underline">
              dashboard
            </Link>{" "}
            still has everything the scanner found.
          </Notice>
        )
      ) : (
        recs.map((rec) => (
          <GuidedCard
            key={rec.id}
            rec={rec}
            busy={busyId === rec.id}
            onConfirm={() => setConfirming(rec)}
            onDismiss={() => void dismiss(rec)}
          />
        ))
      )}

      <ConfirmDialog
        rec={confirming}
        busy={busyId !== null}
        onClose={() => setConfirming(null)}
        onConfirm={() => confirming && void execute(confirming)}
      />
    </div>
  );
}

/**
 * The checkpoint. Restates symbol, side, size, risk and reward in plain numbers,
 * with the disclosure immediately above the button rather than anywhere else.
 */
function ConfirmDialog({
  rec,
  busy,
  onClose,
  onConfirm,
}: {
  rec: Recommendation | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  // A-EXIT-05 and the twice-yearly rest (ref: SRC-002 Ch. VII):
  // inside either window its close-out reminder sits above the button, the
  // away reminder first, as placement's closeOutNotice reads them.
  const { awayReminder, restReminder } = useTradeRulePrefs();
  const closeOut = awayReminder ?? restReminder;
  return (
    <Modal
      open={rec !== null}
      onClose={onClose}
      title={rec ? `${rec.action === "sell" ? "Sell short" : "Buy"} ${rec.qty} ${rec.symbol}?` : ""}
      description="Paper trading only. This places a real order in your simulated account."
      footer={
        rec && (
          <div className="flex flex-col gap-3">
            {closeOut && <p className="text-xs leading-relaxed text-warn">{closeOut.message}</p>}
            <p className="text-xs leading-relaxed text-muted">{GUIDED_DISCLOSURE}</p>
            <div className="flex gap-2">
              <Button onClick={onConfirm} disabled={busy} size="lg" className="flex-1">
                {busy
                  ? "Placing…"
                  : `Confirm — ${rec.action === "sell" ? "short" : "buy"} ${rec.qty} ${rec.symbol}`}
              </Button>
              <Button onClick={onClose} disabled={busy} variant="outline" size="lg">
                Cancel
              </Button>
            </div>
          </div>
        )
      }
    >
      {rec && (
        <dl className="flex flex-col gap-2 text-sm">
          <Row label="Symbol" value={rec.symbol} />
          <Row label="Action" value={rec.action === "sell" ? "Sell short" : "Buy"} />
          <Row label="Size" value={`${rec.qty} shares (${formatUsd(rec.notionalUsd, 0)})`} />
          <Row label="If it hits the stop" value={`− ${formatUsd(rec.riskUsd, 0)}`} />
          <Row label="If it reaches the target" value={`+ ${formatUsd(rec.rewardUsd, 0)}`} />
          <p className="mt-1 leading-relaxed text-muted">{rec.exitSentence}</p>
        </dl>
      )}
    </Modal>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-border pb-2 last:border-0">
      <dt className="text-muted">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <CardDescription>{children}</CardDescription>
      </CardHeader>
      <CardContent />
    </Card>
  );
}
