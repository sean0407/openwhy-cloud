-- 回復 db/0004_agreements.sql，資料庫回到只套過 0001 到 0003 的樣子。要比 0003 的先執行：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/rollback/0004_agreements.sql
-- 先把網站換回不用 0004 的版本：新程式沒有這張表，同意與開新的一場都會回 503。
-- 有任何一筆同意就拒絕，什麼都不動：誰同意過什麼，紀錄不能丟。舊程式在 0004 上照常，那時不用回復。

-- 先鎖住，檢查之後才不會有新的
lock table ow.agreements in access exclusive mode;
do $$ begin
  if exists (select 1 from ow.agreements) then raise exception '已經有同意的紀錄，不能回復 0004_agreements'; end if;
end $$;

-- 0002 的原文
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

drop table ow.agreements;
drop function ow.keep_agreement;
