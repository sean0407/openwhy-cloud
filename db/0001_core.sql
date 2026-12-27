-- 帳號、登入、場次、費用、付款關聯、稽核。約定見 CONTRACT.md「資料表」。
--
-- 套用方式：用資料庫擁有者執行一次，整份一個交易，任何一句失敗就全部退回：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/0001_core.sql
-- 檔內不寫 begin/commit，因為測試用的驅動程式不允許；所以上面兩個參數不能省。
--
-- 角色一定要用這裡的 SQL 建，不要從 Neon 後台或 API 建：那樣建的角色屬於 neon_superuser，會繞過 RLS。
-- 角色已存在時會失敗，這是故意的，不能沿用來路不明的角色。
-- 建好後另外用 SQL 開放連線：alter role ow_app login password '…'（ow_admin 同）。密碼不進這個檔案。

create role ow_app nologin;
create role ow_admin nologin;

create schema ow;
grant usage on schema ow to ow_app, ow_admin;

-- 沒有人需要暫存物件，收回後就不能拿來頂替正式的名稱。
-- 執行的人不是資料庫擁有者時，revoke 只會警告而不會失敗，所以要再查一次。
do $$
begin
  execute format('revoke temporary on database %I from public', current_database());
  if has_database_privilege('ow_app', current_database(), 'TEMPORARY')
    or has_database_privilege('ow_admin', current_database(), 'TEMPORARY') then
    raise exception 'could not revoke TEMPORARY on database %, run this as its owner', current_database();
  end if;
end
$$;

-- ── 資料表 ──
-- 外鍵都不寫 on delete：刪除只走 ow.delete_account()，漏掉哪張表就會失敗，不會默默留下資料。
-- 外鍵也讓「正在刪除的帳號」不會同時被寫入新的列。

create table ow.accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  google_sub text not null unique,
  disabled_at timestamptz,
  created_at timestamptz not null default now()
);

create table ow.logins (
  refresh_hash text primary key,
  account_id uuid not null references ow.accounts (id),
  family uuid not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index on ow.logins (account_id, family);

create table ow.interviews (
  id uuid not null,
  account_id uuid not null references ow.accounts (id),
  kind text not null check (kind in ('interview', 'practice', 'prep')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  charged_at timestamptz,
  primary key (account_id, id)
);

create table ow.credits (
  id bigint generated always as identity primary key,
  account_id uuid not null references ow.accounts (id),
  delta integer not null check (delta <> 0),
  interview_id uuid,
  created_at timestamptz not null default now(),
  unique (account_id, interview_id),
  -- 同一交易裡要先寫這張再改 interviews：和刪除帳號一樣先鎖帳號，才不會互相卡死
  foreign key (account_id, interview_id) references ow.interviews (account_id, id),
  check (interview_id is null or delta = -1)
);

create table ow.spend (
  account_id uuid not null references ow.accounts (id),
  day date not null,
  micros bigint not null check (micros >= 0),
  updated_at timestamptz not null default now(),
  primary key (account_id, day)
);
create index on ow.spend (day);

-- 已刪除帳號的費用，只剩每天的總數。少了它，刪除帳號會讓全站當天的費用變少，上限就擋不住。
create table ow.deleted_spend (
  day date primary key,
  micros bigint not null check (micros >= 0)
);

create table ow.orders (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references ow.accounts (id),
  created_at timestamptz not null default now()
);
create index on ow.orders (account_id);

create table ow.audit (
  id bigint generated always as identity primary key,
  account_id uuid references ow.accounts (id),
  action text not null check (action in ('login', 'logout', 'disable', 'delete', 'charge', 'admin')),
  created_at timestamptz not null default now()
);
create index on ow.audit (account_id);

-- ── 函式 ──
-- 一律 search_path = pg_catalog, pg_temp，ow 的名稱寫全。pg_temp 一定要寫在最後：
-- 沒寫（包括設成空字串）時，Postgres 會最先找暫存的型別，呼叫的人就能用同名型別混進自己的程式。

-- 交易結束後 app.me 會變成空字串而不是 null，兩種都算沒有身分。
create function ow.me() returns uuid
language sql stable set search_path = pg_catalog, pg_temp
as $$ select nullif(current_setting('app.me', true), '')::uuid $$;

-- 找到或建立 Google 使用者的帳號。停用的也會回傳，由呼叫的人看 disabled_at 拒絕。
create function ow.sign_in(p_google_sub text, p_email text)
returns table (id uuid, email text, disabled_at timestamptz)
language sql security definer set search_path = pg_catalog, pg_temp
as $$
  insert into ow.accounts as a (google_sub, email) values (p_google_sub, p_email)
  on conflict (google_sub) do update set email = excluded.email
  returning a.id, a.email, a.disabled_at
$$;

-- 作廢的也會回傳：呼叫的人要靠它發現舊 refresh 被重用。created_at 是發出時間，90 天期限由呼叫的人判斷。
create function ow.find_login(p_refresh_hash text)
returns table (account_id uuid, email text, family uuid, created_at timestamptz, revoked_at timestamptz, disabled_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select a.id, a.email, l.family, l.created_at, l.revoked_at, a.disabled_at
  from ow.logins l join ow.accounts a on a.id = l.account_id
  where l.refresh_hash = p_refresh_hash
$$;

create function ow.spend_total(p_day date) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select (coalesce((select sum(s.micros) from ow.spend s where s.day = p_day), 0)
        + coalesce((select d.micros from ow.deleted_spend d where d.day = p_day), 0))::bigint
$$;

-- 帳號刪除後才到的費用，記進 settle 那一天（台灣日期）。只收今天與昨天：補寫可能跨過午夜，但不能改到更早的總數。
create function ow.add_deleted_spend(p_day date, p_micros bigint) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
declare
  v_today date := (now() at time zone 'Asia/Taipei')::date;
begin
  if p_day is null or p_day not in (v_today, v_today - 1) then
    raise exception 'day must be today or yesterday' using errcode = 'invalid_parameter_value';
  end if;
  if p_micros is null or p_micros < 0 then
    raise exception 'micros must not be negative' using errcode = 'invalid_parameter_value';
  end if;
  insert into ow.deleted_spend as d (day, micros) values (p_day, p_micros)
  on conflict (day) do update set micros = d.micros + excluded.micros;
end
$$;

-- 刪除 app.me 那個帳號。已經刪掉的再刪一次不算錯，也不多留紀錄。
create function ow.delete_account() returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
declare
  v_me uuid := ow.me();
begin
  if v_me is null then
    raise exception 'app.me is not set' using errcode = 'insufficient_privilege';
  end if;

  -- 先鎖帳號：等進行中的寫入做完，之後的寫入會被外鍵擋下。
  perform 1 from ow.accounts where id = v_me for update;
  if not found then
    return;
  end if;

  -- 從實際刪掉的列加總：更新費用不會鎖帳號，先讀再刪會漏掉中間才提交的金額。
  with gone as (delete from ow.spend s where s.account_id = v_me returning s.day, s.micros)
  insert into ow.deleted_spend as d (day, micros)
    select gone.day, gone.micros from gone order by gone.day
    on conflict (day) do update set micros = d.micros + excluded.micros;

  delete from ow.logins where account_id = v_me;
  delete from ow.credits where account_id = v_me;
  delete from ow.interviews where account_id = v_me;
  delete from ow.audit where account_id = v_me;
  -- 付款加欄位時，依法不必留的欄位也要在這裡清空。
  update ow.orders set account_id = null where account_id = v_me;
  delete from ow.accounts where id = v_me;
  insert into ow.audit (action) values ('delete');
end
$$;

revoke all on all functions in schema ow from public;
grant execute on function ow.me(), ow.sign_in(text, text), ow.find_login(text), ow.add_deleted_spend(date, bigint) to ow_app;
grant execute on function ow.spend_total(date), ow.delete_account() to ow_app, ow_admin;

-- ── RLS ──
-- 不用 force：上面的 security definer 函式以擁有者執行，要看得到所有列。

alter table ow.accounts enable row level security;
alter table ow.logins enable row level security;
alter table ow.interviews enable row level security;
alter table ow.credits enable row level security;
alter table ow.spend enable row level security;
alter table ow.deleted_spend enable row level security;
alter table ow.orders enable row level security;
alter table ow.audit enable row level security;

-- 網站：只有自己的列，只能改列出的欄位。
grant select on ow.accounts, ow.logins, ow.interviews, ow.credits, ow.spend, ow.orders to ow_app;
grant insert on ow.logins, ow.interviews, ow.spend to ow_app;
grant insert (account_id, delta, interview_id) on ow.credits to ow_app;
grant insert (account_id, action) on ow.audit to ow_app;
grant update (revoked_at) on ow.logins to ow_app;
grant update (ended_at, charged_at) on ow.interviews to ow_app;
grant update (micros, updated_at) on ow.spend to ow_app;

create policy app_read on ow.accounts for select to ow_app using (id = (select ow.me()));

create policy app_read on ow.logins for select to ow_app using (account_id = (select ow.me()));
create policy app_add on ow.logins for insert to ow_app with check (account_id = (select ow.me()));
-- 作廢是單向的：已作廢的列改不到，不能復活。
create policy app_revoke on ow.logins for update to ow_app
  using (account_id = (select ow.me()) and revoked_at is null)
  with check (account_id = (select ow.me()));

create policy app_read on ow.interviews for select to ow_app using (account_id = (select ow.me()));
create policy app_add on ow.interviews for insert to ow_app with check (account_id = (select ow.me()));
create policy app_change on ow.interviews for update to ow_app
  using (account_id = (select ow.me())) with check (account_id = (select ow.me()));

create policy app_read on ow.credits for select to ow_app using (account_id = (select ow.me()));
create policy app_charge on ow.credits for insert to ow_app
  with check (account_id = (select ow.me()) and delta = -1 and interview_id is not null);

create policy app_read on ow.spend for select to ow_app using (account_id = (select ow.me()));
create policy app_add on ow.spend for insert to ow_app with check (account_id = (select ow.me()));
create policy app_change on ow.spend for update to ow_app
  using (account_id = (select ow.me())) with check (account_id = (select ow.me()));

create policy app_read on ow.orders for select to ow_app using (account_id = (select ow.me()));

create policy app_add on ow.audit for insert to ow_app
  with check (account_id = (select ow.me()) and action in ('login', 'logout', 'charge'));

-- 管理指令：看得到全部；能停用、登出裝置、加場次、留紀錄。場次帳和稽核一樣只加不改。
grant select on all tables in schema ow to ow_admin;
grant update (disabled_at) on ow.accounts to ow_admin;
grant update (revoked_at) on ow.logins to ow_admin;
grant insert (account_id, delta) on ow.credits to ow_admin;
grant insert (account_id, action) on ow.audit to ow_admin;

create policy admin_all on ow.accounts to ow_admin using (true);
create policy admin_all on ow.logins to ow_admin using (true);
create policy admin_all on ow.interviews to ow_admin using (true);
create policy admin_all on ow.credits to ow_admin using (true);
create policy admin_all on ow.spend to ow_admin using (true);
create policy admin_all on ow.deleted_spend to ow_admin using (true);
create policy admin_all on ow.orders to ow_admin using (true);
create policy admin_read on ow.audit for select to ow_admin using (true);
create policy admin_add on ow.audit for insert to ow_admin with check (action in ('disable', 'admin'));
