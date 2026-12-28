-- 營運工具：操作紀錄、代為退款、停用帳號、AI 費用、停止開關。約定見 CONTRACT.md「營運工具」。
-- 在 0002 之後套用，再部署新程式；舊程式在這一份上照常。回復用 db/rollback/0003_ops.sql，要比 0002 的先執行。
--
-- 套用方式同 0001：資料庫擁有者執行一次，整份一個交易（檔內不寫 begin/commit）：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/0003_ops.sql
-- 營運人員一人一個登入：create role <名稱> login noinherit password '…'; grant ow_ops to <名稱>;
--
-- ow_ops 沒有任何資料表的權限。這裡給它的每個函式，都要先有一筆已經提交的紀錄（ops_begin）才會做事。

-- 理由只收固定代碼，沒有自由文字：操作紀錄永遠刪不掉，寫了人名，帳號刪除之後還會在。認不得的動作一個都沒有。
-- 要改清單，scripts/ops.ts 的 REASON、REASONS 與 CONTRACT.md 一起改
create function ow.ops_reasons(p_action text) returns text[] language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_action in ('account', 'account.reveal', 'orders', 'orders.reveal', 'ai-cost', 'status', 'stuck', 'log') then array['customer_request', 'investigate', 'security', 'legal', 'other']
    when p_action = 'refund' then array['customer_request', 'duplicate', 'our_error', 'legal', 'other']
    when p_action = 'account.stop' then array['customer_request', 'abuse', 'security', 'legal', 'other']
    when p_action = 'account.start' then array['customer_request', 'our_error', 'resolved', 'legal', 'other']
    when p_action = 'ai.stop' then array['maintenance', 'cost', 'abuse', 'security', 'legal', 'other']
    when p_action = 'signup.stop' then array['maintenance', 'abuse', 'security', 'legal', 'other']
    when p_action in ('ai.start', 'signup.start') then array['resolved', 'maintenance', 'our_error', 'restored', 'other']
    when p_action = 'invoice-ecpay' then array['barcode_invalid', 'ecpay_checked', 'customer_request', 'our_error', 'other']
    when p_action in ('close-refund', 'set-auth', 'invoice-hand') then array['ecpay_checked', 'customer_request', 'duplicate', 'our_error', 'restored', 'legal', 'other']
    else array[]::text[] end $$;
-- 代碼的句子，寫進訂單的處理紀錄。不認得的是空的
create function ow.ops_reason_text(p_code text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case p_code when 'customer_request' then '客戶要求' when 'duplicate' then '重複付款' when 'our_error' then '我們弄錯了' when 'abuse' then '濫用' when 'security' then '資安問題'
    when 'maintenance' then '維護' when 'cost' then 'AI 費用異常' when 'legal' then '法律要求' when 'resolved' then '問題已經處理好' when 'investigate' then '查問題' when 'ecpay_checked' then '已經在綠界後台核對過'
    when 'barcode_invalid' then '手機條碼不能用' when 'restored' then '還原後照紀錄補記' when 'other' then '其他' end $$;
-- 內部單號：要有數字，而且數字合計少於 8 個，免得貼到電話
create function ow.ops_ticket(p text) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select p ~ '^[A-Za-z0-9-]{1,32}$' and length(regexp_replace(p, '[^0-9]', '', 'g')) between 1 and 7 $$;

-- 誰、何時、哪一筆、理由、結果。一次兩列：開頭（code 是空的）與結果。只有開頭：做到一半斷了，要去查。
-- 每一欄都只收固定格式，沒有自由文字，連資料庫擁有者也寫不進去
create table ow.ops_log (
  id bigint generated always as identity primary key,
  run uuid not null,
  at timestamptz not null default clock_timestamp(),
  who text not null default session_user check (who ~ '^[A-Za-z0-9_-]{1,63}$'),
  -- 哪個交易寫的：開頭要先提交，同一個交易裡不能接著做
  in_tx xid8 not null default pg_current_xact_id(),
  action text not null check (action in ('account', 'account.reveal', 'orders', 'orders.reveal', 'ai-cost', 'status', 'stuck', 'log', 'refund', 'account.stop', 'account.start',
    'ai.stop', 'ai.start', 'signup.stop', 'signup.start', 'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand')),
  -- 訂單編號、帳號編號、日期範圍、開關名稱、unknown、multiple
  target text check (target ~ '^[A-Za-z0-9.-]{1,40}$'),
  reason text,
  ticket text check (ow.ops_ticket(ticket)),
  code text check (code ~ '^[A-Za-z0-9_]{1,40}$'),
  check (reason is null or reason = any (ow.ops_reasons(action)))
);
create unique index ops_log_one_begin on ow.ops_log (run) where code is null;
create unique index ops_log_one_end on ow.ops_log (run) where code is not null;
alter table ow.ops_log enable row level security;
create function ow.ops_keep() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$ begin raise exception 'append_only'; end $$;
create trigger ops_keep before update or delete or truncate on ow.ops_log for each statement execute function ow.ops_keep();

-- 停止開關，全站兩列。少了哪一列，那一個就算停止
create table ow.ops_switches (
  name text primary key check (name in ('ai', 'signup')),
  stopped boolean not null,
  changed_at timestamptz,
  changed_by text
);
insert into ow.ops_switches (name, stopped) values ('ai', false), ('signup', false);
alter table ow.ops_switches enable row level security;
create function ow.switch_on(p_name text) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select not stopped from ow.ops_switches where name = p_name), false) $$;
-- 網站用來確認工具連的是同一個資料庫：這裡有這一次的開頭、10 分鐘內、還沒有結果。run 是剛剛隨機產生的，別的資料庫不會有
create function ow.run_open(p_run uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ow.ops_log where run = p_run and code is null and at >= clock_timestamp() - interval '10 minutes')
    and not exists (select 1 from ow.ops_log where run = p_run and code is not null) $$;

-- 找到或建立 Google 使用者的帳號。停用的也會回傳，由呼叫的人看 disabled_at 拒絕。先看有沒有帳號，再看開關：停止註冊時舊的人照常
create or replace function ow.sign_in(p_google_sub text, p_email text)
returns table (id uuid, email text, disabled_at timestamptz)
language plpgsql security definer set search_path = pg_catalog, pg_temp
as $$
#variable_conflict use_column
begin
  return query update ow.accounts a set email = p_email where a.google_sub = p_google_sub returning a.id, a.email, a.disabled_at;
  if found then return; end if;
  if not ow.switch_on('signup') then raise exception 'signup_stopped'; end if;
  return query insert into ow.accounts as a (google_sub, email) values (p_google_sub, p_email)
    on conflict (google_sub) do update set email = excluded.email
    returning a.id, a.email, a.disabled_at;
end $$;

-- ── 退款的規則只有一份：0002 的內容拆成不看是誰的 pay_refund_why 與 pay_refund_go，網站與營運共用 ──

-- 這一筆現在為什麼不能退；可以退就是 null。
-- 用掉的先算贈送的，再照付款先後算買的；輪到這一筆才算用過。還沒扣的那幾場會占到這一筆，就是 refund_open（之後可能又能退）
create function ow.pay_refund_why(p_order uuid, p_now timestamptz) returns text language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; v_held bigint; v_used bigint; v_before bigint; v_left bigint;
begin
  select * into o from ow.orders where id = p_order;
  if not found then return 'not_found'; end if;
  -- 只有營運會遇到：帳號刪除時場次已經作廢，沒有東西可以收回
  if o.account_id is null then return 'account_gone'; end if;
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
create or replace function ow.pay_refund_block(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from ow.accounts where id = ow.me() and disabled_at is null) then return 'signed_out'; end if;
  if not exists (select 1 from ow.orders where id = p_order and account_id = ow.me()) then return 'not_found'; end if;
  return ow.pay_refund_why(p_order, p_now);
end $$;
-- 先拿扣場的帳號鎖（開場、扣場都要拿同一把），再檢查、收回場次。回傳的 tries 是這一次的號碼。
-- tried_at 是空的代表這次不要送，留給排程：綠界要求暫停中，或營運代為退款（p_ops，營運的電腦沒有綠界的金鑰）
create function ow.pay_refund_go(p_order uuid, p_account uuid, p_now timestamptz, p_ops boolean) returns ow.orders language plpgsql set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; v_no text;
begin
  perform pg_advisory_xact_lock(hashtextextended('quota:' || p_account::text, 0));
  perform 1 from ow.accounts where id = p_account for no key update;
  perform 1 from ow.orders where id = p_order and account_id = p_account for no key update;
  v_no := case when p_ops then ow.pay_refund_why(p_order, p_now) else ow.pay_refund_block(p_order, p_now) end;
  if v_no is not null then raise exception '%', v_no; end if;
  update ow.orders set status = 'refunding', refund_at = p_now, auth_bad_at = null, tries = tries + 1,
    tried_at = case when not p_ops and not exists (select 1 from ow.pay_state where paused_until > p_now) then p_now end where id = p_order returning * into o;
  insert into ow.credits (account_id, delta, order_id) values (o.account_id, -1, o.id);
  -- 整列會回給網站，結案紀錄（營運人員與理由）不能跟著出去
  o.closings := '[]';
  return o;
end $$;
create or replace function ow.pay_refund(p_order uuid, p_now timestamptz) returns ow.orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ow.me() is null then raise exception 'signed_out'; end if;
  return ow.pay_refund_go(p_order, ow.me(), p_now, false);
end $$;

-- 營運動手都要有理由，連同時間、帳號、做了什麼記進訂單。理由給代碼，存的是固定的句子。
-- p_now 是營運人員自己填的（填晚一點就能跳過 5 分鐘），所以另外記資料庫的時間 db_at，亂填看得出來
create or replace function ow.pay_note(p_order uuid, p_result text, p_reason text, p_now timestamptz, p_more jsonb default '{}') returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_reason text := ow.ops_reason_text(p_reason);
begin
  if p_now is null then raise exception 'pay_mismatch'; end if;
  if v_reason is null then raise exception 'reason_code'; end if;
  update ow.orders set closings = closings || (jsonb_build_object('at', p_now, 'db_at', now(), 'by', session_user, 'result', p_result, 'reason', v_reason) || p_more) where id = p_order;
end $$;

-- ── 紀錄 ──

-- 帳號編號、訂單編號或 Email → 帳號。Email 不分大小寫，可能不只一個
create function ow.ops_accounts_of(p_key text) returns setof uuid language sql stable set search_path = pg_catalog, pg_temp as $$
  select a.id from ow.accounts a where a.id::text = lower(p_key) or lower(a.email) = lower(p_key) or a.id = (select o.account_id from ow.orders o where o.trade_no = p_key) $$;
-- 要記進紀錄的對象：對得到的才記，Email 換成帳號編號，其他一律 unknown，不留原文
create function ow.ops_target(p text) returns text language sql stable set search_path = pg_catalog, pg_temp as $$
  select case when p is null then null
    when p in ('ai', 'signup') or p ~ '^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$' or exists (select 1 from ow.orders where trade_no = p) then p
    else (select case count(*) when 0 then 'unknown' when 1 then min(a::text) else 'multiple' end from ow.ops_accounts_of(p) a) end $$;

-- 動手前先叫這個，提交之後才做事：之後不管失敗還是斷線，都已經有紀錄。理由或單號不能用時也記一筆，code 說原因，不存那段內容，那個 run 不能再用。
-- 會改資料的與看完整個資的一定要理由
create function ow.ops_begin(p_action text, p_target text, p_reason text, p_ticket text) returns table (run uuid, code text) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_target text := ow.ops_target(btrim(p_target));
begin
  run := gen_random_uuid();
  if (p_reason = any (ow.ops_reasons(p_action))) is not true and not (p_reason is null and p_action in ('account', 'orders', 'ai-cost', 'status', 'stuck', 'log')) then code := 'reason_code';
  elsif not ow.ops_ticket(p_ticket) then code := 'bad_ticket';
  end if;
  insert into ow.ops_log (run, action, target, reason, ticket) values (run, p_action, v_target, case when code is null then p_reason end, case when code is null then p_ticket end);
  if code is not null then insert into ow.ops_log (run, action, target, code) values (run, p_action, v_target, code); end if;
  return next;
end $$;
-- 是我開的、已經提交、10 分鐘內、還沒結束，而且動作與對象都相同，才能做。同一筆同時用兩次，後到的會等，再被擋
create function ow.ops_use(p_run uuid, p_actions text[], p_target text) returns ow.ops_log language plpgsql set search_path = pg_catalog, pg_temp as $$
declare l ow.ops_log;
begin
  select * into l from ow.ops_log where run = p_run and code is null for update;
  if not found or l.who <> session_user or l.in_tx = pg_current_xact_id() or l.at < clock_timestamp() - interval '10 minutes'
    or (l.action = any (p_actions)) is not true or l.target is distinct from ow.ops_target(btrim(p_target)) then raise exception 'ops_run'; end if;
  -- 要另外查一次：等鎖的時候，前一個可能剛做完
  if exists (select 1 from ow.ops_log where run = p_run and code is not null) then raise exception 'ops_run'; end if;
  return l;
end $$;
-- 記結果：done、preview 或失敗的代碼。已經記過回 false。
-- 先鎖開頭那一列（和 ops_use 鎖的同一列）：斷線之後動作可能還在資料庫裡跑，等它結束才知道有沒有做。5 秒等不到就丟錯，什麼都不記，叫的人要說「不確定」
create function ow.ops_end(p_run uuid, p_code text) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
begin
  perform 1 from ow.ops_log where run = p_run and code is null and who = session_user for update;
  if not found then return false; end if;
  insert into ow.ops_log (run, action, target, code)
    select run, action, target, case when p_code ~ '^[A-Za-z0-9_]{1,40}$' then p_code else 'unavailable' end from ow.ops_log where run = p_run and code is null
    on conflict do nothing;
  return found;
end $$;

-- ── 查詢 ──

-- 只留第一個字，長度也不透露
create function ow.ops_mask(p text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$ select left(p, 1) || '***' $$;
-- 帳號現況。ai_micros 是今天（台灣）的 AI 費用。完整的 Email 要用 account.reveal 開始
create function ow.ops_account(p_run uuid, p_key text) returns table (account uuid, email text, created_at timestamptz, disabled_at timestamptz, interviews_left bigint, ai_micros bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare v_full boolean := (ow.ops_use(p_run, array['account', 'account.reveal', 'account.stop', 'account.start'], p_key)).action = 'account.reveal';
begin
  return query select a.id, case when v_full then a.email else ow.ops_mask(a.email) end, a.created_at, a.disabled_at,
      (select coalesce(sum(c.delta), 0) from ow.credits c where c.account_id = a.id),
      coalesce((select s.micros from ow.spend s where s.account_id = a.id and s.day = (now() at time zone 'Asia/Taipei')::date), 0)
    from ow.accounts a where a.id in (select ow.ops_accounts_of(btrim(p_key))) order by a.created_at desc, a.id;
end $$;
-- 訂單，新的在前，最多 50 筆。用訂單編號找的只有那一張。帳號已刪除的沒有 Email；從不回手機條碼。refund_block 空的就是可以退
create function ow.ops_orders(p_run uuid, p_key text) returns table (trade_no text, account uuid, email text, amount integer, status text, created_at timestamptz, paid_at timestamptz, refund_at timestamptz, refunded_at timestamptz,
  invoice text, invoice_number text, refund_block text, closings jsonb)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare v_key text := btrim(p_key); v_full boolean := (ow.ops_use(p_run, array['orders', 'orders.reveal', 'refund', 'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand'], p_key)).action = 'orders.reveal';
  v_one boolean := exists (select 1 from ow.orders where trade_no = v_key);
begin
  return query select o.trade_no, o.account_id, case when v_full then a.email else ow.ops_mask(a.email) end, o.amount, o.status, o.created_at, o.paid_at, o.refund_at, o.refunded_at,
      v.status, v.number, ow.pay_refund_why(o.id, now()), case when v_full then o.closings end
    from ow.orders o left join ow.accounts a on a.id = o.account_id left join ow.pay_invoices v on v.order_id = o.id
    where case when v_one then o.trade_no = v_key else o.account_id in (select ow.ops_accounts_of(v_key)) end order by o.created_at desc, o.id limit 50;
end $$;
-- AI 費用，最多 92 天。account 是空的：那一天全站的（含已刪除的帳號）；day 是空的：這段期間用最多的 20 個帳號
create function ow.ops_ai_cost(p_run uuid, p_from date, p_to date) returns table (day date, account uuid, micros bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  if (p_from <= p_to and p_to - p_from < 92) is not true then raise exception 'bad_range'; end if;
  perform ow.ops_use(p_run, array['ai-cost'], to_char(p_from, 'YYYY-MM-DD') || '..' || to_char(p_to, 'YYYY-MM-DD'));
  return query select x.day, null::uuid, sum(x.micros)::bigint from (select s.day, s.micros from ow.spend s union all select d.day, d.micros from ow.deleted_spend d) x
    where x.day between p_from and p_to group by x.day order by x.day;
  return query select null::date, s.account_id, sum(s.micros)::bigint from ow.spend s where s.day between p_from and p_to group by s.account_id order by 3 desc, 2 limit 20;
end $$;
-- 兩個開關在資料庫裡的設定
create function ow.ops_status(p_run uuid) returns table (name text, stopped boolean, changed_at timestamptz, changed_by text) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare v_action text := (select l.action from ow.ops_log l where l.run = p_run and l.code is null);
begin
  perform ow.ops_use(p_run, array['status', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start'], case when v_action <> 'status' then split_part(v_action, '.', 1) end);
  return query select n.name, not ow.switch_on(n.name), s.changed_at, s.changed_by from unnest(array['ai', 'signup']) n (name) left join ow.ops_switches s on s.name = n.name order by 1;
end $$;
-- 操作紀錄，新的在前，最多 500 筆，不含這一次。code 是空的：開始了但沒有結果
create function ow.ops_history(p_run uuid, p_limit integer) returns table (at timestamptz, who text, action text, target text, reason text, ticket text, code text) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  perform ow.ops_use(p_run, array['log'], null);
  return query select b.at, b.who, b.action, b.target, b.reason, b.ticket, e.code from ow.ops_log b left join ow.ops_log e on e.run = b.run and e.code is not null
    where b.code is null and b.run <> p_run order by b.id desc limit least(greatest(coalesce(p_limit, 50), 1), 500);
end $$;

-- ── 以下會改資料。時間用資料庫自己的，不收外面給的：不然改個時間就能退 7 天以前的 ──

-- 退款、處理紀錄和 done 在同一個交易
create function ow.ops_refund(p_run uuid, p_trade_no text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare l ow.ops_log := ow.ops_use(p_run, array['refund'], p_trade_no); o ow.orders;
begin
  select * into o from ow.orders where trade_no = p_trade_no;
  if not found then raise exception 'not_found'; end if;
  perform ow.pay_refund_go(o.id, o.account_id, now(), true);
  perform ow.pay_note(o.id, 'refund', l.reason, now());
  perform ow.ops_end(p_run, 'done');
end $$;
-- 停用或恢復帳號，回帳號編號。只收帳號編號或訂單編號。已經是那樣就不多記稽核、不改時間。網站 reload 成功才算做完，所以這裡不記結果
create function ow.ops_set_account(p_run uuid, p_key text, p_active boolean) returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_id uuid; v_off timestamptz;
begin
  perform ow.ops_use(p_run, array[case when p_active then 'account.start' when not p_active then 'account.stop' end], p_key);
  select a.id, a.disabled_at into v_id, v_off from ow.accounts a
    where a.id::text = lower(p_key) or a.id = (select o.account_id from ow.orders o where o.trade_no = p_key) for no key update;
  if not found then raise exception 'not_found'; end if;
  if (v_off is null) <> p_active then
    update ow.accounts set disabled_at = case when not p_active then now() end where id = v_id;
    insert into ow.audit (account_id, action) values (v_id, case when p_active then 'admin' else 'disable' end);
  end if;
  return v_id;
end $$;
-- 停止或恢復。已經是那樣也算成功，不改時間。AI 要網站重讀才算做完，所以這裡不記結果
create function ow.ops_switch(p_run uuid, p_name text, p_stopped boolean) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform ow.ops_use(p_run, array[p_name || case when p_stopped then '.stop' when not p_stopped then '.start' end], p_name);
  insert into ow.ops_switches as s (name, stopped, changed_at, changed_by) values (p_name, p_stopped, clock_timestamp(), session_user)
    on conflict (name) do update set stopped = excluded.stopped, changed_at = excluded.changed_at, changed_by = excluded.changed_by where s.stopped <> excluded.stopped;
end $$;

-- ── 權限 ──
revoke all on all functions in schema ow from public;
grant execute on function ow.switch_on(text), ow.run_open(uuid) to ow_app;
grant execute on function ow.ops_begin(text, text, text, text), ow.ops_end(uuid, text), ow.ops_account(uuid, text), ow.ops_orders(uuid, text), ow.ops_ai_cost(uuid, date, date), ow.ops_status(uuid),
  ow.ops_history(uuid, integer), ow.ops_refund(uuid, text), ow.ops_set_account(uuid, text, boolean), ow.ops_switch(uuid, text, boolean) to ow_ops;
