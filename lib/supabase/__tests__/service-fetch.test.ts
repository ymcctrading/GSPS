import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serviceFetch } from "@/lib/supabase/service-fetch";

const refusal = (message: string, status = 401) =>
  new Response(JSON.stringify({ code: "PGRST303", message }), { status, headers: { "content-type": "application/json" } });
const rows = () => new Response(JSON.stringify([{ id: 1 }]), { status: 200, headers: { "content-type": "application/json" } });
const URL_ = "https://db.example/rest/v1/trade_plans";

const upstream = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", upstream);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  upstream.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("serviceFetch", () => {
  it("asks once more, a second later, when the token reads as issued in the future", async () => {
    upstream.mockResolvedValueOnce(refusal("JWT issued at future")).mockResolvedValueOnce(rows());
    const init = { method: "POST", body: '{"a":1}' };
    const pending = serviceFetch(URL_, init);
    await vi.advanceTimersByTimeAsync(999);
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(200);
    expect(upstream.mock.calls).toEqual([[URL_, init], [URL_, init]]);
  });

  it("gives up after one retry and returns the refusal, still readable", async () => {
    upstream.mockImplementation(async () => refusal("JWT issued at future"));
    const pending = serviceFetch(URL_);
    await vi.runAllTimersAsync();
    expect((await (await pending).json()).message).toBe("JWT issued at future");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["another 401", () => refusal("JWT expired")],
    ["the same words on another status", () => refusal("JWT issued at future", 500)],
    ["a good answer", rows],
  ])("does not retry %s, and leaves its body unread", async (_name, answer) => {
    upstream.mockImplementation(async () => answer());
    const response = await serviceFetch(URL_);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await response.text()).toBe(await answer().text());
  });

  it("does not retry a network failure", async () => {
    upstream.mockRejectedValue(new TypeError("fetch failed"));
    await expect(serviceFetch(URL_)).rejects.toThrow("fetch failed");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("stops waiting and does not ask again once the caller's time limit ends", async () => {
    upstream.mockResolvedValue(refusal("JWT issued at future"));
    const controller = new AbortController();
    const pending = serviceFetch(URL_, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    // No timer is run here: the wait ends with the caller's limit, not after it.
    expect((await pending).status).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("lets a Supabase query recover without the caller seeing an error", async () => {
    upstream.mockResolvedValueOnce(refusal("JWT issued at future")).mockResolvedValueOnce(rows());
    const client = createClient("https://db.example", "sb_secret_test", {
      auth: { persistSession: false },
      global: { fetch: serviceFetch },
      // CI's Node 20 has no WebSocket, and this query never opens one.
      realtime: { transport: class {} as unknown as typeof WebSocket },
    });
    const pending = Promise.resolve(client.from("trade_plans").select("id"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ data: [{ id: 1 }], error: null });
  });
});

describe("every service-key client", () => {
  const root = join(__dirname, "../../..");
  const files = ["lib", "app"].flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f))
      .map((f) => join(dir, f)),
  );

  it("is opened with serviceFetch", () => {
    const openers = files.filter((f) => {
      const text = readFileSync(join(root, f), "utf8");
      return /from ["']@supabase\/supabase-js["']/.test(text) && /serviceRoleKey\(\)/.test(text);
    });
    expect(openers.length).toBeGreaterThanOrEqual(9);
    expect(openers.filter((f) => !readFileSync(join(root, f), "utf8").includes("fetch: serviceFetch"))).toEqual([]);
  });
});
