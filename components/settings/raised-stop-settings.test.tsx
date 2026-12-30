/** The raised-stop screen: a test is seen before saving; off and the tier's numbers are one tap. */

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { RaisedStopSettings } from "./raised-stop-settings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const arm = { trades: 4, averageNetPct: 1.2, closedInProfit: 3, goodTradesClosedEarly: 1 };
const result = { trades: 4, placedByYou: 1, placedByAutoTrader: 3, stillOpen: 1, leftOut: 0, older: 0, today: { ...arm, averageNetPct: -0.5 }, yours: arm };
function server(numbers: unknown, test: unknown = result) {
  const sent: [string, unknown][] = [];
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (init?.method) sent.push([init.method, body.numbers]);
    const answer = init?.method === "POST" ? { test } : init?.method === "PUT" ? { numbers: body.numbers } : { numbers, tierNumbers: { start: 0.25, keep: 0.5 } };
    return { ok: true, json: async () => answer };
  }));
  return sent;
}

const pick = (group: string, name: string) => fireEvent.click(within(screen.getByRole("group", { name: group })).getByRole("radio", { name }));

describe("RaisedStopSettings", () => {
  it("is off at first, and can only be turned on after the test of the numbers picked", async () => {
    const sent = server(null);
    render(<RaisedStopSettings />);
    expect(await screen.findByText("Off")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /turn on/i })).toBeNull();
    pick("Start", "1/2");
    pick("Share of the best gain kept", "3/4");
    expect(screen.getByText(/first moves when price reaches \$102\.00, up to \$101\.50/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Test on my past trades" }));
    expect(await screen.findByText(/4 past paper stock trades, followed from the same fills: 1 placed by you, 3 by the auto-trader/)).toBeTruthy();
    expect(screen.getByText("-0.50%")).toBeTruthy();
    expect(screen.getByText("+1.20%")).toBeTruthy();
    // Other numbers need their own test.
    pick("Start", "1");
    expect(screen.queryByRole("button", { name: /turn on/i })).toBeNull();
    pick("Start", "1/2");
    fireEvent.click(screen.getByRole("button", { name: "Test on my past trades" }));
    fireEvent.click(await screen.findByRole("button", { name: "Turn on with these numbers" }));
    expect(await screen.findByText("On")).toBeTruthy();
    expect(sent.at(-1)).toEqual(["PUT", { start: 0.5, keep: 0.75 }]);
  });
  it("goes back to the tier's numbers, or to off, in one tap", async () => {
    const sent = server({ start: 1, keep: 0.75 });
    render(<RaisedStopSettings />);
    fireEvent.click(await screen.findByRole("button", { name: /your tier's numbers \(1\/4 and 1\/2\)/ }));
    expect(await screen.findByText("On: starts at 1/4 of the daily range, keeps 1/2 of the best gain.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await screen.findByText("Off")).toBeTruthy();
    expect(sent).toEqual([["PUT", { start: 0.25, keep: 0.5 }], ["PUT", null]]);
  });
  it("says so when there is nothing to test on, and still lets the member turn it on", async () => {
    server(null, { ...result, trades: 0, placedByYou: 0, placedByAutoTrader: 0, stillOpen: 0 });
    render(<RaisedStopSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Test on my past trades" }));
    expect(await screen.findByText(/nothing to compare/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on with these numbers" })).toBeTruthy();
  });
});
