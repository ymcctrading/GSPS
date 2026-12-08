/**
 * EXP-002 runner: the long-only core against shuffled price paths
 * (docs/experiments/EXP-002-core-vs-shuffled-prices.md). Measurement only;
 * nothing is written to production.
 *
 * Usage (in the session's environment, not on Actions):
 *   NODE_USE_ENV_PROXY=1 ALPACA_API_KEY=via-proxy ALPACA_API_SECRET=via-proxy \
 *     node scripts/permutation-run.mjs --out <dir> [--permutations 200] [--seed 20261207] \
 *       [--symbols AAPL,MSFT,...] [--since 2020-11-02] [--until 2026-10-29] [--warmup 2019-01-01]
 *
 * Fetches daily bars once, hashes each series, runs `replayCore` on the real
 * bars and on N permuted paths, and writes result.json and result.md.
 */

import { createServer } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const EXP002_SYMBOLS = "AAPL MSFT NVDA AMZN GOOGL META JPM XOM JNJ PG HD KO PEP WMT COST BAC CVX MRK ABBV LLY UNH V MA ORCL CSCO ADBE CRM MCD DIS CAT HON".split(" ");

export function parseArgs(argv) {
  const a = { out: null, permutations: 200, seed: 20261207, symbols: EXP002_SYMBOLS, since: "2020-11-02", until: "2026-10-29", warmup: "2019-01-01", cost: 0.02 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const v = argv[++i];
    if (v === undefined) throw new Error(`Missing value for ${flag}`);
    switch (flag) {
      case "--out": a.out = v; break;
      case "--permutations": a.permutations = Number(v); break;
      case "--seed": a.seed = Number(v); break;
      case "--symbols": a.symbols = v.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean); break;
      case "--since": a.since = v; break;
      case "--until": a.until = v; break;
      case "--warmup": a.warmup = v; break;
      case "--cost": a.cost = Number(v); break;
      default: throw new Error(`Unknown flag ${flag}`);
    }
  }
  if (!a.out) throw new Error("--out is required");
  if (!(Number.isInteger(a.permutations) && a.permutations >= 1)) throw new Error("--permutations must be a whole number >= 1");
  if (!Number.isInteger(a.seed)) throw new Error("--seed must be a whole number");
  if (!(Number.isFinite(a.cost) && a.cost >= 0)) throw new Error("--cost must be a number >= 0");
  for (const k of ["since", "until", "warmup"]) if (Number.isNaN(Date.parse(a[k]))) throw new Error(`--${k} must be a date`);
  if (a.symbols.length === 0) throw new Error("--symbols is empty");
  return a;
}

async function fetchDaily(symbol, from, to) {
  const out = [];
  let token = null;
  do {
    const url = new URL(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(symbol)}/bars`);
    url.searchParams.set("timeframe", "1Day");
    url.searchParams.set("start", from);
    url.searchParams.set("end", to);
    url.searchParams.set("limit", "10000");
    url.searchParams.set("adjustment", "split");
    url.searchParams.set("feed", "iex");
    if (token) url.searchParams.set("page_token", token);
    const res = await fetch(url, { headers: { "APCA-API-KEY-ID": process.env.ALPACA_API_KEY ?? "via-proxy", "APCA-API-SECRET-KEY": process.env.ALPACA_API_SECRET ?? "via-proxy" } });
    if (!res.ok) throw new Error(`${symbol}: Alpaca answered ${res.status}`);
    const j = await res.json();
    for (const b of j.bars ?? []) out.push({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    token = j.next_page_token ?? null;
  } while (token);
  return out;
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};
const f = (x, d = 3) => (Number.isFinite(x) ? Number(x).toFixed(d) : "NOT MEASURED");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const server = await createServer({ configFile: false, root, resolve: { alias: { "@": root } }, server: { middlewareMode: true }, appType: "custom", logLevel: "warn" });
  try {
    const { replayCore } = await server.ssrLoadModule("/lib/backtest/replayCore.ts");
    const { permuteBars } = await server.ssrLoadModule("/lib/backtest/barPermutation.ts");
    const { seededRandom } = await server.ssrLoadModule("/lib/backtest/selectionBias.ts");

    const sinceMs = Date.parse(args.since);
    const untilMs = Date.parse(`${args.until}T23:59:59Z`);
    const series = new Map();
    const hashes = {};
    const skipped = [];
    for (const symbol of args.symbols) {
      try {
        const daily = await fetchDaily(symbol, args.warmup, args.until);
        const ok = daily.filter((b) => [b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0));
        if (ok.length < 400) { skipped.push(`${symbol} (${ok.length} bars)`); continue; }
        series.set(symbol, ok);
        hashes[symbol] = createHash("sha256").update(JSON.stringify(ok)).digest("hex");
      } catch (e) {
        skipped.push(`${symbol} (${e instanceof Error ? e.message : String(e)})`);
      }
    }

    /** Pooled campaigns on the scored window, from a map of symbol -> daily bars. */
    const run = (bySymbol, withShorts) => {
      const longs = [];
      const shorts = [];
      for (const [symbol, daily] of bySymbol) {
        const traded = daily.filter((b) => Date.parse(b.t) >= sinceMs && Date.parse(b.t) <= untilMs);
        const res = replayCore(symbol, traded, { dailyBars: daily, costPerShare: args.cost, shorts: withShorts });
        for (const t of res.trades) {
          const when = Date.parse(t.openedAt);
          if (!(when >= sinceMs && when <= untilMs) || !Number.isFinite(t.rMultiple)) continue;
          (t.side === "long" ? longs : shorts).push(t.rMultiple);
        }
      }
      const mean = (xs) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN);
      const all = longs.concat(shorts);
      return { longN: longs.length, shortN: shorts.length, long: mean(longs), short: mean(shorts), all: mean(all) };
    };

    const started = Date.now();
    // Primary: the long-only cell (shorts off), as EXP-001. Secondary: shorts on.
    const real = run(series, false);
    const realBoth = run(series, true);
    const rand = seededRandom(args.seed);
    const perms = [];
    for (let k = 0; k < args.permutations; k++) {
      const permuted = new Map();
      for (const [symbol, daily] of series) permuted.set(symbol, permuteBars(daily, rand, 1));
      const a = run(permuted, false);
      const b = run(permuted, true);
      perms.push({ ...a, short: b.short, shortN: b.shortN, all: b.all });
    }
    const minutes = (Date.now() - started) / 60_000;

    const finite = (key) => perms.map((p) => p[key]).filter((x) => Number.isFinite(x));
    const atOrAbove = (key) => finite(key).filter((x) => x >= real[key]).length;
    const pOf = (key) => (1 + atOrAbove(key)) / (1 + args.permutations);
    const fetched = series.size;
    const pLong = pOf("long");
    // Owner rule (2026-12-08): the run does not decide pass or fail; the numbers go to the owner, who reads them. The manifest's frozen bars are kept in it for reference only.
    const verdict = "NOT JUDGED (owner reads the numbers)";

    real.short = realBoth.short;
    real.shortN = realBoth.shortN;
    real.all = realBoth.all;
    const result = { args: { ...args, symbols: [...series.keys()] }, fetched, skipped, hashes, real, permutations: args.permutations, p: { long: pLong, short: pOf("short"), all: pOf("all") }, atOrAbove: { long: atOrAbove("long"), short: atOrAbove("short"), all: atOrAbove("all") }, permuted: { long: { p05: pct(finite("long"), 0.05), p50: pct(finite("long"), 0.5), p95: pct(finite("long"), 0.95) }, meanCampaigns: perms.reduce((s, p) => s + p.longN + p.shortN, 0) / perms.length }, verdict, minutes };
    const md = [
      "# EXP-002 result: the long-only core against shuffled price paths",
      "",
      `Verdict: **${verdict}**. ${fetched} of ${args.symbols.length} symbols fetched${skipped.length ? ` (skipped: ${skipped.join("; ")})` : ""}. ${args.permutations} permuted paths, seed ${args.seed}, $${args.cost}/share, ${minutes.toFixed(1)} minutes.`,
      "",
      "| Measure | Real | Permuted p5 / p50 / p95 | Paths at or above real | p |",
      "|---|---:|---:|---:|---:|",
      `| Long mean R (primary), ${real.longN} campaigns | ${f(real.long)} | ${f(result.permuted.long.p05)} / ${f(result.permuted.long.p50)} / ${f(result.permuted.long.p95)} | ${result.atOrAbove.long} | ${f(pLong, 4)} |`,
      `| Short mean R, ${real.shortN} campaigns | ${f(real.short)} | ${f(pct(finite("short"), 0.05))} / ${f(pct(finite("short"), 0.5))} / ${f(pct(finite("short"), 0.95))} | ${result.atOrAbove.short} | ${f(result.p.short, 4)} |`,
      `| All-sides mean R | ${f(real.all)} | ${f(pct(finite("all"), 0.05))} / ${f(pct(finite("all"), 0.5))} / ${f(pct(finite("all"), 0.95))} | ${result.atOrAbove.all} | ${f(result.p.all, 4)} |`,
      "",
      `Campaigns per permuted path (mean, both sides): ${f(result.permuted.meanCampaigns, 1)}.`,
      "Thresholds are those frozen in EXP-002. Development data, not a holdout; not point-in-time; today's large caps.",
      "",
    ].join("\n");
    const out = path.resolve(root, args.out);
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "result.json"), JSON.stringify(result, null, 2) + "\n");
    await writeFile(path.join(out, "result.md"), md);
    process.stdout.write(md);
  } finally {
    await server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
