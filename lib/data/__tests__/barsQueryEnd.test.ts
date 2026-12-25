/**
 * One bars window for every surface (owner, 2026-12-23, "Yes, everywhere":
 * lift the 16-minute hold). Every request's `end` comes from the feed policy,
 * and a decision never reads a still-forming short bar the open window now
 * returns.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { barsQueryEnd, closedShortBars } from "../timeliness";
import type { Bar } from "@/lib/types";

const VERIFIED = { MARKET_DATA_REALTIME: "true", MARKET_DATA_REALTIME_VERIFIED_AT: "2026-12-08T15:15:03Z" };
const NOW = Date.parse("2026-12-23T17:24:58Z"); // 12:24:58 PM ET
const bar = (t: string, c = 1): Bar => ({ t, o: c, h: c, l: c, c, v: 1 });

describe("barsQueryEnd", () => {
  it("reaches up to now on a verified real-time equity feed", () => {
    expect(barsQueryEnd({ assetClass: "us_equity", isLive: true, source: "alpaca", now: NOW, env: VERIFIED })).toBeNull();
  });

  it("keeps the delay plus a minute when the feed is delayed (flag removed, or declared but unverified)", () => {
    const end = barsQueryEnd({ assetClass: "us_equity", isLive: true, source: "alpaca", now: NOW, env: {} });
    expect(end?.getTime()).toBe(NOW - 16 * 60_000);
    const unverified = barsQueryEnd({ assetClass: "us_equity", isLive: true, source: "alpaca", now: NOW, env: { MARKET_DATA_REALTIME: "true" } });
    expect(unverified?.getTime()).toBe(NOW - 16 * 60_000);
  });

  it("reads an unknown source as delayed even with the real-time flags", () => {
    expect(barsQueryEnd({ assetClass: "us_equity", isLive: true, source: "other", now: NOW, env: VERIFIED })?.getTime()).toBe(NOW - 16 * 60_000);
  });

  it("never holds crypto or synthetic data", () => {
    expect(barsQueryEnd({ assetClass: "crypto", isLive: true, source: "alpaca", now: NOW, env: {} })).toBeNull();
    expect(barsQueryEnd({ assetClass: "us_equity", isLive: false, source: "synthetic", now: NOW, env: {} })).toBeNull();
  });
});

describe("closedShortBars", () => {
  const minute = [bar("2026-12-23T17:22:00Z"), bar("2026-12-23T17:23:00Z"), bar("2026-12-23T17:24:00Z")];

  it("drops the still-forming 1-minute bar and keeps the closed ones", () => {
    expect(closedShortBars(minute, "1Min", "us_equity", NOW).map((b) => b.t)).toEqual([
      "2026-12-23T17:22:00Z",
      "2026-12-23T17:23:00Z",
    ]);
  });

  it("drops a 15-minute bar until it has closed and settled, then keeps it", () => {
    const q = [bar("2026-12-23T17:00:00Z"), bar("2026-12-23T17:15:00Z")];
    expect(closedShortBars(q, "15Min", "us_equity", NOW).map((b) => b.t)).toEqual(["2026-12-23T17:00:00Z"]);
    expect(closedShortBars(q, "15Min", "us_equity", Date.parse("2026-12-23T17:30:01Z"))).toHaveLength(1);
    expect(closedShortBars(q, "15Min", "us_equity", Date.parse("2026-12-23T17:30:20Z"))).toHaveLength(2);
  });

  it("leaves longer bars and crypto as every surface read them before", () => {
    const hour = [bar("2026-12-23T17:00:00Z")];
    expect(closedShortBars(hour, "1Hour", "us_equity", NOW)).toHaveLength(1);
    expect(closedShortBars(minute, "1Min", "crypto", NOW)).toHaveLength(3);
  });

  it("judges a bar by the clock before the request, not when the response is handled", () => {
    // Asked at 12:24:58 PM ET, handled after the 12:24 bar closed at 12:25: still partial.
    expect(closedShortBars(minute, "1Min", "us_equity", NOW).at(-1)?.t).toBe("2026-12-23T17:23:00Z");
    const five = [bar("2026-12-23T17:15:00Z"), bar("2026-12-23T17:20:00Z")];
    expect(closedShortBars(five, "5Min", "us_equity", NOW).map((b) => b.t)).toEqual(["2026-12-23T17:15:00Z"]);
  });

  it("drops a bar with an unreadable time", () => {
    expect(closedShortBars([bar("not a time")], "1Min", "us_equity", NOW)).toHaveLength(0);
  });

  it("is a no-op on bars a delayed window returns (all closed)", () => {
    const delayedEnd = NOW - 16 * 60_000;
    const served = [bar(new Date(delayedEnd - 15 * 60_000).toISOString()), bar(new Date(delayedEnd).toISOString())];
    expect(closedShortBars(served, "15Min", "us_equity", NOW)).toHaveLength(2);
  });
});

describe("no surface keeps its own 16-minute hold", () => {
  it("finds no hard-coded `now - 16 minutes` window in lib/ or app/", () => {
    const root = path.resolve(__dirname, "../../..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (name === "__tests__" || name === "node_modules") continue;
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name) && /16\s*\*\s*60\s*\*\s*1000|16\s*\*\s*60_000|\b960_?000\b/.test(readFileSync(full, "utf8"))) hits.push(path.relative(root, full));
      }
    };
    walk(path.join(root, "lib"));
    walk(path.join(root, "app"));
    expect(hits).toEqual([]);
  });
});
