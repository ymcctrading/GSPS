import { afterEach, expect, it, vi } from "vitest";
import { listedMonth } from "@/lib/futures/contractMonths";
import { FUTURES_MARKETS } from "@/lib/futures/markets";
import { feedSymbol, fetchMonth, parseChart, toDays } from "../yahoo-futures";

const answer = (timestamp: number[], price: (number | null)[]) => ({
  chart: { result: [{ timestamp, indicators: { quote: [{ open: price, high: price, low: price, close: price, volume: price.map(() => 5) }] } }] },
});
afterEach(() => vi.unstubAllGlobals());

it("names a month for every market", () => {
  expect(feedSymbol(listedMonth("CL", 2027, "G"))).toBe("CLG27.NYM");
  for (const { symbol } of FUTURES_MARKETS) expect(feedSymbol(listedMonth(symbol, 2027, symbol === "GC" ? "M" : "H"))).not.toContain("undefined");
});

it("skips rows with no price and survives an empty answer", () => {
  expect(parseChart(answer([3600, 7200], [70, null]))).toEqual([{ time: 3600, open: 70, high: 70, low: 70, close: 70, volume: 5 }]);
  expect(parseChart({ chart: { result: null } })).toEqual([]);
  expect(parseChart({ chart: { result: [{ indicators: { quote: [{}] } }] } })).toEqual([]);
});

it("dates a daily row by its New York day", () => {
  const rows = parseChart(answer([Date.parse("2026-12-28T05:00:00Z") / 1000, Date.parse("2026-12-24T14:30:00Z") / 1000], [70, 71]));
  expect(toDays(rows).map((d) => d.date)).toEqual(["2026-12-28", "2026-12-24"]);
});

it("reads a month that isn't listed as empty, and reports any other failure", async () => {
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  expect(await fetchMonth(listedMonth("ES", 2028, "H"), "update")).toEqual({ days: [], hours: [] });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 429 }));
  await expect(fetchMonth(listedMonth("ES", 2028, "H"), "update")).rejects.toThrow("429");
});
