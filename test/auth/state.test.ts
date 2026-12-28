// 停用、恢復、刪除時通知扣場模組（共用同一個帳號物件）：順序、失敗後補送、重新登入不受舊訊號影響
import assert from 'node:assert/strict';
import { isError, sleep, until } from '../contract/harness.ts';
import { ADMIN_KEY, bearer, check, code, exchange, login, logout, newUser, refresh, retry, tokens, who, type GoogleUser, type RealHarness, type Time, type Tokens } from './real.ts';

type Person = { id: string; user: GoogleUser; t: Tokens };
const person = async (h: RealHarness): Promise<Person> => {
  const user = newUser(), t = await login(h, user);
  return { user, t, id: (await who(h, t.access))!.id };
};
const reload = async (h: RealHarness, id: string) => {
  const res = await h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${id}/reload`));
  assert.equal(res.status, 204, await res.text());
};
const erase = (h: RealHarness, p: Person) => h.handle(bearer(p.t.access, 'DELETE', '/v1/me', { confirm: p.user.email }));
const enable = (h: RealHarness, id: string) => h.admin`update ow.accounts set disabled_at = null where id = ${id}`;
const sent = (h: RealHarness, id: string) => h.quota.calls.filter((c) => c.account === id);
/** 過 10 分鐘，做完到期的鬧鐘；沒有任何新的請求 */
const later = async (h: RealHarness, time: Time) => { time.advance(10 * 60_000); await h.flush(); };
const down = async () => { throw new Error('Durable Object reset'); };
/** access、refresh 都不能用 */
async function out(h: RealHarness, p: Person) {
  assert.equal(await who(h, p.t.access), null);
  await isError(await refresh(h, p.t.refresh), 'signed_out');
}
const act: Record<'disabled' | 'deleted', (h: RealHarness, p: Person) => Promise<void>> = {
  disabled: async (h, p) => {
    await h.dbDisable(p.id);
    const res = await h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${p.id}/reload`));
    assert.equal(res.status, h.quota.answer === down ? 503 : 204, await res.text()); // 對方沒收到就還沒做完
  },
  deleted: async (h, p) => { assert.equal((await erase(h, p)).status, 204); },
};

check('通知扣場：停用和恢復都在資料庫提交、reload 之後才送', async (h) => {
  const a = await person(h), b = await person(h);
  await h.dbDisable(a.id);
  assert.ok(sent(h, a.id).every((c) => c.state === 'active'), 'reload 之前就送了');
  await reload(h, a.id);
  assert.equal(h.quota.last(a.id), 'disabled');
  await enable(h, a.id);
  assert.equal(h.quota.last(a.id), 'disabled');
  await reload(h, a.id);
  assert.equal(h.quota.last(a.id), 'active');
  assert.equal((await who(h, (await login(h, a.user)).access))?.id, a.id, '恢復後可以重新登入');
  assert.ok(h.quota.calls.every((c) => c.state === c.database), '送的和資料庫當時的狀態不同');
  assert.ok(sent(h, b.id).every((c) => c.state === 'active'), '通知到別人');
});

check('通知扣場：刪除在資料庫提交之後才送，送的時候帳號已經不在', async (h) => {
  const a = await person(h), b = await person(h);
  await act.deleted(h, a);
  assert.deepEqual(sent(h, a.id).at(-1), { account: a.id, state: 'deleted', database: 'deleted', ok: true });
  assert.ok(h.quota.calls.every((c) => c.state === c.database));
  assert.ok(sent(h, b.id).every((c) => c.state === 'active'), '通知到別人');
});

check('通知扣場：資料庫刪除失敗就不能送 deleted，之後的補送也不行', async (h, time) => {
  const a = await person(h);
  h.db.mode('error');
  await isError(await erase(h, a), 'unavailable');
  await later(h, time);
  h.db.mode('ok');
  assert.equal((await retry(() => h.handle(bearer(a.t.access)))).status, 200, '沒刪成就還登入著');
  await later(h, time);
  assert.ok(sent(h, a.id).every((c) => c.state === 'active'));
  assert.equal((await who(h, (await login(h, a.user)).access))?.id, a.id);
});

for (const state of ['disabled', 'deleted'] as const) {
  const name = state === 'disabled' ? '停用' : '刪除';
  check(`通知扣場：${name}時對方失敗，照樣立刻進不去；一直重試到成功，成功後就停`, async (h, time) => {
    const a = await person(h);
    h.quota.answer = down;
    await act[state](h, a);
    await out(h, a);
    for (let i = 1; i <= 4; i++) {
      const before = sent(h, a.id).length;
      h.restart();
      await later(h, time);
      assert.ok(sent(h, a.id).length > before, `第 ${i} 個 10 分鐘內沒有重試`);
      await out(h, a);
    }
    if (state === 'disabled') {
      const got = await login(h, a.user).catch(() => null);
      if (got) assert.equal(await who(h, got.access), null, '還沒補送完，停用的帳號就進得來');
    } else assert.ok(!h.storage().includes(a.user.email) && !h.storage().includes(a.user.sub), '待補紀錄留了個資');
    h.quota.answer = async () => {};
    await later(h, time);
    assert.equal(h.quota.last(a.id), state);
    const done = sent(h, a.id).length;
    for (let i = 0; i < 3; i++) await later(h, time);
    assert.equal(sent(h, a.id).length, done, '成功之後還一直送');
    assert.ok(h.quota.calls.every((c) => c.state === c.database));
    if (state === 'deleted') assert.equal(h.storage(), '', '補送完還有東西留著');
  });

  check(`通知扣場：${name}時送到一半物件被重啟，重啟後會補送`, async (h, time) => {
    const a = await person(h);
    h.quota.answer = () => new Promise(() => {}); // 永遠等不到回應
    void act[state](h, a).catch(() => {});
    await until(() => sent(h, a.id).some((c) => c.state === state), '送出通知', 5000);
    h.restart();
    h.quota.answer = async () => {};
    await later(h, time);
    assert.equal(h.quota.last(a.id), state);
    await out(h, a);
  });
}

check('通知扣場：待補的停用遇到恢復，最後是 active，舊的停用不會晚到蓋掉', async (h, time) => {
  const a = await person(h);
  h.quota.answer = down;
  await act.disabled(h, a);
  h.quota.answer = async () => {};
  await enable(h, a.id);
  await reload(h, a.id);
  await later(h, time);
  await later(h, time);
  assert.equal(h.quota.last(a.id), 'active');
  assert.ok(sent(h, a.id).every((c) => !c.ok || c.state === 'active'), '恢復後又送了 disabled');
});

check('通知扣場：待補的停用遇到刪除，最後是 deleted', async (h, time) => {
  const a = await person(h);
  h.quota.answer = down;
  await act.disabled(h, a);
  await h.remove(a.id);
  h.quota.answer = async () => {};
  await later(h, time);
  await later(h, time);
  assert.equal(h.quota.last(a.id), 'deleted');
});

check('通知扣場：重複、同時呼叫 reload 和刪除都不出錯，最後一定是 deleted', async (h, time) => {
  h.jitter(3);
  for (let i = 0; i < 6; i++) {
    const a = await person(h);
    await act.disabled(h, a);
    await Promise.all([reload(h, a.id), reload(h, a.id)]);
    assert.equal(h.quota.last(a.id), 'disabled');
    await Promise.all([reload(h, a.id), sleep(i).then(() => h.remove(a.id)), h.remove(a.id), sleep(5 - i).then(() => reload(h, a.id))]);
    await h.remove(a.id);
    await reload(h, a.id);
    await later(h, time);
    assert.equal(h.quota.last(a.id), 'deleted');
  }
});

check('刪除後重新登入：是新帳號；舊的 deleted 還在補送、補送完，都不影響新帳號', async (h, time) => {
  const a = await person(h);
  h.quota.answer = down;
  await act.deleted(h, a);
  const again = await tokens(await exchange(h, await code(h, a.user))), me = (await who(h, again.access))!;
  assert.notEqual(me.id, a.id);
  const works = async () => {
    const res = await h.handle(bearer((await login(h, a.user)).access));
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json() as { id: string }).id, me.id);
  };
  await later(h, time);
  await works();
  h.quota.answer = async () => {};
  await later(h, time);
  assert.equal(h.quota.last(a.id), 'deleted');
  h.restart();
  await works();
  await tokens(await refresh(h, again.refresh));
  assert.ok(sent(h, me.id).every((x) => x.state === 'active'), '新帳號收到了舊帳號的訊號');
});

check('共用帳號物件：扣場排的鬧鐘不會被登入、refresh、登出、停用、刪除弄丟或拖延', async (h, time) => {
  const user = newUser(), t = await login(h, user), id = (await who(h, t.access))!.id;
  const plan = () => h.other.plan(id, time.now() + 60 * 60_000);
  const rings = async (what: string) => {
    for (let i = 0; i < 6; i++) await later(h, time);
    assert.equal(h.other.due(id), null, `${what}之後，扣場的工作沒有準時做`);
  };
  plan();
  const next = await tokens(await refresh(h, t.refresh)), other = await login(h, user);
  assert.equal((await logout(h, other.access)).status, 204);
  await rings('登入、refresh、登出');
  plan();
  await reload(h, id);
  await rings('reload');
  plan();
  h.quota.answer = down; // 登入這一半一直做不完，扣場那一半照樣要做
  await act.disabled(h, { id, user, t: next });
  await rings('停用');
  plan();
  await h.remove(id);
  await rings('刪除');
  h.quota.answer = async () => {};
  await later(h, time);
  assert.equal(h.quota.last(id), 'deleted');
});

check('共用帳號物件：扣場的工作一秒後就要做，登入的待補不會把它往後推', async (h, time) => {
  const a = await person(h);
  h.other.plan(a.id, time.now() + 1000);
  h.quota.answer = down;
  await act.disabled(h, a);
  time.advance(1000);
  await h.flush();
  assert.equal(h.other.due(a.id), null, '扣場的工作被延後了');
  h.quota.answer = async () => {};
  await later(h, time);
  assert.equal(h.quota.last(a.id), 'disabled');
});

check('共用帳號物件：扣場的鬧鐘排得很晚時，登入的待補還是 10 分鐘內重試', async (h, time) => {
  const a = await person(h);
  h.other.plan(a.id, time.now() + 5 * 60 * 60_000);
  h.quota.answer = down;
  await act.disabled(h, a);
  h.quota.answer = async () => {};
  await later(h, time);
  assert.equal(h.quota.last(a.id), 'disabled');
});

check('帳號物件剛好重啟：那一次回 503，下一次就正常（出過錯的代理不重用）', async (h) => {
  const a = await person(h), one = h.workers[0]!;
  assert.equal((await one.handle(bearer(a.t.access))).status, 200);
  h.crashOnce();
  await isError(await one.handle(bearer(a.t.access)), 'unavailable');
  assert.equal((await one.handle(bearer(a.t.access))).status, 200);
  h.crashOnce();
  await isError(await refresh(one, a.t.refresh), 'unavailable');
  await tokens(await refresh(one, a.t.refresh));
});
