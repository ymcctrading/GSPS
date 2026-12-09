/**
 * GSPS — /api/automation/options-watch
 *
 * The exit watch for the trader's own options, on its own five-minute timer
 * (migration 0165, `gsps-options-watch`). The portfolio manager's pass runs
 * every 30 minutes and also watches them; a same-day contract needs the finer
 * look. Service role, bearer-secret auth like the manager's route. Owner only
 * in effect: `watchSimOptions` does nothing for anyone else.
 *
 * The surge lane's entries run here too (`openSurgeOptions`,
 * `lib/trade/sim-option-surge.ts`): a surge lasts minutes, so the 30-minute
 * manager pass would miss it. Its candidates are the armed share plans of
 * the owner's accounts, scored as the manager scores them.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { openSurgeOptions, watchSimOptions, type OptionCandidate, type OptionPassResult } from "@/lib/trade/sim-option-trader";
import { readPlanScores } from "@/lib/automation/portfolio-manager";
import { isOwnerUserId } from "@/lib/auth/owner-id";

export const maxDuration = 60;

const failed = (e: unknown): OptionPassResult => ({ opened: [], closed: [], held: [], errors: [e instanceof Error ? e.message : String(e)] });

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    console.error("automation/options-watch: CRON_SECRET is not set; the scheduled run cannot execute");
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const supabase = createServiceClient();
  const client = supabase as unknown as Parameters<typeof watchSimOptions>[0];
  const { data, error } = await supabase.from("sim_option_exits").select("user_id").eq("status", "working");
  if (error) return NextResponse.json({ error: error.message }, { status: 502 });
  const users = [...new Set((data ?? []).map((r) => String((r as { user_id: string }).user_id)))];
  const total: OptionPassResult = { opened: [], closed: [], held: [], errors: [] };
  for (const userId of users) {
    const r = await watchSimOptions(client, userId).catch(failed);
    total.closed.push(...r.closed);
    total.held.push(...r.held);
    total.errors.push(...r.errors);
  }

  // Surge entries: the owner's armed share plans.
  const { data: armed, error: armedError } = await supabase
    .from("trade_plans")
    .select("plan_id, user_id, instrument, direction, entry_trigger, invalidation")
    .eq("market", "us_equity")
    .eq("state", "armed");
  if (armedError) total.errors.push(`surge plans: ${armedError.message}`);
  const byUser = new Map<string, OptionCandidate[]>();
  for (const r of (armed ?? []) as (OptionCandidate & { user_id: string })[]) {
    const { user_id, ...plan } = r;
    byUser.set(user_id, [...(byUser.get(user_id) ?? []), plan]);
  }
  let surgeUsers = 0;
  for (const [userId, plans] of byUser) {
    if (!(await isOwnerUserId(userId))) continue;
    surgeUsers += 1;
    const { scores, error: scoreError } = await readPlanScores(supabase as unknown as Parameters<typeof readPlanScores>[0], userId, plans.map((p) => p.instrument));
    if (scoreError) {
      total.errors.push(`surge scores: ${scoreError}`);
      continue;
    }
    const r = await openSurgeOptions(client, userId, plans, scores).catch(failed);
    total.opened.push(...r.opened);
    total.held.push(...r.held);
    total.errors.push(...r.errors);
  }

  if (total.errors.length > 0) console.error(`automation/options-watch: ${total.errors.join("; ")}`);
  return NextResponse.json({ watched: users.length, surgeAccounts: surgeUsers, ...total });
}
