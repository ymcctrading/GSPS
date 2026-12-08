import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { SymbolSearch } from "./symbol-search";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  push.mockReset();
});

function stubFetch(symbolsOk = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/symbols/search")) {
        if (!symbolsOk) return Promise.reject(new Error("down"));
        return Promise.resolve({ json: () => Promise.resolve({ results: [{ symbol: "STZ", name: "Constellation Brands" }] }) } as Response);
      }
      return Promise.resolve({
        json: () =>
          Promise.resolve({
            results: [
              { kind: "term", title: "Trailing stop", detail: "A stop that moves only in the trade's favour.", href: "/glossary#trailing-stop" },
              { kind: "lesson", title: "Trailing Stops and Letting Winners Run", detail: "Trail a stop.", href: "/school/lesson/a/b" },
            ],
          }),
      } as Response);
    }),
  );
}

async function type(value: string) {
  vi.useFakeTimers();
  fireEvent.change(screen.getByRole("combobox"), { target: { value } });
  await act(async () => {
    vi.advanceTimersByTime(250);
  });
  vi.useRealTimers();
  await act(async () => {});
}

describe("SymbolSearch", () => {
  it("shows stocks, glossary terms and lessons under their own headings", async () => {
    stubFetch();
    render(<SymbolSearch />);
    await type("stop");
    expect(await screen.findByText("Stocks and funds")).toBeTruthy();
    expect(screen.getByText("Glossary")).toBeTruthy();
    expect(screen.getByText("School")).toBeTruthy();
    fireEvent.click(screen.getByText("Trailing stop"));
    expect(push).toHaveBeenCalledWith("/glossary#trailing-stop");
  });

  it("still shows terms and lessons when the ticker lookup fails", async () => {
    stubFetch(false);
    render(<SymbolSearch />);
    await type("stop");
    expect(await screen.findByText("Trailing Stops and Letting Winners Run")).toBeTruthy();
    expect(screen.queryByText("Stocks and funds")).toBeNull();
  });

  it("Enter with nothing picked still opens the typed ticker", async () => {
    stubFetch();
    render(<SymbolSearch />);
    await type("stz");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(push).toHaveBeenCalledWith(expect.stringContaining("STZ"));
  });
});
