-- 回復 db/0002_pay.sql，資料庫回到只套過 0001 的樣子：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/rollback/0002_pay.sql
-- 只給「套用了但還沒有人下單」時用。有任何一張訂單就拒絕，什麼都不動：待付款、失敗、逾時的也算，
-- 它們之後仍可能付成，訂單編號丟了就對不到錢。那時要改回去，請另外寫新的 SQL 檔，保留付款紀錄。
-- 執行前先關掉付款（拿掉 ECPAY_ 設定）。ow_ops 的個人帳號不會刪，只是失去權限。

-- 先鎖住，檢查之後才不會有新訂單
lock table ow.accounts, ow.credits, ow.orders, ow.pay_invoices in access exclusive mode;
do $$ begin
  -- 換回舊的 ow.delete_account 之後，同意過的人會刪不了帳號
  if to_regclass('ow.agreements') is not null then raise exception '要先回復 0004_agreements，才能回復 0002_pay'; end if;
  if exists (select 1 from ow.orders) or exists (select 1 from ow.pay_invoices) or exists (select 1 from ow.credits where order_id is not null) then
    raise exception '已經有訂單或付款紀錄，不能回復 0002_pay';
  end if;
end $$;

-- 0001 的原文
create or replace function ow.delete_account() returns void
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

drop trigger check_order_credit on ow.credits;
drop trigger keep_payment on ow.orders;
drop trigger keep_rows on ow.orders;
drop table ow.pay_links, ow.pay_barcode_checks, ow.pay_invoices, ow.pay_state;
drop function ow.pay_link, ow.pay_open, ow.pay_who, ow.pay_start, ow.pay_orders, ow.pay_refund, ow.pay_refund_block, ow.pay_held,
  ow.pay_paid, ow.pay_unpaid, ow.pay_next, ow.pay_refunded, ow.pay_refund_failed, ow.pay_invoice_next, ow.pay_invoice_done,
  ow.pay_swept, ow.pay_pause, ow.pay_stuck, ow.pay_close_refund, ow.pay_forget, ow.check_order_credit, ow.keep_payment,
  ow.pay_unfinished, ow.pay_paused, ow.pay_invoice_to_ecpay, ow.pay_note, ow.pay_set_auth, ow.pay_invoice_ecpay, ow.pay_invoice_by_hand, ow.pay_check_barcode, ow.pay_pause_barcode,
  ow.pay_auth_bad;

alter table ow.credits drop column order_id;
-- 只用到這些欄位的檢查與索引會一起消失
alter table ow.orders
  drop column trade_no, drop column amount, drop column status, drop column email, drop column carrier, drop column barcode,
  drop column ecpay_no, drop column auth_no, drop column paid_at, drop column refund_at, drop column refunded_at,
  drop column tried_at, drop column tries, drop column closings, drop column auth_bad_at, drop column auth_by_hand;
drop function ow.pay_trade_no;

-- 逐欄的權限換回 0001 的整張表
revoke select on ow.orders from ow_app;
grant select on ow.orders to ow_app;

revoke usage on schema ow from ow_pay, ow_ops;
drop role ow_pay;
drop role ow_ops;
