// 登入碼、refresh、登出、停用：跨 Worker、重新啟動、同時發生、資料庫連不上時都要對
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AUTH_STATE_MS, CODE_MS, REFRESH_MS } from '../../src/contract.ts';
import { isError, sleep, until, within } from '../contract/harness.ts';
import { BASE, pkce, post, startUrl } from '../contract/signin.ts';
import { ADMIN_KEY, bearer, check, code, exchange, login, logout, newUser, refresh, retry, tokens, who, type RealHarness, type Tokens } from './real.ts';

const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
const ok = (all: Response[]) => all.filter((r) => r.status === 200);
const kinds = async (h: RealHarness, action: string) => (await h.audit()).filter((e) => e.action === action).length;
const live = async (h: RealHarness) => (await h.root`select 1 from ow.logins where revoked_at is null`).length;
const reload = (h: RealHarness, id: string) => h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${id}/reload`));
/** 開始一次登入，回傳交給 Google 的 state */
async function begin(h: { handle(r: Request): Promise<Response> }) {
  const { verifier, challenge } = pkce();
  const res = await h.handle(new Request(startUrl({ challenge, port: '50123', state: 'app-state-0123456789' }), { redirect: 'manual' }));
  assert.equal(res.status, 302, await res.clone().text());
  return { verifier, state: new URL(res.headers.get('location')!).searchParams.get('state')! };
}
const back = (h: { handle(r: Request): Promise<Response> }, given: string, state: string) =>
  h.handle(new Request(`${BASE}/v1/auth/callback?${new URLSearchParams({ code: given, state })}`, { redirect: 'manual' }));
const codeIn = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('code')!;
/** 一組憑證要嘛整組能用，要嘛整組不能用，不能只剩一半。檢查完 refresh 會換新 */
async function whole(h: RealHarness, t: Tokens): Promise<boolean> {
  const access = await who(h, t.access) !== null, next = await refresh(h, t.refresh);
  assert.equal(next.status === 200, access, 'access 和 refresh 一個能用、一個不能用');
  return access;
}

check('跨 Worker：每一步落在不同的 Worker、中間重新啟動過，登入照樣走得完', async (h) => {
  const user = newUser(), s = await begin(h.workers[0]!);
  h.restart();
  const done = await back(h.workers[1]!, await h.googleCode(user), s.state);
  assert.equal(done.status, 302, await done.clone().text());
  h.restart();
  const t = await tokens(await exchange(h.workers[2]!, { code: codeIn(done), verifier: s.verifier }));
  h.restart();
  assert.equal((await who(h, t.access))?.email, user.email);
  await tokens(await refresh(h, t.refresh));
});

check('重新啟動後：登入中的還認得、登出的還是認不得，而且都不查資料庫', async (h) => {
  const on = await login(h), off = await login(h);
  assert.equal((await logout(h, off.access)).status, 204);
  h.restart();
  const before = h.db.calls();
  h.db.mode('error');
  assert.ok(await who(h, on.access));
  assert.equal(await who(h, off.access), null);
  assert.equal(h.db.calls(), before);
});

check('重新啟動後：停用的帳號還是進不去', async (h) => {
  const t = await login(h), me = (await who(h, t.access))!;
  await h.dbDisable(me.id);
  assert.equal((await reload(h, me.id)).status, 204);
  h.restart();
  assert.equal(await who(h, t.access), null);
  await isError(await refresh(h, t.refresh), 'signed_out');
});

check('登入碼：同一個 code 同時送到三台 Worker，只成功一次，只留一筆登入', async (h) => {
  h.jitter(3);
  const c = await code(h), all = await Promise.all(many(12, (i) => exchange(h.workers[i % 3]!, c)));
  assert.equal(ok(all).length, 1);
  for (const r of all) if (r.status !== 200) await isError(r, 'bad_request');
  assert.equal((await h.rows()).logins!.length, 1);
  assert.equal(await kinds(h, 'login'), 1);
});

check('登入碼：對的和錯的 verifier 同時送，不會兩邊都過，之後也不能再用', async (h) => {
  const c = await code(h), all = await Promise.all([exchange(h, { ...c, verifier: pkce().verifier }), exchange(h, c)]);
  assert.equal(all[0]!.status, 400);
  assert.ok(ok(all).length <= 1);
  await isError(await exchange(h, c), 'bad_request');
});

check('同一個新的 Google 帳號，兩台裝置同時第一次登入：是同一個帳號，兩台都能用', async (h) => {
  h.jitter(3);
  for (let i = 0; i < 5; i++) {
    const user = newUser(), codes = [await code(h, user), await code(h, user)];
    const both = await Promise.all((await Promise.all(codes.map((c) => exchange(h, c)))).map(tokens));
    const [a, b] = [await who(h, both[0]!.access), await who(h, both[1]!.access)];
    assert.ok(a && b);
    assert.equal(a.id, b.id);
  }
});

check('refresh：同一帳號的 8 台裝置同時換新，全部成功，沒有人被登出', async (h) => {
  h.jitter(3);
  const user = newUser();
  let devices: Tokens[] = [];
  for (let i = 0; i < 8; i++) devices.push(await login(h, user));
  for (let round = 0; round < 3; round++) {
    const all = await Promise.all(devices.map((d, i) => refresh(h.workers[i % 3]!, d.refresh)));
    devices = await Promise.all(all.map(tokens));
  }
  for (const d of devices) assert.ok(await who(h, d.access));
  assert.equal(await kinds(h, 'logout'), 0);
});

check('refresh：同一個同時送到三台 Worker，剛好一個成功；結果不會只剩一半，別台裝置不受影響', async (h) => {
  h.jitter(3);
  for (let i = 0; i < 4; i++) {
    const user = newUser(), one = await login(h, user), two = await login(h, user);
    const all = await Promise.all(many(9, (n) => refresh(h.workers[n % 3]!, one.refresh)));
    assert.equal(ok(all).length, 1);
    for (const r of all) if (r.status !== 200) await isError(r, 'signed_out');
    await whole(h, await tokens(ok(all)[0]!));
    assert.ok(await whole(h, two), '另一台裝置被登出了');
  }
});

check('refresh：舊的被重用後，那台裝置的每一代都作廢（資料庫也是），重新啟動後一樣；登出只記一筆', async (h) => {
  const user = newUser(), first = await login(h, user), other = await login(h, user);
  const second = await tokens(await refresh(h, first.refresh)), third = await tokens(await refresh(h, second.refresh));
  await isError(await refresh(h, second.refresh), 'signed_out');
  h.restart();
  for (const t of [first, second, third]) {
    assert.equal(await who(h, t.access), null);
    await isError(await refresh(h, t.refresh), 'signed_out');
  }
  assert.equal(await live(h), 1, '只剩另一台');
  assert.equal(await kinds(h, 'logout'), 1);
  assert.ok(await whole(h, other));
});

check('refresh：做到一半資料庫斷線回 503，恢復後同一個還能用，沒有被當成重用', async (h) => {
  const t = await login(h);
  h.db.mode('hang');
  const before = h.db.calls(), waiting = refresh(h, t.refresh);
  // 閒置的連線會直接送出查詢；要新開連線的話算不到，等一下就好
  await until(() => h.db.calls() > before, '走到資料庫', 300).catch(() => {});
  h.db.mode('error');
  await isError(await within(waiting, 'refresh', 5000), 'unavailable');
  h.db.mode('ok');
  assert.ok(await who(h, t.access));
  await tokens(await retry(() => refresh(h, t.refresh)));
  assert.equal(await kinds(h, 'logout'), 0);
});

check('refresh 和登出同時發生：登出成功的話，換到的新憑證也不能用', async (h) => {
  h.jitter(3);
  for (let i = 0; i < 8; i++) {
    const t = await login(h), [next, out] = await Promise.all([refresh(h, t.refresh), sleep(i).then(() => logout(h, t.access))]);
    if (out.status !== 204) { // 換新時舊的 access 可以先作廢，這時登出回 401
      await isError(out, 'signed_out');
      continue;
    }
    if (next.status === 200) assert.equal(await whole(h, await tokens(next)), false, '登出後還能用');
    else await isError(next, 'signed_out');
  }
});

check('停用和換碼、refresh 同時發生：reload 完成後，誰都進不去', async (h) => {
  h.jitter(3);
  for (let i = 0; i < 6; i++) {
    const user = newUser(), t = await login(h, user), id = (await who(h, t.access))!.id, c = await code(h, user);
    const got = await Promise.all([exchange(h, c), refresh(h, t.refresh), sleep(i).then(() => h.dbDisable(id)).then(() => reload(h, id))]);
    assert.equal(got[2].status, 204);
    for (const r of [got[0], got[1]]) if (r.status === 200) assert.equal(await whole(h, await tokens(r)), false, '停用後還能用');
    assert.equal(await who(h, t.access), null);
  }
});

check('登出時資料庫連不上：204、立即失效、refresh 也不能用；恢復後自己補寫，重新啟動也不會忘', async (h, time) => {
  const t = await login(h);
  h.db.mode('error');
  assert.equal((await logout(h, t.access)).status, 204);
  assert.equal(await who(h, t.access), null);
  assert.notEqual((await refresh(h, t.refresh)).status, 200);
  h.restart();
  h.db.mode('ok');
  await isError(await retry(() => refresh(h, t.refresh)), 'signed_out');
  time.advance(10 * 60_000);
  await h.flush();
  assert.equal(await live(h), 0, '資料庫沒有補寫登出');
  assert.equal(await kinds(h, 'logout'), 1);
});

check('登出補寫：沒有任何新的請求，鬧鐘時間到了也會做完', async (h, time) => {
  const t = await login(h);
  h.db.mode('error');
  assert.equal((await logout(h, t.access)).status, 204);
  h.db.mode('ok');
  h.restart();
  time.advance(10 * 60_000);
  await h.flush();
  assert.equal(await live(h), 0);
  assert.equal(await kinds(h, 'logout'), 1);
});

// ── 換 Email、同 Email ──
check('同一個 Google 帳號換了 Email：還是同一個帳號，Email 跟著更新', async (h) => {
  const user = newUser(), me = (await who(h, (await login(h, user)).access))!;
  const moved = { sub: user.sub, email: 'moved@example.com' }, after = await login(h, moved);
  assert.deepEqual(await who(h, after.access), { id: me.id, email: moved.email });
  assert.equal((await h.rows()).accounts!.length, 1);
});

check('同一個 Email、不同的 Google 帳號：是兩個帳號，誰也接管不了誰', async (h) => {
  const user = newUser(), mine = await login(h, user), me = (await who(h, mine.access))!;
  for (const email of [user.email, user.email.toUpperCase()]) {
    const theirs = await login(h, { sub: newUser().sub, email }), them = (await who(h, theirs.access))!;
    assert.notEqual(them.id, me.id);
    await h.remove(them.id);
    assert.ok(await who(h, mine.access), '別人刪自己的帳號，影響到我');
  }
  assert.ok(await whole(h, mine));
});

check('別人後來改用我的舊 Email：拿不到我的帳號；我再登入還是原來的', async (h) => {
  const user = newUser(), id = (await who(h, (await login(h, user)).access))!.id, moved = { sub: user.sub, email: 'moved@example.com' };
  await login(h, moved);
  const other = newUser();
  await login(h, other);
  assert.notEqual((await who(h, (await login(h, { sub: other.sub, email: user.email })).access))!.id, id);
  assert.equal((await who(h, (await login(h, moved)).access))!.id, id);
});

// ── 不洩漏 ──
check('錯誤訊息：refresh 不管為什麼不行，回應都一模一樣', async (h, time) => {
  const old = await login(h);
  time.advance(REFRESH_MS + 60_000);
  const out = await login(h), disabled = await login(h), deleted = await login(h), used = await login(h);
  await logout(h, out.access);
  await h.disable((await who(h, disabled.access))!.id);
  await h.remove((await who(h, deleted.access))!.id);
  await tokens(await refresh(h, used.refresh));
  const answers = new Set<string>();
  for (const token of [old.refresh, out.refresh, disabled.refresh, deleted.refresh, used.refresh, 'made-up-refresh-token-000000000000', '00000000-0000-4000-8000-000000000000.made-up']) {
    const res = await refresh(h, token);
    answers.add(`${res.status} ${await res.text()}`);
  }
  assert.equal(answers.size, 1, [...answers].join('\n'));
  assert.ok([...answers][0]!.startsWith('401 '));
});

check('錯誤訊息：換碼不管是用過、過期、亂編還是 verifier 不對，回應都一模一樣', async (h, time) => {
  const late = await code(h);
  time.advance(CODE_MS + 1000);
  const used = await code(h), wrong = await code(h);
  await tokens(await exchange(h, used));
  const answers = new Set<string>();
  for (const c of [late, used, { code: wrong.code, verifier: pkce().verifier }, { code: 'made-up-code-0000000000000000', verifier: wrong.verifier }]) {
    const res = await exchange(h, c);
    answers.add(`${res.status} ${await res.text()}`);
  }
  assert.equal(answers.size, 1, [...answers].join('\n'));
  assert.ok([...answers][0]!.startsWith('400 '));
});

check('保存的東西：資料庫和 storage 裡只有雜湊，沒有任何憑證、登入碼或 Google 的憑證', async (h) => {
  const user = newUser(), c = await code(h, user), during = await h.dump();
  const t = await tokens(await exchange(h, c)), next = await tokens(await refresh(h, t.refresh)), after = await h.dump();
  const google = [...h.google.secrets].filter((s) => s.length > 20);
  assert.ok(google.length >= 3, '對照組：有發出 Google 的憑證');
  for (const s of [c.code, c.verifier, t.access, t.refresh, next.access, next.refresh, ...google]) {
    // 憑證前段可以是定位用的編號，所以最後一段也要單獨查
    for (const part of [s, s.split('.').at(-1)!]) if (part.length > 20) assert.ok(!during.includes(part) && !after.includes(part), '存了原文');
  }
});

check('紀錄：各種失敗走過一遍，console 沒有憑證、密碼、Email（每條檢查結束時也都會查）', async (h) => {
  const user = newUser(), t = await login(h, user), c = await code(h, user);
  h.db.mode('error');
  await isError(await exchange(h, c), 'unavailable');
  await isError(await refresh(h, t.refresh), 'unavailable');
  h.db.mode('ok');
  h.google.override = async () => { throw new Error([...h.google.secrets].join(' ')); }; // 錯誤訊息本身帶著秘密
  const s = await begin(h);
  await isError(await back(h, await h.googleCode(user), s.state), 'unavailable');
  await isError(await h.handle(post('/v1/auth/token', { code: c.code, verifier: 5 })), 'bad_request');
  for (const secret of [t.access, t.refresh, c.code, user.email, user.sub, ...h.google.secrets]) assert.ok(!h.logs().includes(secret));
});

check('回應不准被快取：換碼、refresh、帶登入碼的轉址都是 no-store', async (h) => {
  const user = newUser(), s = await begin(h), done = await back(h, await h.googleCode(user), s.state);
  const got = await exchange(h, { code: codeIn(done), verifier: s.verifier });
  const next = await refresh(h, (await tokens(got.clone())).refresh);
  assert.deepEqual([done, got, next].map((r) => [r.status, r.headers.get('cache-control')]), [[302, 'no-store'], [200, 'no-store'], [200, 'no-store']]);
});

check('過期的登入（state、登入碼）自己清掉：不必等下一次登入，storage 什麼都不留', async (h, time) => {
  await code(h); // 沒拿去換
  await begin(h); // 沒走完
  assert.notEqual(h.storage(), '', '對照組：還沒過期時有存');
  time.advance(AUTH_STATE_MS + 1000);
  await h.flush();
  assert.equal(h.storage(), '');
});

check('刪除後留的 Google 帳號雜湊要加鹽：storage 裡沒有直接算得出來的雜湊', async (h) => {
  const user = newUser();
  await h.remove((await who(h, (await login(h, user)).access))!.id);
  const kept = h.storage();
  assert.ok(!kept.includes(user.sub) && !kept.includes(user.email));
  for (const algorithm of ['sha256', 'sha1', 'md5', 'sha512']) {
    for (const form of ['hex', 'base64', 'base64url'] as const) assert.ok(!kept.includes(createHash(algorithm).update(user.sub).digest(form)), `留了沒加鹽的 ${algorithm}`);
  }
});

// ── /v1/me 與管理 reload ──
check('GET /v1/me：只回自己的 id、email、剩下的場數；管理 reload 之後立刻 401', async (h) => {
  const user = newUser(), t = await login(h, user), me = (await who(h, t.access))!, other = (await who(h, (await login(h)).access))!;
  await h.admin`insert into ow.credits (account_id, delta) values (${me.id}, 3), (${other.id}, 40)`;
  const res = await h.handle(bearer(t.access));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { id: me.id, email: user.email, interviews_left: 3 });
  await isError(await h.handle(new Request(`${BASE}/v1/me`)), 'signed_out');
  await h.dbSignOut(me.id);
  assert.equal((await reload(h, me.id)).status, 204);
  await isError(await h.handle(bearer(t.access)), 'signed_out');
});

check('管理 reload：沒帶或不對的密鑰回 404，和亂編的路徑一模一樣，也不生效', async (h) => {
  const t = await login(h), me = (await who(h, t.access))!;
  await h.dbDisable(me.id);
  const missing = await h.handle(new Request(`${BASE}/v1/no-such-path`, { method: 'POST' })), text = await missing.text();
  assert.equal(missing.status, 404);
  for (const key of ['', 'wrong', t.access, `${ADMIN_KEY}x`, ADMIN_KEY.slice(0, -1)]) {
    const res = await h.handle(bearer(key, 'POST', `/v1/admin/accounts/${me.id}/reload`));
    assert.deepEqual([res.status, await res.text()], [404, text]);
  }
  assert.ok(await who(h, t.access));
});
