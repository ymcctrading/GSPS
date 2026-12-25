#!/usr/bin/env node
/**
 * The owner-approved currency test (2026-12-25), one stage at a time:
 *
 *   node scripts/forex-test.mjs fetch   --out DIR
 *   node scripts/forex-test.mjs replay  --out DIR --pair EUR/USD
 *   node scripts/forex-test.mjs random  --out DIR --pair EUR/USD
 *   node scripts/forex-test.mjs shuffle --out DIR --pair EUR/USD --seed 1
 *   node scripts/forex-test.mjs report  --out DIR
 *
 * DIR must be outside the repository: the prices are licensed to the owner
 * alone and the repository is public. Stages are resumable: a finished file is
 * kept, so pairs and seeds can run side by side. `replay` runs before `random`.
 *
 * Behind a credential proxy, run with NODE_USE_ENV_PROXY=1 and any OANDA_API_KEY.
 */
import { createServer } from "vite";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

/** The approved plan. A change to any of these needs the owner's new answer. */
const PLAN = { from: "2010-01-01T00:00:00Z", to: "2026-12-01T00:00:00Z", daysFrom: "2005-01-01T00:00:00Z", half: "2018-07-01", draws: 1000, passT: 2 };
/** Shuffled orders run and pooled. More only steadies the control. */
const SEEDS = [1, 2, 3, 4, 5];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [stage, ...rest] = process.argv.slice(2);
const arg = (name) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : undefined);
const out = arg("out") && path.resolve(arg("out"));
if (!out || out === root || out.startsWith(root + path.sep)) throw new Error("--out must name a folder outside the repository");
await mkdir(out, { recursive: true });

const file = (...parts) => path.join(out, `${parts.join("-").replace("/", "")}.json.gz`);
const load = async (f) => JSON.parse(gunzipSync(await readFile(f)).toString());
async function save(f, value) {
  await writeFile(`${f}.part`, gzipSync(JSON.stringify(value)));
  await rename(`${f}.part`, f);
}

const server = await createServer({ configFile: false, root, resolve: { alias: { "@": root } }, server: { middlewareMode: true, ws: false, watch: null }, appType: "custom", logLevel: "warn" });
try {
  const { FOREX_MAJORS, fetchForexBars } = await server.ssrLoadModule("/lib/data/oandaCandles.ts");
  const { forexInputs, replayForexInputs } = await server.ssrLoadModule("/lib/backtest/forexReplay.ts");
  const T = await server.ssrLoadModule("/lib/backtest/forexTest.ts");
  const pair = arg("pair");
  if (["replay", "random", "shuffle"].includes(stage) && !FOREX_MAJORS.includes(pair)) throw new Error("--pair must name one of the seven pairs");

  if (stage === "fetch") {
    for (const p of FOREX_MAJORS) {
      if (existsSync(file("prices", p))) continue;
      const [bars, days] = await Promise.all([
        fetchForexBars(p, "15Min", new Date(PLAN.from), new Date(PLAN.to)),
        fetchForexBars(p, "1Day", new Date(PLAN.daysFrom), new Date(PLAN.to)),
      ]);
      await save(file("prices", p), { bars, days });
      console.log(p, "15-minute bars", bars.length, bars[0]?.t, "to", bars.at(-1)?.t, "| days", days.length, "from", days[0]?.t);
    }
  } else if (stage === "replay") {
    const f = file("trades", pair);
    if (!existsSync(f)) await save(f, replayForexInputs(pair, forexInputs(pair, await load(file("prices", pair)))).trades);
    console.log(pair, "done");
  } else if (stage === "random") {
    const f = file("random", pair);
    const done = existsSync(f) ? await load(f) : [];
    const trades = await load(file("trades", pair));
    const inputs = forexInputs(pair, await load(file("prices", pair)));
    for (let i = done.length; i < trades.length; i++) {
      done.push(T.randomEntries(inputs, trades[i], PLAN.draws, T.seededRandom(`${pair}-${i}`)));
      if (i % 5 === 4 || i === trades.length - 1) await save(f, done);
    }
    console.log(pair, done.length, "trades matched");
  } else if (stage === "shuffle") {
    const seed = Number(arg("seed"));
    if (!SEEDS.includes(seed)) throw new Error(`--seed must be one of ${SEEDS}`);
    const f = file("shuffled", seed, pair);
    if (!existsSync(f)) {
      // The days every pair holds, worked out once.
      const daysFile = file("common-days");
      if (!existsSync(daysFile)) {
        const all = [];
        for (const p of FOREX_MAJORS) all.push(await load(file("prices", p)));
        await save(daysFile, T.commonDays(all));
      }
      const series = T.shuffleDays(await load(file("prices", pair)), await load(daysFile), seed);
      await save(f, replayForexInputs(pair, forexInputs(pair, series)).trades);
    }
    console.log(pair, "seed", seed, "done");
  } else if (stage === "report") {
    const real = [];
    const shuffled = [];
    for (const p of FOREX_MAJORS) {
      const trades = await load(file("trades", p));
      const random = await load(file("random", p));
      if (random.length !== trades.length) throw new Error(`${p}: random entries are not finished`);
      trades.forEach((t, i) => real.push({ ...T.testTrade(p, t), random: random[i] }));
      for (const s of SEEDS) for (const t of await load(file("shuffled", s, p))) shuffled.push({ ...T.testTrade(p, t), seed: s });
    }
    const of = (rows, pick, cluster = (r) => r.week) => T.clustered(rows.map((r) => ({ cluster: cluster(r), x: pick(r) })));
    const setups = of(real, (r) => r.r);
    const setupsInterest = of(real, (r) => r.rInterest);
    const vsRandom = of(real, (r) => r.r - r.random.r);
    const control = of(shuffled, (r) => r.r, (r) => `${r.seed}|${r.week}`);
    const vsShuffled = T.difference(setups, control);
    const halves = [real.filter((r) => r.week < PLAN.half), real.filter((r) => r.week >= PLAN.half)].map((rows) => of(rows, (r) => r.r));
    const wins = real.filter((r) => r.r > 0).map((r) => r.r);
    const losses = real.filter((r) => r.r <= 0).map((r) => r.r);
    const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
    const weeks = new Map();
    for (const r of real) weeks.set(r.week, (weeks.get(r.week) ?? 0) + r.r);
    const weekly = [...weeks.values()];
    const pass = {
      "1. makes money after costs, interest case included": setups.mean > 0 && setupsInterest.mean > 0,
      "2. beats random entries, t at least 2": vsRandom.t >= PLAN.passT,
      "3. beats shuffled prices, t at least 2": vsShuffled.t >= PLAN.passT,
      "4. makes money in both halves": halves.every((h) => h.mean > 0),
    };
    const split = (name, rows) => ({ name, ...(rows.length ? of(rows, (r) => r.r) : { n: 0 }) });
    const report = {
      ranAt: new Date().toLocaleString("en-US", { timeZone: "America/New_York" }) + " ET",
      plan: PLAN,
      passed: Object.values(pass).every(Boolean),
      pass,
      setups, setupsInterest,
      random: { mean: mean(real.map((r) => r.random.r)), meanInterest: mean(real.map((r) => r.random.rInterest)) }, vsRandom,
      shuffled: control, vsShuffled, halves,
      winRate: wins.length / real.length, averageWin: mean(wins), averageLoss: mean(losses),
      weekly: { traded: weekly.length, up: weekly.filter((x) => x > 0).length, meanR: mean(weekly), worstR: Math.min(...weekly), bestR: Math.max(...weekly) },
      splits: [
        split("Buys", real.filter((r) => r.side === "buy")),
        split("Sells", real.filter((r) => r.side === "sell")),
        ...FOREX_MAJORS.map((p) => split(p, real.filter((r) => r.pair === p))),
        split("Execute only", real.filter((r) => r.execute)),
      ],
    };
    await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } else throw new Error("stage must be fetch, replay, random, shuffle or report");
} finally {
  await server.close();
}
