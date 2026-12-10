import { afterEach, beforeEach, vi } from "vitest";

/**
 * Paper keeps live's hours (lib/trade/extended-hours.ts): an order fills,
 * rests or exits by the session at the clock. A test that isn't about the
 * hours pins the clock inside the regular session, so it passes whenever the
 * suite runs. A test that sets its own time still can.
 */
export const REGULAR_SESSION_NOW = new Date("2026-12-08T16:00:00Z"); // 11:00 AM ET, Tuesday

export function pinRegularSession(at: Date = REGULAR_SESSION_NOW): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}
