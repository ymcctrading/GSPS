-- GSPS — 0163: teams and roles (2026-12-08)
--
-- Q4 "Team & collaboration" (ROADMAP.md): several members in one team, with
-- role-based permissions (viewer, trader, admin), a shared watchlist and
-- shared trade plans. First part, built on the owner's direct request to
-- execute the free Q3/Q4 items.
--
-- What a team does NOT do: no member trades another member's account, and no
-- order is placed from a team. Each member's broker, plans and orders stay
-- their own; a shared plan is a copy of its levels for the team to read.
-- Trading authority across accounts is a human sign-off, never built here.
--
-- Roles (lib/teams/roles.ts):
--   viewer  reads the team's watchlist and shared plans
--   trader  viewer + adds to the watchlist and shares their own plans
--   admin   trader + invites, changes roles, removes members, renames
-- A team always keeps at least one admin (enforced in the app routes).
--
-- Members read their own teams' rows through RLS (team_role() below);
-- every write goes through the app's routes with the service role.

create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.team_members (
  team_id uuid not null references public.teams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('admin', 'trader', 'viewer')),
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

create index if not exists team_members_user_idx on public.team_members (user_id);

create table if not exists public.team_invites (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams (id) on delete cascade,
  -- SHA-256 of the invite code; the code itself is shown once to the admin.
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  role text not null check (role in ('trader', 'viewer')),
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  max_uses integer not null default 1 check (max_uses between 1 and 50),
  uses integer not null default 0,
  revoked_at timestamptz
);

create index if not exists team_invites_team_idx on public.team_invites (team_id);

create table if not exists public.team_watchlist_items (
  team_id uuid not null references public.teams (id) on delete cascade,
  symbol text not null check (symbol ~ '^[A-Z0-9./-]{1,15}$'),
  note text check (note is null or char_length(note) <= 200),
  added_by uuid references auth.users (id) on delete set null,
  added_at timestamptz not null default now(),
  primary key (team_id, symbol)
);

create table if not exists public.team_shared_plans (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams (id) on delete cascade,
  plan_id uuid not null references public.trade_plans (plan_id) on delete cascade,
  shared_by uuid not null references auth.users (id) on delete cascade,
  note text check (note is null or char_length(note) <= 200),
  shared_at timestamptz not null default now(),
  unique (team_id, plan_id)
);

create index if not exists team_shared_plans_team_idx on public.team_shared_plans (team_id, shared_at desc);

-- The caller's role in a team, or null. security definer so the policies
-- below can read team_members without recursing through its own policy.
create or replace function public.team_role(p_team uuid)
 returns text
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select role from public.team_members where team_id = p_team and user_id = auth.uid();
$function$;

revoke all on function public.team_role(uuid) from public, anon;
grant execute on function public.team_role(uuid) to authenticated;

alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_invites enable row level security;
alter table public.team_watchlist_items enable row level security;
alter table public.team_shared_plans enable row level security;

drop policy if exists "team members read their team" on public.teams;
create policy "team members read their team" on public.teams
  for select using (public.team_role(id) is not null);

drop policy if exists "team members read the roster" on public.team_members;
create policy "team members read the roster" on public.team_members
  for select using (public.team_role(team_id) is not null);

drop policy if exists "team admins read invites" on public.team_invites;
create policy "team admins read invites" on public.team_invites
  for select using (public.team_role(team_id) = 'admin');

drop policy if exists "team members read the watchlist" on public.team_watchlist_items;
create policy "team members read the watchlist" on public.team_watchlist_items
  for select using (public.team_role(team_id) is not null);

drop policy if exists "team members read shared plans" on public.team_shared_plans;
create policy "team members read shared plans" on public.team_shared_plans
  for select using (public.team_role(team_id) is not null);
