-- 回復 db/0003_ops.sql，資料庫回到只套過 0001、0002 的樣子。套過 0004 的要先回復 0004；這一份要比 0002 的先執行：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/rollback/0003_ops.sql
-- 先把網站換回不用 0003 的版本：新程式讀不到停止開關，全站物件重新讀取會一直失敗。
-- 有任何一筆操作紀錄就拒絕，什麼都不動：誰退了款、停了誰，紀錄不能丟，之後只能往前改。沒有紀錄就代表沒有人用工具動過開關與帳號。
-- 營運人員的登入不會刪，只是叫不到這些函式。

lock table ow.ops_log, ow.ops_switches in access exclusive mode;
do $$ begin
  -- 換回舊的 ow.delete_account 之後，同意過的人會刪不了帳號
  if to_regclass('ow.agreements') is not null then raise exception '要先回復 0004_agreements，才能回復 0003_ops'; end if;
  if exists (select 1 from ow.ops_log) then raise exception '已經有操作紀錄，不能回復 0003_ops'; end if;
end $$;

-- 0001 與 0002 的原文
create or replace function ow.sign_in(p_google_sub text, p_email text)
returns table (id uuid, email text, disabled_at timestamptz)
language sql security definer set search_path = pg_catalog, pg_temp
as $$
  insert into ow.accounts as a (google_sub, email) values (p_google_sub, p_email)
  on conflict (google_sub) do update set email = excluded.email
  returning a.id, a.email, a.disabled_at
$$;

create or replace function ow.pay_refund_block(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; v_held bigint; v_used bigint; v_before bigint; v_left bigint;
begin
  if not exists (select 1 from ow.accounts where id = ow.me() and disabled_at is null) then return 'signed_out'; end if;
  select * into o from ow.orders where id = p_order and account_id = ow.me();
  if not found then return 'not_found'; end if;
  if o.status <> 'paid' then return 'refund_state'; end if;
  if (p_now < o.paid_at + interval '168 hours') is not true then return 'refund_late'; end if;
  v_held := ow.pay_held(o.account_id, p_now);
  select count(*) filter (where c.interview_id is not null), coalesce(sum(c.delta), 0),
      coalesce(sum(c.delta) filter (where c.interview_id is null and (c.order_id is null or (p.paid_at, p.id) < (o.paid_at, o.id))), 0)
    into v_used, v_left, v_before from ow.credits c left join ow.orders p on p.id = c.order_id where c.account_id = o.account_id;
  if v_used > v_before or v_left < 1 then return 'refund_used'; end if;
  if v_used + v_held > v_before or v_left - v_held < 1 then return 'refund_open'; end if;
  return null;
end $$;

create or replace function ow.pay_refund(p_order uuid, p_now timestamptz) returns ow.orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; v_no text;
begin
  if ow.me() is null then raise exception 'signed_out'; end if;
  perform pg_advisory_xact_lock(hashtextextended('quota:' || ow.me()::text, 0));
  perform 1 from ow.accounts where id = ow.me() for no key update;
  perform 1 from ow.orders where id = p_order and account_id = ow.me() for no key update;
  v_no := ow.pay_refund_block(p_order, p_now);
  if v_no is not null then raise exception '%', v_no; end if;
  update ow.orders set status = 'refunding', refund_at = p_now, auth_bad_at = null, tries = tries + 1,
    tried_at = case when not exists (select 1 from ow.pay_state where paused_until > p_now) then p_now end where id = p_order returning * into o;
  insert into ow.credits (account_id, delta, order_id) values (o.account_id, -1, o.id);
  -- 整列會回給網站，結案紀錄（營運人員與理由）不能跟著出去
  o.closings := '[]';
  return o;
end $$;

create or replace function ow.pay_note(p_order uuid, p_result text, p_reason text, p_now timestamptz, p_more jsonb default '{}') returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_reason text := btrim(normalize(p_reason, NFKC), E' \t\r\n');
begin
  if p_now is null then raise exception 'pay_mismatch'; end if;
  if (v_reason ~ '[^\s\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]' and length(v_reason) <= 500) is not true then raise exception 'bad_reason'; end if;
  update ow.orders set closings = closings || (jsonb_build_object('at', p_now, 'db_at', now(), 'by', session_user, 'result', p_result, 'reason', v_reason) || p_more) where id = p_order;
end $$;

-- 互相用到：ops_use 用到表的型別，表的檢查用到其他函式
drop function ow.ops_use;
drop table ow.ops_log, ow.ops_switches;
drop function ow.ops_begin, ow.ops_end, ow.ops_account, ow.ops_orders, ow.ops_ai_cost, ow.ops_status, ow.ops_history, ow.ops_refund, ow.ops_set_account, ow.ops_switch,
  ow.ops_accounts_of, ow.ops_target, ow.ops_mask, ow.ops_keep, ow.ops_ticket, ow.ops_reasons, ow.ops_reason_text, ow.switch_on, ow.run_open, ow.pay_refund_why, ow.pay_refund_go;
