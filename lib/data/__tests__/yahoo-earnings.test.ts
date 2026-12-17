import { afterEach, describe, expect, it, vi } from "vitest";
import { earningsInside, fetchEarningsDates, resetYahooSession } from "@/lib/data/yahoo-earnings";

const res = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers });

describe("Yahoo earnings dates", () => {
  afterEach(() => { vi.unstubAllGlobals(); resetYahooSession(); });

  it("reads the cookie, then the crumb, then the calendar; New York dates, oldest first", async () => {
    const calls: { url: string; cookie: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, cookie: new Headers(init?.headers).get("cookie") });
      if (url.startsWith("https://fc.yahoo.com")) return res(404, "", { "set-cookie": "A3=abc; Domain=.yahoo.com; Path=/" });
      if (url.includes("getcrumb")) return res(200, "CRUMB1");
      // 2027-01-28 21:00 UTC is 4 PM New York; 2027-01-29 03:00 UTC is still the 28th in New York.
      return res(200, JSON.stringify({ quoteSummary: { result: [{ calendarEvents: { earnings: { earningsDate: [{ raw: 1801170000 }, { raw: 1801191600 }] } } }] } }));
    }));
    expect(await fetchEarningsDates("KO", "2026-12-16")).toEqual(["2027-01-28"]);
    expect(calls[1].cookie).toBe("A3=abc");
    expect(calls[2].url).toContain("crumb=CRUMB1");
    expect(calls[2].cookie).toBe("A3=abc");
  });

  it("refreshes the session once on a 401; unreadable, stale or failing answers are null", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("https://fc.yahoo.com")) return res(404, "", { "set-cookie": "A3=x" });
      if (url.includes("getcrumb")) return res(200, `C${++n}`);
      return url.includes("crumb=C1") ? res(401, "{}") : res(200, JSON.stringify({ quoteSummary: { result: [{ calendarEvents: { earnings: { earningsDate: [{ raw: 1801170000 }] } } }] } }));
    }));
    expect(await fetchEarningsDates("KO", "2026-12-16")).toEqual(["2027-01-28"]);
    // A calendar with only past dates is not "no earnings".
    expect(await fetchEarningsDates("KO", "2027-02-01")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network"); }));
    resetYahooSession();
    expect(await fetchEarningsDates("KO", "2026-12-16")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.startsWith("https://fc.yahoo.com") ? res(404, "", { "set-cookie": "A3=x" }) : res(401, '{"finance":{"error":{"code":"Unauthorized"}}}'))));
    resetYahooSession();
    expect(await fetchEarningsDates("KO", "2026-12-16")).toBeNull();
  });

  it("a failed session read is not retried for 10 minutes, so one pass waits on Yahoo at most once", async () => {
    const f = vi.fn(async () => { throw new Error("timeout"); });
    vi.stubGlobal("fetch", f);
    expect(await fetchEarningsDates("KO", "2026-12-16")).toBeNull();
    expect(await fetchEarningsDates("PEP", "2026-12-16")).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a confirmed date or an estimated window inside the hold", () => {
    expect(earningsInside(["2027-01-05"], "2026-12-16", "2027-01-08")).toBe(true);
    expect(earningsInside(["2027-01-09"], "2026-12-16", "2027-01-08")).toBe(false);
    expect(earningsInside(["2027-01-07", "2027-01-12"], "2026-12-16", "2027-01-08")).toBe(true);
    expect(earningsInside(["2027-01-09", "2027-01-12"], "2026-12-16", "2027-01-08")).toBe(false);
  });
});
