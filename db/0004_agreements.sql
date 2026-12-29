-- 同意了哪個版本的隱私權告知與服務條款。約定見 CONTRACT.md「同意說明與條款」。
-- 在 0003 之後套用，再部署新程式；舊程式在這一份上照常。回復用 db/rollback/0004_agreements.sql，要比 0003 的先執行。
--
-- 套用方式同 0001：資料庫擁有者執行一次，整份一個交易（檔內不寫 begin/commit）：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/0004_agreements.sql
--
-- 只存版本（那份文字的雜湊），不存文字。哪個版本是現行的由網站的設定決定，資料庫不知道。

create table ow.agreements (
  account_id uuid not null references ow.accounts (id),
  privacy text not null check (privacy ~ '^[A-Za-z0-9_-]{43}$'),
  terms text not null check (terms ~ '^[A-Za-z0-9_-]{43}$'),
  created_at timestamptz not null default now(),
  -- 同一組只有一列，留著第一次的時間
  primary key (account_id, privacy, terms)
);

-- 只加不改，連擁有者也擋；防的是誤刪，擁有者刻意設 ow.deleting 或停用觸發器仍繞得過。只有 ow.delete_account() 正在刪的那個帳號可以刪
create function ow.keep_agreement() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' and old.account_id::text = current_setting('ow.deleting', true) then return old; end if;
  raise exception 'append_only';
end $$;
create trigger keep_agreement before update or truncate on ow.agreements for each statement execute function ow.keep_agreement();
create trigger keep_rows before delete on ow.agreements for each row execute function ow.keep_agreement();

-- ── 刪除帳號：和 0002 一樣，多刪同意的紀錄 ──
create or replace function ow.delete_account() returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
declare
  v_me uuid := ow.me();
  v_order uuid;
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

  delete from ow.pay_links where account_id = v_me;
  delete from ow.pay_barcode_checks where account_id = v_me;
  delete from ow.logins where account_id = v_me;
  -- 同意的紀錄平常誰都刪不掉；只在這一句放行這個帳號的
  perform set_config('ow.deleting', v_me::text, true);
  delete from ow.agreements where account_id = v_me;
  perform set_config('ow.deleting', '', true);
  delete from ow.credits where account_id = v_me;
  delete from ow.interviews where account_id = v_me;
  delete from ow.audit where account_id = v_me;
  -- 訂單留下：編號、金額、狀態、時間、綠界編號、發票號碼。Email 與手機條碼只有還沒開好發票的才留，開好就清掉。
  for v_order in update ow.orders set account_id = null where account_id = v_me returning id loop
    perform ow.pay_forget(v_order);
  end loop;
  delete from ow.accounts where id = v_me;
  insert into ow.audit (action) values ('delete');
end
$$;

-- ── 權限 ──
-- 網站只能看自己的、加自己的，時間由資料庫填。其他身分（管理、收款、營運）都沒有
alter table ow.agreements enable row level security;
revoke all on function ow.keep_agreement() from public;
grant select, insert (account_id, privacy, terms) on ow.agreements to ow_app;
create policy app_read on ow.agreements for select to ow_app using (account_id = (select ow.me()));
create policy app_add on ow.agreements for insert to ow_app with check (account_id = (select ow.me()));
