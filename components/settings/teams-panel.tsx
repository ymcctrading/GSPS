"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { fetchWithTimeout } from "@/lib/utils";

type Role = "admin" | "trader" | "viewer";
interface TeamSummary { id: string; name: string; role: Role }
interface Member { userId: string; name: string; role: Role; you: boolean }
interface WatchItem { symbol: string; note: string | null }
interface SharedPlan {
  id: string; sharedBy: string; yours: boolean; note: string | null; symbol: string; direction: string; studyOnly: boolean;
  state: string; entry: number | null; stop: number | null; tp1: number | null; tp2: number | null; mtp: number | null;
}
interface Invite { id: string; role: Role; expires_at: string; max_uses: number; uses: number }
interface TeamDetail { team: { id: string; name: string }; role: Role; members: Member[]; watchlist: WatchItem[]; sharedPlans: SharedPlan[]; invites: Invite[] | null }
interface MyPlan { planId: string; instrument: string; direction: string; state: string }

const ROLE_GLOSS: Record<Role, string> = {
  viewer: "Viewer (reads the watchlist and shared plans)",
  trader: "Trader (also adds symbols and shares plans)",
  admin: "Admin (also invites and manages members)",
};
const rank = (r: Role) => ["viewer", "trader", "admin"].indexOf(r);
const px = (v: number | null) => (v === null ? "—" : v.toFixed(2));

async function call<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; body: T & { error?: string } }> {
  const res = await fetchWithTimeout(url, init);
  return { ok: res.ok, body: (await res.json().catch(() => ({}))) as T & { error?: string } };
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Teams: make or join one, then the team's roster, watchlist and shared plans (migration 0163). */
export function TeamsPanel() {
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TeamDetail | null>(null);
  const [myPlans, setMyPlans] = useState<MyPlan[]>([]);
  const [version, setVersion] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [shownCode, setShownCode] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [symbol, setSymbol] = useState("");
  const [planPick, setPlanPick] = useState("");

  useEffect(() => {
    let alive = true;
    call<{ teams?: TeamSummary[] }>("/api/teams").then(({ body }) => alive && setTeams(body.teams ?? [])).catch(() => undefined);
    return () => { alive = false; };
  }, [version]);

  useEffect(() => {
    if (!openId) return;
    let alive = true;
    call<TeamDetail>(`/api/teams/${openId}`).then(({ ok, body }) => alive && setDetail(ok ? body : null)).catch(() => undefined);
    call<{ plans?: MyPlan[] }>("/api/trade-plans").then(({ body }) => alive && setMyPlans(body.plans ?? [])).catch(() => undefined);
    return () => { alive = false; };
  }, [openId, version]);

  async function run(p: Promise<{ ok: boolean; body: { error?: string } }>, done?: string) {
    setMsg(null);
    const { ok, body } = await p.catch(() => ({ ok: false, body: { error: "Something went wrong. Try again." } }));
    setMsg(ok ? (done ?? null) : (body.error ?? "Something went wrong."));
    setVersion((v) => v + 1);
    return ok;
  }

  const role = detail?.role ?? "viewer";
  const id = detail?.team.id;

  return (
    <div className="flex flex-col gap-4 text-sm">
      {msg && <p className="text-muted" role="status">{msg}</p>}
      <Card>
        <CardHeader>
          <CardTitle>Your teams</CardTitle>
          <CardDescription>Make a team, or join one with an invite code from its admin.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            {teams.map((t) => (
              <Button key={t.id} size="sm" variant={t.id === openId ? "default" : "outline"} onClick={() => setOpenId(t.id)}>
                {t.name} <span className="ml-1 text-xs opacity-75">({t.role})</span>
              </Button>
            ))}
            {teams.length === 0 && <p className="text-muted">You&apos;re not in a team yet.</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Input aria-label="New team name" placeholder="Team name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} className="max-w-xs" />
            <Button size="sm" disabled={!name.trim()} onClick={async () => { if (await run(call("/api/teams", json("POST", { name })), "Team made.")) setName(""); }}>
              Make a team
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            <Input aria-label="Invite code" placeholder="Invite code" value={code} onChange={(e) => setCode(e.target.value)} className="max-w-xs" />
            <Button size="sm" variant="outline" disabled={!code.trim()} onClick={async () => { if (await run(call("/api/teams/join", json("POST", { code })), "You've joined the team.")) setCode(""); }}>
              Join
            </Button>
          </div>
        </CardContent>
      </Card>

      {detail && id && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{detail.team.name}</CardTitle>
              <CardDescription>Your role: {ROLE_GLOSS[role]}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <ul className="flex flex-col gap-1">
                {detail.members.map((m) => (
                  <li key={m.userId} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2 py-1">
                    <span>{m.name}{m.you ? " (you)" : ""} <Badge>{m.role}</Badge></span>
                    <span className="flex gap-1">
                      {role === "admin" && !m.you && (["viewer", "trader", "admin"] as Role[]).filter((r) => r !== m.role).map((r) => (
                        <Button key={r} size="sm" variant="ghost" onClick={() => run(call(`/api/teams/${id}/members/${m.userId}`, json("PATCH", { role: r })))}>
                          Make {r}
                        </Button>
                      ))}
                      {(role === "admin" || m.you) && (
                        <Button size="sm" variant="outline" onClick={async () => {
                          if (await run(call(`/api/teams/${id}/members/${m.userId}`, { method: "DELETE" }), m.you ? "You've left the team." : "Removed.") && m.you) { setOpenId(null); setDetail(null); }
                        }}>
                          {m.you ? "Leave" : "Remove"}
                        </Button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {role === "admin" && (
                <div className="flex flex-col gap-2 border-t border-border pt-2">
                  <span className="font-medium">Invite someone</span>
                  <div className="flex flex-wrap gap-2">
                    {(["viewer", "trader"] as Role[]).map((r) => (
                      <Button key={r} size="sm" variant="outline" onClick={async () => {
                        const res = await call<{ code?: string }>(`/api/teams/${id}/invites`, json("POST", { role: r }));
                        if (res.ok && res.body.code) setShownCode(res.body.code);
                        else setMsg(res.body.error ?? "Could not make the invite.");
                        setVersion((v) => v + 1);
                      }}>
                        Invite as {r}
                      </Button>
                    ))}
                  </div>
                  {shownCode && (
                    <div className="rounded-lg border border-accent p-2">
                      <p>Send this code to the person you&apos;re inviting. It works once, for 7 days, and won&apos;t be shown again:</p>
                      <code className="block break-all font-mono text-xs">{shownCode}</code>
                      <Button size="sm" variant="ghost" onClick={() => setShownCode(null)}>Done</Button>
                    </div>
                  )}
                  {(detail.invites ?? []).map((iv) => (
                    <div key={iv.id} className="flex items-center justify-between text-xs text-muted">
                      <span>Open invite: {iv.role}, used {iv.uses} of {iv.max_uses}, until {new Date(iv.expires_at).toLocaleDateString("en-US", { timeZone: "America/New_York" })}</span>
                      <Button size="sm" variant="ghost" onClick={() => run(call(`/api/teams/${id}/invites/${iv.id}`, { method: "DELETE" }))}>Revoke</Button>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Team watchlist</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {rank(role) >= rank("trader") && (
                <div className="flex flex-wrap gap-2">
                  <Input aria-label="Symbol" placeholder="Symbol" value={symbol} maxLength={15} onChange={(e) => setSymbol(e.target.value.toUpperCase())} className="max-w-[10rem]" />
                  <Button size="sm" disabled={!symbol.trim()} onClick={async () => { if (await run(call(`/api/teams/${id}/watchlist`, json("POST", { symbol })))) setSymbol(""); }}>
                    Add
                  </Button>
                </div>
              )}
              {detail.watchlist.length === 0 ? <p className="text-muted">Nothing on the team watchlist yet.</p> : (
                <ul className="flex flex-wrap gap-2">
                  {detail.watchlist.map((w) => (
                    <li key={w.symbol} className="flex items-center gap-1 rounded border border-border px-2 py-1">
                      <a className="font-mono hover:underline" href={`/ticker/${encodeURIComponent(w.symbol)}`}>{w.symbol}</a>
                      {rank(role) >= rank("trader") && (
                        <button type="button" aria-label={`Remove ${w.symbol}`} className="text-muted hover:text-foreground" onClick={() => run(call(`/api/teams/${id}/watchlist/${encodeURIComponent(w.symbol)}`, { method: "DELETE" }))}>×</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Shared plans</CardTitle>
              <CardDescription>Plans teammates shared for the team to study. Each person decides and trades on their own account.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {rank(role) >= rank("trader") && (
                <div className="flex flex-wrap gap-2">
                  <select aria-label="Plan to share" className="rounded border border-border bg-surface px-2 py-1" value={planPick} onChange={(e) => setPlanPick(e.target.value)}>
                    <option value="">Pick one of your plans…</option>
                    {myPlans.filter((p) => !["closed", "expired", "invalidated"].includes(p.state)).map((p) => (
                      <option key={p.planId} value={p.planId}>{p.instrument} {p.direction === "bullish" ? "buy" : "sell"} ({p.state})</option>
                    ))}
                  </select>
                  <Button size="sm" disabled={!planPick} onClick={async () => { if (await run(call(`/api/teams/${id}/plans`, json("POST", { planId: planPick })), "Plan shared.")) setPlanPick(""); }}>
                    Share
                  </Button>
                </div>
              )}
              {detail.sharedPlans.length === 0 ? <p className="text-muted">No shared plans yet.</p> : (
                <ul className="flex flex-col gap-1">
                  {detail.sharedPlans.map((p) => (
                    <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2 py-1">
                      <span>
                        <span className="font-mono font-medium">{p.symbol}</span> {p.direction === "bullish" ? "Buy" : "Sell"} · {p.state}
                        {p.studyOnly && <Badge className="ml-1">Study only</Badge>}
                        <span className="block text-xs text-muted">
                          Entry {px(p.entry)} · Stop {px(p.stop)} · TP1 {px(p.tp1)} · TP2 {px(p.tp2)} · MTP {px(p.mtp)} · shared by {p.sharedBy}
                          {p.note ? ` · “${p.note}”` : ""}
                        </span>
                      </span>
                      {(p.yours || role === "admin") && (
                        <Button size="sm" variant="ghost" onClick={() => run(call(`/api/teams/${id}/plans/${p.id}`, { method: "DELETE" }))}>Un-share</Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
