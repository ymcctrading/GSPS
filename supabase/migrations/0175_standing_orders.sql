-- Standing orders (owner, 2026-12-23): an advised entry tapped before it
-- confirms is held here instead of being refused, and the sweep sends it
-- through placement once a bar confirms it (lib/trade/standing-orders.ts).
-- Held by GSPS, never rested at the broker: the confirmed entry goes at the
-- market.
--
-- Rows are never deleted by the app; each ends in a final status.
--
-- Rollback:
--   select cron.unschedule('gsps-standing-orders');
--   drop table public.standing_orders;

create table public.standing_orders (
  id uuid primary key default gen_random_uuid (),
  user_id uuid not null references auth.users (id) on delete cascade,
  symbol text not null,
  side text not null check (side in ('buy', 'sell')),
  qty numeric not null check (qty > 0),
  entry_price numeric,
  stop_loss numeric,
  take_profit numeric,
  -- The order exactly as the ticket or Guided Mode sent it.
  order_input jsonb not null,
  automated boolean not null default false,
  guided_recommendation_id uuid,
  status text not null default 'waiting'
    check (status in ('waiting', 'placing', 'placed', 'called_off', 'refused', 'expired', 'cancelled')),
  note text,
  order_id uuid,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index standing_orders_user_idx on public.standing_orders (user_id, created_at desc);

-- The sweep's read: every row still standing.
create index standing_orders_open_idx on public.standing_orders (status) where status in ('waiting', 'placing');

-- One standing order per member, symbol and side at a time.
create unique index standing_orders_one_open
  on public.standing_orders (user_id, symbol, side)
  where status in ('waiting', 'placing');

alter table public.standing_orders enable row level security;

create policy "own standing orders read" on public.standing_orders
  for select using (auth.uid () = user_id);

-- No insert policy: rows are written by the service role, only after
-- placement refused the order for confirmation (app/api/orders,
-- app/api/guided/execute), so a member can't write an order the sweep sends.

-- A member may only cancel a waiting row; every other move is the sweep's
-- (service role).
create policy "own standing orders cancel" on public.standing_orders
  for update using (auth.uid () = user_id and status = 'waiting')
  with check (auth.uid () = user_id and status = 'cancelled');

-- 8 minutes after each closed 15-minute bar, in the UTC hours 13-21 on
-- weekdays, which hold the regular session in EDT and EST. Outside the regular
-- session the sweep sends no stock order (it only ends rows past their close).
-- Minutes 8, 23, 38 and 53 hold no other scheduled job but the every-minute
-- ones (cron.job read 2026-12-23). The first cut ran at 1, 16, 31 and 46, and
-- its 1 and 31 started a minute after the market scan, while the app host was
-- going down in market hours.
select cron.schedule('gsps-standing-orders', '8,23,38,53 13-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/standing-orders/sweep')$$);
