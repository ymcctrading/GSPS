/**
 * Team roles and what each may do (migration 0163).
 *
 *   viewer  reads the team's watchlist and shared plans
 *   trader  viewer + adds to the watchlist and shares their own plans
 *   admin   trader + invites, changes roles, removes members, renames
 *
 * No role lets anyone trade another member's account: a team shares what
 * members look at, never their broker, orders or money.
 *
 * Three-question basis: 1. Method: none; access control. 2. No periodicity
 * claim. 3. Hermetic: Polarity, one scale from reading to running the team,
 * each step adding to the one below. Law of Creation: member ⊗ member, joined
 * by a shared watchlist and plans, create a common study neither holds alone.
 */

import { createHash, randomBytes } from "node:crypto";

export const TEAM_ROLES = ["viewer", "trader", "admin"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];
export type TeamAction = "read" | "watchlist" | "sharePlan" | "manage";

const MIN_ROLE: Record<TeamAction, TeamRole> = {
  read: "viewer",
  watchlist: "trader",
  sharePlan: "trader",
  manage: "admin",
};

export function isTeamRole(v: unknown): v is TeamRole {
  return typeof v === "string" && (TEAM_ROLES as readonly string[]).includes(v);
}

export function roleRank(role: TeamRole): number {
  return TEAM_ROLES.indexOf(role);
}

export function can(role: TeamRole | null | undefined, action: TeamAction): boolean {
  return !!role && isTeamRole(role) && roleRank(role) >= roleRank(MIN_ROLE[action]);
}

/** Engineering limits, labelled as such. */
export const MAX_TEAMS_PER_MEMBER = 5;
export const MAX_MEMBERS_PER_TEAM = 25;
export const MAX_WATCHLIST_PER_TEAM = 100;
export const INVITE_DAYS = 7;

export function newInviteCode(): { code: string; hash: string } {
  const code = `team_${randomBytes(18).toString("base64url")}`;
  return { code, hash: hashInviteCode(code) };
}

export function hashInviteCode(code: string): string {
  return createHash("sha256").update(code.trim(), "utf8").digest("hex");
}

/**
 * Whether removing or demoting `target` would leave the team with no admin.
 * `admins` is the team's current admin count.
 */
export function wouldOrphanTeam(targetRole: TeamRole, nextRole: TeamRole | null, admins: number): boolean {
  return targetRole === "admin" && nextRole !== "admin" && admins <= 1;
}

/** A watchlist symbol as stored: upper case, letters, digits and . / - only. */
export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  return /^[A-Z0-9./-]{1,15}$/.test(s) ? s : null;
}
