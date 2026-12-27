-- 付款：訂單欄位、發票、付款連結、場次帳連到訂單，以及只能執行收款函式的 ow_pay 與人工處理用的 ow_ops。
-- 約定見 CONTRACT.md「付款」。回復用 db/rollback/0002_pay.sql，有任何訂單就會拒絕。
--
-- 套用方式同 0001：資料庫擁有者執行一次，整份一個交易（檔內不寫 begin/commit）：
--   psql --single-transaction -v ON_ERROR_STOP=1 -f db/0002_pay.sql
-- 建好後用 SQL 開放連線：alter role ow_pay login password '…'。ow_ops 不登入，營運人員一人一個只屬於 ow_ops 的帳號。
--
-- 網站（ow_app）只能下單、開始退款，加不了場次，也寫不進付款結果。ow_pay 沒有任何一張表的權限。
-- 整張表清空（TRUNCATE）沒有另外擋：網站、收款、營運、管理四種身分都沒有這個權限，只有資料庫擁有者做得到。
-- 上鎖順序：扣場的帳號鎖（advisory，和 src/quota 同一把）→ 帳號 → 場次帳 → 訂單 → 發票。時間由程式傳入。

create role ow_pay nologin;
create role ow_ops nologin;
grant usage on schema ow to ow_pay, ow_ops;

-- 綠界的 MerchantTradeNo：英數字、最多 20 碼、永遠不重複
create function ow.pay_trade_no() returns text language sql volatile set search_path = pg_catalog, pg_temp as
$$ select 'OW' || upper(left(encode(sha256(uuid_send(gen_random_uuid())), 'hex'), 18)) $$;

-- 一張訂單就是 1 場
alter table ow.orders
  add column trade_no text not null default ow.pay_trade_no() unique check (trade_no ~ '^[A-Za-z0-9]{1,20}$'),
  -- 價格只寫在這裡；改價用新的 SQL 檔改預設值，舊訂單不受影響
  add column amount integer not null default 129 check (amount > 0),
  add column status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'expired', 'refunding', 'refunded')),
  -- 開發票要用。帳號刪除後，只留到發票開好為止
  add column email text check (length(email) <= 80),
  add column carrier text not null default 'ecpay' check (carrier in ('ecpay', 'mobile')),
  add column barcode text check (barcode ~ '^/[0-9A-Z+.-]{7}$'),
  -- 綠界的 TradeNo 與 gwsr（查信用卡明細要用）。長度限制讓卡號放不進 auth_no；銀行授權碼 auth_code 不要存
  add column ecpay_no text unique check (ecpay_no ~ '^[A-Za-z0-9]{1,20}$'),
  add column auth_no text check (auth_no ~ '^[0-9]{1,12}$'),
  -- 綠界說的付款時間，不是收到通知的時間；7 天從這裡算
  add column paid_at timestamptz,
  add column refund_at timestamptz,
  add column refunded_at timestamptz,
  -- 退款時發現授權單號要人確認（授權時間和付款時間對不上，或人補的單號在明細上已經取消或退了）：第一次發現的時間。更正單號或重新按退款時清掉
  add column auth_bad_at timestamptz,
  -- 授權單號是人補的（ow.pay_set_auth），不是綠界給的：明細說已經取消或退了，也不能自動當成退完
  add column auth_by_hand boolean not null default false,
  -- 上一次問綠界或送退款的時間與第幾次：同一筆不會同時送兩次，舊的一次晚回來也認得出來
  add column tried_at timestamptz,
  add column tries integer not null default 0,
  -- 營運動手的紀錄（結案、補授權單號、處理發票），只加不改：[{at, db_at, by, result, reason}]。網站讀不到
  add column closings jsonb not null default '[]',
  add check (barcode is null or carrier = 'mobile'),
  add check (status not in ('paid', 'refunding', 'refunded') or (ecpay_no is not null and paid_at is not null)),
  add check (status <> 'refunding' or refund_at is not null),
  add check (status <> 'refunded' or refunded_at is not null);
create index on ow.orders (status, tried_at);

-- 一張訂單最多一張發票，付款成立時同一個交易建立；開票是之後的事，失敗不影響付款
create table ow.pay_invoices (
  order_id uuid primary key references ow.orders (id),
  -- 綠界的 RelateNumber：不分大小寫、不重複。重試一定用同一個，才不會重開
  relate_no text not null check (relate_no ~ '^[A-Za-z0-9]{1,30}$'),
  -- todo：還沒確定開好；none：退款了，確定沒開過，不用開
  status text not null default 'todo' check (status in ('todo', 'issued', 'void', 'allowance', 'none')),
  number text check (number ~ '^[A-Z]{2}[0-9]{8}$'),
  issued_at timestamptz,
  tries integer not null default 0,
  tried_at timestamptz,
  -- 手機條碼一直開不成，改存綠界載具的時間；下單時選的 carrier 不改
  ecpay_at timestamptz,
  check ((status in ('issued', 'void', 'allowance')) = (number is not null and issued_at is not null))
);
create unique index on ow.pay_invoices (lower(relate_no));

-- 只有一列：排程上次跑完的時間、綠界要求暫停到何時
create table ow.pay_state (
  id boolean primary key default true check (id),
  swept_at timestamptz,
  paused_until timestamptz,
  -- 只有手機條碼驗證被擋：退款與發票照常
  barcode_paused_until timestamptz
);
insert into ow.pay_state default values;

-- 打開付款頁用。只存雜湊。ticket：網址裡的一次性代碼，2 分鐘；session：付款頁的 cookie，30 分鐘，只能買與退自己的
create table ow.pay_links (
  hash text primary key check (length(hash) = 43),
  account_id uuid not null references ow.accounts (id),
  kind text not null check (kind in ('ticket', 'session')),
  expires_at timestamptz not null
);
create index on ow.pay_links (account_id);

-- 每次驗證手機條碼記一筆，只留一小時內的：每個帳號一小時最多 10 次。不存條碼
create table ow.pay_barcode_checks (
  account_id uuid not null references ow.accounts (id),
  at timestamptz not null
);
create index on ow.pay_barcode_checks (account_id, at);

-- 場次帳連到訂單。贈送的、扣場的沒有訂單
alter table ow.credits
  add column order_id uuid references ow.orders (id),
  add check (order_id is null or (interview_id is null and delta in (1, -1)));
create index on ow.credits (order_id);

-- 不管哪個函式寫錯都成立：訂單狀態先改好才能記帳；一張訂單的合計只會是 0 或 1；收回之後餘額不能是負的
create function ow.check_order_credit() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; v_sum bigint;
begin
  select * into o from ow.orders where id = new.order_id for no key update;
  if o.account_id is distinct from new.account_id or o.status <> (case when new.delta < 0 then 'refunding' else 'paid' end) then raise exception 'pay_mismatch'; end if;
  select coalesce(sum(delta), 0) + new.delta into v_sum from ow.credits where order_id = new.order_id;
  if v_sum not in (0, 1) then raise exception 'pay_mismatch'; end if;
  if new.delta < 0 and (select coalesce(sum(delta), 0) + new.delta from ow.credits where account_id = new.account_id) < 0 then raise exception 'refund_used'; end if;
  return new;
end $$;
create trigger check_order_credit before insert on ow.credits for each row when (new.order_id is not null) execute function ow.check_order_credit();

-- 付款紀錄不能刪；下單的內容、綠界的編號、發票號碼存了就不能改。授權單號只有還沒退成、而且同時留下紀錄時能更正（pay_set_auth）。只有帳號、Email、手機條碼可以清成空的
create function ow.keep_payment() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
declare o jsonb; n jsonb; k text;
begin
  if tg_op <> 'UPDATE' then raise exception 'append_only'; end if;
  o := to_jsonb(old); n := to_jsonb(new);
  foreach k in array array['id', 'order_id', 'trade_no', 'amount', 'carrier', 'created_at', 'relate_no'] loop
    if o -> k is distinct from n -> k then raise exception 'append_only'; end if;
  end loop;
  foreach k in array array['ecpay_no', 'number', 'issued_at'] loop
    if o ->> k is not null and o -> k is distinct from n -> k then raise exception 'append_only'; end if;
  end loop;
  foreach k in array array['account_id', 'email', 'barcode'] loop
    if n ->> k is not null and o -> k is distinct from n -> k then raise exception 'append_only'; end if;
  end loop;
  if o ->> 'auth_no' is not null and o -> 'auth_no' is distinct from n -> 'auth_no'
    and (o ->> 'status' in ('paid', 'refunding') and n -> 'closings' -> -1 ->> 'result' = 'auth_no' and n -> 'closings' -> -1 ->> 'auth_no' = n ->> 'auth_no') is not true then raise exception 'append_only'; end if;
  if tg_table_name = 'orders' and (select jsonb_agg(x order by i) from jsonb_array_elements(n -> 'closings') with ordinality c (x, i) where i <= jsonb_array_length(o -> 'closings'))
    is distinct from nullif(o -> 'closings', '[]') then raise exception 'append_only'; end if;
  return new;
end $$;
do $$ declare t text; begin
  foreach t in array array['orders', 'pay_invoices'] loop
    execute format('create trigger keep_payment before update on ow.%I for each row execute function ow.keep_payment()', t);
    execute format('create trigger keep_rows before delete on ow.%I for each statement execute function ow.keep_payment()', t);
  end loop;
end $$;

-- 帳號已經刪除的訂單：用不到 Email 與手機條碼了就清掉。只有還要開發票的才留
create function ow.pay_forget(p_order uuid) returns void language sql volatile set search_path = pg_catalog, pg_temp as $$
  update ow.orders o set email = null, barcode = null where o.id = p_order and o.account_id is null and (o.email is not null or o.barcode is not null)
    and not (o.status in ('paid', 'refunding') and exists (select 1 from ow.pay_invoices v where v.order_id = o.id and v.status = 'todo')) $$;

-- ── 付款連結（給網站） ──

-- 發一個代碼。回到期時間；停用或已刪除丟 signed_out。一個帳號最多留 5 個（代碼與付款頁合計），多的作廢最早到期的
create function ow.pay_link(p_hash text, p_now timestamptz) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_until timestamptz := p_now + interval '2 minutes';
begin
  perform 1 from ow.accounts where id = ow.me() and disabled_at is null for no key update;
  if not found then raise exception 'signed_out'; end if;
  delete from ow.pay_links where account_id = ow.me() and expires_at <= p_now;
  delete from ow.pay_links where hash in (select l.hash from ow.pay_links l where l.account_id = ow.me() order by l.expires_at desc offset 4);
  insert into ow.pay_links (hash, account_id, kind, expires_at) values (p_hash, ow.me(), 'ticket', v_until);
  return v_until;
end $$;
-- 用代碼換付款頁的 cookie。只能成功一次；過期、用過、停用、已刪除都回 false
create function ow.pay_open(p_ticket text, p_session text, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_account uuid;
begin
  -- 先鎖帳號再刪代碼，和刪除帳號的順序一樣，才不會互相卡死
  perform 1 from ow.accounts where id = (select account_id from ow.pay_links where hash = p_ticket) and disabled_at is null for key share;
  if not found then return false; end if;
  delete from ow.pay_links where hash = p_ticket and kind = 'ticket' and expires_at > p_now returning account_id into v_account;
  if not found then return false; end if;
  insert into ow.pay_links (hash, account_id, kind, expires_at) values (p_session, v_account, 'session', p_now + interval '30 minutes');
  return true;
end $$;
-- 這個 cookie 是誰；過期、停用、已刪除就沒有列
create function ow.pay_who(p_session text, p_now timestamptz) returns table (id uuid, email text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id, a.email from ow.pay_links l join ow.accounts a on a.id = l.account_id where l.hash = p_session and l.kind = 'session' and l.expires_at > p_now and a.disabled_at is null $$;

-- ── 下單與退款（給網站） ──

create function ow.pay_start(p_carrier text, p_barcode text, p_now timestamptz) returns ow.orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; v_email text;
begin
  select email into v_email from ow.accounts where id = ow.me() and disabled_at is null for no key update;
  if not found then raise exception 'signed_out'; end if;
  if (p_carrier = 'ecpay' or (p_carrier = 'mobile' and p_barcode ~ '^/[0-9A-Z+.-]{7}$')) is not true then raise exception 'bad_carrier'; end if;
  -- 綠界的發票 Email 最多 80 字，等付了錢才發現就開不出來
  if length(v_email) > 80 then raise exception 'email_too_long'; end if;
  -- 只算最近一小時的：刷卡取消幾次的人等一下就能再買
  if (select count(*) from ow.orders where account_id = ow.me() and status = 'pending' and created_at > p_now - interval '1 hour') >= 5 then raise exception 'too_many_orders'; end if;
  -- 沒付成的（待付款、失敗、逾時合計）一天最多 20 張：排程要一張一張回頭查，一個人不能占滿
  if (select count(*) from ow.orders where account_id = ow.me() and status in ('pending', 'failed', 'expired') and created_at > p_now - interval '24 hours') >= 20 then raise exception 'too_many_orders'; end if;
  -- 排程停了，漏掉的通知補不回、發票也不會開，所以不收新的錢
  if not exists (select 1 from ow.pay_state where swept_at >= p_now - interval '60 minutes') then raise exception 'pay_stopped'; end if;
  insert into ow.orders (account_id, email, carrier, barcode, created_at) values (ow.me(), v_email, p_carrier, case when p_carrier = 'mobile' then p_barcode end, p_now) returning * into o;
  return o;
end $$;

-- 要不要去問綠界這個手機條碼：true 就記一次，提交之後再問；暫停中是 false，不問也不算。一小時內滿 10 次丟 too_many_checks，被擋的不算次數
create function ow.pay_check_barcode(p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from ow.accounts where id = ow.me() and disabled_at is null for no key update;
  if not found then raise exception 'signed_out'; end if;
  if ow.pay_paused(p_now) then return false; end if;
  delete from ow.pay_barcode_checks where account_id = ow.me() and at <= p_now - interval '1 hour';
  if (select count(*) from ow.pay_barcode_checks where account_id = ow.me()) >= 10 then raise exception 'too_many_checks'; end if;
  insert into ow.pay_barcode_checks (account_id, at) values (ow.me(), p_now);
  return true;
end $$;

-- 還沒扣、但可能會扣的 interview 有幾場。資料庫看不到帳號物件記憶體裡在途的題，所以寧可多算：
-- 開場 4 小時內開著的，加上剛結束或剛到期的 10 分鐘（在途的題最久 10 分鐘一定結算）
create function ow.pay_held(p_account uuid, p_now timestamptz) returns bigint language sql stable set search_path = pg_catalog, pg_temp as $$
  select count(*) from ow.interviews i where i.account_id = p_account and i.kind = 'interview'
    and i.started_at > p_now - interval '4 hours 10 minutes' and (i.ended_at is null or i.ended_at > p_now - interval '10 minutes')
    and not exists (select 1 from ow.credits c where c.account_id = i.account_id and c.interview_id = i.id) $$;

-- 這一筆現在為什麼不能退；可以退就是 null。畫面與退款用同一個。
-- 用掉的先算贈送的，再照付款先後算買的；輪到這一筆才算用過。還沒扣的那幾場會占到這一筆，就是 refund_open（之後可能又能退）
create function ow.pay_refund_block(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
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

-- 自己的訂單，新的在前：最近 20 筆，加上所有已付款與退款處理中的（再舊也要列，不然退不了、查不到）。
-- 發票的狀態、號碼、有沒有改存綠界載具一起給，發票那張表網站讀不到
create function ow.pay_orders(p_now timestamptz) returns table (id uuid, trade_no text, status text, created_at timestamptz, paid_at timestamptz, block text, invoice text, number text, carrier_changed boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, o.trade_no, o.status, o.created_at, o.paid_at, ow.pay_refund_block(o.id, p_now), v.status, v.number, v.ecpay_at is not null
    from ow.orders o left join ow.pay_invoices v on v.order_id = o.id where o.account_id = ow.me()
      and (o.status in ('paid', 'refunding') or o.id in (select n.id from ow.orders n where n.account_id = ow.me() order by n.created_at desc, n.id limit 20))
    order by o.created_at desc, o.id $$;

-- 還有沒做完的訂單或發票。付款設定被拿掉時，排程用它決定能不能說做完了；只回有或沒有，所以給網站
create function ow.pay_unfinished() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ow.orders where status in ('pending', 'refunding'))
    or exists (select 1 from ow.pay_invoices v join ow.orders o on o.id = v.order_id where v.status = 'todo' or (v.status = 'issued' and o.status = 'refunded')) $$;

-- 開始退款：先拿扣場的帳號鎖（開場、扣場都要拿同一把），再檢查、收回場次。提交之後才去問綠界。回傳的 tries 是這一次的號碼；
-- tried_at 是空的代表綠界要求暫停中，這次不要送，留給排程
create function ow.pay_refund(p_order uuid, p_now timestamptz) returns ow.orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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

-- ── 以下只給 ow_pay ──

-- 付款成立（通知或查詢都用它）。重複送回 false，不多加，但授權單號原本是空的就補上（退款要用）；金額、編號對不上丟 pay_mismatch。停用的帳號照加：錢已經收了。
-- 帳號已經刪除：場次沒有地方加，直接變成退款處理中，由排程把錢退回去
create function ow.pay_paid(p_trade_no text, p_amount integer, p_ecpay_no text, p_auth_no text, p_paid_at timestamptz, p_now timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders;
begin
  perform 1 from ow.accounts where id = (select account_id from ow.orders where trade_no = p_trade_no) for no key update;
  select * into o from ow.orders where trade_no = p_trade_no for no key update;
  if not found or p_amount is distinct from o.amount or p_ecpay_no is null or p_paid_at is null or p_now is null
    or (o.ecpay_no is not null and o.ecpay_no <> p_ecpay_no) then raise exception 'pay_mismatch'; end if;
  if o.status in ('paid', 'refunding', 'refunded') then
    if o.auth_no is null and p_auth_no is not null then update ow.orders set auth_no = p_auth_no where id = o.id; end if;
    return false;
  end if;
  update ow.orders set status = case when o.account_id is null then 'refunding' else 'paid' end, refund_at = case when o.account_id is null then p_now end,
    ecpay_no = p_ecpay_no, auth_no = p_auth_no, paid_at = p_paid_at, tried_at = null where id = o.id;
  if o.account_id is not null then insert into ow.credits (account_id, delta, order_id) values (o.account_id, 1, o.id); end if;
  insert into ow.pay_invoices (order_id, relate_no) values (o.id, o.trade_no);
  return true;
end $$;
-- 沒付成：failed，或下單滿一天的 expired。只動待付款的；之後真的付了，pay_paid 照樣成立
create function ow.pay_unpaid(p_trade_no text, p_status text, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if (p_status in ('failed', 'expired')) is not true then raise exception 'pay_mismatch'; end if;
  update ow.orders set status = p_status where trade_no = p_trade_no and status = 'pending' and (p_status = 'failed' or created_at <= p_now - interval '1 day');
  return found;
end $$;
-- 排程：領一筆該問綠界的，沒有就 0 列。分三類領，待付款再多也不會擋到別類：refund 退款處理中的，每 10 分鐘；
-- pending 待付款的，下單一小時內每 10 分鐘、之後每小時；late 下單 7 天內失敗或逾時的，每 12 小時（可能其實付了）。
-- 同一類裡最久沒問的先。鎖著的跳過，不等。綠界要求暫停時一律不給。不回 Email、手機條碼與帳號
create function ow.pay_next(p_now timestamptz, p_kind text) returns table (id uuid, trade_no text, amount integer, status text, ecpay_no text, auth_no text, auth_by_hand boolean, tries integer, created_at timestamptz, paid_at timestamptz)
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update ow.orders u set tried_at = p_now, tries = u.tries + 1 where u.id = (
    select o.id from ow.orders o where not exists (select 1 from ow.pay_state where paused_until > p_now)
        and case p_kind when 'refund' then o.status = 'refunding' when 'pending' then o.status = 'pending'
          when 'late' then o.status in ('failed', 'expired') and o.created_at > p_now - interval '7 days' else false end
        and coalesce(o.tried_at, o.created_at) <= p_now - case when p_kind = 'late' then interval '12 hours'
          when p_kind = 'pending' and o.created_at <= p_now - interval '1 hour' then interval '1 hour' else interval '10 minutes' end
      -- late 按帳號輪流：最久沒輪到的帳號先，同一個帳號裡最久沒查的先。已刪除的帳號合起來算一個
      order by case when p_kind = 'late' then (select max(s.tried_at) from ow.orders s where s.account_id is not distinct from o.account_id
          and s.status in ('failed', 'expired') and s.created_at > p_now - interval '7 days') end nulls first,
        coalesce(o.tried_at, o.created_at) limit 1 for no key update skip locked)
    returning u.id, u.trade_no, u.amount, u.status, u.ecpay_no, u.auth_no, u.auth_by_hand, u.tries, u.created_at, u.paid_at $$;
-- 現在不能驗證手機條碼：綠界要求全部暫停，或只有條碼驗證被擋。開發票時要再驗證一次的，送出前也要先看
create function ow.pay_paused(p_now timestamptz) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ow.pay_state where paused_until > p_now or barcode_paused_until > p_now) $$;
-- 退款時發現授權單號是別筆的：記下第一次的時間，pay_stuck 馬上列出。p_tries 不是最後一次就不記（回 false）：舊的一次晚回來時，單號可能已經更正
create function ow.pay_auth_bad(p_order uuid, p_tries integer, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ow.orders set auth_bad_at = p_now where id = p_order and status = 'refunding' and tries = p_tries and auth_bad_at is null;
  return found;
end $$;
-- 退款完成。沒送過發票的就不用開；送過的（不管有沒有開成）留給 pay_invoice_next
create function ow.pay_refunded(p_order uuid, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_status text;
begin
  select status into v_status from ow.orders where id = p_order for no key update;
  if v_status = 'refunded' then return false; end if;
  if v_status is distinct from 'refunding' then raise exception 'refund_state'; end if;
  update ow.orders set status = 'refunded', refunded_at = p_now, tried_at = null where id = p_order;
  update ow.pay_invoices set status = 'none' where order_id = p_order and status = 'todo' and tries = 0;
  perform ow.pay_forget(p_order);
  return true;
end $$;
-- 綠界明確拒絕而且確定一毛都沒退：場次加回來。p_tries 不是最後一次就不做（回 false）：舊的一次晚回來時，新的一次可能正在退。
-- 帳號已經刪除的也不做：場次沒有地方加，錢一定要退，留在處理中給排程與人工
create function ow.pay_refund_failed(p_order uuid, p_tries integer) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders;
begin
  perform 1 from ow.accounts where id = (select account_id from ow.orders where id = p_order) for no key update;
  select * into o from ow.orders where id = p_order for no key update;
  if not found or o.status <> 'refunding' or o.tries is distinct from p_tries or o.account_id is null then return false; end if;
  update ow.orders set status = 'paid', tried_at = null where id = o.id;
  insert into ow.credits (account_id, delta, order_id) values (o.account_id, 1, o.id);
  return true;
end $$;
-- 排程：領一張該處理的發票。work 是 issue（開）或 cancel（訂單已退款：作廢或折讓）。
-- tries 大於 1，或 cancel 而 number 是空的：上次可能其實開好了，先用 relate_no 查。退款還沒有結果的不領。連續失敗就隔久一點，最多約 3 小時
create function ow.pay_invoice_next(p_now timestamptz) returns table (order_id uuid, work text, relate_no text, tries integer, number text, issued_at timestamptz, amount integer, carrier text, barcode text, email text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare o ow.orders; i ow.pay_invoices;
begin
  if exists (select 1 from ow.pay_state s where s.paused_until > p_now) then return; end if;
  -- 訂單也一起鎖：剛好在退款就跳過
  select v.* into i from ow.pay_invoices v join ow.orders p on p.id = v.order_id
    where ((v.status = 'todo' and p.status in ('paid', 'refunded')) or (v.status = 'issued' and p.status = 'refunded'))
      and (v.tried_at is null or v.tried_at <= p_now - interval '10 minutes' * power(2, least(greatest(v.tries, 1) - 1, 4)))
    order by v.tried_at nulls first, p.paid_at limit 1 for no key update of p, v skip locked;
  if not found then return; end if;
  update ow.pay_invoices v set tried_at = p_now, tries = v.tries + 1 where v.order_id = i.order_id returning v.* into i;
  select * into o from ow.orders p where p.id = i.order_id;
  return query select o.id, case o.status when 'paid' then 'issue' else 'cancel' end, i.relate_no, i.tries, i.number, i.issued_at, o.amount,
    case when i.ecpay_at is null then o.carrier else 'ecpay' end, case when i.ecpay_at is null then o.barcode end, o.email;
end $$;
-- 手機條碼一直開不成：之後改存綠界載具，馬上可以再領。自訂編號與 tries 不變，所以下次還是會先查有沒有開過。只收最後一次的回報
create function ow.pay_invoice_to_ecpay(p_order uuid, p_tries integer, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from ow.orders where id = p_order and carrier = 'mobile' for no key update;
  if not found or p_now is null then return false; end if;
  update ow.pay_invoices set ecpay_at = p_now, tried_at = null where order_id = p_order and status = 'todo' and ecpay_at is null and tries = p_tries;
  return found;
end $$;
-- 記發票結果：issued 要帶號碼與開立時間；void、allowance 只能是已開立而且已退款的；none（查過確定沒開）只收最後一次的回報
create function ow.pay_invoice_done(p_order uuid, p_tries integer, p_status text, p_number text, p_issued_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i ow.pay_invoices; v_refunded boolean;
begin
  -- 先鎖訂單：和退款完成同時發生時，才看得到最新的狀態
  select status = 'refunded' into v_refunded from ow.orders where id = p_order for no key update;
  select * into i from ow.pay_invoices where order_id = p_order for no key update;
  if not found or p_status is null then raise exception 'pay_mismatch'; end if;
  if p_status = 'issued' then
    if p_number is null or p_issued_at is null or (i.number is not null and i.number <> p_number) then raise exception 'pay_mismatch'; end if;
    if i.number is not null then return false; end if;
    -- 之後要作廢的話從頭算
    update ow.pay_invoices set status = 'issued', number = p_number, issued_at = p_issued_at, tries = 0, tried_at = null where order_id = p_order;
  elsif p_status in ('void', 'allowance') then
    if i.status = p_status then return false; end if;
    if i.status <> 'issued' or not v_refunded then raise exception 'pay_mismatch'; end if;
    update ow.pay_invoices set status = p_status where order_id = p_order;
  elsif p_status = 'none' then
    if i.status <> 'todo' or not v_refunded or i.tries is distinct from p_tries then return false; end if;
    update ow.pay_invoices set status = 'none' where order_id = p_order;
  else raise exception 'pay_mismatch'; end if;
  perform ow.pay_forget(p_order);
  return true;
end $$;
-- 排程跑完了；超過 60 分鐘沒有記到，pay_start 就不收新訂單。
-- 順便清掉用不到的 Email 與手機條碼：發票開好而且過了 7 天退款期，或退款與發票都處理完，或沒付成而且下單滿 30 天（排程只補查 7 天內的）
create function ow.pay_swept(p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update ow.orders set email = null, barcode = null where id in (
    select o.id from ow.orders o left join ow.pay_invoices v on v.order_id = o.id where (o.email is not null or o.barcode is not null)
      and ((o.status = 'paid' and v.status = 'issued' and o.paid_at <= p_now - interval '168 hours') or (o.status = 'refunded' and v.status in ('void', 'allowance', 'none')) or (o.status in ('failed', 'expired') and o.created_at <= p_now - interval '30 days'))
    for no key update of o skip locked);
  delete from ow.pay_barcode_checks where at <= p_now - interval '1 hour';
  update ow.pay_state set swept_at = p_now $$;
-- 綠界回 403：30 分鐘內 pay_next 與 pay_invoice_next 都不給工作。每筆自己的重試時間不動
create function ow.pay_pause(p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update ow.pay_state set paused_until = p_now + interval '30 minutes' $$;
-- 驗證手機條碼時綠界回 403：只停條碼驗證
create function ow.pay_pause_barcode(p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update ow.pay_state set barcode_paused_until = p_now + interval '30 minutes' $$;

-- 給排程與營運：卡滿 24 小時的退款（refund）與該開、該作廢的發票（invoice），以及授權單號有問題的退款（auth）：找了 1 小時還沒有的，或查到是別筆的（馬上列）。
-- 只有訂單編號，沒有帳號與個資
create function ow.pay_stuck(p_now timestamptz) returns table (kind text, trade_no text, since timestamptz) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.kind, x.trade_no, x.since from (
    select case when o.auth_no is null or o.auth_bad_at is not null then 'auth' else 'refund' end, o.trade_no, coalesce(o.auth_bad_at, o.refund_at),
      case when o.auth_bad_at is not null then interval '0' when o.auth_no is null then interval '1 hour' else interval '24 hours' end from ow.orders o where o.status = 'refunding'
    union all
    select 'invoice', o.trade_no, case o.status when 'paid' then o.paid_at else o.refunded_at end, interval '24 hours' from ow.pay_invoices v join ow.orders o on o.id = v.order_id
      where (v.status = 'todo' and o.status in ('paid', 'refunded')) or (v.status = 'issued' and o.status = 'refunded')
  ) x (kind, trade_no, since, wait) where x.since <= p_now - x.wait order by x.since $$;

-- 營運動手都要有理由，連同時間、帳號、做了什麼記進訂單。
-- p_now 是營運人員自己填的（填晚一點就能跳過 5 分鐘），所以另外記資料庫的時間 db_at，亂填看得出來
create function ow.pay_note(p_order uuid, p_result text, p_reason text, p_now timestamptz, p_more jsonb default '{}') returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_reason text := btrim(normalize(p_reason, NFKC), E' \t\r\n');
begin
  if p_now is null then raise exception 'pay_mismatch'; end if;
  if (v_reason ~ '[^\s\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]' and length(v_reason) <= 500) is not true then raise exception 'bad_reason'; end if;
  update ow.orders set closings = closings || (jsonb_build_object('at', p_now, 'db_at', now(), 'by', session_user, 'result', p_result, 'reason', v_reason) || p_more) where id = p_order;
end $$;
-- 只給營運：人到綠界後台看過，確定錢退了（true）或一毛都沒退（false，場次加回來）。
-- 剛被領走的不給結：那一次可能正在送，結成「沒退」之後又退成功，場次和錢就都給了。帳號已刪除的不能結成沒退
create function ow.pay_close_refund(p_trade_no text, p_refunded boolean, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders;
begin
  if p_refunded is null or p_now is null then raise exception 'pay_mismatch'; end if;
  perform 1 from ow.accounts where id = (select account_id from ow.orders where trade_no = p_trade_no) for no key update;
  select * into o from ow.orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  if o.status <> 'refunding' then raise exception 'refund_state'; end if;
  if o.tried_at > p_now - interval '5 minutes' then raise exception 'refund_busy'; end if;
  if o.account_id is null and not p_refunded then raise exception 'account_gone'; end if;
  perform ow.pay_note(o.id, case when p_refunded then 'refunded' else 'not_refunded' end, p_reason, p_now);
  if p_refunded then perform ow.pay_refunded(o.id, p_now); else perform ow.pay_refund_failed(o.id, o.tries); end if;
end $$;
-- 只給營運：把後台看到的授權單號補上去，退款由排程接著做。人補的填錯了、還沒退成，可以再執行一次更正；綠界給的不能改。
-- 別張訂單已經有的單號不收（前面補零的算同一個），不然會把別張的退款看成這一張的。auth_no 不加唯一索引：綠界回重複的值時，付款還是要記得進去
create function ow.pay_set_auth(p_trade_no text, p_auth_no text, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders;
begin
  if (p_auth_no ~ '^[0-9]{1,12}$') is not true then raise exception 'pay_mismatch'; end if;
  -- 兩個人同時把同一個單號填進兩張訂單：一個一個來，後面的才看得到前面的
  perform pg_advisory_xact_lock(hashtextextended('pay_set_auth', 0));
  select * into o from ow.orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  -- 原本是空的才能由人補，所以有補過的紀錄，現在的單號就是人填的
  if o.status not in ('paid', 'refunding') or (o.auth_no is not null and not o.closings @> '[{"result": "auth_no"}]') then raise exception 'auth_state'; end if;
  -- 正拿舊的單號去問或退：等那一次結束，不然舊單號的結果會算到更正後的這一張
  if o.auth_no is not null and o.status = 'refunding' and o.tried_at > p_now - interval '5 minutes' then raise exception 'refund_busy'; end if;
  if exists (select 1 from ow.orders where id <> o.id and ltrim(auth_no, '0') = ltrim(p_auth_no, '0')) then raise exception 'auth_taken'; end if;
  perform ow.pay_note(o.id, 'auth_no', p_reason, p_now, jsonb_build_object('auth_no', p_auth_no));
  update ow.orders set auth_no = p_auth_no, auth_by_hand = true, auth_bad_at = null where id = o.id;
end $$;
-- 只給營運：這張發票改存綠界載具，由排程重開
create function ow.pay_invoice_ecpay(p_trade_no text, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; i ow.pay_invoices;
begin
  select * into o from ow.orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  select * into i from ow.pay_invoices where order_id = o.id for no key update;
  if i.tried_at > p_now - interval '5 minutes' then raise exception 'invoice_busy'; end if;
  perform ow.pay_note(o.id, 'invoice_ecpay', p_reason, p_now);
  if (o.status = 'paid' and ow.pay_invoice_to_ecpay(o.id, i.tries, p_now)) is not true then raise exception 'invoice_state'; end if;
end $$;
-- 只給營運：已經在綠界後台自己開好（issued，要帶號碼與開立時間）、作廢（void）或折讓（allowance），排程不要再做
create function ow.pay_invoice_by_hand(p_trade_no text, p_status text, p_number text, p_issued_at timestamptz, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o ow.orders; i ow.pay_invoices;
begin
  if (p_status in ('issued', 'void', 'allowance')) is not true then raise exception 'pay_mismatch'; end if;
  select * into o from ow.orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  select * into i from ow.pay_invoices where order_id = o.id for no key update;
  if i.tried_at > p_now - interval '5 minutes' then raise exception 'invoice_busy'; end if;
  if (i.status = case when p_status = 'issued' then 'todo' else 'issued' end and (p_status = 'issued' or o.status = 'refunded')) is not true then raise exception 'invoice_state'; end if;
  perform ow.pay_note(o.id, 'invoice_' || p_status, p_reason, p_now);
  perform ow.pay_invoice_done(o.id, i.tries, p_status, p_number, p_issued_at);
end $$;

-- ── 刪除帳號：和 0001 一樣，多了付款連結與訂單要清的欄位 ──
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

-- ── 權限 ──
alter table ow.pay_invoices enable row level security;
alter table ow.pay_state enable row level security;
alter table ow.pay_links enable row level security;
alter table ow.pay_barcode_checks enable row level security;

revoke all on all functions in schema ow from public;
-- 網站讀得到自己的訂單，但讀不到結案紀錄；一欄都寫不進
revoke select on ow.orders from ow_app;
grant select (id, account_id, trade_no, amount, status, carrier, created_at, paid_at, refund_at, refunded_at) on ow.orders to ow_app;
grant select on ow.pay_invoices, ow.pay_state to ow_admin;
create policy admin_all on ow.pay_invoices to ow_admin using (true);
create policy admin_all on ow.pay_state to ow_admin using (true);

grant execute on function ow.pay_link(text, timestamptz), ow.pay_open(text, text, timestamptz), ow.pay_who(text, timestamptz),
  ow.pay_check_barcode(timestamptz), ow.pay_start(text, text, timestamptz), ow.pay_refund_block(uuid, timestamptz), ow.pay_orders(timestamptz), ow.pay_unfinished(), ow.pay_refund(uuid, timestamptz) to ow_app;
grant execute on function ow.pay_paid(text, integer, text, text, timestamptz, timestamptz), ow.pay_unpaid(text, text, timestamptz), ow.pay_next(timestamptz, text), ow.pay_paused(timestamptz), ow.pay_auth_bad(uuid, integer, timestamptz), ow.pay_refunded(uuid, timestamptz),
  ow.pay_refund_failed(uuid, integer), ow.pay_invoice_next(timestamptz), ow.pay_invoice_done(uuid, integer, text, text, timestamptz), ow.pay_invoice_to_ecpay(uuid, integer, timestamptz),
  ow.pay_swept(timestamptz), ow.pay_pause(timestamptz), ow.pay_pause_barcode(timestamptz), ow.pay_stuck(timestamptz) to ow_pay;
grant execute on function ow.pay_stuck(timestamptz), ow.pay_close_refund(text, boolean, text, timestamptz), ow.pay_set_auth(text, text, text, timestamptz),
  ow.pay_invoice_ecpay(text, text, timestamptz), ow.pay_invoice_by_hand(text, text, text, timestamptz, text, timestamptz) to ow_ops;
