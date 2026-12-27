-- Share Odds on Supabase: accounts and saved data, and daily prices from Alpaca.
--
--  user_state     one row per signed-in person: their positions and builder settings (private)
--  checks         their saved position checks (private)
--  tracked_symbols the shares and funds the price job asks Alpaca for (public read)
--  daily_closes   the last ~60 days of daily closes, adjusted for splits and dividends (public read)
--  price_runs     a log of the price job (finished runs are public, so the page can say when)
--
-- Every table has row-level security on. People only ever see their own rows; prices are
-- read-only to everyone; only the price job (with the project's secret key) writes them.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- ---------- accounts and saved data ----------

create table public.user_state (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  changed_at timestamptz not null default now(),   -- when the person last changed it, on their device
  updated_at timestamptz not null default now(),   -- when it reached the server
  constraint user_state_size check (octet_length(data::text) < 400000)
);
alter table public.user_state enable row level security;

create policy "read own state" on public.user_state for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "add own state" on public.user_state for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "change own state" on public.user_state for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "delete own state" on public.user_state for delete to authenticated
  using ((select auth.uid()) = user_id);

create table public.checks (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null check (id ~ '^check-[0-9]{10,16}$'),
  at timestamptz not null default now(),
  body jsonb not null,
  primary key (user_id, id),
  constraint checks_size check (octet_length(body::text) < 100000)
);
create index checks_user_at on public.checks (user_id, at desc);
alter table public.checks enable row level security;

create policy "read own checks" on public.checks for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "add own checks" on public.checks for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "change own checks" on public.checks for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "delete own checks" on public.checks for delete to authenticated
  using ((select auth.uid()) = user_id);

-- the server sets updated_at; each person keeps at most 100 saved checks
create function private.touch_updated_at() returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
create trigger user_state_touch before insert or update on public.user_state
  for each row execute function private.touch_updated_at();

create function private.trim_checks() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.checks c
   where c.user_id = new.user_id
     and c.id not in (select k.id from public.checks k where k.user_id = new.user_id order by k.at desc limit 100);
  return null;
end $$;
create trigger checks_trim after insert on public.checks
  for each row execute function private.trim_checks();

grant select, insert, update, delete on public.user_state, public.checks to authenticated;
revoke all on public.user_state, public.checks from anon;

-- ---------- daily prices from Alpaca ----------

create table public.tracked_symbols (
  symbol text primary key check (symbol ~ '^[A-Z][A-Z0-9]{0,6}([.-][A-Z]{1,2})?$'),
  kind text not null default 'share' check (kind in ('share', 'fund', 'watch')),
  added_at timestamptz not null default now()
);
alter table public.tracked_symbols enable row level security;
create policy "anyone can read tracked symbols" on public.tracked_symbols for select to anon, authenticated using (true);

create table public.daily_closes (
  symbol text not null,
  day date not null,
  close double precision not null check (close > 0),
  primary key (symbol, day)
);
create index daily_closes_day on public.daily_closes (day);
alter table public.daily_closes enable row level security;
create policy "anyone can read prices" on public.daily_closes for select to anon, authenticated using (true);

create table public.price_runs (
  id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  ok boolean,
  feed text,
  symbols integer,
  rows integer,
  first_day date,
  last_day date,
  missing text[],
  message text
);
alter table public.price_runs enable row level security;
create policy "anyone can see finished runs" on public.price_runs for select to anon, authenticated using (ok is true);

grant select on public.tracked_symbols, public.daily_closes, public.price_runs to anon, authenticated;
revoke insert, update, delete, truncate on public.tracked_symbols, public.daily_closes, public.price_runs from anon, authenticated;

-- What the page asks for: every close since a day, grouped by share, plus when and where from.
-- { updated, source, bars: { "AAPL": [["2026-12-18", 271.2], ...], ... } }
create function public.closes_since(since date)
returns jsonb
language sql stable security invoker set search_path = ''
as $$
  with run as (
    select finished_at, feed from public.price_runs where ok is true order by finished_at desc limit 1
  ), rows as (
    select symbol, jsonb_agg(jsonb_build_array(to_char(day, 'YYYY-MM-DD'), close) order by day) as bars
      from public.daily_closes
     where day >= greatest(since, current_date - 400)
     group by symbol
  )
  select jsonb_build_object(
    'updated', (select to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') from run),
    'source', (select 'Alpaca (' || case when feed = 'sip' then 'all US exchanges' else 'IEX exchange' end || ')' from run),
    'bars', coalesce((select jsonb_object_agg(symbol, bars) from rows), '{}'::jsonb)
  );
$$;
grant execute on function public.closes_since(date) to anon, authenticated;

-- ---------- the daily job ----------
-- pg_cron calls private.request_price_update(), which leaves a one-time token and calls the
-- update-prices Edge Function with it. The function only runs for a fresh, unused token, so
-- nobody else can make it spend your Alpaca calls. The project's URL is kept in Vault as
-- 'project_url' (see SUPABASE.md).

create table private.run_tokens (
  token uuid primary key,
  created_at timestamptz not null default now()
);

create function private.request_price_update(days integer default 60)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  tok uuid := gen_random_uuid();
  base text;
  req bigint;
begin
  select decrypted_secret into base from vault.decrypted_secrets where name = 'project_url';
  if base is null then
    raise exception 'Add the project URL to Vault as project_url first (see SUPABASE.md)';
  end if;
  delete from private.run_tokens where created_at < now() - interval '1 hour';
  insert into private.run_tokens (token) values (tok);
  select net.http_post(
    url := rtrim(base, '/') || '/functions/v1/update-prices',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-run-token', tok::text),
    body := jsonb_build_object('days', days),
    timeout_milliseconds := 150000
  ) into req;
  return req;
end $$;
revoke all on function private.request_price_update(integer) from public, anon, authenticated;

-- the Edge Function (with the secret key) spends a token: true once, false ever after
create function public.claim_run_token(t uuid)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare n integer;
begin
  delete from private.run_tokens where token = t and created_at > now() - interval '10 minutes';
  get diagnostics n = row_count;
  return n = 1;
end $$;
revoke all on function public.claim_run_token(uuid) from public, anon, authenticated;
grant execute on function public.claim_run_token(uuid) to service_role;

-- weekdays at 21:40 UTC: 4:40 pm in New York in winter, 5:40 pm in summer, after every close is final
-- (8:40 am the next morning in Sydney and Melbourne in summer)
select cron.schedule('update-prices', '40 21 * * 1-5', $$ select private.request_price_update(); $$);
