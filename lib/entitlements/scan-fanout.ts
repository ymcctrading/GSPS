/**
 * Phase 5: shared scan -> visible-results -> monitor -> notification
 * fan-out, factored out of app/api/batch-scan/route.ts (the original,
 * Phase 3E, single-profile implementation of this pipeline) so the
 * scheduled 6:00/9:15 ET jobs (lib/entitlements/scheduled-scan.ts) apply
 * the exact same entitlement rules per profile rather than a second,
 * possibly-diverging copy.
 *
 * Nothing here talks to a market-data provider or runs a scan itself --
 * callers pass in the qualifying ranked setups a scan already produced.
 */

import { isStudyOnlyShort } from "@/lib/trade/short-study";
import { isQualifiedSetup } from "@/lib/dashboard/bestPlan";
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectVisibleResults, type RankedSetup } from "@/lib/entitlements/result-selection";
import { evaluateMonitor } from "@/lib/entitlements/monitor-store";
import {
  dispatchNotificationDelivery,
  getEnabledChannels,
  recordInAppNotification,
  recordNotificationDelivery,
  type DeliveryChannel,
  type EntitledAlertPayload,
  type EntitledInvalidationPayload,
} from "@/lib/entitlements/delivery";
import { toPublicSignalSummary } from "@/lib/signals/publicSummary";
import { getUserEntitlementPolicy, type Limit } from "@/lib/entitlements/policy";
import { getUserTier } from "@/lib/tiers";
import type { VocabularyTier } from "@/lib/school/terms";
import { SCORE_MAX } from "@/lib/scoring/display";
import type { ScanResult } from "@/lib/types";
import { STRATEGY_VERSION } from "@/lib/backtest/strategyVersion";
import { buildNewTradePlanFromScanResult } from "@/lib/lifecycle/fromScanResult";
import { applyEventAndPersist, createOrGetIdempotentTradePlan, listTradePlans } from "@/lib/lifecycle/store";
import { advanceEntryConfirmationForSymbol } from "@/lib/lifecycle/advanceConfirmation";
import { retirePlansForBrokenStops, type RetiredPlanSignal } from "@/lib/lifecycle/retire";
import { isRestingScanResult } from "@/lib/setups/resting";
import { heldPositionLevelSource } from "@/lib/trade/level-source";

export type FanOutOutcome = {
  visibleCount: number;
  notifiedCount: number;
};

/**
 * Applies the result-visibility cap for one profile against a shared set of
 * qualifying setups, persists that profile's `visible_scan_results` rows
 * against an existing `scan_executions` row (its own, for a user-initiated
 * scan; a shared system row, for a scheduled job -- see
 * `visible_scan_results.scan_execution_id` in migration 0036), evaluates a
 * monitor transition for every visible setup and every rejected symbol that
 * already has an open monitor, and dispatches a notification for any
 * transition that confirms WATCH -> EXECUTE. Best-effort throughout past
 * the visible-results write: one profile's monitor/notification failure
 * must never abort the fan-out for the rest.
 */
export async function fanOutForProfile(
  service: SupabaseClient,
  args: {
    profileId: string;
    scanExecutionId: string;
    source: string;
    qualifying: RankedSetup<ScanResult>[];
    rejectedSymbols: Set<string>;
    /** Plans the scan retired for a broken stop (`retiredSignalsFrom`). A subset of `rejectedSymbols`' symbols. */
    retired?: readonly RetiredPlanSignal[];
    maxDashboardSetupsPerScan: number;
    maxActiveWatchMonitors: Limit;
    /**
     * Delete this profile's rows for the execution before writing them. The
     * fan-out queue sets it: a profile cut off mid-way by a timed-out call is
     * served again by the next, and must not be listed twice.
     */
    replaceVisible?: boolean;
    /**
     * When the scan read the market. Stamped on every monitor evaluation, so
     * a queued fan-out served after a newer one is refused as stale
     * (`decideTransition`) instead of overwriting it. Omit for now.
     */
    evaluatedAt?: Date;
  },
): Promise<FanOutOutcome> {
  const { visible } = selectVisibleResults(args.qualifying, {
    maxSetupsPerScan: args.maxDashboardSetupsPerScan,
    noviceDirectionalBackfill: args.maxDashboardSetupsPerScan === 6,
    isTopTier: args.maxDashboardSetupsPerScan === 30,
  });

  let visibleCleared = true;
  if (args.replaceVisible) {
    const { error } = await service
      .from("visible_scan_results")
      .delete()
      .eq("scan_execution_id", args.scanExecutionId)
      .eq("profile_id", args.profileId);
    if (error) {
      // Not written again either: a retried profile would be listed twice.
      visibleCleared = false;
      console.error(`fanOutForProfile: earlier visible scan results not cleared for ${args.profileId} — ${error.message}`);
    }
  }

  if (visible.length > 0 && visibleCleared) {
    const rows = visible.map((v, i) => ({
      scan_execution_id: args.scanExecutionId,
      profile_id: args.profileId,
      symbol: v.value.symbol,
      side: v.side,
      rank: i + 1,
    }));
    const { error } = await service.from("visible_scan_results").insert(rows);
    if (error) {
      console.error(`fanOutForProfile: visible scan results not recorded for ${args.profileId} — ${error.message}`);
    }
  }

  const notifiedCount = await evaluateMonitorsAndNotify(service, {
    profileId: args.profileId,
    source: args.source,
    scanExecutionId: args.scanExecutionId,
    visible,
    rejectedSymbols: args.rejectedSymbols,
    retired: args.retired,
    maxActiveWatchMonitors: args.maxActiveWatchMonitors,
    evaluatedAt: args.evaluatedAt,
  });

  return { visibleCount: visible.length, notifiedCount };
}

/**
 * Evaluates a monitor for every visible setup (WATCH/EXECUTE) and for every
 * scanned-but-rejected symbol that already has an open monitor
 * (INVALIDATED when the scan retired its plan for a broken stop, NO_SETUP
 * otherwise). Records and immediately dispatches a notification delivery
 * for each transition that confirms WATCH -> EXECUTE, and for each tracked
 * setup that just broke (WATCH/EXECUTE -> INVALIDATED). Returns the number
 * of deliveries this call actually sent (not merely recorded), for callers
 * that want it in a summary/log line.
 *
 * A different, scan-cadence-bound signal from `lib/trade/invalidate-pending.ts`'s
 * `isInvalidatedByStop`: this INVALIDATED only fires when the *next full
 * rescan* rejects a previously-visible symbol, so it can lag a live-price
 * stop-cross by up to a scan cycle — the same gap class as the 2026-09-08
 * incident (see CHANGELOG.md), just on the monitor/notification side rather
 * than the setup-list/order-ticket side already fixed there. Nothing today
 * cross-checks the two: a resting order can already be stop-invalidated
 * (`lib/brokers/simulator.ts`'s `evaluateRestingOrders`) while this monitor
 * still reads WATCH/EXECUTE for the same symbol, until the next scan catches
 * up. Left as a known, documented gap rather than merged here — reconciling
 * a live-price signal into a scan-cadence one is a real design decision
 * (which one should win, and when), not a wiring fix.
 *
 * Decided 2026-09-30 (project owner, F3.7): a breached stop retires the plan,
 * and it returns only by Gann's own rule (a failed break, or a new plan from the
 * new structure), so the scan is the authority and it now reads the price and
 * the session's closed bars against the stop itself (`lib/gann/stopBreach.ts`):
 * a broken plan is Reject, lands in `rejectedSymbols` and keeps the monitor
 * INVALIDATED instead of re-arming it. The two signals agree, and a scan run
 * once a bar has closed back through the reclaim line, or that prices new
 * levels, is what re-arms.
 */
export async function evaluateMonitorsAndNotify(
  service: SupabaseClient,
  args: {
    profileId: string;
    source: string;
    scanExecutionId: string;
    visible: RankedSetup<ScanResult>[];
    rejectedSymbols: Set<string>;
    retired?: readonly RetiredPlanSignal[];
    maxActiveWatchMonitors: Limit;
    /** See `fanOutForProfile`. */
    evaluatedAt?: Date;
  },
): Promise<number> {
  const notifyWorthy: { transitionId: string; setup: RankedSetup<ScanResult> }[] = [];

  // Read the profile's awaiting-confirmation plans once for the whole pass,
  // not once per visible setup: each setup only advances its own symbol's
  // plans, so one read serves them all. A failed read falls back to each
  // setup reading its own, as before.
  let awaitingPlans: Awaited<ReturnType<typeof listTradePlans>> | undefined;
  try {
    awaitingPlans = await listTradePlans(service, args.profileId, { state: "awaiting_entry_confirmation" });
  } catch {
    awaitingPlans = undefined;
  }

  for (const setup of args.visible) {
    // Only a qualified setup (Execute or Watch) arms a monitor. A Reject on a
    // published list, a retired plan (its stop broke) above all, used to be
    // read as WATCH here and then invalidated by `rejectedSymbols` in the same
    // pass, so every scan re-armed and re-invalidated it: about 5,300 of each
    // in the week to 2026-10-16, each one an "invalidated" notification for a
    // setup that was never live. The Reject is handled below, as the
    // invalidation it is.
    if (!isQualifiedSetup(setup.value.decision)) continue;
    // Stock shorts are for study only (lib/trade/short-study.ts, owner
    // 2026-12-08): the setup stays on the lists, but arms no monitor, so it
    // sends no alert, makes no plan and nothing automated trades it.
    if (isStudyOnlyShort(setup.side)) continue;

    // Advance any already-open AWAITING_ENTRY_CONFIRMATION plan for this
    // symbol before evaluating the monitor -- confirmation is observed
    // across scans, independent of whether this pass is itself alert-worthy.
    if (setup.value.direction !== "none") {
      await advanceEntryConfirmationForSymbol(service, args.profileId, {
        symbol: setup.value.symbol,
        direction: setup.value.direction,
        currentPrice: setup.value.currentPrice,
        scannedAt: setup.value.scannedAt,
      }, awaitingPlans).catch((err) => {
        console.error(`evaluateMonitorsAndNotify: confirmation advance failed for ${setup.value.symbol} — ${String(err)}`);
      });
    }

    try {
      const result = await evaluateMonitor(service, {
        profileId: args.profileId,
        symbol: setup.value.symbol,
        source: args.source,
        now: args.evaluatedAt,
        // A resting Execute (its entry more than a day's range from price,
        // `lib/setups/resting.ts`) is out of Execute on every list, so its
        // monitor reads it as Watch: the Execute alert, and the plan it
        // creates, come once price is within a day's range of the entry.
        candidateState:
          setup.value.decision.outputState === "Execute" && !isRestingScanResult(setup.value, setup.side)
            ? "EXECUTE"
            : "WATCH",
        evaluationId: args.scanExecutionId,
        maxActiveWatchMonitors: args.maxActiveWatchMonitors,
        score: setup.value.decision.score,
        levels: {
          direction: setup.value.direction,
          entry: setup.value.levels?.entry ?? null,
          stopLoss: setup.value.levels?.stopLoss ?? null,
          takeProfit1: setup.value.levels?.takeProfit1 ?? null,
          masterProfit: setup.value.levels?.masterProfit ?? null,
          patternName: setup.value.pattern?.name ?? null,
          outputState: setup.value.decision.outputState,
          awaitsCrossing: setup.value.levels ? setup.value.levels.entryAwaitsCrossing === true : null,
        },
      });
      if (result.outcome === "applied" && result.notify && result.transitionId) {
        notifyWorthy.push({ transitionId: result.transitionId, setup });
      }
    } catch (err) {
      console.error(`evaluateMonitorsAndNotify: monitor evaluation failed for ${setup.value.symbol} — ${String(err)}`);
    }
  }

  const invalidatedWorthy: { transitionId: string; symbol: string }[] = [];

  // Only a broken stop invalidates a tracked setup: in Gann's method a plan
  // ends on its stop (ref: SRC-004 p. 20; `lib/gann/stopBreach.ts`),
  // not on a recount of its checks. Any other Reject (the score slipping under
  // the Watch cutoff, the stand-aside hold, no direction) is a later scan not
  // re-confirming it: NO_SETUP, which sends no notice (`lib/entitlements/monitor.ts`).
  // Before 2026-10-21 every Reject went INVALIDATED and told the member "price
  // broke the level it was staked on": SPY that day, 30 points above its stop,
  // after a 4-of-9 Watch re-read as 3. The live stop sweep
  // (`/api/monitors/invalidation-sweep`) still invalidates on a quoted break.
  const brokenStops = new Set((args.retired ?? []).map((r) => r.symbol));

  for (const symbol of args.rejectedSymbols) {
    try {
      const result = await evaluateMonitor(service, {
        profileId: args.profileId,
        symbol,
        source: args.source,
        now: args.evaluatedAt,
        candidateState: brokenStops.has(symbol) ? "INVALIDATED" : "NO_SETUP",
        evaluationId: args.scanExecutionId,
        maxActiveWatchMonitors: args.maxActiveWatchMonitors,
      });
      if (result.outcome === "applied" && result.notify && result.transitionId) {
        invalidatedWorthy.push({ transitionId: result.transitionId, symbol });
      }
    } catch (err) {
      console.error(`evaluateMonitorsAndNotify: monitor invalidation failed for ${symbol} — ${String(err)}`);
    }
  }

  // Best-effort and independent of the monitors: a retirement that can't be
  // recorded must never hold up an invalidation notice.
  if (args.retired && args.retired.length > 0) {
    await retirePlansForBrokenStops(service, args.profileId, args.retired).catch((err) => {
      console.error(`evaluateMonitorsAndNotify: pre-entry plan retirement failed — ${String(err)}`);
    });
  }

  if (notifyWorthy.length === 0 && invalidatedWorthy.length === 0) return 0;

  // Resolved here (once, and only when there's something to notify) rather
  // than threaded through every caller: this is the one place that needs it,
  // to render the score in an email/push at the recipient's own tier
  // precision — see lib/scoring/display.ts.
  const exactScoreDisplayEnabled = await getUserEntitlementPolicy(service, args.profileId)
    .then((p) => p.exactScoreDisplayEnabled)
    .catch(() => false);
  // The recipient's tier for trading vocabulary (lib/school/terms.ts); a failed
  // read glosses every term rather than withholding the gloss.
  const vocabularyTier = await getUserTier(service, args.profileId).catch(() => null);

  // Email/sms/push are opt-in per profile (notification_preferences); the
  // in-app ("on the platform itself") notification below is not -- it has no
  // send cost and no spam risk, so it always fires for a notify-worthy
  // transition regardless of what this returns. An empty `channels` here
  // just means the per-channel loops below run zero times each.
  const channels = await getEnabledChannels(service, args.profileId).catch((err) => {
    console.error(`evaluateMonitorsAndNotify: enabled channels not resolved — ${String(err)}`);
    return [];
  });

  let sentCount = 0;
  for (const { transitionId, setup } of notifyWorthy) {
    // Best-effort, same as everything else in this loop: a plan that fails to
    // create must never hold up the alert itself, which is the reason this
    // transition confirmed in the first place.
    await createTradePlanForTransition(service, args.profileId, transitionId, setup).catch((err) => {
      console.error(`evaluateMonitorsAndNotify: trade plan not created for ${setup.value.symbol} — ${String(err)}`);
    });

    const payload = buildAlertPayload(setup, exactScoreDisplayEnabled, vocabularyTier);
    await recordInAppNotification(service, { transitionId, profileId: args.profileId, payload }).catch((err) => {
      console.error(`evaluateMonitorsAndNotify: in-app notification not recorded for ${setup.value.symbol} — ${String(err)}`);
    });
    for (const channel of channels) {
      try {
        const recorded = await recordNotificationDelivery(service, {
          transitionId,
          profileId: args.profileId,
          channel,
          idempotencyKey: `${transitionId}:${channel}`,
          payload,
        });
        if (!recorded.recorded || !recorded.deliveryId) continue;
        const outcome = await dispatchNotificationDelivery(service, {
          deliveryId: recorded.deliveryId,
          profileId: args.profileId,
          enabledChannels: channels,
        });
        if (outcome.dispatched && outcome.status === "sent") sentCount += 1;
      } catch (err) {
        console.error(`evaluateMonitorsAndNotify: delivery failed for ${setup.value.symbol}/${channel} — ${String(err)}`);
      }
    }
  }

  for (const { transitionId, symbol } of invalidatedWorthy) {
    sentCount += await notifyBrokenSetup(service, { profileId: args.profileId, transitionId, symbol, channels });
  }

  return sentCount;
}

/**
 * Tells one member that a setup they were tracking broke: the bell always, then
 * each channel they turned on. Shared by the scan above and the live stop sweep
 * (`/api/monitors/invalidation-sweep`): whichever retires the monitor first
 * sends it, since the other then sees no transition. Best-effort; returns the
 * number of deliveries sent.
 */
export async function notifyBrokenSetup(
  service: SupabaseClient,
  args: { profileId: string; transitionId: string; symbol: string; channels: DeliveryChannel[] },
): Promise<number> {
  const { profileId, transitionId, symbol, channels } = args;
  let sentCount = 0;
  // A member holding the symbol on their own or the intraday plan's levels
  // is told the break doesn't move their stop (lib/trade/level-source.ts).
  const heldOn = await heldPositionLevelSource(service, profileId, symbol).catch(() => null);
  const payload: EntitledInvalidationPayload = {
    symbol,
    verdict: "INVALIDATED",
    ...(heldOn === "own" || heldOn === "intraday" ? { heldOn } : {}),
  };
  await recordInAppNotification(service, { transitionId, profileId, payload }).catch((err) => {
    console.error(`notifyBrokenSetup: in-app invalidation notification not recorded for ${symbol} — ${String(err)}`);
  });
  for (const channel of channels) {
    try {
      const recorded = await recordNotificationDelivery(service, {
        transitionId,
        profileId,
        channel,
        idempotencyKey: `${transitionId}:${channel}`,
        payload,
      });
      if (!recorded.recorded || !recorded.deliveryId) continue;
      const outcome = await dispatchNotificationDelivery(service, {
        deliveryId: recorded.deliveryId,
        profileId,
        enabledChannels: channels,
      });
      if (outcome.dispatched && outcome.status === "sent") sentCount += 1;
    } catch (err) {
      console.error(`notifyBrokenSetup: invalidation delivery failed for ${symbol}/${channel} — ${String(err)}`);
    }
  }
  return sentCount;
}

/**
 * Auto-creates a trade-plan lifecycle object (`lib/lifecycle/`) for a setup
 * that just confirmed WATCH -> EXECUTE: exactly one idempotent candidate
 * plan per qualifying signal (`createOrGetIdempotentTradePlan`, keyed on
 * `transitionId` — one-shot per monitor transition, so a retried job can't
 * duplicate it), advanced QUALIFIED -> AWAITING_ENTRY_CONFIRMATION and no
 * further. Per the mandatory entry-confirmation rule
 * (`lib/lifecycle/entryConfirmation.ts`), the setup's entry trigger being
 * priced is not itself an executable entry — the plan cannot become ARMED
 * until a later scan observes the full break/retest/confirmation-move
 * sequence (`lib/lifecycle/advanceEntryConfirmationForPlan`, called from the
 * scan loop below on every subsequent pass for symbols with an open plan).
 */
async function createTradePlanForTransition(
  service: SupabaseClient,
  profileId: string,
  transitionId: string,
  setup: RankedSetup<ScanResult>,
): Promise<void> {
  const input = buildNewTradePlanFromScanResult(setup.value, {
    strategyVersion: STRATEGY_VERSION,
    signalId: transitionId,
    generatedAt: setup.value.scannedAt,
  });
  if (!input) return;

  const { plan, created } = await createOrGetIdempotentTradePlan(service, profileId, input);
  if (!created) return;

  const at = new Date().toISOString();
  const marked = await applyEventAndPersist(service, profileId, plan.planId, {
    type: "mark_auto_created",
    at,
    reason: "Auto-created from a qualifying scan signal (gsps_scan_pipeline).",
  });
  if (!marked.ok) return;
  const qualified = await applyEventAndPersist(service, profileId, plan.planId, {
    type: "qualify",
    at,
    reason: "Monitor confirmed WATCH -> EXECUTE; Rules Alignment gates passed.",
  });
  if (!qualified.ok) return;
  await applyEventAndPersist(service, profileId, plan.planId, {
    type: "await_confirmation",
    at,
    reason: "Entry trigger priced; watching for the required break/retest/confirmation-move sequence.",
  });
}

function buildAlertPayload(
  setup: RankedSetup<ScanResult>,
  exactScoreDisplayEnabled: boolean,
  vocabularyTier: VocabularyTier,
): EntitledAlertPayload {
  const r = setup.value;
  const entry = r.levels?.entry ?? r.currentPrice;
  return {
    symbol: r.symbol,
    direction: setup.side === "buy" ? "bullish" : "bearish",
    score: r.decision.score,
    exactScoreDisplayEnabled,
    vocabularyTier,
    entry,
    stopLoss: r.levels?.stopLoss ?? entry,
    takeProfit: r.levels?.takeProfit1 ?? entry,
    verdict: r.decision.outputState,
    confidence: r.decision.score / SCORE_MAX,
    // Informational only — see EntitledAlertPayload's doc comment. Does not
    // affect whether this alert fires or what triggered it.
    signal: toPublicSignalSummary(
      r.signals?.trendPullback,
      r.signals?.trendBreakout,
      r.signals?.confirmedReversal,
      r.signals?.rangeReversion,
    ),
  };
}
