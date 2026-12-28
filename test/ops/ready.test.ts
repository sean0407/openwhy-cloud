// 剛部署時第一次讀停止開關，和場次那一半還沒收到停用、恢復。約定見 CONTRACT.md「全站停止」「登入規則」。
import assert from 'node:assert/strict';
import { newUser, post } from '../contract/signin.ts';
import { ADMIN_KEY, MIN, isCode, type Person, type World } from '../join/kit.ts';
import { check, flip, need, ops, reload } from './kit.ts';

const on = (name: string, f: (w: World) => Promise<void>) => check(name, async (w) => { await need(w, 'db'); await f(w); });
async function ask(w: World, p: Person, id: string) {
  const from = Date.now(), r = await w.ask(p, id), ms = Date.now() - from, text = await r.text();
  return { status: r.status, ms, text, body: text.startsWith('{') ? JSON.parse(text) : null };
}

// ── 第一次讀開關 ──
/** 換掉開關的函式：數讀了幾次，並照 body 慢、壞 */
async function reads(w: World) {
  await w.root`create sequence public.switch_reads`;
  await w.root`grant all on sequence public.switch_reads to public`;
  const set = (body: string) => w.root.unsafe(`create or replace function ow.switch_on(p_name text) returns boolean language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
    begin perform nextval('public.switch_reads'); ${body} return (select not stopped from ow.ops_switches where name = p_name); end $$`);
  return { set, count: async () => Number((await w.root`select case when is_called then last_value else 0 end as n from public.switch_reads`)[0]!.n) };
}
/** 舊版留下的全站物件：有今天的費用，沒讀過開關。兩個人各開著一場 */
async function fresh(w: World, body: string) {
  const p = await w.signIn(), id = await w.open(p, 'practice'), q = await w.signIn(), other = await w.open(q, 'practice'), site = w.objects.at('SITE', 'all');
  await w.answer(p, id);
  await w.settled();
  const r = await reads(w);
  await r.set(body);
  w.objects.breakCalls(site);
  for (const key of [...site.data.keys()]) if (key !== 'today' && !/^[rd]:/.test(key)) site.data.delete(key);
  return { p, id, q, other, ...r };
}

on('剛部署：同時來的題等同一次讀開關就送得出去，不回 503；之後每一題都不再讀', async (w) => {
  const s = await fresh(w, 'perform pg_sleep(0.7);'), asked = w.asked.length;
  const all = await Promise.all([ask(w, s.p, s.id), ask(w, s.q, s.other), ask(w, s.p, s.id)]);
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200], all.map((r) => r.text).join('\n'));
  assert.equal(w.asked.length, asked + 3);
  assert.equal(await s.count(), 1, '同時來的要共用一次');
  assert.equal((await ask(w, s.p, s.id)).status, 200);
  assert.equal(await s.count(), 1);
});

on('剛部署而 AI 已經停止：等到讀完回 ai_stopped，不送出', async (w) => {
  const s = await fresh(w, 'perform pg_sleep(0.3);'), asked = w.asked.length;
  await flip(w, 'ai', true);
  isCode(await ask(w, s.p, s.id), 503, 'ai_stopped');
  assert.equal(w.asked.length, asked);
});

on('剛部署而第一次讀失敗：很快回 503、不送出；資料庫好了下一題就可以', async (w) => {
  const s = await fresh(w, "raise exception 'broken';"), asked = w.asked.length, r = await ask(w, s.p, s.id);
  isCode(r, 503, 'unavailable');
  assert.ok(r.ms < 2500, `讀已經失敗了還等 ${r.ms} 毫秒`);
  assert.equal(w.asked.length, asked);
  await s.set('');
  assert.equal((await ask(w, s.p, s.id)).status, 200);
});

on('剛部署而第一次讀卡住：最多等 3 秒就回 503，不送出', async (w) => {
  const s = await fresh(w, 'perform pg_sleep(6);'), asked = w.asked.length, r = await ask(w, s.p, s.id);
  isCode(r, 503, 'unavailable');
  assert.ok(r.ms > 2000 && r.ms < 4500, `等了 ${r.ms} 毫秒`);
  assert.equal(w.asked.length, asked);
});

on('讀到過之後，正在慢慢重讀也不等：照上次的馬上送', async (w) => {
  const s = await fresh(w, '');
  await w.answer(s.p, s.id);
  await s.set('perform pg_sleep(2);');
  const slow = reload(w), n = await s.count();
  await w.until(async () => await s.count() > n, '重讀開始了');
  const r = await ask(w, s.p, s.id);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.ms < 1000, `等了 ${r.ms} 毫秒`);
  assert.equal(await slow, 204);
});

// ── 場次那一半還沒收到 ──
/** 場次那一半收不到狀態：how 給 null 就照常 */
async function deaf(w: World, f: (set: (how: (() => Promise<void>) | null) => void) => Promise<void>) {
  const kind = w.entry.Accounts.prototype as { setState(state: string): Promise<void> }, real = kind.setState;
  try {
    await f((how) => { kind.setState = how ?? real; });
  } finally { kind.setState = real; }
}
const down = async () => { throw new Error('Durable Object reset'); }, never = () => new Promise<void>(() => {});
const renew = async (w: World, p: Person) => (await w.send(post(`/v1/admin/accounts/${p.id}/reload`, undefined, ADMIN_KEY))).status;
const enable = (w: World, p: Person) => w.root`update ow.accounts set disabled_at = null where id = ${p.id}`;
const open = (w: World, p: Person) => w.api('PUT', `/v1/interviews/${crypto.randomUUID()}`, p.t, { kind: 'practice' });
const ring = async (w: World, p: Person) => { w.time.advance(2 * MIN); await w.objects.ring(w.objects.at('ACCOUNTS', p.id)); };

on('管理的重讀：場次那一半沒收到就回 503，收到了才 204；鬧鐘照樣補', async (w) => {
  const p = await w.signIn(), q = await w.signIn();
  for (const x of [p, q]) { assert.equal(await w.disable(x), 204); await enable(w, x); }
  await deaf(w, async (set) => {
    set(down);
    assert.equal(await renew(w, p), 503);
    assert.equal(await renew(w, p), 503, '還欠著，再叫一次也一樣');
    assert.equal(await renew(w, q), 503);
    set(null);
    w.time.advance(1000);
    p.t = (await w.signIn(p.user)).t;
    q.t = (await w.signIn(q.user)).t;
    assert.equal((await open(w, p)).status, 401, '對照組：場次那一半真的還沒恢復');
    assert.equal(await renew(w, p), 204);
    assert.equal((await open(w, p)).status, 200);
    await ring(w, q);
    q.t = (await w.signIn(q.user)).t;
    assert.equal((await open(w, q)).status, 200, '鬧鐘沒有補');
  });
});

on('停用時場次那一半沒收到：回 503，但人已經進不來；一直不回也在 8 秒內有結果', async (w) => {
  const p = await w.signIn(), q = await w.signIn();
  await deaf(w, async (set) => {
    set(down);
    assert.equal(await w.disable(p), 503);
    isCode(await w.api('GET', '/v1/me', p.t), 401, 'signed_out');
    set(never);
    const from = Date.now();
    assert.equal(await w.disable(q), 503);
    assert.ok(Date.now() - from < 8000);
    isCode(await w.api('GET', '/v1/me', q.t), 401, 'signed_out');
  });
});

ops('恢復帳號而場次那一半沒收到：工具說還沒生效；再做一次之後馬上開得了場', async (w, o) => {
  const p = await w.signIn(), args = ['account-start', p.id, '--reason', 'resolved', '--yes'];
  assert.equal(await w.disable(p), 204);
  await deaf(w, async (set) => {
    set(down);
    assert.match(await o.refused('reload_failed', ...args), /再執行同一行/);
    set(null);
    await o.does(...args);
    w.time.advance(1000);
    p.t = (await w.signIn(p.user)).t;
    assert.equal((await open(w, p)).status, 200);
  });
});

on('App 自己的路不受影響：場次那一半沒收到時刪除照樣 204；欠著的時候登入、換新、登出照樣成功而且不等', async (w) => {
  const p = await w.signIn(), q = await w.signIn(), user = newUser();
  await deaf(w, async (set) => {
    set(down);
    assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
    isCode(await w.api('GET', '/v1/me', p.t), 401, 'signed_out');
    await renew(w, q); // 從這裡開始欠著
    set(never);
    const quick = async (what: string, f: () => Promise<unknown>) => { const from = Date.now(); await f(); assert.ok(Date.now() - from < 1500, `${what}等了 ${Date.now() - from} 毫秒`); };
    await quick('換新', async () => {
      const r = await w.send(post('/v1/auth/refresh', { refresh: q.t.refresh }));
      assert.equal(r.status, 200);
      q.t = await r.json() as Person['t'];
      for (const s of [q.t.access, q.t.refresh]) w.secrets.add(s);
    });
    await quick('讀自己', async () => { assert.equal((await w.api('GET', '/v1/me', q.t)).status, 200); });
    await quick('再登入', () => w.signIn(q.user));
    await quick('新的人登入', () => w.signIn(user));
    await quick('登出', async () => { assert.equal((await w.api('POST', '/v1/auth/logout', q.t)).status, 204); });
  });
});
