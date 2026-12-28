// 資料庫和網站配錯環境：先確認是同一個資料庫才動手。約定見 CONTRACT.md「先確認是同一個環境」。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { makeDatabase, type Database } from '../auth/pg.ts';
import { post } from '../contract/signin.ts';
import { ADMIN_KEY, MIN, isCode, type Person, type World } from '../join/kit.ts';
import { CHECK, SCRIPT, WHERE, account, login, operator, ops, type Operator } from './kit.ts';

const YES = ['--reason', 'other', '--yes'];
const path = (run: string) => `/v1/admin/runs/${run}/check`;
const ask = async (w: World, run: string, key: string | undefined = ADMIN_KEY) => {
  const r = await w.send(post(path(run), undefined, key)), text = await r.text();
  return { status: r.status, text, body: text ? JSON.parse(text) : null };
};
/** 另一個環境的資料庫：一樣的結構，裡面有一個帳號、一張付了錢的訂單。網站還是 w 的 */
async function elsewhere(w: World, f: (o: Operator, db: Database, id: string, no: string) => Promise<void>) {
  const db = await makeDatabase(), o = await operator({ ...w, root: db.root }, 'ow_test_op_far');
  try {
    const [a] = await db.root`insert into ow.accounts (google_sub, email) values (${`sub-${randomUUID()}`}, 'far@example.com') returning id`;
    const [t] = await db.root`insert into ow.orders (account_id, status, email, ecpay_no, auth_no, paid_at) values (${a!.id}, 'paid', 'far@example.com', 'E123456789', '123', now()) returning id, trade_no`;
    await db.root`insert into ow.credits (account_id, delta, order_id) values (${a!.id}, 1, ${t!.id})`;
    await db.root`insert into ow.pay_invoices (order_id, relate_no) values (${t!.id}, 'R1')`;
    await f(o, db, a!.id, t!.trade_no);
  } finally { await o.real.end(); await db.close(); }
}

ops('配錯環境：退款、停用、恢復、停止 AI 與註冊都不做，兩邊的資料庫都沒變', async (w) => {
  const local = await w.signIn();
  await elsewhere(w, async (o, db, id, no) => {
    const state = async () => JSON.stringify([
      await db.root`select disabled_at from ow.accounts`, await db.root`select status, closings from ow.orders`, await db.root`select delta from ow.credits`, await db.root`select action from ow.audit`,
      await db.root`select name, stopped, changed_at from ow.ops_switches order by 1`, await w.root`select name, stopped, changed_at from ow.ops_switches order by 1`, await account(w, local),
    ]);
    const before = await state();
    for (const args of [['refund', no], ['account-stop', id], ['account-start', id], ['ai', 'stop'], ['ai', 'start'], ['signup', 'stop'], ['signup', 'start']]) {
      const r = await o.go(...args, ...YES);
      assert.deepEqual([r.code, (await o.last()).code], [1, 'wrong_site'], `${args.join(' ')}：${r.text}`);
      assert.ok(r.text.includes(WHERE.site) && r.text.includes(WHERE.database), r.text);
      assert.doesNotMatch(r.text, /做完了|已經確認/);
      assert.equal(await state(), before, args.join(' '));
      assert.deepEqual(o.calls, [], '確認不過還是叫了網站做事');
    }
  });
});

ops('配對的：動手之前確認一次，那時資料庫還沒改；預覽、查詢、處理卡住付款的不叫網站', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  const seen: unknown[] = [], now = async () => [(await account(w, p)).disabled_at, (await w.order(t)).status, ...(await w.root`select stopped from ow.ops_switches`).map((r) => r.stopped), o.calls.length];
  o.hook.check = async (at) => {
    assert.equal(CHECK.exec(at)?.[1], (await o.last()).run, '要送這一次的編號');
    assert.equal((await o.last()).code, null);
    seen.push(await now());
    return null;
  };
  for (const args of [['account-stop', p.id], ['account-start', p.id], ['signup', 'stop'], ['signup', 'start'], ['ai', 'stop'], ['ai', 'start'], ['refund', t.no]]) {
    await o.does(...args, '--reason', 'other');
    assert.equal(o.checks.length, 0, `預覽叫了網站：${args.join(' ')}`);
    const before = await now();
    await o.does(...args, ...YES);
    assert.deepEqual([o.checks.length, seen], [1, [before]], args.join(' '));
    o.checks.length = seen.length = 0;
  }
  for (const args of [['status'], ['account', p.id], ['orders', t.no], ['stuck'], ['log'], ['close-refund', t.no, 'refunded', ...YES]]) await o.does(...args);
  assert.deepEqual(o.checks, []);
});

/** 確認不到的各種樣子 */
const MUTE = [() => 404, () => 503, () => 200, () => 302, () => { throw new Error('LEAK'); }];
const switches = async (w: World) => Object.fromEntries((await w.root`select name, stopped from ow.ops_switches`).map((r) => [r.name, r.stopped]));

ops('確認不到網站：退款、恢復帳號、恢復 AI 與註冊都不做', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p), q = await w.signIn();
  await o.does('account-stop', q.id, ...YES);
  await o.does('ai', 'stop', ...YES);
  await o.does('signup', 'stop', ...YES);
  o.calls.length = 0;
  for (const bad of MUTE) {
    o.hook.check = bad;
    for (const args of [['refund', t.no], ['account-start', q.id], ['ai', 'start'], ['signup', 'start']]) assert.doesNotMatch(await o.refused('site_unchecked', ...args, ...YES), /LEAK|做完了|已經改/);
  }
  assert.deepEqual([(await w.order(t)).status, await switches(w), o.calls], ['paid', { ai: true, signup: true }, []]);
  assert.ok((await account(w, q)).disabled_at);
});

/** 三個緊急停止：改了什麼、會叫哪條重讀、最晚多久生效 */
const STOPS = (p: Person) => [
  { args: ['ai', 'stop'], on: async (w: World) => (await switches(w)).ai, undo: ['ai', 'start'], reload: ['/v1/admin/site/reload'], late: /10 分鐘[^]*Anthropic/ },
  { args: ['signup', 'stop'], on: async (w: World) => (await switches(w)).signup, undo: ['signup', 'start'], reload: [], late: /馬上/ },
  { args: ['account-stop', p.id], on: async (w: World) => (await account(w, p)).disabled_at !== null, undo: ['account-start', p.id], reload: [`/v1/admin/accounts/${p.id}/reload`], late: /15 分鐘/ },
];
const plain = (text: string, late: RegExp) => {
  for (const x of [/已經改/, /網站沒有確認/, /再執行同一行/, late]) assert.match(text, x);
  assert.ok(text.includes(WHERE.database), text);
  assert.doesNotMatch(text, /LEAK|做完了|沒有做|都沒改/);
};

ops('確認不到網站：停止 AI、停止註冊、停用帳號照樣改資料庫、照樣請網站重讀，沒確認就說清楚', async (w, o) => {
  const p = await w.signIn();
  for (const s of STOPS(p)) {
    for (const [i, bad] of MUTE.entries()) {
      o.calls.length = 0;
      o.hook.check = bad;
      // 網站說重讀好了也不算：配錯的網站也會這樣說
      o.hook.admin = i % 2 ? bad : null;
      plain(await o.refused('site_unchecked', ...s.args, ...YES), s.late);
      assert.deepEqual([await s.on(w), o.calls], [true, s.reload], s.args.join(' '));
      o.hook.check = o.hook.admin = null;
      await o.does(...s.undo, ...YES);
      assert.equal(await s.on(w), false);
    }
  }
  o.hook.check = () => 503;
  o.calls.length = 0;
  await o.refused('not_found', 'account-stop', randomUUID(), ...YES);
  assert.deepEqual(o.calls, []);
});

ops('一開始確認不到的停止：之後重讀好、也確認得到才算做完；發現配錯就說資料庫已經改了', async (w, o) => {
  const p = await w.signIn();
  for (const s of STOPS(p)) {
    let n = 0;
    o.hook.check = async () => {
      if (++n === 1) return 503;
      assert.equal(await s.on(w), true, '再確認要在改好之後');
      assert.equal((await o.last()).code, null);
      return null;
    };
    await o.does(...s.args, ...YES);
    assert.deepEqual([n, (await o.last()).code], [2, 'done'], s.args.join(' '));
    n = 0;
    o.hook.check = () => (++n === 1 ? 503 : 409);
    const text = await o.refused('wrong_site', ...s.args, ...YES);
    assert.match(text, /已經改/);
    assert.ok(text.includes(WHERE.site) && text.includes(WHERE.database), text);
    assert.doesNotMatch(text, /做完了|沒有做|都沒改/);
    o.hook.check = null;
  }
});

ops('確認不到網站，改的時候又斷線：說不確定、再執行同一行，不說沒做', async (w, o) => {
  const p = await w.signIn();
  o.hook.check = () => 503;
  for (const s of STOPS(p)) {
    // 每次執行的第二個交易是真的改；提交了才斷線
    o.hook.tx = async (n, run) => { const v = await run(); if (n === 2) throw new Error('LEAK'); return v; };
    const r = await o.go(...s.args, ...YES);
    o.hook.tx = null;
    assert.deepEqual([r.code, await s.on(w)], [1, true], r.text);
    assert.match(r.text, /不確定[^]*再執行同一行/);
    assert.doesNotMatch(r.text, /LEAK|沒有做：|做完了/);
  }
});

ops('說的最晚時間是真的：網站都不回，AI 下一次排程就停；帳號開新場、換新馬上擋，開著的場最晚 15 分鐘', async (w, o) => {
  const p = await w.signIn(), q = await w.signIn(), id = await w.open(p, 'practice'), other = await w.open(q, 'practice');
  await w.answer(p, id);
  await w.answer(q, other);
  o.hook.check = o.hook.admin = () => 503;
  const say = async (x: Person, at: string) => { const r = await w.ask(x, at); await r.text(); return r.status; };
  await o.refused('site_unchecked', 'account-stop', p.id, ...YES);
  assert.equal((await w.api('PUT', `/v1/interviews/${randomUUID()}`, p.t, { kind: 'practice' })).status, 401);
  assert.equal(await say(p, id), 200, '對照組：開著的場還能用');
  const r = await w.send(post('/v1/auth/refresh', { refresh: p.t.refresh }));
  isCode({ status: r.status, text: '', body: await r.json() }, 401, 'signed_out');
  await o.refused('site_unchecked', 'ai', 'stop', ...YES);
  assert.equal(await say(q, other), 200, '對照組：還沒重讀');
  await w.scheduled();
  assert.equal(await say(q, other), 503);
  w.time.advance(15 * MIN + 1000);
  assert.equal(await say(p, id), 401);
});

ops('網站的確認：只認自己資料庫裡、10 分鐘內、還沒有結果的那一次；沒有密鑰看不出有這條路', async (w, o) => {
  const { run } = await o.begin('ai.stop', 'ai', 'other');
  const r = await ask(w, run);
  assert.deepEqual([r.status, r.text], [204, '']);
  assert.equal((await ask(w, run.toUpperCase())).status, 204);
  assert.equal((await o.last()).code, null, '確認不能替它記結果');
  isCode(await ask(w, randomUUID()), 409, 'conflict');
  for (const key of ['wrong', '']) isCode(await ask(w, run, key), 404, 'not_found');
  isCode(await ask(w, 'nope'), 404, 'not_found');
  assert.equal((await w.raw('GET', path(run), { access: ADMIN_KEY, refresh: '', access_expires_at: 0 })).status, 404);
  const refused = await o.begin('ai.stop', 'ai', 'duplicate');
  isCode(await ask(w, refused.run), 409, 'conflict');
  w.db.control.mode('error');
  isCode(await ask(w, run), 503, 'unavailable');
  w.db.control.mode('ok');
  await w.db.settled();
  await o.call('select ow.ops_end($1, $2)', [run, 'done']);
  isCode(await ask(w, run), 409, 'conflict');
  const old = await o.begin('ai.stop', 'ai', 'other');
  await w.root.begin(async (x) => { await x`set local session_replication_role = replica`; await x`update ow.ops_log set at = at - interval '11 minutes' where run = ${old.run}`; });
  isCode(await ask(w, old.run), 409, 'conflict');
}, 'db');

ops('ow.run_open 只有網站叫得到', async (w) => {
  const [f] = await w.root`select to_regprocedure('ow.run_open(uuid)')::oid as oid`;
  assert.ok(f!.oid, '還沒有 ow.run_open(run)');
  const can = await w.root`select r from unnest(array['ow_app', 'ow_pay', 'ow_admin', 'ow_ops']) r where has_function_privilege(r, ${f!.oid}::oid, 'execute')`;
  assert.deepEqual(can.map((r) => r.r), ['ow_app']);
}, 'db');

ops('預覽印出是哪個網站、哪個資料庫；從終端機執行時是真的設定，沒有帳號密碼', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  for (const args of [['refund', t.no], ['account-stop', p.id], ['ai', 'stop'], ['signup', 'stop'], ['invoice-ecpay', t.no]]) {
    const reason = ['--reason', 'other'], text = (await o.go(...args, ...reason)).text;
    assert.ok(text.includes(WHERE.site) && text.includes(WHERE.database), `${args.join(' ')}：${text}`);
  }
  const url = new URL(await login(w, 'ow_test_op_c')), env = { PATH: process.env.PATH, NO_COLOR: '1', OPS_DATABASE_URL: url.href, OPS_SITE_URL: 'https://pay.example.com/x', OPS_ADMIN_KEY: 'test-ops-key-24680' };
  const { code, text } = await new Promise<{ code: number; text: string }>((ok) => {
    execFile(process.execPath, [SCRIPT, 'signup', 'stop', '--reason', 'other'], { env, timeout: 20_000 }, (e, out, err) => { ok({ code: e ? Number(e.code) : 0, text: out + err }); });
  });
  assert.equal(code, 0, text);
  for (const x of ['pay.example.com', url.hostname, url.pathname.slice(1)]) assert.ok(text.includes(x), `${x}\n${text}`);
  for (const x of [url.password, url.username, env.OPS_ADMIN_KEY]) assert.ok(!text.includes(x), '印出了帳號、密碼或密鑰');
});
