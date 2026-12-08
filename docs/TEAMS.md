# Teams and roles

First part of the Q4 "Team & collaboration" item (`ROADMAP.md`), migration
0163. A team is several members who study together: a shared watchlist and
shared trade plans. **No one trades another member's account.** Each member's
broker, plans and orders stay their own; a team never places an order.
Cross-account trading authority is a human sign-off, not built.

| Role | Can |
|---|---|
| viewer | read the team, its roster, watchlist and shared plans |
| trader | viewer + add or remove watchlist symbols, share or un-share their own plans |
| admin | trader + invite (as trader or viewer), change roles, remove members, rename or delete the team, un-share any plan |

- Rules live in `lib/teams/roles.ts`; route checks in `lib/teams/access.ts`
  (a non-member gets 404, so a team's existence isn't revealed).
- A team always keeps an admin (`wouldOrphanTeam`).
- Invite codes: `team_<24 chars>`, SHA-256 stored, shown once, 7 days, one
  use by default; redemption counts the use with a conditional update and
  draws on the `credential` rate budget.
- Names shown to teammates are usernames only (a display name can come from
  an email address).
- A shared plan shows its levels and state; a short is marked study only
  (`lib/trade/short-study.ts`).
- Limits (engineering figures): 5 teams a member, 25 members a team, 100
  watchlist symbols.
- RLS: members read their teams' rows through `team_role()`; admins read
  invites; every write goes through `/api/teams/**` with the service role.
- UI: `/settings/team` (`components/settings/teams-panel.tsx`).
