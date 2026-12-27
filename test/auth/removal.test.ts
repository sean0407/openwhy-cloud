// 刪除帳號的提交還在路上時補查：要等到結果確定，不能把「還沒落地」當成「沒刪」。
// 提交停在路上（後端早就放棄、斷線了，資料庫那一邊的交易還開著），由檢查決定什麼時候送到、送不送得到
import assert from 'node:assert/strict';
import { isError, until } from '../contract/harness.ts';
import { ADMIN_KEY, bearer, check, code, exchange, login, newUser, refresh, tokens, who, type GoogleUser, type RealHarness, type Tokens } from './real.ts';

type Person = { user: GoogleUser; t: Tokens; id: string };
const person = async (h: RealHarness, user: GoogleUser = newUser()): Promise<Person> => { const t = await login(h, user); return { user, t, id: (await who(h, t.access))!.id }; };
const erase = (h: RealHarness, p: Person) => h.handle(bearer(p.t.access, 'DELETE', '/v1/me', { confirm: p.user.email }));
const reload = (h: RealHarness, p: Person) => h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${p.id}/reload`));
const there = async (h: RealHarness, p: Person) => (await h.root`select 1 from ow.accounts where id = ${p.id}`).length === 1;
/** 送出之後，等到它卡在資料庫的鎖上，或已經有回應；兩種都算補查做到底了。回傳「有回應了沒」 */
async function settledOrBlocked<T>(h: RealHarness, sent: Promise<T>) {
  let answered = false;
  void sent.then(() => { answered = true; }, () => { answered = true; });
  await until(async () => answered || await h.blocked() > 0, '補查走到資料庫', 20_000);
  return () => answered;
}

check('補查時提交還沒落地，後來送到了：等到結果才回，回 204、舊憑證不能用、通知扣場', async (h) => {
  const a = await person(h), other = await login(h, a.user);
  h.line.loseCommit(0, 'held');
  const sent = erase(h, a), answered = await settledOrBlocked(h, sent);
  assert.ok(await there(h, a), '對照組：提交還沒落地');
  assert.equal(answered(), false, '還不知道結果就回了');
  assert.equal(await who(h, a.t.access), null, '還不知道結果就放行舊憑證');
  assert.ok(h.line.land(true));
  assert.equal((await sent).status, 204);
  assert.equal(await there(h, a), false);
  assert.equal(await who(h, a.t.access), null);
  assert.equal(await who(h, other.access), null);
  assert.equal(h.quota.last(a.id), 'deleted');
}, undefined, 60_000);

check('補查時提交還沒落地，最後沒有刪成：等到結果才回 503，登入恢復，沒有通知扣場已刪', async (h) => {
  const a = await person(h);
  h.line.loseCommit(0, 'held');
  const sent = erase(h, a), answered = await settledOrBlocked(h, sent);
  assert.equal(answered(), false, '還不知道結果就回了');
  assert.equal(await who(h, a.t.access), null, '還不知道結果就放行舊憑證');
  assert.ok(h.line.land(false));
  await isError(await sent, 'unavailable');
  assert.ok(await there(h, a));
  assert.ok(await who(h, a.t.access), '其實沒刪，卻把人登出');
  a.t = await tokens(await refresh(h, a.t.refresh));
  assert.ok(!h.quota.calls.some((c) => c.state === 'deleted'));
}, undefined, 60_000);

for (const lands of [true, false]) {
  for (const [next, ask] of Object.entries<(h: RealHarness, p: Person) => Promise<Response>>({ refresh: (h, p) => refresh(h, p.t.refresh), reload })) {
    check(`等到時限提交都沒落地：回 503、舊憑證維持不能用（重新啟動也一樣）；接著 ${next} 也等到${lands ? '真的刪了' : '確定沒刪'}才有結果`, async (h) => {
      const a = await person(h);
      h.line.loseCommit(0, 'held');
      await isError(await erase(h, a), 'unavailable');
      assert.ok(await there(h, a), '對照組：提交還沒落地');
      assert.equal(await who(h, a.t.access), null, '還不知道結果就放行舊憑證');
      h.restart();
      assert.equal(await who(h, a.t.access), null, '重新啟動後放行了');

      const sent = ask(h, a), answered = await settledOrBlocked(h, sent);
      assert.equal(answered(), false, '還不知道結果就回了');
      assert.equal(await who(h, a.t.access), null);
      assert.ok(h.line.land(lands));
      const res = await sent;
      assert.equal(await there(h, a), !lands);
      if (next === 'reload') assert.equal(res.status, 204);
      else if (lands) await isError(res, 'signed_out');
      else a.t = await tokens(res);
      assert.equal(await who(h, a.t.access) !== null, !lands);
      if (lands) assert.equal(h.quota.last(a.id), 'deleted');
      else assert.ok(!h.quota.calls.some((c) => c.state === 'deleted'));
    }, undefined, 60_000);
  }
}

check('提交還在路上時，鬧鐘的補查也等：落地後才收尾，中間不放行', async (h, time) => {
  const a = await person(h);
  h.line.loseCommit(0, 'held');
  await isError(await erase(h, a), 'unavailable');
  time.advance(5 * 60_000);
  const sent = h.flush(), answered = await settledOrBlocked(h, sent);
  assert.equal(answered(), false, '鬧鐘還不知道結果就收尾了');
  assert.equal(await who(h, a.t.access), null);
  assert.ok(h.line.land(true));
  await sent;
  assert.equal(await who(h, a.t.access), null);
  assert.equal(h.quota.last(a.id), 'deleted');
  assert.ok(!h.storage().includes(a.id));
}, undefined, 60_000);

// ── 和登入、扣場的鎖 ──
/** 扣場那一半的交易：先拿扣場的鎖，再寫這個帳號的帳（外鍵會鎖帳號那一列） */
const quotaLock = (id: string) => `quota:${id}`;

// 防止退步：a0c6e61 上就會過（還沒有鎖）
check('鎖：扣場的鎖一直被拿著，刪除照樣做得完（用的不是同一把）', async (h) => {
  const a = await person(h);
  await h.root.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${quotaLock(a.id)}, 0))`;
    assert.equal((await erase(h, a)).status, 204);
  });
}, undefined, 60_000);

// 防止退步：a0c6e61 上就會過
check('鎖：扣場先寫了、刪除和換碼都在等：扣場再寫再提交，三邊都做完，沒有互相等死', async (h) => {
  const a = await person(h), c = await code(h, a.user);
  let sent!: Promise<Response>, swap!: Promise<Response>;
  await h.root.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${quotaLock(a.id)}, 0))`;
    await tx`insert into ow.credits (account_id, delta) values (${a.id}, 1)`;
    sent = erase(h, a);
    await until(async () => await h.blocked() === 1, '刪除在等扣場', 10_000);
    swap = exchange(h, c);
    let answered = false;
    void swap.then(() => { answered = true; });
    await until(async () => answered || await h.blocked() === 2, '換碼也做到底了', 10_000);
    await tx`insert into ow.credits (account_id, delta) values (${a.id}, 2)`;
  });
  assert.equal((await sent).status, 204);
  await isError(await swap, 'bad_request');
  assert.equal(h.quota.last(a.id), 'deleted');
  const rows = await h.rows();
  assert.deepEqual([rows.accounts, rows.credits, rows.logins], [[], [], []]);
}, undefined, 60_000);

check('鎖：刪除只差提交、扣場拿著自己的鎖來寫：扣場等刪除，補查等同一筆，落地後都做完', async (h) => {
  const a = await person(h);
  h.line.loseCommit(0, 'held');
  const sent = erase(h, a);
  await until(async () => (await h.root`select 1 from pg_stat_activity where datname = current_database() and usename = 'ow_app' and state = 'idle in transaction' and query ilike '%delete_account%'`).length === 1, '刪除做到只差提交', 10_000);
  const charge = h.root.begin(async (tx) => {
    await tx`set local lock_timeout = 0`;
    await tx`set local statement_timeout = 0`;
    await tx`select pg_advisory_xact_lock(hashtextextended(${quotaLock(a.id)}, 0))`;
    await tx`insert into ow.credits (account_id, delta) values (${a.id}, 1)`;
  }).then(() => '寫進去了', (e: { code?: string }) => e.code);
  await until(async () => await h.blocked() === 1, '扣場在等刪除', 10_000);
  let answered = false;
  void sent.then(() => { answered = true; });
  await until(async () => answered || await h.blocked() === 2, '補查也在等', 20_000);
  const early = answered;
  assert.ok(h.line.land(true));
  assert.equal(await charge, '23503', '帳號已經不在，扣場要被外鍵擋下，不是等死');
  assert.equal(early, false, '還不知道結果就回了');
  assert.equal((await sent).status, 204);
  assert.equal(await who(h, a.t.access), null);
}, undefined, 60_000);
