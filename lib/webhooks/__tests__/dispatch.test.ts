import { beforeAll, describe, expect, it, vi } from "vitest";
import { fakeDb } from "./fakeDb";

beforeAll(() => {
  process.env.CREDENTIALS_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString("base64");
});

const T0 = new Date("2026-12-08T15:00:00Z");

async function setup(over: { createdAt?: string; active?: boolean; failures?: number; attempts?: number } = {}) {
  const { encryptJson } = await import("@/lib/crypto");
  return fakeDb({
    webhook_outbox: [
      {
        id: 1,
        endpoint_id: "e1",
        notification_id: "n1",
        attempts: over.attempts ?? 0,
        next_attempt_at: "2026-12-08T14:59:00.000Z",
        claimed_until: null,
        delivered_at: null,
        abandoned_at: null,
      },
    ],
    webhook_endpoints: [
      { id: "e1", url: "https://hooks.example.com/x", secret: encryptJson("s3cret"), active: over.active ?? true, consecutive_failures: over.failures ?? 0 },
    ],
    in_app_notifications: [
      { id: "n1", symbol: "AAPL", verdict: "Execute", title: "AAPL buy", body: "Entry 201.50", created_at: over.createdAt ?? "2026-12-08T14:58:00.000Z" },
    ],
  });
}

describe("runWebhookDispatch", () => {
  it("sends a due alert signed with the endpoint's secret and marks it delivered", async () => {
    const { runWebhookDispatch } = await import("@/lib/webhooks/dispatch");
    const { verifyWebhook } = await import("@/lib/webhooks/sign");
    const db = await setup();
    const post = vi.fn(async () => ({ status: 204, error: null }));
    const s = await runWebhookDispatch(db.client, { now: () => T0, post });
    expect(s).toEqual({ claimed: 1, delivered: 1, failed: 0, abandoned: 0, released: 0 });
    const [url, headers, body] = post.mock.calls[0] as unknown as [string, Record<string, string>, string];
    expect(url).toBe("https://hooks.example.com/x");
    expect(JSON.parse(body)).toMatchObject({ type: "alert", alert: { symbol: "AAPL", kind: "Execute" } });
    expect(verifyWebhook("s3cret", Number(headers["x-gsps-timestamp"]), body, headers["x-gsps-signature"], T0.getTime() / 1000)).toBe(true);
    expect(db.tables.webhook_outbox[0]).toMatchObject({ delivered_at: T0.toISOString(), claimed_until: null, attempts: 1 });
  });

  it("schedules a retry on failure and turns the endpoint off at the failure limit", async () => {
    const { runWebhookDispatch, RETRY_STEPS_MS, DISABLE_AFTER_FAILURES } = await import("@/lib/webhooks/dispatch");
    const db = await setup({ failures: DISABLE_AFTER_FAILURES - 1 });
    const s = await runWebhookDispatch(db.client, { now: () => T0, post: async () => ({ status: 500, error: null }) });
    expect(s.failed).toBe(1);
    expect(db.tables.webhook_outbox[0]).toMatchObject({
      attempts: 1,
      delivered_at: null,
      next_attempt_at: new Date(T0.getTime() + RETRY_STEPS_MS[0]).toISOString(),
    });
    expect(db.tables.webhook_endpoints[0]).toMatchObject({ active: false, consecutive_failures: DISABLE_AFTER_FAILURES });
  });

  it("gives up after the last try", async () => {
    const { runWebhookDispatch, MAX_ATTEMPTS } = await import("@/lib/webhooks/dispatch");
    const db = await setup({ attempts: MAX_ATTEMPTS - 1 });
    await runWebhookDispatch(db.client, { now: () => T0, post: async () => ({ status: null, error: "timed out" }) });
    expect(db.tables.webhook_outbox[0].abandoned_at).toBe(T0.toISOString());
  });

  it("never sends an alert older than the age cap, or to an endpoint that is off", async () => {
    const { runWebhookDispatch } = await import("@/lib/webhooks/dispatch");
    const post = vi.fn();
    const old = await setup({ createdAt: "2026-12-08T14:00:00.000Z" });
    await runWebhookDispatch(old.client, { now: () => T0, post });
    expect(old.tables.webhook_outbox[0]).toMatchObject({ abandoned_at: T0.toISOString(), last_error: "too old to send" });
    const off = await setup({ active: false });
    await runWebhookDispatch(off.client, { now: () => T0, post });
    expect(off.tables.webhook_outbox[0].last_error).toBe("endpoint off");
    expect(post).not.toHaveBeenCalled();
  });

  it("does not claim a row another call holds", async () => {
    const { runWebhookDispatch } = await import("@/lib/webhooks/dispatch");
    const db = await setup();
    db.tables.webhook_outbox[0].claimed_until = "2026-12-08T15:01:00.000Z";
    const post = vi.fn();
    const s = await runWebhookDispatch(db.client, { now: () => T0, post });
    expect(s.claimed).toBe(0);
    expect(post).not.toHaveBeenCalled();
  });

  it("hands unsent rows back when the call runs out of time", async () => {
    const { runWebhookDispatch } = await import("@/lib/webhooks/dispatch");
    const db = await setup();
    const post = vi.fn();
    let t = T0.getTime();
    const s = await runWebhookDispatch(db.client, { now: () => new Date((t += 1000)), post, deadlineMs: 500 });
    expect(s.released).toBe(1);
    expect(post).not.toHaveBeenCalled();
    expect(db.tables.webhook_outbox[0].claimed_until).toBeNull();
  });
});
