// 營運工具的資料庫那一半：誰能叫、先留紀錄才能做、紀錄放不進個資、退款只有一份規則。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { account, audits, check, clean, denied, need, operator, ops, raises, ROLLBACK, type Operator } from './kit.ts';
import type { World } from '../join/kit.ts';

const NEW = ['ops_account', 'ops_ai_cost', 'ops_begin', 'ops_end', 'ops_history', 'ops_orders', 'ops_refund', 'ops_set_account', 'ops_status', 'ops_switch'];
const OLD = ['pay_close_refund', 'pay_invoice_by_hand', 'pay_invoice_ecpay', 'pay_set_auth', 'pay_stuck'];
/** 和 CONTRACT.md 的表一樣 */
const LOOK = ['customer_request', 'investigate', 'security', 'legal', 'other'], HAND = ['ecpay_checked', 'customer_request', 'duplicate', 'our_error', 'restored', 'legal', 'other'], ON = ['resolved', 'maintenance', 'our_error', 'restored', 'other'];
const REASONS: Record<string, string[]> = {
  account: LOOK, 'account.reveal': LOOK, orders: LOOK, 'orders.reveal': LOOK, 'ai-cost': LOOK, status: LOOK, stuck: LOOK, log: LOOK,
  refund: ['customer_request', 'duplicate', 'our_error', 'legal', 'other'],
  'account.stop': ['customer_request', 'abuse', 'security', 'legal', 'other'], 'account.start': ['customer_request', 'our_error', 'resolved', 'legal', 'other'],
  'ai.stop': ['maintenance', 'cost', 'abuse', 'security', 'legal', 'other'], 'signup.stop': ['maintenance', 'abuse', 'security', 'legal', 'other'], 'ai.start': ON, 'signup.start': ON,
  'invoice-ecpay': ['barcode_invalid', 'ecpay_checked', 'customer_request', 'our_error', 'other'], 'close-refund': HAND, 'set-auth': HAND, 'invoice-hand': HAND,
};
const TEXT: Record<string, string> = {
  customer_request: '客戶要求', duplicate: '重複付款', our_error: '我們弄錯了', abuse: '濫用', security: '資安問題', maintenance: '維護', cost: 'AI 費用異常', legal: '法律要求', resolved: '問題已經處理好',
  investigate: '查問題', ecpay_checked: '已經在綠界後台核對過', barcode_invalid: '手機條碼不能用', restored: '還原後照紀錄補記', other: '其他',
};
/** 開頭記好、另一個交易做 */
async function act(o: Operator, action: string, target: string | null, reason: string | null, sql: string, ...params: unknown[]) {
  const b = await o.begin(action, target, reason);
  assert.equal(b.code, null);
  return { run: b.run, rows: await o.call(sql, [b.run, ...params]) };
}
const refund = (o: Operator, no: string) => act(o, 'refund', no, 'customer_request', 'select ow.ops_refund($1, $2)', no);

ops('ow_ops 沒有任何資料表權限，只叫得到列出來的函式；其他身分一個營運函式都叫不到', async (w, o) => {
  const can = async (role: string) => (await w.root`select p.proname from pg_proc p where p.pronamespace = 'ow'::regnamespace and has_function_privilege(${role}, p.oid, 'execute') order by 1`).map((r) => r.proname as string);
  assert.deepEqual(await can('ow_ops'), [...NEW, ...OLD].sort());
  const site = await can('ow_app');
  assert.ok(site.includes('switch_on'));
  for (const role of ['ow_app', 'ow_pay', 'ow_admin']) assert.deepEqual((await can(role)).filter((f) => f.startsWith('ops_')), [], role);
  for (const role of ['ow_pay', 'ow_admin', 'ow_ops']) assert.ok(!(await can(role)).includes('switch_on'), role);
  const tables = await w.root`select c.relname, r.role, c.relrowsecurity as rls, has_table_privilege(r.role, c.oid, 'select,insert,update,delete,truncate') or has_any_column_privilege(r.role, c.oid, 'select,insert,update') as yes
    from pg_class c, unnest(array['ow_ops', 'ow_app', 'ow_pay', 'ow_admin']) r (role) where c.relnamespace = 'ow'::regnamespace and c.relkind = 'r'`;
  assert.deepEqual(tables.filter((r) => r.yes && (r.role === 'ow_ops' || String(r.relname).startsWith('ops_'))), []);
  assert.deepEqual([...new Set(tables.filter((r) => !r.rls).map((r) => r.relname))], []);
  await denied(o.call('select * from ow.accounts'));
}, 'db');

ops('0003 之後每個函式的 search_path 都固定，擁有者不是超級使用者', async (w) => {
  const bad = await w.root`select proname from pg_proc p join pg_roles r on r.oid = p.proowner where pronamespace = 'ow'::regnamespace
    and (r.rolsuper or not coalesce(proconfig, '{}') @> array['search_path=pg_catalog, pg_temp'])`;
  assert.deepEqual(bad.map((r) => r.proname), []);
}, 'db');

ops('沒有先提交紀錄、別人的、過期的、用過的、動作或對象不同的，都不能做', async (w, o) => {
  const p = await w.signIn(), q = await w.signIn(), t = await w.paid(p), other = await operator(w, 'ow_test_op_b');
  const stop = 'select ow.ops_set_account($1, $2, false)';
  try {
    await raises(o.real.tx(async (x) => { const [b] = await x("select * from ow.ops_begin('account.stop', $1, 'abuse', null)", [p.id]); await x(stop, [b!.run, p.id]); }), 'ops_run');
    await raises(o.call(stop, [randomUUID(), p.id]), 'ops_run');
    const theirs = await other.begin('account.stop', p.id, 'abuse');
    await raises(o.call(stop, [theirs.run, p.id]), 'ops_run');
    const wrong = await o.begin('account.start', p.id, 'resolved');
    await raises(o.call(stop, [wrong.run, p.id]), 'ops_run');
    await raises(o.call('select ow.ops_refund($1, $2)', [wrong.run, t.no]), 'ops_run');
    const mine = await o.begin('account.stop', p.id, 'abuse');
    await raises(o.call(stop, [mine.run, q.id]), 'ops_run');
    await raises(o.call('select ow.ops_set_account($1, $2, true)', [mine.run, p.id]), 'ops_run');
    await w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`update ow.ops_log set at = at - interval '11 minutes' where run = ${mine.run}`; });
    await raises(o.call(stop, [mine.run, p.id]), 'ops_run');
    const ended = await o.begin('account.stop', p.id, 'abuse');
    assert.equal((await o.call('select ow.ops_end($1, $2) as ok', [ended.run, 'preview']))[0]!.ok, true);
    assert.equal((await o.call('select ow.ops_end($1, $2) as ok', [ended.run, 'done']))[0]!.ok, false);
    await raises(o.call(stop, [ended.run, p.id]), 'ops_run');
    // 被拒的那一筆也不能拿來做
    const refused = await o.begin('account.stop', p.id, 'cost');
    assert.equal(refused.code, 'reason_code');
    await raises(o.call(stop, [refused.run, p.id]), 'ops_run');
    // 遮住的查詢不能拿來看完整的，看一個人的不能拿來看別人
    const look = await o.begin('account', p.id);
    await raises(o.call('select * from ow.ops_account($1, $2)', [look.run, q.id]), 'ops_run');
    await raises(o.call('select * from ow.ops_orders($1, $2)', [look.run, p.id]), 'ops_run');
    assert.deepEqual([(await account(w, p)).disabled_at, (await account(w, q)).disabled_at, (await w.order(t)).status], [null, null, 'paid']);
  } finally { await other.real.end(); }
}, 'db');

ops('理由只收每個動作自己的代碼；單號有格式。不對的也留紀錄，不留送來的內容', async (_w, o) => {
  for (const [action, good] of Object.entries(REASONS)) {
    for (const code of Object.keys(TEXT)) assert.equal((await o.begin(action, null, code)).code, good.includes(code) ? null : 'reason_code', `${action} ${code}`);
    assert.equal((await o.begin(action)).code, good === LOOK && !action.endsWith('.reveal') ? null : 'reason_code', `${action} 沒寫理由`);
  }
  for (const text of ['王小明要求', 'other：王小明', 'other ', 'OTHER', '', 'someone@example.com']) assert.equal((await o.begin('refund', null, text)).code, 'reason_code', text);
  for (const good of ['T-1', 'CASE-2027001', 'a1', `${'x'.repeat(31)}1`]) assert.equal((await o.begin('status', null, null, good)).code, null, good);
  for (const bad of ['', 'ABC', '0912345678', '0912-345-678', 'T 1', 'T-1\n', '王1', 'a@b.c1', `${'x'.repeat(32)}1`]) assert.equal((await o.begin('status', null, null, bad)).code, 'bad_ticket', bad);
  await clean(o, '王小明', '0912345678', '0912-345-678', 'someone', 'OTHER');
  const [bad] = (await o.log()).filter((r) => r.code === 'bad_ticket');
  assert.deepEqual([bad!.reason, bad!.ticket], [null, null]);
}, 'db');

ops('紀錄記誰、何時、對象；Email 換成帳號編號，找不到或貼錯的不留原文', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), twin = await w.signIn({ sub: `sub-${randomUUID()}`, email: 'twin@example.com' }), user = { sub: `sub-${randomUUID()}`, email: 'TWIN@example.com' };
  for (const [key, target] of [[p.id, p.id], [p.id.toUpperCase(), p.id], [t.no, t.no], [p.user.email, p.id], [p.user.email.toUpperCase(), p.id], [twin.user.email, twin.id], ['nobody@example.com', 'unknown'], [randomUUID(), 'unknown'], ['0912345678', 'unknown'], ['王小明', 'unknown']] as const) {
    await o.begin('account', key);
    const l = await o.last();
    assert.deepEqual([l.target, l.who, l.action], [target, o.name, 'account'], key);
    assert.ok(Math.abs(Date.now() - l.at.getTime()) < 60_000);
  }
  await w.signIn(user);
  await o.begin('account', 'twin@example.com');
  assert.equal((await o.last()).target, 'multiple');
  await clean(o, p.user.email, p.user.sub, 'example.com', '0912345678', '王小明');
}, 'db');

ops('紀錄只加不改：超級使用者也改不了、刪不掉，每一欄都放不進文字', async (w, o) => {
  await o.begin('status');
  const n = (await o.log()).length;
  for (const sql of ["update ow.ops_log set code = 'done'", 'delete from ow.ops_log', 'truncate ow.ops_log']) await assert.rejects(w.root.unsafe(sql), sql);
  const [open] = await o.log(), good = { run: randomUUID(), who: 'ow_test_op_a', action: 'refund', target: 'OW0123456789ABCDEF01', reason: 'other', ticket: 'T-1', code: null as string | null };
  const add = (r: object) => w.root`insert into ow.ops_log ${w.root({ ...good, run: randomUUID(), ...r })}`;
  await add({});
  for (const bad of [{ action: '退款' }, { target: '王小明' }, { target: 'someone@example.com' }, { target: 'x y' }, { reason: '客人說要退' }, { reason: 'cost' }, { ticket: '王小明' }, { ticket: '0912345678' }, { code: '失敗了' }, { code: 'a b' }]) await assert.rejects(add(bad), JSON.stringify(bad));
  await assert.rejects(add({ run: open!.run }), '同一次有兩個開頭');
  assert.equal((await o.log()).length, n + 1);
}, 'db');

ops('結果代碼不是固定格式就記 unavailable；別人的紀錄不能替他結束', async (w, o) => {
  const other = await operator(w, 'ow_test_op_b'), b = await o.begin('status');
  try { assert.equal((await other.call('select ow.ops_end($1, $2) as ok', [b.run, 'done']))[0]!.ok, false); } finally { await other.real.end(); }
  await o.call('select ow.ops_end($1, $2)', [b.run, '連線到 someone@example.com 失敗']);
  assert.equal((await o.last()).code, 'unavailable');
}, 'db');

/** 網站看到的：這個人現在為什麼不能退 */
const site = (w: World, id: string, no: string) => w.root.begin(async (x) => {
  await x`set local role ow_app`;
  await x`select set_config('app.me', ${id}, true)`;
  return (await x`select ow.pay_refund_block((select id from ow.orders where trade_no = ${no}), now()) as why`)[0]!.why as string | null;
});
ops('代為退款和網站同一套規則：能退就能退，不能退的原因也一樣', async (w, o) => {
  const cases: [string, string | null, (p: Awaited<ReturnType<World['signIn']>>, no: string) => Promise<unknown>][] = [
    ['沒用過', null, async () => {}],
    ['滿 7 天', 'refund_late', (_p, no) => w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`update ow.orders set paid_at = now() - interval '169 hours' where trade_no = ${no}`; })],
    ['用掉了', 'refund_used', async (p) => { const id = await w.open(p); await w.answer(p, id); await w.api('POST', `/v1/interviews/${id}/end`, p.t); await w.settled(); }],
    ['開著一場', 'refund_open', async (p) => { const id = await w.open(p); await w.root`update ow.interviews set started_at = now() where id = ${id}`; }], // 開場用的是檢查的時鐘
  ];
  for (const [what, why, set] of cases) {
    const p = await w.signIn(), t = await w.paid(p);
    await set(p, t.no);
    assert.equal(await site(w, p.id, t.no), why, what);
    if (why) await raises(refund(o, t.no), why); else await refund(o, t.no);
    assert.equal((await w.order(t)).status, why ? 'paid' : 'refunding', what);
  }
  await raises(refund(o, 'OW000000000000000000'), 'not_found');
}, 'db');

ops('退款：狀態、場次、處理紀錄和 done 在同一個交易；再退一次沒有第二筆', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  // 退回去的那一次什麼都不留
  const b = await o.begin('refund', t.no, 'duplicate', 'T-7');
  await assert.rejects(o.real.tx(async (q) => { await q('select ow.ops_refund($1, $2)', [b.run, t.no]); throw new Error('undo'); }), /undo/);
  assert.deepEqual([(await w.order(t)).status, (await o.last()).code], ['paid', null]);
  await o.call('select ow.ops_refund($1, $2)', [b.run, t.no]);
  const x = await w.order(t);
  assert.deepEqual([x.status, x.tried_at, (await o.last()).code, await w.left(p)], ['refunding', null, 'done', 0]);
  const [note] = x.closings;
  assert.deepEqual([x.closings.length, note.by, note.result, note.reason], [1, o.name, 'refund', '重複付款']);
  await raises(o.call('select ow.ops_refund($1, $2)', [b.run, t.no]), 'ops_run');
  await raises(refund(o, t.no), 'refund_state');
  assert.equal((await w.root`select 1 from ow.credits where order_id = ${x.id} and delta = -1`).length, 1);
}, 'db');

ops('停用的帳號也能代為退款，網站自己還是不行；帳號刪除了是 account_gone', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), gone = await w.signIn(), u = await w.paid(gone);
  assert.equal(await w.disable(p), 204);
  assert.equal(await site(w, p.id, t.no), 'signed_out');
  await refund(o, t.no);
  assert.equal((await w.order(t)).status, 'refunding');
  assert.equal((await w.api('DELETE', '/v1/me', gone.t, { confirm: gone.user.email })).status, 204);
  await raises(refund(o, u.no), 'account_gone');
}, 'db');

ops('兩位營運同時退同一張、和扣場搶同一把鎖：只退一次，等扣場有結果才看', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), other = await operator(w, 'ow_test_op_b');
  try {
    const all = await Promise.allSettled([refund(o, t.no), refund(other, t.no), refund(o, t.no)]);
    assert.equal(all.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await w.root`select 1 from ow.credits c join ow.orders o on o.id = c.order_id where o.trade_no = ${t.no} and c.delta = -1`).length, 1);
    const u = await w.signIn(), v = await w.paid(u), id = randomUUID(), held = Promise.withResolvers<void>(), locked = Promise.withResolvers<void>();
    const charge = w.root.begin(async (x) => {
      await x`select pg_advisory_xact_lock(hashtextextended(${`quota:${u.id}`}, 0))`;
      await x`insert into ow.interviews (id, account_id, kind) values (${id}, ${u.id}, 'interview')`;
      locked.resolve();
      await held.promise;
      await x`insert into ow.credits (account_id, delta, interview_id) values (${u.id}, -1, ${id})`;
      await x`update ow.interviews set charged_at = now(), ended_at = now() where id = ${id}`;
    });
    await locked.promise;
    const late = assert.rejects(refund(o, v.no), /refund_used/);
    await w.until(async () => (await w.root`select 1 from pg_locks where locktype = 'advisory' and not granted`).length > 0, '退款要等扣場的鎖');
    held.resolve();
    await charge;
    await late;
  } finally { await other.real.end(); }
}, 'db');

ops('人工處理的四個函式：理由只收代碼，訂單存句子；文字一律拒絕', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  await raises(o.call("select ow.pay_invoice_by_hand($1, 'issued', 'AB12345678', now(), '王小明說的', now())", [t.no]), 'reason_code');
  await o.call("select ow.pay_invoice_by_hand($1, 'issued', 'AB12345678', now(), 'ecpay_checked', now())", [t.no]);
  assert.deepEqual((await w.order(t)).closings.map((c: any) => [c.by, c.reason]), [[o.name, '已經在綠界後台核對過']]);
  const text = await w.root`select code, ow.ops_reason_text(code) as says from unnest(${Object.keys(TEXT)}::text[]) code`;
  assert.deepEqual(Object.fromEntries(text.map((r) => [r.code, r.says])), TEXT);
}, 'db');

ops('停用與恢復：重複做不多記稽核、不改時間', async (w, o) => {
  const p = await w.signIn(), set = (on: boolean) => act(o, on ? 'account.start' : 'account.stop', p.id, 'other', 'select ow.ops_set_account($1, $2, $3)', p.id, on);
  await set(false);
  const at = (await account(w, p)).disabled_at;
  await set(false);
  assert.deepEqual([(await account(w, p)).disabled_at, await audits(w, p)], [at, ['disable']]);
  await set(true);
  await set(true);
  assert.deepEqual([(await account(w, p)).disabled_at, await audits(w, p)], [null, ['disable', 'admin']]);
  // 要等 reload 成功才算做完，所以資料庫這一步不記結果
  assert.equal((await o.last()).code, null);
}, 'db');

check('回復檔：有紀錄就拒絕、什麼都不動；沒有就回到 0002 的樣子，再套用一次也行', async (w) => {
  await need(w, 'db');
  const undo = await readFile(ROLLBACK, 'utf8').catch(() => assert.fail('還沒有 db/rollback/0003_ops.sql'));
  const read = (name: string) => readFile(new URL(`../../db/${name}`, import.meta.url), 'utf8');
  const go = (sql: string) => w.root.begin(async (x) => { await x`set local role ow_boss`; await x.unsafe(sql); });
  // 新的先回復：0004 換過 ow.delete_account
  const newer = await readFile(new URL('../../db/rollback/0004_agreements.sql', import.meta.url), 'utf8').catch(() => null);
  if (newer !== null) await go(newer);
  const o = await operator(w);
  try {
    // 超級使用者清得掉的只有這裡：先記一筆再放棄
    await o.begin('status');
    await assert.rejects(go(undo));
    assert.equal((await o.log()).length, 1);
    await w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`delete from ow.ops_log`; });
    await go(undo);
    const before = await read('0001_core.sql') + await read('0002_pay.sql');
    for (const { proname, prosrc } of await w.root`select proname, prosrc from pg_proc where pronamespace = 'ow'::regnamespace`) assert.ok(before.includes(prosrc), `${proname} 不是原文`);
    assert.deepEqual((await w.root`select relname from pg_class where relnamespace = 'ow'::regnamespace and relname like 'ops%'`).length, 0);
    const p = await w.signIn(undefined, false), t = await w.paid(p);
    assert.equal(await site(w, p.id, t.no), null);
    await go(await read('0003_ops.sql'));
    assert.equal((await o.begin('status')).code, null);
  } finally { await o.real.end(); }
});
