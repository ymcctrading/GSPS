/**
 * GSPS — /api/automation/small-account-paper
 *
 * The scheduled pass of the owner's small-account SPY option tests
 * (`lib/brokers/small-account-paper.ts`): EXP-OPT SA1, which since SA2's first
 * session only manages the positions it holds, then EXP-OPT SA2, which takes
 * the new entries (SA2 pre-registration section 11). Called by pg_cron each minute on
 * weekdays (migration 0171), with the same `Authorization: Bearer CRON_SECRET`
 * convention as the other scheduled routes. Paper keys only: the runner
 * refuses any other account, does nothing until its pre-registration hash is
 * in code, and honours the kill switch.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { envCreds } from "@/lib/brokers/alpaca";
import { readClock } from "@/lib/brokers/paper-mirror";
import { runSmallAccountPaper, saCreds, VARIANT_SA1, VARIANT_SA2, type SAResult } from "@/lib/brokers/small-account-paper";

export const maxDuration = 60;
/** Engineering choice: the runner stops starting new work after this, leaving room to finish a step and answer. */
const RUN_BUDGET_MS = 40_000;

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const { creds, own } = saCreds(envCreds("paper"));
  if (!creds || creds.mode !== "paper") return NextResponse.json({ ok: false, notes: ["no paper keys"] });
  const clock = await readClock(creds);
  if (!clock.isOpen) return NextResponse.json({ ok: true, notes: ["market closed (broker clock)"] });
  const supabase = createServiceClient() as unknown as Parameters<typeof runSmallAccountPaper>[0];
  const failed = (err: unknown): SAResult => ({ placed: 0, notes: [], errors: [err instanceof Error ? err.message : String(err)] });
  // SA1 first (manage-only: it returns at once when it holds nothing), then SA2; one shared budget.
  const sa1 = await runSmallAccountPaper(supabase, creds, own, Date.now(), started + RUN_BUDGET_MS, VARIANT_SA1).catch(failed);
  const sa2 = await runSmallAccountPaper(supabase, creds, own, Date.now(), started + RUN_BUDGET_MS, VARIANT_SA2).catch(failed);
  const errors = [...sa1.errors.map((e) => `SA1 ${e}`), ...sa2.errors.map((e) => `SA2 ${e}`)];
  if (errors.length) console.error(`automation/small-account-paper: ${errors.join("; ")}`);
  return NextResponse.json({ ok: errors.length === 0, ownAccount: own, sa1, sa2, elapsedMs: Date.now() - started });
}
