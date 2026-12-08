-- GSPS — 0162: a member's read-only API tokens and webhooks (2026-12-08)
--
-- Q4 free item (docs/SYNTHESIZED_ROADMAP.md Part 4, item 8): "a read-only API
-- for a member's own plans and alerts with webhooks". Three tables:
--
--   api_tokens         a member's personal tokens for /api/v1 (read-only).
--                      Only a SHA-256 hash of the secret is stored; the token
--                      is shown once, when it is made.
--   webhook_endpoints  the https addresses a member asks us to POST their
--                      alerts to, each with its own signing secret.
--   webhook_outbox     one row per (alert, endpoint) still to deliver.
--
-- How a delivery is triggered: a statement-level trigger on
-- in_app_notifications copies each new alert of a member who has an active
-- endpoint into webhook_outbox, and only when it copied something asks the
-- app to deliver (/api/webhooks/dispatch, the same on-demand call 0158 uses
-- for the scan fan-out). A member with no endpoint costs one indexed lookup
-- and no call. Every bell path already writes in_app_notifications, so every
-- alert the bell shows reaches the webhook with no change to those paths, and
-- nothing the bell doesn't show (study-only setups, held alerts) does.
--
-- A 15-minute safety net in market hours calls the dispatcher only while a
-- row is waiting (a failed call, or a retry after a failed delivery).
--
-- Members read their own tokens and endpoints (the routes select named
-- columns, never the hash or the encrypted secret) and write only through
-- the app's routes, which use the service role.

create table if not exists public.api_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  -- The token's public id (the part after "gsps_", before the second "_"):
  -- looked up first, then the secret's hash compared in constant time.
  token_id text not null unique check (token_id ~ '^[a-z0-9]{12}$'),
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists api_tokens_user_idx on public.api_tokens (user_id, created_at desc);

alter table public.api_tokens enable row level security;
drop policy if exists "own api tokens (read only)" on public.api_tokens;
create policy "own api tokens (read only)" on public.api_tokens
  for select using (auth.uid() = user_id);

create table if not exists public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  url text not null check (url ~ '^https://' and char_length(url) <= 500),
  -- The signing secret, encrypted with lib/crypto.ts (as broker credentials
  -- are); shown to the member once, when the endpoint is made.
  secret text not null check (char_length(secret) >= 32),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  last_delivery_at timestamptz,
  last_status integer,
  consecutive_failures integer not null default 0,
  disabled_reason text
);

create index if not exists webhook_endpoints_user_active_idx
  on public.webhook_endpoints (user_id) where active;

alter table public.webhook_endpoints enable row level security;
drop policy if exists "own webhook endpoints (read only)" on public.webhook_endpoints;
create policy "own webhook endpoints (read only)" on public.webhook_endpoints
  for select using (auth.uid() = user_id);

create table if not exists public.webhook_outbox (
  id bigint generated always as identity primary key,
  endpoint_id uuid not null references public.webhook_endpoints (id) on delete cascade,
  notification_id uuid not null references public.in_app_notifications (id) on delete cascade,
  created_at timestamptz not null default now(),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_until timestamptz,
  delivered_at timestamptz,
  -- Set when the row is given up: too many failed tries, too old to be worth
  -- sending (lib/webhooks/dispatch.ts WEBHOOK_MAX_AGE_MS), or its endpoint off.
  abandoned_at timestamptz,
  last_status integer,
  last_error text,
  unique (endpoint_id, notification_id)
);

create index if not exists webhook_outbox_pending_idx
  on public.webhook_outbox (next_attempt_at) where delivered_at is null and abandoned_at is null;

alter table public.webhook_outbox enable row level security;
-- No member policy: the outbox is the platform's own queue.

create or replace function gsps_ops.request_webhook_dispatch()
 returns bigint
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  return gsps_ops.call_endpoint('/api/webhooks/dispatch', 60000);
exception when others then
  raise warning 'gsps_ops.request_webhook_dispatch: % (the safety net will serve it)', sqlerrm;
  return null;
end;
$function$;

revoke all on function gsps_ops.request_webhook_dispatch() from public, anon, authenticated, service_role;

create or replace function gsps_ops.webhook_enqueue_notifications()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  queued integer;
begin
  insert into public.webhook_outbox (endpoint_id, notification_id)
  select e.id, n.id
    from inserted n
    join public.webhook_endpoints e on e.user_id = n.profile_id and e.active
  on conflict (endpoint_id, notification_id) do nothing;
  get diagnostics queued = row_count;
  if queued > 0 then
    perform gsps_ops.request_webhook_dispatch();
  end if;
  return null;
exception when others then
  -- Never let a webhook fault stop the bell itself.
  raise warning 'gsps_ops.webhook_enqueue_notifications: %', sqlerrm;
  return null;
end;
$function$;

revoke all on function gsps_ops.webhook_enqueue_notifications() from public, anon, authenticated, service_role;

drop trigger if exists in_app_notifications_webhook_enqueue on public.in_app_notifications;
create trigger in_app_notifications_webhook_enqueue
  after insert on public.in_app_notifications
  referencing new table as inserted
  for each statement execute function gsps_ops.webhook_enqueue_notifications();

create or replace function gsps_ops.webhook_safety_net()
 returns bigint
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  if not exists (
    select 1 from public.webhook_outbox
     where delivered_at is null
       and abandoned_at is null
       and next_attempt_at <= now()
       and (claimed_until is null or claimed_until < now())
  ) then
    return null;
  end if;
  return gsps_ops.request_webhook_dispatch();
end;
$function$;

revoke all on function gsps_ops.webhook_safety_net() from public, anon, authenticated, service_role;

do $$
declare
  j record;
begin
  for j in select jobid from cron.job where jobname = 'gsps-webhook-safety-net' loop
    perform cron.unschedule(j.jobid);
  end loop;
end
$$;

select cron.schedule('gsps-webhook-safety-net', '5,20,35,50 9-23 * * 1-5', $$select gsps_ops.webhook_safety_net()$$);
