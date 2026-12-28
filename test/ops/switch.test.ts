// 停止開關在網站上的樣子：真的入口與物件。資料庫的開關直接改，再叫管理的路。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ERRORS } from '../../src/contract.ts';
import { getCode, newUser, post } from '../contract/signin.ts';
import { ADMIN_KEY, MIN, finish, isCode, start, textDelta, upstream, type Person, type World } from '../join/kit.ts';
import { check, flip, need, reload } from './kit.ts';

const on = (name: string, f: (w: World) => Promise<void>) => check(name, async (w) => { await need(w, 'db'); await f(w); });
async function ask(w: World, p: Person, id: string) {
  const r = await w.ask(p, id), text = await r.text();
  return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null };
}
const token = async (w: World, user = newUser()) => {
  const c = await getCode(w.send, w.approve, user), go = async () => { const r = await w.send(post('/v1/auth/token', { code: c.code, verifier: c.verifier })), text = await r.text(); return { status: r.status, text, body: JSON.parse(text) }; };
  return { user, go };
};
const accounts = async (w: World) => (await w.root`select count(*)::int as n from ow.accounts`)[0]!.n as number;

on('管理的兩條新路：沒帶密鑰、密鑰不對、方法不對都是 404；對了是 204', async (w) => {
  const p = await w.signIn();
  for (const path of [`/v1/admin/accounts/${p.id}/flush`, '/v1/admin/site/reload']) {
    for (const key of [undefined, 'wrong', p.t.access]) {
      const r = await w.send(post(path, undefined, key));
      isCode({ status: r.status, text: '', body: await r.json() }, 404, 'not_found');
    }
    assert.equal((await w.raw('GET', path, { access: ADMIN_KEY, refresh: '', access_expires_at: 0 })).status, 404);
    const r = await w.send(post(path, undefined, ADMIN_KEY));
    assert.deepEqual([r.status, await r.text()], [204, '']);
  }
  assert.equal((await w.send(post('/v1/admin/accounts/nope/flush', undefined, ADMIN_KEY))).status, 404);
});

on('兩個新的錯誤代碼：狀態與給人看的話', async () => {
  const all = ERRORS as Record<string, { status: number; message: string }>;
  assert.deepEqual(all.ai_stopped, { status: 503, message: 'AI 目前暫停，其他功能照常。' });
  assert.equal(all.signup_stopped?.status, 403);
});

on('停止 AI：下一題就擋、不送出、不記費用、不扣場；其他功能照常；恢復後同一場接著問', async (w) => {
  const p = await w.signIn();
  await w.credits(p, 2);
  const id = await w.open(p);
  await w.answer(p, await w.open(p, 'practice'));
  await w.settled();
  const spent = await w.spent(p), asked = w.asked.length;
  await flip(w, 'ai', true);
  assert.equal(await reload(w), 204);
  const queries = w.db.control.calls();
  for (let i = 0; i < 3; i++) isCode(await ask(w, p, id), 503, 'ai_stopped');
  assert.deepEqual([w.asked.length, w.db.control.calls()], [asked, queries], '不送往 AI，也不查資料庫');
  assert.equal((await w.api('GET', '/v1/me', p.t)).body.interviews_left, 2);
  await w.open(p, 'prep');
  assert.equal((await w.api('GET', '/v1/pay', p.t)).status, 200);
  await w.paid(p);
  await w.signIn();
  assert.equal((await w.api('POST', `/v1/interviews/${id}/end`, p.t)).body.charged, false);
  const again = await w.open(p);
  await flip(w, 'ai', false);
  assert.equal(await reload(w), 204);
  assert.match(await (await w.ask(p, again)).text(), /ANSWER/);
  await w.settled();
  assert.ok(await w.spent(p) > spent);
});

on('沒停的時候每一題不多等、不查資料庫：全站物件還是只叫一次 reserve', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await w.settled();
  const queries = w.db.control.calls(), n = w.objects.calls.length;
  const r = await w.begin(p, id);
  assert.equal(w.db.control.calls(), queries);
  assert.deepEqual(w.objects.calls.slice(n).filter((c) => c.binding === 'SITE').map((c) => c.method).filter((m) => m !== 'settle'), ['reserve']);
  await r.text();
});

on('停止時正在回答的那一題：答完，費用照記', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice'), slow = upstream();
  await w.answer(p, id);
  await w.settled();
  const spent = await w.spent(p);
  w.answers.push(slow);
  slow.push(start + textDelta('前半'));
  const r = await w.begin(p, id), text = r.text();
  await flip(w, 'ai', true);
  assert.equal(await reload(w), 204);
  isCode(await ask(w, p, id), 503, 'ai_stopped');
  slow.push(textDelta('後半') + finish);
  slow.close();
  assert.match(await text, /前半[^]*後半[^]*message_stop/);
  await w.settled();
  assert.ok(await w.spent(p) > spent);
});

on('物件重開、資料庫又連不上：停止還是停止', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await flip(w, 'ai', true);
  assert.equal(await reload(w), 204);
  await w.settled();
  w.db.control.mode('error');
  w.objects.breakCalls(w.objects.at('SITE', 'all'));
  isCode(await ask(w, p, id), 503, 'ai_stopped');
});

on('忘了叫 reload：排程會重讀，停止和恢復都一樣', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await flip(w, 'ai', true);
  w.time.advance(10 * MIN);
  await w.scheduled();
  isCode(await ask(w, p, id), 503, 'ai_stopped');
  await flip(w, 'ai', false);
  w.time.advance(10 * MIN);
  await w.scheduled();
  assert.match(await (await w.ask(await w.signIn(p.user), id)).text(), /ANSWER/); // 憑證過期了
});

on('重讀失敗回 503，照上次的；全站物件還沒讀到過就不放行', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await flip(w, 'ai', true);
  w.db.control.mode('error');
  assert.equal(await reload(w), 503);
  assert.match(await (await w.ask(p, id)).text(), /ANSWER/);
  w.db.control.mode('ok');
  await w.db.settled();
  await w.until(async () => await reload(w) === 204, '恢復後重讀得到', 10_000);
  isCode(await ask(w, p, id), 503, 'ai_stopped');
  // 儲存是空的、資料庫連不上：不知道有沒有停，所以不送
  w.db.control.mode('error');
  const site = w.objects.at('SITE', 'all'), asked = w.asked.length;
  w.objects.breakCalls(site);
  site.data.clear();
  for (let i = 0; i < 3; i++) isCode(await ask(w, p, id), 503, 'unavailable');
  assert.equal(w.asked.length, asked);
});

on('舊版留下的物件（有今天的費用、沒有開關）：先讀到開關才放行', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice'), site = w.objects.at('SITE', 'all');
  await w.answer(p, id);
  await w.settled();
  w.objects.breakCalls(site);
  for (const key of [...site.data.keys()]) if (key !== 'today' && !/^[rd]:/.test(key)) site.data.delete(key);
  await flip(w, 'ai', true);
  const asked = w.asked.length;
  await w.until(async () => { w.time.advance(1000); return (await ask(w, p, id)).body?.error.code === 'ai_stopped'; }, '讀到開關', 10_000);
  assert.equal(w.asked.length, asked);
});

on('少了開關那一列當作停止', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await w.root`delete from ow.ops_switches`;
  assert.equal(await reload(w), 204);
  isCode(await ask(w, p, id), 503, 'ai_stopped');
  const t = await token(w);
  isCode(await t.go(), 403, 'signup_stopped');
});

on('上一次重讀還卡著時停止：這一次要重新讀，不能共用讀到舊值的那一次', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await w.settled();
  w.db.loseCommit(0, 'held');
  const first = reload(w);
  let landed = false;
  const { promise: later, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 300); // 第一次已經讀完，提交還在路上
  await later;
  await flip(w, 'ai', true);
  const second = reload(w);
  setTimeout(() => { landed = w.db.land(true); }, 300);
  assert.deepEqual([await second, await first], [204, 204]);
  assert.ok(landed, '讀開關要用一個交易，不然這條檢查卡不住第一次');
  isCode(await ask(w, p, id), 503, 'ai_stopped');
});

on('停止註冊：新的人 403、不留下帳號、同一個登入碼不能再用；舊的人照常；刪除後再來算新的', async (w) => {
  const old = await w.signIn(), gone = await w.signIn(), off = await w.signIn();
  assert.equal(await w.disable(off), 204);
  assert.equal((await w.api('DELETE', '/v1/me', gone.t, { confirm: gone.user.email })).status, 204);
  w.time.advance(1000);
  const n = await accounts(w), early = await token(w);
  await flip(w, 'signup', true); // 不用叫 reload
  isCode(await early.go(), 403, 'signup_stopped');
  isCode(await early.go(), 400, 'bad_request');
  isCode(await (await token(w, gone.user)).go(), 403, 'signup_stopped');
  isCode(await (await token(w, off.user)).go(), 401, 'signed_out');
  assert.equal(await accounts(w), n);
  const back = await w.signIn({ ...old.user, email: `new-${randomUUID().slice(0, 8)}@example.com` });
  assert.equal(back.id, old.id);
  assert.equal((await w.root`select email from ow.accounts where id = ${old.id}`)[0]!.email, back.user.email);
  await w.answer(back, await w.open(back, 'practice'));
  await flip(w, 'signup', false);
  assert.equal((await (await token(w, early.user)).go()).status, 200);
});

on('補扣場的路：資料庫連不上回 503，寫好了才 204', async (w) => {
  const p = await w.signIn(), flush = async () => (await w.send(post(`/v1/admin/accounts/${p.id}/flush`, undefined, ADMIN_KEY))).status;
  await w.credits(p, 1);
  const id = await w.open(p), r = await w.begin(p, id);
  w.db.control.mode('error');
  await r.text();
  assert.equal(await flush(), 503);
  w.db.control.mode('ok');
  await w.db.settled();
  await w.until(async () => await flush() === 204, '恢復後寫得進去', 10_000);
  assert.equal((await w.root`select 1 from ow.credits where interview_id = ${id} and delta = -1`).length, 1);
});
