import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_EMAILS } from "@/lib/auth/owner";
import { redactCredentials } from "@/lib/data/redact";

type TestUser = { email: string; email_confirmed_at: string | null } | null;
let user: TestUser = null;
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }) }));

import { GET as forex } from "@/app/api/forex/route";
import { GET as futures } from "@/app/api/futures/route";
import { GET as crypto } from "@/app/api/crypto/route";

// Invented: shaped like a provider token, assembled here so no literal looks like one.
const KEY = ["0123456789abcdef".repeat(2), "0123456789abcdef"].join("-");
const owner: TestUser = { email: OWNER_EMAILS[0], email_confirmed_at: "2026-01-01" };
const member: TestUser = { email: "member@example.com", email_confirmed_at: "2026-01-01" };
const ask = (route: string, symbols: string) => new NextRequest(`https://x.test/api/${route}?symbols=${symbols}`);

describe("raw market data routes", () => {
  let fetched: ReturnType<typeof vi.fn>;
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetched = vi.fn(async () => {
      throw new Error(`Headers.append: "Bearer ${KEY}" is an invalid header value; url https://p.test/?apikey=${KEY}`);
    });
    vi.stubGlobal("fetch", fetched);
    for (const k of ["OANDA_API_KEY", "TWELVE_DATA_API_KEY", "POLYGON_API_KEY"]) vi.stubEnv(k, KEY);
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("answers forex and futures to the owner alone, and crypto to signed-in members", async () => {
    for (const who of [null, member, { ...owner!, email_confirmed_at: null }]) {
      user = who;
      expect((await forex(ask("forex", "EUR_USD"))).status).toBe(404);
      expect((await futures(ask("futures", "ES"))).status).toBe(404);
    }
    user = null;
    expect((await crypto(ask("crypto", "BTC"))).status).toBe(401);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("never returns or logs a key when the provider call fails", async () => {
    user = owner;
    for (const [route, call, symbol] of [["forex", forex, "EUR_USD"], ["futures", futures, "ES"], ["crypto", crypto, "BTC"]] as const) {
      const res = await call(ask(route, symbol));
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "Market data is unavailable right now." });
    }
    expect(fetched).toHaveBeenCalled();
    expect(logged).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(KEY);
  });

  it("refuses a key pasted with a line break before any request is made", async () => {
    user = owner;
    vi.stubEnv("OANDA_API_KEY", `${KEY}\n${KEY}`);
    expect((await forex(ask("forex", "GBP_USD"))).status).toBe(502);
    expect(fetched).not.toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).toContain("malformed");
  });

  it("redacts keys and keeps ordinary error text", () => {
    expect(redactCredentials(`Bearer ${KEY}\n${KEY}" bad`)).not.toContain(KEY);
    expect(redactCredentials("Oanda API error (401): Insufficient authorization")).toBe("Oanda API error (401): Insufficient authorization");
  });
});
