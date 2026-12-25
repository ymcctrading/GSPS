/**
 * GSPS — /api/automation/portfolio-manager/run
 *
 * The scheduled entry point for the Automated Portfolio Manager
 * (`lib/automation/portfolio-manager.ts`) — the fully-autonomous,
 * non-plan-scoped engine behind `/automation`'s "Automated Portfolio
 * Manager" toggle. Invoked on a schedule by GitHub Actions
 * (`.github/workflows/autonomous-portfolio-manager.yml`), the same
 * `Authorization: Bearer CRON_SECRET` pattern `/api/market-scan` and
 * `/api/demo/auto-trade` already use — there is no free Vercel cron slot
 * (both of the Hobby plan's two are already spent; see
 * docs/THIRD_PARTY_LIMITS.md).
 *
 * Uses the service-role client deliberately: this writes automation
 * profiles and orders for accounts that are never the caller, which is
 * exactly what RLS exists to block for every other route in this app.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { findPracticeUserId } from "@/lib/demo/practice";
import { finishTierRun, recordAllTierTrades, startTierRun, type TierRun } from "@/lib/demo/tierRecords";
import { dailyLossHold } from "@/lib/risk/dailyLossLimit";
import { runAutonomousPortfolioManager, type PortfolioManagerRunResult } from "@/lib/automation/portfolio-manager";
import { manageAllSimulatedExits } from "@/lib/trade/exit-manager-sim";
import { evaluateAllRestingOrders } from "@/lib/brokers/simulator";
import { isCronAuthorized } from "@/lib/cron-auth";
import { markAllPaperEquity } from "@/lib/portfolio/paper-equity";
import { placeAutomatedPyramidAdds } from "@/lib/automation/pyramid-adds";
import { runLiveMirror, runPaperMirror } from "@/lib/brokers/paper-mirror";

// Vercel Hobby hard-caps function execution at 60s regardless of what this
// says. This loop is per-user/per-plan database work with no external data
// fetch per candidate, so it should stay well inside that ceiling; revisit
// the loop's fan-out if the member base grows enough to change that.
export const maxDuration = 60;

/** Closes the practice account's run with what this pass did on that account. */
async function finishManagerRun(
  supabase: ReturnType<typeof createServiceClient>,
  run: TierRun,
  userId: string | null,
  startedAt: Date,
  result: PortfolioManagerRunResult,
): Promise<void> {
  const failed = result.errors.find((e) => e.userId === "*");
  if (failed || !userId) {
    await finishTierRun(supabase, run, failed ? { outcome: "error", reason: failed.reason } : { outcome: "not_run", reason: "No practice account found." });
    return;
  }
  const notes = result.errors.filter((e) => e.userId === userId).map(({ planId, reason }) => ({ planId, reason }));
  const { data, error } = await supabase
    .from("orders")
    .select("id, symbol, side, qty, status")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .gte("created_at", startedAt.toISOString());
  const orders = (data ?? []) as { status: string }[];
  // Filled, or still working; a rejected or canceled order is not a trade.
  const placed = orders.filter((o) => o.status === "filled" || o.status === "new");
  const hold = await dailyLossHold(supabase, userId).catch(() => null);
  await finishTierRun(supabase, run, {
    outcome: error ? "error" : placed.length > 0 ? "traded" : hold ? "blocked" : "no_trade",
    reason: error?.message ?? hold?.reason ?? null,
    result: { orders, notes },
  });
}

/** Cron entry point — same bearer-secret convention as /api/market-scan. */
export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    console.error("automation/portfolio-manager/run: CRON_SECRET is not set — the scheduled run cannot execute");
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createServiceClient();
  // The Wall Street practice account's run is kept (lib/demo/tierRecords.ts);
  // one that dies on the way is left unfinished, and the run check reports it.
  const practiceId = await findPracticeUserId(supabase, "SYSTEM_MASTERY").catch(() => null);
  const startedAt = new Date();
  const tierRun = await startTierRun(supabase, { tier: "SYSTEM_MASTERY", userId: practiceId, engine: "portfolio_manager", now: startedAt });
  // Exits first: a stop read this pass frees its capital and its market
  // before the manager looks for anything new to open.
  const exits = await manageAllSimulatedExits(supabase as unknown as Parameters<typeof manageAllSimulatedExits>[0]);
  // Then the resting entries whose price has come, so a fill this pass is in
  // the book the manager reads before it opens anything new.
  const resting = await evaluateAllRestingOrders(supabase as unknown as Parameters<typeof evaluateAllRestingOrders>[0]);
  // Then Gann's pyramid adds on the lines automation opened
  // (lib/automation/pyramid-adds.ts), after the exits so a stopped line takes
  // no add, and before the manager so an add counts in the book it reads.
  const pyramid = await placeAutomatedPyramidAdds(supabase as unknown as Parameters<typeof placeAutomatedPyramidAdds>[0]).catch(
    (err: unknown) => ({ lines: 0, placed: 0, notes: [] as string[], errors: [String(err)] }),
  );
  const result = await runAutonomousPortfolioManager(supabase);
  await finishManagerRun(supabase, tierRun, practiceId, startedAt, result);
  // Last, every paper account's equity is marked on the book as it now stands
  // (lib/portfolio/paper-equity.ts).
  const equityMarks = await markAllPaperEquity(supabase).catch((err: unknown) => ({
    accounts: 0,
    recorded: 0,
    error: String(err),
  }));
  if (equityMarks.error) console.error(`automation/portfolio-manager/run: equity marks — ${equityMarks.error}`);
  // Then the owner's book is copied to the Alpaca paper account
  // (lib/brokers/paper-mirror.ts), after every step above has moved it. Paper
  // only; a failure here never fails the run.
  const paperMirror = await runPaperMirror(supabase as unknown as Parameters<typeof runPaperMirror>[0]).catch(
    (err: unknown) => ({ ran: false, placed: 0, held: [] as string[], errors: [String(err)] }),
  );
  if (paperMirror.errors.length > 0) console.error(`automation/portfolio-manager/run: paper mirror — ${paperMirror.errors.join("; ")}`);
  // And the owner's live account, only once he has connected it in Settings
  // (lib/brokers/paper-mirror.ts, runLiveMirror). Never fails the run.
  const liveMirror = await runLiveMirror(supabase as unknown as Parameters<typeof runLiveMirror>[0]).catch(
    (err: unknown) => ({ ran: false, placed: 0, held: [] as string[], errors: [String(err)] }),
  );
  if (liveMirror.errors.length > 0) console.error(`automation/portfolio-manager/run: live mirror — ${liveMirror.errors.join("; ")}`);
  // Last, after both mirrors: the trades filled or closed this pass on all four
  // tier accounts. It reads bars, and a slow feed must not hold a mirror back.
  const tierRecords = await recordAllTierTrades(supabase);
  return NextResponse.json({ ...result, exits, resting, pyramid, equityMarks, tierRecords, paperMirror, liveMirror });
}
