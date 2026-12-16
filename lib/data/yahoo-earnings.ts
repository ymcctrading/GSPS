/**
 * Upcoming earnings dates from Yahoo's quote summary (calendarEvents), for the EXP-OPT v2 paper test's
 * "no entry across earnings" rule (owner, 2026-12-16 1:37 PM ET: "Yes, use Yahoo's cookie and crumb").
 *
 * Yahoo answers this endpoint only with a session cookie (from fc.yahoo.com) and a crumb tied to it, so both
 * are read once per process, kept six hours, and read again once on a 401. Server only; nothing here reaches
 * a client. Any failure returns null, and the caller then flags the trade "dates unknown" as the rules say.
 */

import { nyDate } from "@/lib/brokers/live-momentum";

const UA = { "user-agent": "Mozilla/5.0 (compatible; gsps-paper-test)" };
const SESSION_MS = 6 * 3600_000;
const TIMEOUT_MS = 8000;

type Session = { cookie: string; crumb: string; at: number };
let session: Session | null = null;
/** When the last session read failed: no new attempt for 10 minutes, so one pass waits on fc.yahoo.com at most once. */
let failedAt = 0;
const RETRY_MS = 10 * 60_000;

/** Test hook: forget the cached cookie, crumb and failure. */
export function resetYahooSession() { session = null; failedAt = 0; }

async function readSession(force: boolean): Promise<Session> {
  if (!force && session && Date.now() - session.at < SESSION_MS) return session;
  if (Date.now() - failedAt < RETRY_MS) throw new Error("Yahoo: session read failed recently");
  try {
    return await newSession();
  } catch (err) {
    failedAt = Date.now();
    throw err;
  }
}

async function newSession(): Promise<Session> {
  const r = await fetch("https://fc.yahoo.com/", { redirect: "manual", headers: UA, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const raw = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie") ?? ""];
  const cookie = raw.filter(Boolean).map((c) => c.split(";")[0].trim()).filter(Boolean).join("; ");
  if (!cookie) throw new Error("Yahoo: no session cookie");
  const c = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", { headers: { ...UA, cookie }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const crumb = (await c.text()).trim();
  if (!c.ok || !crumb || crumb.startsWith("{") || crumb.includes("<")) throw new Error(`Yahoo: no crumb (HTTP ${c.status})`);
  session = { cookie, crumb, at: Date.now() };
  return session;
}

/**
 * The earnings dates Yahoo lists for `symbol` as New York dates, oldest first: one date when confirmed, or the
 * two ends of an estimated window. Null when unreadable, or when Yahoo lists no date on or after `today`
 * (a stale calendar is not read as "no earnings").
 */
export async function fetchEarningsDates(symbol: string, today: string): Promise<string[] | null> {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = await readSession(attempt === 1);
      const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=calendarEvents&crumb=${encodeURIComponent(s.crumb)}`;
      const res = await fetch(url, { headers: { ...UA, cookie: s.cookie }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 401 && attempt === 0) continue;
      if (!res.ok) return null;
      const j = (await res.json()) as { quoteSummary?: { result?: { calendarEvents?: { earnings?: { earningsDate?: { raw?: number }[] } } }[] } };
      const list = j.quoteSummary?.result?.[0]?.calendarEvents?.earnings?.earningsDate;
      if (!Array.isArray(list)) return null;
      const dates = [...new Set(list.map((d) => Number(d?.raw)).filter((x) => Number.isFinite(x) && x > 0).map((sec) => nyDate(sec * 1000)))].sort();
      return dates.length && dates[dates.length - 1] >= today ? dates : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * True when an earnings date, or any day of an estimated two-date window, falls between `from` and `to`
 * (both inclusive, New York dates).
 */
export function earningsInside(dates: readonly string[], from: string, to: string): boolean {
  if (dates.length === 2) return dates[0] <= to && dates[1] >= from;
  return dates.some((d) => d >= from && d <= to);
}
