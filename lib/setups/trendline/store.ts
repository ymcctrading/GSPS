/**
 * Where the trendline break setups are kept between runs (migration 0181):
 * `trendline_setups`, one row a confirmed setup and version, and
 * `trendline_watch`, what each watched stock needs known for the next session.
 * Service role only: members read through `read.ts`, which decides the version
 * by tier.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { SearchContext, TrendlineState, TrendlineVersion } from "@/lib/setups/trendline/engine";
import { resumeAfter, type LiveSetup } from "@/lib/setups/trendline/live";

export interface SetupRow {
  id: number;
  symbol: string;
  version: TrendlineVersion;
  setup: LiveSetup;
  confirmedAt: string;
  updatedAt: string;
}

/** PostgREST's default max rows. */
const PAGE = 1000;
const WRITE_BATCH = 200;
const COLUMNS = "id, symbol, version, status, confirm_date, confirmed_at, last_bar, closed_through, closed_through_price, last_price, ended_on, state, updated_at";

export function toRow(r: Record<string, unknown>): SetupRow {
  return {
    id: Number(r.id),
    symbol: String(r.symbol),
    version: r.version as TrendlineVersion,
    confirmedAt: String(r.confirmed_at),
    updatedAt: String(r.updated_at),
    setup: {
      state: r.state as TrendlineState,
      confirmDate: String(r.confirm_date),
      lastBar: new Date(String(r.last_bar)).toISOString(),
      closedThrough: String(r.closed_through),
      closedThroughPrice: Number(r.closed_through_price),
      lastPrice: Number(r.last_price),
      endedOn: r.ended_on == null ? null : String(r.ended_on),
    },
  };
}

function columnsOf(s: LiveSetup, now: Date) {
  return {
    status: s.state.phase,
    last_bar: s.lastBar,
    closed_through: s.closedThrough,
    closed_through_price: s.closedThroughPrice,
    last_price: s.lastPrice,
    ended_on: s.endedOn,
    resume_after: s.state.phase === "ended" ? resumeAfter(s) : null,
    state: s.state,
    updated_at: now.toISOString(),
  };
}

async function readPages(page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Record<string, unknown>[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/** Every setup still waiting or bought. */
export async function readLiveSetups(db: SupabaseClient): Promise<SetupRow[]> {
  const rows = await readPages((a, b) => db.from("trendline_setups").select(COLUMNS).in("status", ["waiting", "open"]).order("id").range(a, b));
  return rows.map(toRow);
}

/** By `symbol|version`: the last session its latest finished setup used up. */
export async function readResumeAfter(db: SupabaseClient, since: string): Promise<Map<string, string>> {
  const rows = await readPages((a, b) =>
    db.from("trendline_setups").select("symbol, version, resume_after").eq("status", "ended").gte("resume_after", since).order("id").range(a, b),
  );
  const out = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.symbol}|${r.version}`;
    const date = String(r.resume_after);
    if (date > (out.get(key) ?? "")) out.set(key, date);
  }
  return out;
}

/** Adds new setups. One already recorded for the same stock, version and session is left as it is. */
export async function insertSetups(db: SupabaseClient, rows: { symbol: string; version: TrendlineVersion; confirmedAt: string; setup: LiveSetup }[], now: Date): Promise<void> {
  for (let i = 0; i < rows.length; i += WRITE_BATCH) {
    const chunk = rows.slice(i, i + WRITE_BATCH).map((r) => ({
      symbol: r.symbol,
      version: r.version,
      confirm_date: r.setup.confirmDate,
      confirmed_at: r.confirmedAt,
      ...columnsOf(r.setup, now),
    }));
    const { error } = await db.from("trendline_setups").upsert(chunk, { onConflict: "symbol,version,confirm_date", ignoreDuplicates: true });
    if (error) throw new Error(`setups not stored: ${error.message}`);
  }
}

/** Writes setups back, each only if no other run has moved it since it was read. Returns how many were. */
export async function updateSetups(db: SupabaseClient, rows: SetupRow[], now: Date): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += 20) {
    const done = await Promise.all(
      rows.slice(i, i + 20).map((r) =>
        db.from("trendline_setups").update(columnsOf(r.setup, now)).eq("id", r.id).eq("updated_at", r.updatedAt).select("id"),
      ),
    );
    for (const { data, error } of done) {
      if (error) throw new Error(`setup not updated: ${error.message}`);
      written += data?.length ?? 0;
    }
  }
  return written;
}

export interface WatchRow {
  symbol: string;
  context: SearchContext;
  /** Row 4a's normal volume by slot for the next session, read ahead for stocks near their line. */
  usualVolume: number[] | null;
}

export async function readWatch(db: SupabaseClient): Promise<WatchRow[]> {
  const rows = await readPages((a, b) => db.from("trendline_watch").select("symbol, context, usual_volume").order("symbol").range(a, b));
  return rows.map((r) => ({ symbol: String(r.symbol), context: r.context as SearchContext, usualVolume: (r.usual_volume as number[] | null) ?? null }));
}

/** Tonight's watch list in place of the last one. */
export async function replaceWatch(db: SupabaseClient, rows: WatchRow[], basisDate: string): Promise<void> {
  for (let i = 0; i < rows.length; i += WRITE_BATCH) {
    const chunk = rows.slice(i, i + WRITE_BATCH).map((r) => ({ symbol: r.symbol, basis_date: basisDate, context: r.context, usual_volume: r.usualVolume }));
    const { error } = await db.from("trendline_watch").upsert(chunk, { onConflict: "symbol" });
    if (error) throw new Error(`watch list not stored: ${error.message}`);
  }
  const keep = new Set(rows.map((r) => r.symbol));
  const stale = (await readPages((a, b) => db.from("trendline_watch").select("symbol").order("symbol").range(a, b))).map((r) => String(r.symbol)).filter((s) => !keep.has(s));
  for (let i = 0; i < stale.length; i += WRITE_BATCH) {
    const { error } = await db.from("trendline_watch").delete().in("symbol", stale.slice(i, i + WRITE_BATCH));
    if (error) throw new Error(`old watch rows not removed: ${error.message}`);
  }
}

/** Normal volumes a session pass had to read itself, kept for the passes after it. */
export async function keepVolumes(db: SupabaseClient, usual: Map<string, number[]>): Promise<void> {
  const done = await Promise.all([...usual].map(([symbol, v]) => db.from("trendline_watch").update({ usual_volume: v }).eq("symbol", symbol)));
  for (const { error } of done) if (error) throw new Error(`normal volume not stored: ${error.message}`);
}
