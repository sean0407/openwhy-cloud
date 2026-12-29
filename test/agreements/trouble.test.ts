// 同意說明與條款：同時發生的事、資料庫壞掉的時候。不知道有沒有同意，就不能當成同意過。寫功能的人不能改 test/agreements。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sleep } from '../contract/harness.ts';
import { IN_FORCE } from '../contract/signin.ts';
import { isCode, type Person, type World } from '../join/kit.ts';
import { KINDS, OLD, agree, agrees, check, kept, mustAgree, pairs, put, timed, traces } from './kit.ts';

const erase = (w: World, p: Person) => w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email });
/** 有幾個後端的查詢卡在資料庫的鎖上 */
const blocked = async (w: World) => Number((await w.root`select count(*) as n from pg_stat_activity where datname = current_database() and usename = 'ow_app' and cardinality(pg_blocking_pids(pid)) > 0`)[0]!.n);
/** 資料庫恢復之後，剛開始幾次還可能撞到舊連線 */
async function again<T extends { status: number }>(go: () => Promise<T>): Promise<T> {
  let r = await go();
  for (const end = Date.now() + 6000; r.status === 503 && Date.now() < end; r = await go()) await sleep(100);
  return r;
}

// ── 同時 ──
check('兩台裝置同時送同一組，連送好幾次：每個都是 204，只記一筆', async (w) => {
  const p = await w.signIn(undefined, false), q = await w.signIn(p.user, false);
  w.db.jitter(15);
  const all = await Promise.all(Array.from({ length: 10 }, (_, i) => agree(w, i % 2 ? p : q)));
  w.db.jitter(0);
  assert.deepEqual(all.map((r) => r.status), all.map(() => 204));
  assert.deepEqual(await pairs(w, p), [IN_FORCE]);
});
check('同時送不同的兩組、不同的人：各記各的', async (w) => {
  const p = await w.signIn(undefined, false), q = await w.signIn(undefined, false);
  w.db.jitter(15);
  const all = await Promise.all([agree(w, p), agree(w, p, OLD), agree(w, q, OLD), agree(w, p), agree(w, q, OLD)]);
  w.db.jitter(0);
  assert.deepEqual(all.map((r) => r.status), [204, 204, 204, 204, 204]);
  assert.deepEqual([new Set((await pairs(w, p)).map((x) => x.privacy)), await pairs(w, q)], [new Set([OLD.privacy, IN_FORCE.privacy]), [OLD]]);
  mustAgree(await put(w, q));
});
check('同意的同時開場：開得了或 403，沒有別的；403 就什麼都沒留下；同意回來之後一定開得了', async (w) => {
  w.db.jitter(15);
  const people: Person[] = [];
  for (let i = 0; i < 6; i++) people.push(await w.signIn(undefined, false));
  await Promise.all(people.map(async (p) => {
    const id = randomUUID(), [said, opened] = await Promise.all([agree(w, p), put(w, p, 'practice', id)]);
    assert.equal(said.status, 204);
    if (opened.status !== 200) mustAgree(opened);
    assert.equal((await traces(w, p)).interviews, opened.status === 200 ? 1 : 0);
    assert.equal((await put(w, p, 'practice', id)).status, 200);
  }));
  w.db.jitter(0);
});
check('同意還沒提交時開場：403，不等它；真的提交之後才開得了', async (w) => {
  const p = await w.signIn(undefined, false);
  w.db.loseCommit(0, 'held');
  const saying = timed('同意', agree(w, p));
  await w.until(async () => (await w.root`select 1 from pg_stat_activity where datname = current_database() and usename = 'ow_app' and state = 'idle in transaction'`).length > 0, '停在提交', 5000);
  mustAgree(await timed('開場', put(w, p)));
  assert.ok(w.db.land(true), '對照組：提交停在路上');
  assert.equal((await saying).status, 204);
  assert.equal((await put(w, p)).status, 200);
});

// ── 和刪除帳號 ──
check('刪除還沒提交時同意：401，不留下任何一筆，刪除照樣做完，沒有互相等死', async (w) => {
  const p = await w.signIn(undefined, false);
  w.db.loseCommit(0, 'held');
  const going = erase(w, p);
  await w.until(async () => (await w.root`select 1 from pg_stat_activity where datname = current_database() and usename = 'ow_app' and state = 'idle in transaction'`).length > 0, '刪除停在提交', 5000);
  const saying = agree(w, p);
  let answered = false;
  void saying.then(() => { answered = true; });
  await w.until(async () => answered || await blocked(w) > 0, '同意走到底了', 5000);
  assert.ok(w.db.land(true), '對照組：提交停在路上');
  isCode(await saying, 401, 'signed_out');
  assert.equal((await going).status, 204);
  assert.deepEqual(await kept(w), []);
});
check('同意還沒提交時刪除帳號：刪除等它，兩邊都做完，不留下任何一筆', async (w) => {
  const p = await w.signIn(undefined, false);
  w.db.loseCommit(0, 'held');
  const saying = agree(w, p);
  await w.until(async () => (await w.root`select 1 from pg_stat_activity where datname = current_database() and usename = 'ow_app' and state = 'idle in transaction'`).length > 0, '同意停在提交', 5000);
  const going = erase(w, p);
  await w.until(async () => await blocked(w) > 0, '刪除在等', 5000);
  assert.ok(w.db.land(true));
  assert.ok([204, 401].includes((await saying).status));
  assert.equal((await going).status, 204);
  assert.deepEqual(await kept(w), []);
});
check('同時同意、開場、刪除帳號：刪除成功；同意是 204 或 401；什麼都不留，別人的還在', async (w) => {
  const other = await w.signIn(), people: Person[] = [];
  for (let i = 0; i < 6; i++) people.push(await w.signIn(undefined, false));
  w.db.jitter(15);
  await Promise.all(people.map(async (p) => {
    const [said, , opened, gone] = await Promise.all([agree(w, p), agree(w, p, OLD), put(w, p), erase(w, p)]);
    assert.ok([204, 401].includes(said.status), said.text);
    assert.ok([200, 401, 403].includes(opened.status), opened.text);
    assert.equal(gone.status, 204, gone.text);
    isCode(await agree(w, p), 401, 'signed_out');
    isCode(await put(w, p), 401, 'signed_out');
  }));
  w.db.jitter(0);
  assert.deepEqual((await kept(w)).map((r) => r.account_id), [other.id]);
});
check('認過人之後、寫進去之前帳號從資料庫消失：401，不是 503', async (w) => {
  const p = await w.signIn(undefined, false);
  await w.root.begin(async (x) => { await x`select set_config('app.me', ${p.id}, true)`; await x`select ow.delete_account()`; }); // 帳號物件還不知道
  isCode(await agree(w, p), 401, 'signed_out');
  assert.deepEqual(await kept(w), []);
});

// ── 資料庫壞掉 ──
for (const [how, on, off] of [
  ['直接切斷', (w) => { w.db.control.mode('error'); }, (w) => { w.db.control.mode('ok'); }],
  ['接起來就道別', (w) => { w.db.hangUp('polite'); w.db.control.mode('error'); }, (w) => { w.db.control.mode('ok'); }],
  ['接起來就不理', (w) => { w.db.control.mode('hang'); }, (w) => { w.db.control.mode('ok'); }],
  ['連著但不出聲', (w) => { w.db.silence(/./s); }, (w) => { w.db.silence(null); }],
  ['只有同意的表不出聲', (w) => { w.db.silence(/agreements/); }, (w) => { w.db.silence(null); }],
] as [string, (w: World) => void, (w: World) => void][])
  check(`資料庫${how}：同意與開場 8 秒內回 503；同意過的人也不能先開；恢復後再送就好，紀錄裡沒有版本與帳號`, async (w) => {
    const fresh = await w.signIn(undefined, false), said = await w.signIn(undefined, false);
    await agrees(w, said);
    const ids = KINDS.slice(1).map((kind) => [kind, randomUUID()] as const);
    on(w);
    const all = await Promise.all([timed('同意', agree(w, fresh)), timed('沒同意的人開場', put(w, fresh)), ...ids.map(([kind, id]) => timed('同意過的人開場', put(w, said, kind, id)))]);
    // 內容不對、沒登入，不用問資料庫就知道
    isCode(await timed('版本不認得', agree(w, fresh, { ...IN_FORCE, terms: 'x'.repeat(43) })), 400, 'bad_request');
    isCode(await timed('沒登入', w.api('POST', '/v1/agreements', null, IN_FORCE)), 401, 'signed_out');
    off(w);
    await w.db.settled();
    for (const r of all) { isCode(r, 503, 'unavailable'); assert.ok(!r.text.includes(IN_FORCE.privacy)); }
    assert.equal((await again(() => agree(w, fresh))).status, 204);
    assert.deepEqual(await pairs(w, fresh), [IN_FORCE]);
    assert.equal((await again(() => put(w, fresh))).status, 200);
    for (const [kind, id] of ids) assert.equal((await again(() => put(w, said, kind, id))).status, 200, kind);
    assert.equal((await traces(w, said)).interviews, 2);
    for (const x of [fresh.id, said.id]) assert.ok(!w.logs().includes(x), w.logs());
  });
for (const how of ['cut', 'silent', 'never'] as const)
  check(`同意的提交出事（${how}）：8 秒內回 503 或 204；再送一次是 204，只有完整的一筆`, async (w) => {
    const p = await w.signIn(undefined, false);
    w.db.loseCommit(0, how);
    const r = await timed('同意', agree(w, p)), first = await kept(w, p);
    if (r.status !== 204) isCode(r, 503, 'unavailable');
    if (r.status === 204) assert.equal(first.length, 1, '說好了卻沒有記');
    assert.equal(first.length, how === 'never' && r.status === 503 ? 0 : 1);
    assert.equal((await again(() => agree(w, p))).status, 204);
    assert.deepEqual(await pairs(w, p), [IN_FORCE]);
    if (first.length) assert.deepEqual(await kept(w, p), first, '第一次的時間不變');
    assert.equal((await put(w, p)).status, 200);
  });
