/**
 * Every form that places an order: its button is off while the request is in
 * flight, and a lost reply reads as unconfirmed, never as a browser error.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ChartTradeWidget } from "./chart-trade-widget";
import { StrikeOrderModal, type StrikeSelection } from "./strike-order-modal";
import { OrderTicket } from "./order-ticket";
import { LiveAccountView } from "@/components/portfolio/live-account";
import { GuidedMode } from "@/components/guided/guided-mode";
import { UNCONFIRMED } from "@/lib/trade/order-message";
import type { PublicScanResult } from "@/lib/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const reply = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

/** Order posts hang until `lose()`; every other request gets `other`. */
function stub(other: (url: string) => unknown) {
  let lose = () => {};
  const orders = vi.fn(
    () => new Promise<Response>((_, reject) => { lose = () => reject(new TypeError("Failed to fetch")); }),
  );
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const isOrder = init?.method === "POST" && (url === "/api/orders" || url === "/api/guided/execute");
    return isOrder ? orders() : Promise.resolve(reply(other(url)));
  }));
  return { orders, lose: () => act(async () => lose()) };
}

/** Press twice; one request goes out, the button is off, and the lost reply reads as unconfirmed. */
async function pressAndLose(button: HTMLElement, net: ReturnType<typeof stub>, text: string) {
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(net.orders).toHaveBeenCalledTimes(1);
  await net.lose();
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.queryByText(/Failed to fetch|No order has been sent/)).toBeNull();
  expect(net.orders).toHaveBeenCalledTimes(1);
}

afterEach(() => vi.unstubAllGlobals());

describe("order forms while a request is in flight and when its reply is lost", () => {
  it("chart quick ticket", async () => {
    const net = stub(() => ({}));
    render(<ChartTradeWidget symbol="AAPL" livePrice={100} />);
    fireEvent.click(screen.getByTitle("Buy AAPL"));
    await pressAndLose(await screen.findByRole("button", { name: /Buy 1 AAPL/ }), net, UNCONFIRMED.paper);
  });

  it("option strike ticket", async () => {
    const net = stub(() => ({}));
    const selection = {
      contract: { contractSymbol: "AAPL270115C00100000", type: "call", strike: 100, expiration: "2027-01-15", bid: 3, ask: 3.1, last: 3, iv: 0.3, delta: 0.5, gamma: 0.01, theta: -0.01, vega: 0.1 },
      moneyness: "ATM",
      underlying: "AAPL",
      underlyingPrice: 100,
    } as unknown as StrikeSelection;
    render(<StrikeOrderModal selection={selection} onClose={() => {}} />);
    await pressAndLose(await screen.findByRole("button", { name: /Buy 1 CALL/ }), net, UNCONFIRMED.paper);
  });

  it("order ticket", async () => {
    const net = stub(() => ({ symbol: "DRAM", shortable: true, tradable: true }));
    const result = {
      symbol: "DRAM", assetClass: "us_equity", scannedAt: "2026-08-07T15:33:00.000Z", currentPrice: 49.75, direction: "bullish",
      setupKind: "reversion", momentumElevated: false, trends: [], armedPatterns: [], pattern: null,
      chartLevels: { trendLines: [], keyLevels: [], timingActive: false, longTermTimingCount: 0 },
      levels: { entry: 49.75, stopLoss: 44, takeProfit1: 61, takeProfit2: 67, masterProfit: 67, riskPerShare: 5.75, rewardToRiskTp1: 2, rewardToRiskTp2: 3, rewardToRiskMaster: 3, stopPctOfPrice: 12, stopBandWarning: null },
      decision: { score: 7, outputState: "Execute", breakdown: [] },
    } as unknown as PublicScanResult;
    render(<OrderTicket result={result} />);
    await pressAndLose(await screen.findByRole("button", { name: "Buy DRAM" }), net, UNCONFIRMED.paper);
  });

  it("live buy form", async () => {
    const net = stub(() => ({
      connected: true,
      account: { equity: 100, cash: 100, buyingPower: 100, dayPl: 0, dayPlPct: 0, dayTradeCount: 0 },
      positions: [],
      orders: [],
    }));
    render(<LiveAccountView />);
    fireEvent.change(await screen.findByLabelText("Symbol"), { target: { value: "low" } });
    fireEvent.change(screen.getByLabelText("Shares"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Review order" }));
    await pressAndLose(screen.getByRole("button", { name: "Confirm buy" }), net, UNCONFIRMED.live);
  });

  it("guided confirm", async () => {
    const rec = {
      id: "rec-1", symbol: "META", assetClass: "us_equity", action: "buy", currentPrice: 512, reason: "r", qty: 24,
      notionalUsd: 12297, riskUsd: 12, rewardUsd: 31, boundBy: "risk", riskRewardSentence: "s", exitSentence: "e",
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      why: { score: { score: 8, max: 9, pillars: [], stateNote: null }, verdict: "Execute", entry: 512, stopLoss: 508, takeProfit1: 519, masterProfit: 523, trend: "t", patternName: null, tickerHref: "/ticker/META", signal: null },
    };
    const net = stub((url) =>
      url === "/api/guided" ? { enabled: true, blockedReason: null, disclosure: "d", recommendations: [rec], usage: { openMarkets: [] }, caps: { riskPct: 1 } } : {},
    );
    render(<GuidedMode />);
    fireEvent.click(await screen.findByRole("button", { name: /24 META|Place|Buy/ }));
    await pressAndLose(await screen.findByRole("button", { name: /^Confirm/ }), net, UNCONFIRMED.paper);
    expect(screen.getByText("Order not confirmed")).toBeInTheDocument();
  });
});
