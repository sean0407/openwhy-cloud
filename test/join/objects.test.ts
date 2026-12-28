// 接線：三個持久物件、共用的鬧鐘、停用與刪除。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { deferred, sleep, within } from '../contract/harness.ts';
import { post } from '../contract/signin.ts';
import { ADMIN_KEY, HOUR, MIN, check, isCode, finish, reading, start, textDelta, upstream, type Person, type World } from './kit.ts';

/** 扣場寫不進資料庫，留著待辦；登入那邊也有一件（登出）沒寫進去 */
async function pending(w: World) {
  const p = await w.signIn(), other = await w.signIn(p.user);
  await w.credits(p, 3);
  const id = await w.open(p);
  await w.begin(p, id).then((r) => r.text());
  await w.settled();
  const two = await w.open(p), n = (await charges(w, p));
  w.db.control.mode('error');
  await w.answer(p, two);
  assert.equal((await w.api('POST', '/v1/auth/logout', other.t)).status, 204);
  for (const c of w.contexts) await Promise.all(c.jobs);
  await w.objects.idle();
  w.db.control.mode('ok');
  await w.db.settled();
  assert.equal(await charges(w, p), n, '還沒寫進去');
  w.objects.restart(); // 舊的資料庫連線還在等下一次重試，換新的
  return { p, room: w.objects.at('ACCOUNTS', p.id), charged: () => charges(w, p).then((x) => x === n + 1), out: async () => (await w.root`select 1 from ow.logins where account_id = ${p.id} and revoked_at is null`).length === 1 };
}
const charges = async (w: World, p: Person) => (await w.root`select 1 from ow.credits where account_id = ${p.id} and delta < 0`).length;
/** 只有這一邊的儲存壞掉 */
const broken = (w: World, prefix: string) => { w.objects.hook.storage = (room, key) => { if (room.binding === 'ACCOUNTS' && key.startsWith(prefix)) throw new Error('storage down'); }; };

check('物件的名稱：帳號編號、全站各一個', async (w) => {
  const p = await w.signIn();
  await w.answer(p, await w.open(p, 'practice'));
  assert.deepEqual(w.objects.rooms().map((r) => `${r.binding}/${r.name}`).sort(), [`ACCOUNTS/${p.id}`, 'SIGNINS/all', 'SITE/all']);
});
check('鬧鐘響：登入與場次兩邊沒寫完的都補上', async (w) => {
  const x = await pending(w);
  w.time.advance(HOUR);
  await w.objects.ring(x.room);
  await w.settled();
  assert.deepEqual([await x.charged(), await x.out()], [true, true]);
});
check('登入那邊的儲存壞掉：場次照補，鬧鐘不丟錯；60 秒內再響一次，登入也補上', async (w) => {
  const x = await pending(w);
  w.time.advance(HOUR);
  await w.objects.wake(x.room); // 登入那一半建立時就要讀儲存，壞在之後
  broken(w, 'a:');
  await w.objects.ring(x.room);
  assert.equal(await x.charged(), true);
  assert.ok(x.room.alarm !== null && x.room.alarm <= w.now() + MIN, '要再排一次');
  w.objects.hook.storage = () => {};
  w.time.advance(MIN);
  await w.objects.ring(x.room);
  assert.equal(await x.out(), true);
});
check('場次那邊的儲存壞掉：登入照補，鬧鐘不丟錯；60 秒內再響一次，場次也補上', async (w) => {
  const x = await pending(w);
  w.time.advance(HOUR);
  w.objects.restart();
  broken(w, 'q:');
  await w.objects.ring(x.room);
  assert.equal(await x.out(), true);
  assert.ok(x.room.alarm !== null && x.room.alarm <= w.now() + MIN, '要再排一次');
  w.objects.hook.storage = () => {};
  w.time.advance(MIN);
  await w.objects.ring(x.room);
  assert.equal(await x.charged(), true);
});
for (const [slow, fast] of [['q:', 'out'], ['a:', 'charged']] as const)
  check(`鬧鐘裡 ${slow} 那邊卡住：另一邊不必等；兩邊都做完才結束`, async (w) => {
    const x = await pending(w), gate = deferred();
    w.time.advance(HOUR);
    await w.objects.wake(x.room);
    w.objects.hook.storage = (room, key) => (room.binding === 'ACCOUNTS' && key.startsWith(slow) ? gate.promise : undefined);
    let over = false;
    const ringing = w.objects.ring(x.room).then(() => { over = true; });
    await w.until(() => x[fast](), '沒卡住的那邊');
    assert.equal(over, false, '還有一邊沒做完就結束了');
    gate.resolve();
    await ringing;
  });
check('全站物件的鬧鐘出錯：不丟錯，再排一次', async (w) => {
  const room = w.objects.at('SITE', 'all');
  w.objects.hook.storage = (r) => { if (r.binding === 'SITE') throw new Error('storage down'); };
  await w.objects.ring(room);
  assert.ok(room.alarm !== null && room.alarm <= w.now() + MIN);
  w.objects.hook.storage = () => {};
});
check('物件重開（記憶體都沒了）：還是登入的，場次接得回來，全站今天的費用還在', async (w) => {
  const p = await w.signIn();
  const id = await w.open(p, 'practice');
  await w.answer(p, id);
  await w.settled();
  w.objects.restart();
  const n = w.asked.length, r = await w.ask(p, id);
  assert.equal(r.status, 200, '全站物件不必重算，第一次就過');
  await r.text();
  assert.equal(w.asked.length, n + 1);
});

// ── 停用、刪除 ──
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
/** 正在回答：第一段字已經到了 */
async function talking(w: World, p: Person, id: string) {
  await w.answer(p, id); // 先讓全站物件算好
  const ai = upstream();
  w.answers.push(ai);
  const r = reading(await w.begin(p, id));
  ai.push(start + textDelta('ANSWER-TEXT 第一段'));
  await r.until('第一段');
  collect(); // 沒人握著的 Request 會被回收，連帶中止訊號不見：平常要很久才碰到一次，這裡每次都逼出來
  await sleep(20);
  collect();
  return { ai, r };
}
for (const how of ['停用', '刪除'] as const)
  check(`${how}帳號：正在轉送的立刻停，費用照記；下一題、開場、付款都 401`, async (w) => {
    const p = await w.signIn(), id = (await w.credits(p, 2), await w.open(p));
    const { ai, r } = await talking(w, p, id);
    if (how === '停用') assert.equal(await w.disable(p), 204);
    else assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
    for (const [method, path, body] of [['POST', `/v1/interviews/${id}/messages`, { model: 'claude-sonnet-5-6', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'x' }] }], ['POST', `/v1/interviews/${id}/end`], ['PUT', `/v1/interviews/${randomUUID()}`, { kind: 'practice' }], ['GET', '/v1/me'], ['GET', '/v1/pay'], ['POST', '/v1/pay/link', {}]] as const)
      isCode(await w.api(method, path, p.t, body), 401, 'signed_out');
    await ai.aborted();
    await r.all().catch(() => {});
    await w.settled();
    const table = how === '停用' ? await w.spent(p) : Number((await w.root`select coalesce(sum(micros), 0) as n from ow.deleted_spend`)[0]!.n);
    assert.ok(table > 0, '費用要留下');
  }, { at: new Date().toISOString() }); // 刪除後才到的費用，資料庫只收真的今天
check('登出一台裝置、帳號沒有停用而重讀狀態：正在轉送的那一題照樣答完', async (w) => {
  const p = await w.signIn(), id = (await w.credits(p, 1), await w.open(p)), { ai, r } = await talking(w, p, id);
  assert.equal((await w.api('POST', '/v1/auth/logout', p.t)).status, 204);
  assert.equal((await w.send(post(`/v1/admin/accounts/${p.id}/reload`, undefined, ADMIN_KEY))).status, 204);
  await sleep(50);
  ai.push(textDelta('第二段') + finish);
  ai.close();
  assert.match(await r.all(), /第二段/);
});
check('回答到一半帳號物件重開：這一題照樣答完，不會被當成停用', async (w) => {
  const p = await w.signIn(), id = (await w.credits(p, 1), await w.open(p)), { ai, r } = await talking(w, p, id);
  w.objects.breakCalls(w.objects.at('ACCOUNTS', p.id));
  await sleep(50);
  ai.push(textDelta('第二段') + finish);
  ai.close();
  assert.match(await r.all(), /第二段/);
  await w.settled();
});
for (const [when, wait] of [['馬上', 0], ['過一陣子', 1500]] as const)
  check(`回答到一半帳號物件重開，${when}停用：這一題還是會停，費用照記`, async (w) => {
    const p = await w.signIn(), id = (await w.credits(p, 2), await w.open(p)), { ai, r } = await talking(w, p, id), before = await w.spent(p);
    let stopped = false;
    w.objects.breakCalls(w.objects.at('ACCOUNTS', p.id));
    await sleep(wait);
    assert.equal(await w.disable(p), 204);
    const watch = async () => { while (!stopped) await ai.aborted().then(() => { stopped = true; }, () => sleep(50)); };
    await within(watch(), '重開之後停用，正在回答的要停', 5000);
    await r.all().catch(() => {});
    await w.settled();
    assert.ok(await w.spent(p) > before, '費用要留下');
  });
for (const silent of [false, true])
  check(`App 斷線（${silent ? 'AI 還沒回應' : '正在回答'}）：送往 AI 的請求馬上中止`, async (w) => {
    const p = await w.signIn(), id = await w.open(p, 'practice');
    await w.answer(p, id);
    const ai = upstream({ silent }), app = new AbortController(), before = await w.spent(p);
    w.answers.push(ai);
    const asking = w.ask(p, id, app.signal);
    await ai.called;
    const r = silent ? undefined : reading(await asking);
    if (r) { ai.push(start + textDelta('ANSWER-TEXT 第一段')); await r.until('第一段'); }
    collect();
    await sleep(20);
    collect();
    app.abort();
    await ai.aborted();
    await asking.then((x) => (r ? undefined : x.text()), () => {});
    await w.settled();
    assert.ok(await w.spent(p) > before, '可能已經收費，照估算記');
  });

// ── 共用的鬧鐘 ──
/** 兩半同時設鬧鐘；第 slow 個（從 0 起）讀鬧鐘的，拿到的是舊的 */
function race(w: World, room: unknown, slow: number) {
  let n = 0;
  w.objects.hook.alarm = (r) => (r === room && n++ === slow ? sleep(150) : undefined);
}
for (const slow of [0, 1, 2]) {
  check(`登出和待辦同時設鬧鐘（第 ${slow + 1} 個讀到舊的）：留下較早的 10 秒那個`, async (w) => {
    const p = await w.signIn(), other = await w.signIn(p.user), id = await w.open(p, 'practice'), room = w.objects.at('ACCOUNTS', p.id);
    await w.settled();
    await w.objects.ring(room); // 之前設的響過了
    assert.equal(room.alarm, null);
    w.db.control.mode('error');
    race(w, room, slow);
    const at = w.now();
    await Promise.all([w.api('POST', '/v1/auth/logout', other.t), w.api('POST', `/v1/interviews/${id}/end`, p.t)]);
    for (const c of w.contexts) await Promise.all(c.jobs);
    assert.ok(room.alarm !== null && room.alarm <= at + 10_000, `鬧鐘在 ${room.alarm === null ? '沒有' : room.alarm - at} 毫秒後`);
  });
  check(`登出和正在回答的題同時設鬧鐘（第 ${slow + 1} 個讀到舊的）：留下較早的 60 秒那個`, async (w) => {
    const p = await w.signIn(), other = await w.signIn(p.user), id = await w.open(p, 'practice'), room = w.objects.at('ACCOUNTS', p.id), ai = upstream();
    await w.answer(p, id);
    await w.settled();
    await w.objects.ring(room); // 之前設的響過了
    assert.equal(room.alarm, null);
    w.answers.push(ai);
    race(w, room, slow);
    const at = w.now(), [, r] = await Promise.all([w.api('POST', '/v1/auth/logout', other.t), w.ask(p, id)]);
    assert.ok(room.alarm !== null && room.alarm <= at + MIN, `鬧鐘在 ${room.alarm === null ? '沒有' : room.alarm - at} 毫秒後`);
    ai.push(start + finish);
    ai.close();
    await r.text();
  });
}

// ── 待辦記下了就當掉 ──
const crashes = {
  '結束場次': ['q:o:', (w: World, p: Person, id: string) => w.api('POST', `/v1/interviews/${id}/end`, p.t)],
  '開始回答': ['q:c:', (w: World, p: Person, id: string) => w.ask(p, id)],
  '第一個字扣場': ['q:o:', (w: World, p: Person, id: string) => w.ask(p, id).then((r) => r.text())],
  '登出': ['a:state', (w: World, p: Person) => w.api('POST', '/v1/auth/logout', p.t)],
} as const;
for (const [what, [key, act]] of Object.entries(crashes))
  check(`${what}：剛記下來物件就當掉，鬧鐘一定已經設了；沒有人再用它也會補做`, async (w) => {
    const p = await w.signIn();
    await w.credits(p, 1);
    const room = w.objects.at('ACCOUNTS', p.id), id = await w.open(p);
    await w.begin(p, await w.open(p, 'practice')).then((r) => r.text());
    await w.settled();
    await w.objects.ring(room); // 之前設的響過了
    assert.equal(room.alarm, null);
    const crashed = w.objects.crashAfter(room, new RegExp(`^${key}`));
    void act(w, p, id).catch(() => {});
    await within(crashed, '當掉', 5000);
    assert.ok(room.alarm !== null, '待辦在，鬧鐘不在');
    w.time.advance(Math.max(0, room.alarm! - w.now()) + 1000);
    for (let i = 0; i < 3 && room.alarm !== null; i++) { await w.objects.ring(room); w.time.advance(MIN); }
    assert.deepEqual([...room.data.keys()].filter((k) => /^q:[oc]:/.test(k)), [], '都補完了');
    if (what === '結束場次') assert.ok((await w.root`select ended_at from ow.interviews where id = ${id}`)[0]!.ended_at);
    if (what === '第一個字扣場') assert.equal((await w.root`select 1 from ow.credits where interview_id = ${id}`).length, 1);
    if (what === '登出') assert.equal((await w.root`select 1 from ow.logins where revoked_at is null`).length, 0);
  });

// ── 資料庫不出聲 ──
check('場次的資料庫連線沒回應：8 秒內放手回 503，下一個請求照常', async (w) => {
  const p = await w.signIn();
  await w.settled();
  w.db.stallNext();
  const t = Date.now();
  isCode(await w.api('PUT', `/v1/interviews/${randomUUID()}`, p.t, { kind: 'practice' }), 503, 'unavailable');
  assert.ok(Date.now() - t < 8000, `等了 ${Date.now() - t} 毫秒`);
  const again = Date.now();
  await w.open(p, 'practice');
  assert.ok(Date.now() - again < 5000, `下一個等了 ${Date.now() - again} 毫秒`);
});
check('停用時場次正在等資料庫：通知照樣馬上到，不排隊', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await w.settled();
  const room = w.objects.at('ACCOUNTS', p.id), t = Date.now();
  // 登入那邊的儲存很慢：setState 不能跟著等
  const gate = deferred();
  w.objects.hook.storage = (r, key) => (r === room && key.startsWith('a:') ? gate.promise : undefined);
  const asked = w.api('GET', '/v1/me', p.t);
  await within(w.objects.call('ACCOUNTS', p.id).setState!('disabled'), 'setState 不等登入', 2000);
  assert.ok(Date.now() - t < 2000);
  gate.resolve();
  await asked;
  isCode(await w.api('POST', `/v1/interviews/${id}/end`, p.t), 401, 'signed_out');
});
check('刪除帳號之後同一個人再登入：是新的帳號、新的物件，場數從 0 開始', async (w) => {
  const p = await w.signIn();
  await w.credits(p, 2);
  assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
  const again = await w.signIn(p.user);
  assert.notEqual(again.id, p.id);
  assert.equal(await w.left(again), 0);
  await w.open(again, 'practice');
});
check('代理出過錯之後，下一個請求照樣叫得到', async (w) => {
  const p = await w.signIn();
  w.objects.hook.storage = (r, key) => { if (r.binding === 'ACCOUNTS' && key.startsWith('q:')) throw new Error('storage down'); };
  w.objects.restart();
  isCode(await w.api('PUT', `/v1/interviews/${randomUUID()}`, p.t, { kind: 'practice' }), 503, 'unavailable');
  w.objects.hook.storage = () => {};
  await w.answer(p, await w.open(p, 'practice'));
});
