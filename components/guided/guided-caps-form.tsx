"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchWithTimeout } from "@/lib/utils";
import { DEFAULT_GUIDED_CAPS, MAX_RISK_PCT, MIN_RISK_PCT, type GuidedCaps } from "@/lib/guided/config";
import { MAX_OPEN_STOCKS } from "@/lib/risk/gannCapital";

type Draft = Record<keyof GuidedCaps, string>;

const PERCENT_FIELD = {
  label: "Risk per trade (% of equity)",
  hint: "Sets the share count: this much of your paper equity, divided by the distance from entry to stop.",
  step: "0.25",
  min: MIN_RISK_PCT,
  max: MAX_RISK_PCT,
};

/** On a plan with a fixed dollar risk the same setting is shown in dollars: 1% stands for the whole amount. */
const dollarField = (fixedRiskUsd: number) => ({
  label: "Risk per trade ($)",
  hint: `Sets the share count: this many dollars, divided by the distance from entry to stop. Your plan's most is $${fixedRiskUsd}; you can set it lower.`,
  step: "0.25",
  min: fixedRiskUsd * MIN_RISK_PCT,
  max: fixedRiskUsd,
});

/**
 * The Guided Mode caps, editable.
 *
 * The per-trade risk percent is the one limit a user sets. The capital rules
 * (30 points of capital a share, at most five stocks) are shown, not edited:
 * they are the method's, the same on every order path (Q12, 2026-10-16). The
 * risk bounds are refused by the API too, not only by this form.
 */
export function GuidedCapsForm() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fixedRiskUsd, setFixedRiskUsd] = useState<number | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchWithTimeout("/api/settings/guided")
      .then((res) => res.json())
      .then((body: { caps?: GuidedCaps; fixedRiskUsd?: number | null }) => {
        if (cancelled) return;
        const fixed = body.fixedRiskUsd ?? null;
        setFixedRiskUsd(fixed);
        setDraft(toDraft(body.caps ?? DEFAULT_GUIDED_CAPS, fixed));
      })
      .catch(() => {
        if (cancelled) return;
        // Fall back to the defaults so the form is still usable, but flag it
        // — these may not be the limits actually saved for this account.
        setLoadError(true);
        setDraft(toDraft(DEFAULT_GUIDED_CAPS, null));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save() {
    if (!draft) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/settings/guided", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riskPct: Number(draft.riskPct) / (fixedRiskUsd ?? 1),
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, text: body.error ?? `HTTP ${res.status}` });
        return;
      }
      setDraft(toDraft(body.caps as GuidedCaps, fixedRiskUsd));
      setFeedback({ ok: true, text: "Saved. New recommendations use these limits." });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  }

  const field = fixedRiskUsd == null ? PERCENT_FIELD : dollarField(fixedRiskUsd);

  return (
    <Card data-tour="settings-caps">
      <CardHeader>
        <CardTitle>Guided Mode limits</CardTitle>
        <CardDescription>
          What Guided Mode is allowed to commit on your behalf. Ships conservative; every
          recommendation is sized against these and refused when one is reached.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {draft === null ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          <>
            {loadError && (
              <p className="text-sm text-bear">
                Couldn&apos;t load your saved limits — showing defaults instead. Saving will overwrite
                whatever was previously set.
              </p>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">{field.label}</span>
                <Input
                  type="number"
                  inputMode="decimal"
                  step={field.step}
                  min={field.min}
                  max={field.max}
                  value={draft.riskPct}
                  onChange={(e) => setDraft({ riskPct: e.target.value })}
                />
                <span className="text-xs text-muted">{field.hint}</span>
              </label>
            </div>
            <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-background px-4 py-3 text-sm">
              <span className="font-medium">Capital rules</span>
              <span className="text-xs text-muted">
                Every share held needs capital behind it, scaled to the stock&apos;s price. At most{" "}
                {MAX_OPEN_STOCKS} stocks are open at once, and a losing streak brings a warning to stop and
                review (it never blocks an order). These limits are built in and the same on every order, so they are not settings.
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button onClick={() => void save()} disabled={saving}>
                {saving ? "Saving…" : "Save limits"}
              </Button>
              <Button
                variant="outline"
                onClick={() => setDraft(toDraft(DEFAULT_GUIDED_CAPS, fixedRiskUsd))}
                disabled={saving}
              >
                Reset to defaults
              </Button>
              {feedback && (
                <span className={feedback.ok ? "text-sm text-bull" : "text-sm text-bear"}>
                  {feedback.text}
                </span>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** The setting as the field shows it: a percent, or its dollars (to the cent) on a fixed-dollar plan. */
function toDraft(caps: GuidedCaps, fixedRiskUsd: number | null): Draft {
  const shown = fixedRiskUsd == null ? caps.riskPct : Math.round(caps.riskPct * fixedRiskUsd * 100) / 100;
  return { riskPct: String(shown) };
}
