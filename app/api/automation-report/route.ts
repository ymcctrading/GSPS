/**
 * GSPS — /api/automation-report: emails the owner's ymcctrading account the
 * day's comparison of every account the portfolio manager trades for on paper
 * (owner, 2026-10-28: "Send the results to the ymcctrading account daily at
 * 5pm"). The report is pure (`lib/reports/automationReport.ts`).
 *
 * Run by the database's scheduler at 21:00 and 22:00 UTC on weekdays
 * (migration 0135), so one of the two is 5 PM New York time in either season:
 * a run outside the 5 PM New York hour, or on a day the market is shut,
 * sends nothing (the report's idempotency key is a second guard against a
 * repeat). `?dry=1` signed in as an owner account returns the text without
 * sending; anyone else gets a 404, so the route discloses nothing.
 */

import { NextRequest, NextResponse } from "next/server";
import { Resend } from "resend";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { OWNER_EMAILS, ownerOf } from "@/lib/auth/owner";
import { isCronAuthorized } from "@/lib/cron-auth";
import { etDateKey, etParts } from "@/lib/market/session";
import { isTradingDay } from "@/lib/market/calendar";
import { fromHeader, sandboxBlockReason } from "@/lib/notifications/resend-handler";
import { emailBudgetHold } from "@/lib/notifications/email-budget";
import { optionRecordText, type OptionLogLine } from "@/lib/trade/sim-option-record";
import { buildScorecard, closedPlanOptions, scorecardText, type ClosedOptionRow, type ClosedPlanRow, type PlanLegRow, type PlanOptionEvent } from "@/lib/reports/exitProfileScorecard";
import {
  automationReportEmail,
  buildAccountSections,
  type AccountSettings,
  type ActivationRow,
  type OrderRow,
  type PositionRow,
  type TradeRow,
} from "@/lib/reports/automationReport";

/** The one account the report goes to (owner, 2026-10-28), held to the owner pair. */
const REPORT_TO = ["ymcctrading@gmail.com"].filter((e) => OWNER_EMAILS.includes(e));
const SEND_FROM_MINUTES = 17 * 60;
const PAGE = 1000;

async function readAll<T>(page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return out;
  }
}

export async function GET(req: NextRequest) {
  const cron = isCronAuthorized(req.headers.get("authorization"));
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  if (!cron) {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!ownerOf(user) || !dry) return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const now = new Date();
  const day = etDateKey(now);
  if (!dry) {
    if (!isTradingDay(now)) return NextResponse.json({ sent: false, reason: `${day} is not a trading day.` }, { status: 202 });
    // The 5 PM hour only: the other run of the pair (6 PM in summer, 4 PM in
    // winter) stops here, before it spends a slot of the email budget.
    const minutes = etParts(now).minutes;
    if (minutes < SEND_FROM_MINUTES || minutes >= SEND_FROM_MINUTES + 60) {
      return NextResponse.json({ sent: false, reason: "Outside the 5 PM New York hour." }, { status: 202 });
    }
  }

  const service = createServiceClient();
  try {
    const { data: profiles, error } = await service
      .from("user_automation_profiles")
      .select("user_id, risk_profile, directional_bias, execution_mode, updated_at, created_at")
      .eq("is_automation_enabled", true);
    if (error) throw new Error(error.message);
    const ids = (profiles ?? []).map((p) => p.user_id as string);

    const emails = new Map<string, string>();
    for (let page = 1; ; page++) {
      const { data, error: listError } = await service.auth.admin.listUsers({ page, perPage: 200 });
      if (listError) throw new Error(listError.message);
      for (const u of data.users) emails.set(u.id, u.email ?? u.id);
      if (data.users.length < 200) break;
    }

    const accounts: AccountSettings[] = (profiles ?? [])
      .map((p) => ({
        userId: p.user_id as string,
        email: emails.get(p.user_id as string) ?? (p.user_id as string),
        riskProfile: (p.risk_profile as string | null) ?? null,
        directionalBias: (p.directional_bias as string | null) ?? null,
        executionMode: (p.execution_mode as string | null) ?? null,
        // The row's last change: when its settings, including the switch, were last set.
        enabledSince: (p.updated_at as string | null) ?? (p.created_at as string | null) ?? null,
      }))
      .sort((a, b) => a.email.localeCompare(b.email));

    const dayStart = new Date(now.getTime() - 36 * 3_600_000).toISOString();
    const earliest = accounts.reduce((m, a) => (a.enabledSince && a.enabledSince < m ? a.enabledSince : m), dayStart);
    const [cashRows, orders, trades, positions, activations] = ids.length
      ? await Promise.all([
          readAll<{ user_id: string; cash: number }>((f, t) => service.from("paper_accounts").select("user_id, cash").in("user_id", ids).range(f, t)),
          readAll<OrderRow>((f, t) => service.from("orders").select("user_id, symbol, side, status, qty, filled_avg_price, created_at, mode").in("user_id", ids).eq("mode", "paper").gte("created_at", dayStart).range(f, t)),
          readAll<TradeRow>((f, t) => service.from("trade_logs").select("user_id, symbol, direction, outcome, profit_loss_dollars, exit_timestamp, mode").in("user_id", ids).eq("mode", "paper").gte("exit_timestamp", earliest).range(f, t)),
          readAll<PositionRow>((f, t) => service.from("positions").select("user_id, symbol, side, qty, avg_entry_price, stop_loss").in("user_id", ids).eq("closed", false).eq("mode", "paper").range(f, t)),
          readAll<ActivationRow>((f, t) => service.from("automation_profiles").select("user_id, activated_at").in("user_id", ids).gte("activated_at", dayStart).range(f, t)),
        ])
      : [[], [], [], [], []];

    const sections = buildAccountSections({
      day,
      accounts,
      cash: new Map(cashRows.map((r) => [r.user_id, Number(r.cash)])),
      orders,
      trades,
      positions,
      activations,
    });
    const baseMail = automationReportEmail(day, sections);
    // The trader's own options (migration 0165): bought, sold and held, with why.
    const [{ data: optLog }, { data: optOpen }] = await Promise.all([
      service.from("sim_option_log").select("day, kind, symbol, note, at").eq("day", day).order("at", { ascending: true }).limit(300),
      service.from("sim_option_exits").select("symbol, underlying, entry_premium, held_reason, same_day").eq("status", "working"),
    ]);
    const optionText = optionRecordText(
      day,
      (optLog ?? []) as OptionLogLine[],
      ((optOpen ?? []) as Record<string, unknown>[]).map((o) => ({
        symbol: String(o.symbol),
        underlying: String(o.underlying),
        entry_premium: Number(o.entry_premium),
        held_reason: (o.held_reason as string | null) ?? null,
        same_day: o.same_day === true,
      })),
    );
    // The exit-style scorecard (owner, 2026-12-09: measure Passive on paper daily).
    const since31 = new Date(now.getTime() - 31 * 86_400_000).toISOString();
    const plans = ids.length
      ? await readAll<ClosedPlanRow>((f, t) =>
          service.from("protocol_exits").select("id, exit_profile, entry_price, stop_loss, qty, closed_at").in("user_id", ids).eq("mode", "paper").eq("status", "closed").gte("closed_at", since31).range(f, t),
        )
      : [];
    const legs: PlanLegRow[] = [];
    for (let i = 0; i < plans.length; i += 100) {
      const chunk = plans.slice(i, i + 100).map((p) => p.id);
      legs.push(...(await readAll<PlanLegRow>((f, t) => service.from("trade_logs").select("exit_plan_id, profit_loss_dollars").in("exit_plan_id", chunk).range(f, t))));
    }
    const closedOptions = !ids.length ? [] : await readAll<ClosedOptionRow>((f, t) =>
      service.from("sim_option_exits").select("entry_premium, exit_premium, qty, closed_at, timing_rule").in("user_id", ids).eq("status", "closed").gte("closed_at", since31).range(f, t),
    );
    // The broker's paper copy of the option plan. A contract runs 90 days at most, so a sale in the window was bought within 130.
    const since130 = new Date(now.getTime() - 130 * 86_400_000).toISOString();
    const planEvents = await readAll<PlanOptionEvent>((f, t) =>
      service.from("paper_mirror_events").select("symbol, action, fill_price, filled_qty, filled_at, created_at, timing_rule, status").eq("mode", "paper").in("action", ["plan_open", "plan_close"]).gte("created_at", since130).order("id", { ascending: true }).range(f, t),
    );
    const plan = closedPlanOptions(planEvents);
    const cardText = scorecardText(day, buildScorecard({ day, plans, legs, options: closedOptions, planOptions: plan.closed, planUnfilledAt: plan.unfilledAt }));
    const escapeHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const mail = {
      ...baseMail,
      text: `${baseMail.text}\n\n${cardText}\n\n${optionText}`,
      html: `${baseMail.html}<pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(cardText)}</pre><pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(optionText)}</pre>`,
    };
    if (dry) return NextResponse.json({ day, accounts: sections.length, text: mail.text }, { headers: { "cache-control": "private, no-store" } });

    if (!process.env.RESEND_API_KEY) return NextResponse.json({ sent: false, reason: "RESEND_API_KEY is not set." }, { status: 503 });
    const to = REPORT_TO.filter((e) => !sandboxBlockReason(e));
    if (to.length === 0) return NextResponse.json({ sent: false, reason: "The recipient is blocked by the sender's sandbox." }, { status: 503 });
    const held = await emailBudgetHold("ops");
    if (held) return NextResponse.json({ sent: false, reason: held }, { status: 202 });
    const resend = new Resend(process.env.RESEND_API_KEY);
    const result = await resend.emails.send(
      { from: fromHeader("GSPS Portfolio Manager"), to, subject: mail.subject, html: mail.html, text: mail.text },
      { idempotencyKey: `automation-report-${day}` },
    );
    if (result.error) return NextResponse.json({ sent: false, error: result.error.message }, { status: 502 });
    return NextResponse.json({ sent: true, day, accounts: sections.length, id: result.data?.id ?? null });
  } catch (err) {
    console.error(`[automation-report] ${err instanceof Error ? err.message : String(err)}`);
    return NextResponse.json({ error: "Report not built" }, { status: 500 });
  }
}
