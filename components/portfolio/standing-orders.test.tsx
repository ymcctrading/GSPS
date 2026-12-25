import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { StandingOrders } from "./standing-orders";

const ROW = {
  id: "s1",
  symbol: "TEM",
  side: "buy",
  qty: 6,
  entry_price: 70.5,
  stop_loss: 66,
  take_profit: 78,
  status: "waiting",
  note: null,
  expires_at: "2026-12-23T21:00:00.000Z",
  created_at: "2026-12-23T14:01:00.000Z",
};

function mockFetch(onDelete: () => Promise<Response>) {
  const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
    init?.method === "DELETE"
      ? onDelete()
      : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ standing: [ROW] }) } as Response),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("StandingOrders cancel", () => {
  it("says so when the cancel can't reach the server, and lets the member try again", async () => {
    mockFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    render(<StandingOrders />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("may still be waiting");
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("keeps a refused cancel's reason on screen after the list reloads", async () => {
    const fetchMock = mockFetch(() =>
      Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: "That order is no longer waiting." }) } as Response),
    );
    render(<StandingOrders />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    expect(await screen.findByRole("alert")).toHaveTextContent("no longer waiting");
  });
});
