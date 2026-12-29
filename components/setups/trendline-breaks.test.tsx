import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TickerTrendlineBreaks, TrendlineBreaks } from "./trendline-breaks";
import { trendlineBreakView } from "@/lib/setups/trendline/card";
import { openSetup, type SearchContext } from "@/lib/setups/trendline/engine";
import { NO_TRENDLINE_BREAKS } from "@/lib/setups/trendline/read";

const ctx: SearchContext = {
  line: 99, lineAtBreak: 100, breakDay: false, highSinceBreak: 104, avgRange: 2, avgVolume: 1, halfway: 98, highSinceLow: 104,
  tops: [118, 130], priorDate: "2026-03-02", priorClose: 101,
};
const waiting = trendlineBreakView({
  id: 1, symbol: "ABC", version: "early", confirmedAt: "2026-03-03T15:35:00Z",
  setup: { state: openSetup(ctx, { bar: 0, high: 104 }), confirmDate: "2026-03-03", lastBar: "2026-03-03T15:30:00Z", closedThrough: "2026-03-02", closedThroughPrice: 101, lastPrice: 103, endedOn: null },
}, new Date("2026-03-04T16:00:00Z"));

describe("trendline breaks", () => {
  it("shows the levels closed, and what cancels the setup on its card", async () => {
    render(<TrendlineBreaks data={{ ...NO_TRENDLINE_BREAKS, waiting: [waiting], moreWaiting: 2 }} />);
    expect(screen.getByText(/^Entry \$/)).toBeInTheDocument();
    expect(screen.getByText(/\$118\.00/)).toBeInTheDocument();
    expect(screen.getByText(/2 more are waiting/)).toBeInTheDocument();
    expect(screen.getByText(/not been shown to do better than chance/)).toBeInTheDocument();
    expect(screen.getByText("Checked through Mar 3, 10:35 AM ET")).toBeInTheDocument();
    expect(screen.getByText(/The market has traded since then/)).toBeInTheDocument();
    expect(screen.queryByText("What cancels it")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /ABC/ }));
    await userEvent.click(screen.getByRole("button", { name: "Show the full card" }));
    expect(screen.getByText("What cancels it")).toBeInTheDocument();
  });
  it("says so when nothing is waiting, and stays off a stock's page", () => {
    const { unmount } = render(<TrendlineBreaks data={NO_TRENDLINE_BREAKS} />);
    expect(screen.getByText(/No trendline break is waiting/)).toBeInTheDocument();
    unmount();
    const { container } = render(<TickerTrendlineBreaks views={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
