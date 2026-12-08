"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchWithTimeout } from "@/lib/utils";

interface TokenRow {
  id: string;
  name: string;
  token_id: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

interface WebhookRow {
  id: string;
  url: string;
  active: boolean;
  last_delivery_at: string | null;
  last_status: number | null;
  disabled_reason: string | null;
}

function when(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) + " ET";
}

async function readJson<T>(res: Response): Promise<T & { error?: string }> {
  return (await res.json().catch(() => ({}))) as T & { error?: string };
}

/**
 * Read-only API tokens and alert webhooks (migration 0162, docs/API.md).
 * A token or a signing secret is shown once, right after it is made.
 */
export function ApiAccessSettings() {
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [hooks, setHooks] = useState<WebhookRow[]>([]);
  const [tokenName, setTokenName] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [shown, setShown] = useState<{ label: string; value: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Bumped after each change to read the lists again.
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetchWithTimeout("/api/settings/api-tokens").then((r) => readJson<{ tokens?: TokenRow[] }>(r)),
      fetchWithTimeout("/api/settings/webhooks").then((r) => readJson<{ webhooks?: WebhookRow[] }>(r)),
    ])
      .then(([t, h]) => {
        if (!alive) return;
        setTokens(t.tokens ?? []);
        setHooks(h.webhooks ?? []);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [version]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch {
      setMessage("Something went wrong. Try again.");
    } finally {
      setBusy(false);
      setVersion((v) => v + 1);
    }
  }

  const makeToken = () =>
    act(async () => {
      const res = await fetchWithTimeout("/api/settings/api-tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: tokenName }),
      });
      const body = await readJson<{ token?: string }>(res);
      if (!res.ok || !body.token) return setMessage(body.error ?? "Could not make a token.");
      setShown({ label: "Your new token. Copy it now: it won't be shown again.", value: body.token });
      setTokenName("");
    });

  const revokeToken = (id: string) =>
    act(async () => {
      const res = await fetchWithTimeout(`/api/settings/api-tokens/${id}`, { method: "DELETE" });
      if (!res.ok) setMessage((await readJson(res)).error ?? "Could not revoke the token.");
    });

  const addHook = () =>
    act(async () => {
      const res = await fetchWithTimeout("/api/settings/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: hookUrl }),
      });
      const body = await readJson<{ secret?: string }>(res);
      if (!res.ok || !body.secret) return setMessage(body.error ?? "Could not save the webhook.");
      setShown({ label: "This webhook's signing secret. Copy it now: it won't be shown again.", value: body.secret });
      setHookUrl("");
    });

  const removeHook = (id: string) =>
    act(async () => {
      const res = await fetchWithTimeout(`/api/settings/webhooks/${id}`, { method: "DELETE" });
      if (!res.ok) setMessage((await readJson(res)).error ?? "Could not remove the webhook.");
    });

  const testHook = (id: string) =>
    act(async () => {
      const res = await fetchWithTimeout(`/api/settings/webhooks/${id}/test`, { method: "POST" });
      const body = await readJson<{ ok?: boolean; status?: number | null }>(res);
      setMessage(
        body.ok
          ? `Test sent. Your address answered ${body.status}.`
          : (body.error ?? `Test failed${body.status ? `: your address answered ${body.status}` : ""}.`),
      );
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>API and webhooks</CardTitle>
        <CardDescription>
          Read your own trade plans and alerts from your own tools, and have alerts sent to an address you choose.
          Read-only: nothing here can place or change a trade.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5 text-sm">
        {shown && (
          <div className="rounded-lg border border-accent p-3" role="status">
            <p className="font-medium">{shown.label}</p>
            <code className="mt-1 block break-all rounded bg-surface px-2 py-1 font-mono text-xs">{shown.value}</code>
            <Button className="mt-2" variant="outline" size="sm" onClick={() => setShown(null)}>
              I&apos;ve copied it
            </Button>
          </div>
        )}
        {message && <p className="text-muted">{message}</p>}

        <section className="flex flex-col gap-2">
          <h3 className="font-medium">Tokens</h3>
          <div className="flex flex-wrap gap-2">
            <Input
              aria-label="Token name"
              placeholder="Name, for example: my spreadsheet"
              value={tokenName}
              maxLength={60}
              onChange={(e) => setTokenName(e.target.value)}
              className="max-w-xs"
            />
            <Button onClick={makeToken} disabled={busy || tokenName.trim().length === 0}>
              Make a token
            </Button>
          </div>
          {tokens.length === 0 ? (
            <p className="text-muted">No tokens yet.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {tokens.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2 py-1">
                  <span>
                    <span className="font-medium">{t.name}</span>{" "}
                    <span className="font-mono text-xs text-muted">gsps_{t.token_id}_…</span>
                    <span className="block text-xs text-muted">
                      Made {when(t.created_at)} · last used {when(t.last_used_at)}
                      {t.revoked_at ? ` · revoked ${when(t.revoked_at)}` : ""}
                    </span>
                  </span>
                  {!t.revoked_at && (
                    <Button variant="outline" size="sm" onClick={() => revokeToken(t.id)} disabled={busy}>
                      Revoke
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <h3 className="font-medium">Webhooks</h3>
          <p className="text-muted">
            Each alert your bell shows is also sent, signed, to these addresses. Alerts older than 30 minutes are not
            sent late.
          </p>
          <div className="flex flex-wrap gap-2">
            <Input
              aria-label="Webhook address"
              placeholder="https://"
              value={hookUrl}
              maxLength={500}
              onChange={(e) => setHookUrl(e.target.value)}
              className="max-w-md"
            />
            <Button onClick={addHook} disabled={busy || !hookUrl.startsWith("https://")}>
              Add webhook
            </Button>
          </div>
          {hooks.length === 0 ? (
            <p className="text-muted">No webhooks yet.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {hooks.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2 py-1">
                  <span className="min-w-0">
                    <span className="block break-all font-mono text-xs">{h.url}</span>
                    <span className="block text-xs text-muted">
                      {h.active ? "On" : `Off${h.disabled_reason ? `: ${h.disabled_reason}` : ""}`} · last delivery{" "}
                      {when(h.last_delivery_at)}
                      {h.last_status ? ` (answered ${h.last_status})` : ""}
                    </span>
                  </span>
                  <span className="flex gap-2">
                    <Button variant="outline" size="sm" onClick={() => testHook(h.id)} disabled={busy}>
                      Send test
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => removeHook(h.id)} disabled={busy}>
                      Remove
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="text-xs text-muted">
          How to use them: <a className="text-accent hover:underline" href="/settings/api">API guide</a>.
        </p>
      </CardContent>
    </Card>
  );
}
