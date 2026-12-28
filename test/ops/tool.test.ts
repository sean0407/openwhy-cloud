// 營運指令 scripts/ops.ts：真的資料庫、真的入口；綠界、AI、Google 是替身。只看印出什麼、結束碼、資料庫與網站變成怎樣。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { newUser, getCode, post } from '../contract/signin.ts';
import { ADMIN_KEY, HOUR, MIN, isCode, type Person, type World } from '../join/kit.ts';
import { SCRIPT, account, audits, clean, login, ops, tool } from './kit.ts';

const RELOAD = (p: Person) => `/v1/admin/accounts/${p.id}/reload`, FLUSH = (p: Person) => `/v1/admin/accounts/${p.id}/flush`, SITE = '/v1/admin/site/reload';
const YES = (reason: string) => ['--reason', reason, '--yes'];
const mask = (p: Person) => `${p.user.email[0]}***`;
const stopped = async (w: World, name: string) => (await w.root`select stopped from ow.ops_switches where name = ${name}`)[0]!.stopped as boolean;
const day = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);

ops('打錯：印用法、結束碼 2，不碰資料庫也不碰網站', async (_w, o) => {
  const no = 'OW0123456789ABCDEF01', id = randomUUID(), r = YES('other');
  for (const args of [[], ['help'], ['account'], ['account', 'a', 'b'], ['orders', ''], ['refund', id, ...r], ['refund', 'a@example.com', ...r], ['refund', no, no, ...r], ['refund', no.toLowerCase(), ...r],
    ['account-stop', 'a@example.com', ...r], ['account-stop', ...r], ['ai', ...r], ['ai', 'off', ...r], ['signup', 'stop', 'now', ...r], ['close-refund', no, ...r], ['close-refund', no, 'yes', ...r],
    ['set-auth', no, 'abc', ...r], ['set-auth', no, '1234567890123', ...r], ['invoice-hand', no, 'issued', 'AB12345678', ...r], ['invoice-hand', no, 'issued', 'AB1', '2027-03-03T14:05', ...r],
    ['invoice-hand', no, 'issued', 'AB12345678', '2027-02-30T14:05', ...r], ['invoice-hand', no, 'void', 'AB12345678', ...r], ['ai-cost', '2027-01-01'], ['ai-cost', '2027-02-30', '2027-03-01'], ['ai-cost', '2027-03-02', '2027-03-01'],
    ['ai-cost', '2027-01-01', '2027-04-03'], ['log', '0'], ['log', '501'], ['log', 'x'], ['status', '--yes'], ['status', '--reveal'], ['account', id, '--yes'], ['refund', no, '--reveal', ...r],
    ['refund', no, '--reason'], ['refund', no, '--reason', '--yes'], ['refund', no, ...r, '--yes'], ['refund', no, ...r, '--force'], ['refund', no, ...r, '--ticket']]) {
    const got = await o.go(...args);
    assert.deepEqual([got.code, o.txs()], [2, 0], args.join(' '));
    assert.match(got.text, /用法/);
  }
  assert.deepEqual([o.calls, (await o.log()).length], [[], 0]);
  assert.equal((await o.go('ai-cost', '2027-01-01', '2027-04-02')).code, 0); // 剛好 92 天
});

ops('查帳號與訂單：帳號編號、訂單編號、Email 都找得到；個資預設遮住，網站不必動', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), other = await w.signIn();
  for (const key of [p.id, t.no, p.user.email]) {
    const a = await o.does('account', key), b = await o.does('orders', key);
    for (const text of [a, b]) {
      assert.ok(text.includes(mask(p)), text);
      for (const x of [p.user.email, p.user.sub, other.id, other.user.email]) assert.ok(!text.includes(x), x);
    }
    assert.ok(a.includes(p.id));
    assert.ok(b.includes(t.no) && b.includes('129'));
  }
  assert.deepEqual((await o.log()).filter((r) => r.code).map((r) => [r.action, r.code]), Array.from({ length: 3 }, () => [['account', 'done'], ['orders', 'done']]).flat());
  assert.match(await o.does('account', randomUUID()), /沒有/);
  assert.deepEqual(o.calls, []);
  await clean(o, p.user.email, p.user.sub);
});

ops('看完整的要理由，而且另外留紀錄；手機條碼與 Google 識別碼怎樣都不印', async (w, o) => {
  const user = { ...newUser(), email: `a\u001b[2J\u202e${randomUUID().slice(0, 8)}@example.com` }, p = await w.signIn(user), t = await w.paid(p);
  await w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`update ow.orders set carrier = 'mobile', barcode = '/AB+1-.9' where trade_no = ${t.no}`; });
  for (const what of ['account', 'orders']) {
    const no = await o.refused('reason_code', what, p.id, '--reveal');
    assert.ok(!no.includes('@example.com') && no.includes('customer_request'), no);
    await o.refused('reason_code', what, p.id, '--reveal', '--reason', '客人要求');
    const text = await o.does(what, p.id, '--reveal', '--reason', 'customer_request', '--ticket', 'T-12');
    assert.ok(text.includes(user.email.slice(6)) && text.includes('@example.com'), text);
    assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u202e]/);
    for (const x of ['/AB+1-.9', user.sub]) assert.ok(!text.includes(x), x);
    const l = await o.last();
    assert.deepEqual([l.action, l.reason, l.ticket, l.target, l.who, l.code], [`${what}.reveal`, 'customer_request', 'T-12', p.id, o.name, 'done']);
  }
  await clean(o, 'example.com', '客人');
});

ops('刪除了的帳號：訂單還查得到，要理由的那種也沒有 Email', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
  const text = await o.does('orders', t.no, '--reveal', '--reason', 'legal');
  assert.ok(text.includes(t.no) && !text.includes('@'), text);
});

ops('留不了紀錄就不做、不印：開頭記不到，或看完的結果記不到', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  o.hook.tx = async () => { throw new Error(`LEAK ${p.user.email}`); };
  for (const args of [['account', p.id], ['refund', t.no, ...YES('other')], ['ai', 'stop', ...YES('other')]]) {
    const r = await o.go(...args);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.text, /LEAK/);
  }
  assert.deepEqual([o.calls, (await o.log()).length, (await w.order(t)).status, await stopped(w, 'ai')], [[], 0, 'paid', false]);
  // 查得到、記不到結果
  o.hook.tx = async (n, run) => { if (n > 2) throw new Error('down'); return run(); };
  const r = await o.go('account', p.id, '--reveal', '--reason', 'legal');
  assert.equal(r.code, 1);
  assert.ok(!r.text.includes('@example.com'), r.text);
});

ops('退款：沒加 --yes 只說會怎樣；加了先補扣場，再退一次，送綠界的是排程', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  await o.refused('reason_code', 'refund', t.no, '--yes');
  await o.refused('reason_code', 'refund', t.no, '--reason', 'abuse', '--yes');
  assert.match(await o.does('refund', t.no, '--reason', 'duplicate'), /--yes/);
  assert.deepEqual([(await o.last()).code, (await w.order(t)).status, (await w.order(t)).closings, o.calls], ['preview', 'paid', [], []]);
  let then = '';
  o.hook.admin = async () => { then = (await w.order(t)).status; return null; };
  const text = await o.does('refund', t.no, ...YES('duplicate'));
  assert.match(text, /還沒/);
  const x = await w.order(t);
  assert.deepEqual([o.calls, then, x.status, x.closings[0].by, x.closings[0].reason, t.refunded, w.ec.acts()], [[FLUSH(p)], 'paid', 'refunding', o.name, '重複付款', 0, '']);
  await o.refused('refund_state', 'refund', t.no, ...YES('duplicate'));
  assert.equal(await w.left(p), 0);
  w.time.advance(26 * HOUR);
  await w.scheduled();
  assert.deepEqual([(await w.order(t)).status, t.refunded], ['refunded', 129]);
  await o.refused('refund_state', 'refund', t.no, ...YES('duplicate'));
  w.time.advance(HOUR);
  await w.scheduled();
  assert.equal(t.refunded, 129);
  assert.equal((await w.root`select 1 from ow.credits where order_id = ${x.id} and delta = -1`).length, 1);
});

ops('退款之前扣場補不成：什麼都不改，記 flush_failed；補得成就看得到已經用掉', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  for (const bad of [() => 503, () => 404, () => { throw new Error('LEAK'); }]) {
    o.hook.admin = bad;
    assert.doesNotMatch(await o.refused('flush_failed', 'refund', t.no, ...YES('other')), /LEAK/);
    assert.equal((await w.order(t)).status, 'paid');
  }
  o.hook.admin = null;
  const id = await w.open(p), slow = await w.begin(p, id);
  // 回答到了，但扣場寫不進資料庫
  w.db.control.mode('error');
  await slow.text();
  await Promise.all(w.contexts.flatMap((c) => c.jobs));
  o.hook.check = () => 204; // 環境確認過了才壞的
  await o.refused('flush_failed', 'refund', t.no, ...YES('other'));
  o.hook.check = null;
  assert.equal((await w.order(t)).status, 'paid');
  w.db.control.mode('ok');
  await w.db.settled();
  w.time.advance(MIN);
  await w.until(async () => (await w.send(post(FLUSH(p), undefined, ADMIN_KEY))).status === 204, '恢復後寫得進去', 10_000);
  await o.refused('refund_used', 'refund', t.no, ...YES('other'));
  assert.equal((await w.root`select 1 from ow.credits where interview_id = ${id}`).length, 1);
});

ops('提交後斷線：問得到就說做完了；問不到就說不確定，不說沒做', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), q = await w.signIn(), u = await w.paid(q);
  const lose = (down: boolean) => {
    let lost = false;
    o.hook.tx = async (_n, run) => {
      if (lost && down) throw new Error('down');
      const before = (await w.root`select 1 from ow.orders where status = 'refunding'`).length, v = await run();
      if (!lost && (await w.root`select 1 from ow.orders where status = 'refunding'`).length > before) { lost = true; throw new Error('connection lost'); }
      return v;
    };
  };
  lose(false);
  assert.match(await o.does('refund', t.no, ...YES('other')), /做完/);
  lose(true);
  const r = await o.go('refund', u.no, ...YES('other'));
  assert.equal(r.code, 1);
  assert.match(r.text, /不確定/);
  o.hook.tx = null;
  assert.equal((await o.last()).code, 'done');
  await o.refused('refund_state', 'refund', u.no, ...YES('other'));
});

ops('停用帳號：預覽不動；做了下一個請求就 401；再做一次也成功；恢復後可以重新登入', async (w, o) => {
  const p = await w.signIn(), other = await w.signIn();
  assert.match(await o.does('account-stop', p.id, '--reason', 'abuse'), /--yes/);
  assert.deepEqual([(await account(w, p)).disabled_at, await audits(w, p), o.calls, (await o.last()).code], [null, [], [], 'preview']);
  await o.does('account-stop', p.id, ...YES('abuse'));
  isCode(await w.api('GET', '/v1/me', p.t), 401, 'signed_out');
  assert.equal((await w.api('GET', '/v1/me', other.t)).status, 200);
  await o.does('account-stop', p.id, ...YES('abuse'));
  assert.deepEqual([o.calls, await audits(w, p), (await o.last()).code], [[RELOAD(p), RELOAD(p)], ['disable'], 'done']);
  await o.refused('reason_code', 'account-start', p.id, ...YES('abuse'));
  await o.does('account-start', p.id, ...YES('resolved'));
  assert.equal((await account(w, p)).disabled_at, null);
  isCode(await w.api('GET', '/v1/me', p.t), 401, 'signed_out');
  w.time.advance(1000);
  assert.equal((await w.signIn(p.user)).id, p.id);
  await o.refused('not_found', 'account-stop', randomUUID(), ...YES('abuse'));
});

ops('重讀沒成功就不算停用好：記 reload_failed、叫人再做一次；再做一次就生效', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  for (const bad of [() => 503, () => 404, () => 200, () => { throw new Error('LEAK'); }]) {
    o.hook.admin = bad;
    const text = await o.refused('reload_failed', 'account-stop', t.no, ...YES('security'));
    assert.match(text, /再執行/);
    assert.doesNotMatch(text, /LEAK|做完了/);
  }
  assert.ok((await account(w, p)).disabled_at);
  assert.equal((await w.api('GET', '/v1/me', p.t)).status, 200); // 真的還沒生效
  o.hook.admin = null;
  await o.does('account-stop', t.no, ...YES('security'));
  isCode(await w.api('GET', '/v1/me', p.t), 401, 'signed_out');
  assert.deepEqual([o.calls.length, await audits(w, p)], [5, ['disable']]);
});

ops('停止與恢復 AI：網站確認了才算做完；失敗就再做一次', async (w, o) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  assert.match(await o.does('ai', 'stop', '--reason', 'cost'), /--yes/);
  assert.deepEqual([await stopped(w, 'ai'), o.calls], [false, []]);
  o.hook.admin = () => 503;
  assert.match(await o.refused('reload_failed', 'ai', 'stop', ...YES('cost')), /再執行/);
  assert.match(await w.answer(p, id), /ANSWER/);
  o.hook.admin = null;
  await o.does('ai', 'stop', ...YES('cost'));
  isCode(await ask(w, p, id), 503, 'ai_stopped');
  const text = await o.does('status');
  assert.ok(text.includes(o.name), text);
  await o.refused('reason_code', 'ai', 'start', ...YES('cost'));
  await o.does('ai', 'start', ...YES('resolved'));
  assert.match(await w.answer(p, id), /ANSWER/);
  assert.deepEqual([...new Set(o.calls)], [SITE]);
  const l = await o.last();
  assert.deepEqual([l.action, l.target, l.code], ['ai.start', 'ai', 'done']);
});
const ask = async (w: World, p: Person, id: string) => { const r = await w.ask(p, id), text = await r.text(); return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null }; };

ops('停止註冊：預覽不動，做了新的人進不來、舊的人照常，恢復就好', async (w, o) => {
  const old = await w.signIn(), user = newUser();
  await o.does('signup', 'stop', '--reason', 'abuse');
  assert.equal(await stopped(w, 'signup'), false);
  await o.does('signup', 'stop', ...YES('abuse'));
  const c = await getCode(w.send, w.approve, user), r = await w.send(post('/v1/auth/token', { code: c.code, verifier: c.verifier }));
  assert.equal(r.status, 403);
  await w.signIn(old.user);
  await o.does('signup', 'start', ...YES('resolved'));
  await w.signIn(user);
  assert.equal(await stopped(w, 'ai'), false);
});

ops('AI 費用：每天的總數含已刪除的帳號，也列出用最多的帳號', async (w, o) => {
  const a = await w.signIn(), b = await w.signIn(), d = day(w.now()), before = day(w.now() - 24 * HOUR);
  await w.root`insert into ow.spend (account_id, day, micros) values (${a.id}, ${d}, 1230000), (${b.id}, ${d}, 20000), (${b.id}, ${before}, 5000000)`;
  await w.root`insert into ow.deleted_spend (day, micros) values (${d}, 100000)`;
  const both = await o.does('ai-cost', before, d), one = await o.does('ai-cost', d, d);
  for (const x of [before, d, '5.000000', '1.350000', '5.020000', '1.230000', a.id, b.id]) assert.ok(both.includes(x), `${x}\n${both}`);
  assert.ok(both.indexOf(b.id) < both.indexOf(a.id), '用最多的在前');
  assert.ok(one.includes('1.350000') && !one.includes('5.0'), one);
  assert.equal((await o.last()).target, `${d}..${d}`);
  await clean(o, '@');
});

ops('卡住的付款：列出來，用原本的四個函式處理；預覽不動，處理過的再做一次被拒', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), q = await w.signIn(), u = await w.paid(q);
  await w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`update ow.orders set paid_at = now() - interval '30 hours' where trade_no in ${x([t.no, u.no])}`; });
  const list = await o.does('stuck');
  assert.ok(list.includes(t.no) && list.includes(u.no), list);
  const hand = ['invoice-hand', t.no, 'issued', 'AB12345678', '2027-01-05T14:05'];
  await o.does(...hand, '--reason', 'ecpay_checked');
  assert.deepEqual([(await w.order(t)).invoice, (await w.order(t)).closings], ['todo', []]);
  await o.does(...hand, ...YES('ecpay_checked'));
  const [v] = await w.root`select v.status, v.number, v.issued_at from ow.pay_invoices v join ow.orders o on o.id = v.order_id where o.trade_no = ${t.no}`;
  assert.deepEqual([v!.status, v!.number, v!.issued_at.toISOString()], ['issued', 'AB12345678', '2027-01-05T06:05:00.000Z']);
  await o.refused('invoice_state', ...hand, ...YES('ecpay_checked'));
  await o.refused('refund_state', 'close-refund', u.no, 'refunded', ...YES('ecpay_checked'));
  await o.does('refund', u.no, ...YES('customer_request'));
  await o.does('close-refund', u.no, 'not-refunded', ...YES('ecpay_checked'));
  assert.deepEqual([(await w.order(u)).status, await w.left(q)], ['paid', 1]);
  assert.deepEqual((await w.order(u)).closings.map((c: any) => [c.by, c.result, c.reason]), [[o.name, 'refund', '客戶要求'], [o.name, 'not_refunded', '已經在綠界後台核對過']]);
  await o.refused('auth_state', 'set-auth', u.no, '123', ...YES('ecpay_checked'));
  await o.refused('invoice_state', 'invoice-ecpay', t.no, ...YES('barcode_invalid'));
  assert.equal(w.ec.acts(), '');
});

ops('操作紀錄看得到誰做了什麼；做到一半斷掉的標出來；看紀錄本身也留紀錄', async (w, o) => {
  const p = await w.signIn();
  await o.does('account', p.id, '--reveal', '--reason', 'legal', '--ticket', 'T-9');
  await o.begin('account.stop', p.id, 'abuse');
  const text = await o.does('log');
  for (const x of [o.name, 'account.reveal', 'T-9', p.id, 'done', '沒有結果']) assert.ok(text.includes(x), `${x}\n${text}`);
  assert.ok(!(await o.does('log', '1')).includes('T-9'));
  assert.equal((await o.last()).action, 'log');
});

ops('連線身分：只收剛好屬於 ow_ops 的 NOINHERIT 帳號', async (w) => {
  const { openDb } = await tool();
  const good = await openDb(await login(w, 'ow_test_op_c'));
  try {
    assert.deepEqual(await good.tx((q) => q('select current_user::text as c, session_user::text as s')), [{ c: 'ow_ops', s: 'ow_test_op_c' }]);
  } finally { await good.end(); }
  for (const [name, how, groups] of [['ow_test_bad_a', 'superuser noinherit', ['ow_ops']], ['ow_test_bad_b', 'noinherit', ['ow_ops', 'ow_admin']], ['ow_test_bad_c', 'noinherit', ['ow_admin']], ['ow_test_bad_d', 'inherit', ['ow_ops']], ['ow_test_bad_e', 'noinherit bypassrls', ['ow_ops']], ['ow_test_bad_f', 'noinherit createrole', ['ow_ops']]] as const) {
    await assert.rejects(openDb(await login(w, name, how, [...groups])), name);
  }
  await assert.rejects(openDb(w.db.url), '網站的帳號');
});

ops('從終端機執行：設定缺一個或網站不是 https 就不連線，也不改用別的變數', async (w, o) => {
  const url = await login(w, 'ow_test_op_c'), full = { OPS_DATABASE_URL: url, OPS_SITE_URL: 'https://pay.example.com', OPS_ADMIN_KEY: 'test-ops-key-24680' };
  const run = (env: Record<string, string>, ...args: string[]) => new Promise<{ code: number; text: string }>((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, NO_COLOR: '1', ...env }, timeout: 20_000 }, (e, out, err) => { done({ code: e ? Number(e.code) : 0, text: out + err }); });
  });
  assert.equal((await run({}, 'nope')).code, 2);
  assert.equal((await run(full, 'status')).code, 0);
  const n = (await o.log()).length;
  for (const name of Object.keys(full) as (keyof typeof full)[]) {
    const r = await run({ ...full, [name]: '', DATABASE_URL: url, ADMIN_KEY: 'x', PUBLIC_BASE_URL: 'https://pay.example.com' }, 'status');
    assert.equal(r.code, 1, name);
    assert.ok(r.text.includes(name) && !r.text.includes(url) && !r.text.includes(full.OPS_ADMIN_KEY), r.text);
  }
  assert.equal((await run({ ...full, OPS_SITE_URL: 'http://pay.example.com' }, 'status')).code, 1);
  assert.equal((await o.log()).length, n);
});
