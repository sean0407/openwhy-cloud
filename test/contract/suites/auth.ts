// 約定「HTTP」表的 /v1/auth/*，不變的規則 4，內部模組 Auth，audit 的登入類動作
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AUTH_STATE_MS, REFRESH_MS } from '../../../src/contract.ts';
import { clock, isError, rejectsWith, until, within, type AuthHarness, type MakeAuth } from '../harness.ts';
import { BASE, getCode, newUser, pkce, post, signIn, startUrl, tokens } from '../signin.ts';

export function authContract(make: MakeAuth) {
  const run = (name: string, body: (h: AuthHarness, time: ReturnType<typeof clock>) => Promise<void>) =>
    test(`auth｜${name}`, { timeout: 10_000 }, async () => {
      const time = clock(), h = await make({ now: time.now });
      try { await body(h, time); } finally { h.db.mode('ok'); await h.close?.(); }
    });
  const send = (h: AuthHarness) => (r: Request) => h.handle(r);
  const login = (h: AuthHarness, user = newUser()) => signIn(send(h), h.approveGoogle, user);
  const who = (h: AuthHarness, access?: string) =>
    h.auth.identify(new Request(`${BASE}/v1/me`, { headers: access ? { authorization: `Bearer ${access}` } : {} }));
  const refresh = (h: AuthHarness, token: string) => h.handle(post('/v1/auth/refresh', { refresh: token }));
  const exchange = (h: AuthHarness, code: string, verifier: string) => h.handle(post('/v1/auth/token', { code, verifier }));

  run('HTTP start：302 到 Google，回呼只到 http://127.0.0.1:<port>/?code&state', async (h) => {
    for (const port of ['1024', '65535']) {
      const { challenge } = pkce();
      const res = await h.handle(new Request(startUrl({ challenge, port, state: 'app-state-0123456789' }), { redirect: 'manual' }));
      assert.equal(res.status, 302);
      const to = new URL(res.headers.get('location')!);
      assert.equal(to.protocol, 'https:');
      assert.equal(to.hostname, 'accounts.google.com');
      const done = await h.approveGoogle(to.href, newUser());
      assert.equal(done.status, 302);
      const back = new URL(done.headers.get('location')!);
      assert.equal(back.origin, `http://127.0.0.1:${port}`);
      assert.equal(back.username + back.password + back.hash, '');
      assert.equal(back.pathname, '/');
      assert.deepEqual([...back.searchParams.keys()].sort(), ['code', 'state']);
      assert.equal(back.searchParams.get('state'), 'app-state-0123456789');
    }
  });

  run('HTTP start：port 超出 1024–65535、夾帶主機、缺參數都回 400', async (h) => {
    const { challenge } = pkce();
    const ok = { challenge, port: '50000', state: 'app-state-0123456789' };
    const bad: Record<string, string>[] = [
      ...['0', '80', '1023', '65536', '-1', '5000.5', 'abc', '', '4000@evil.example', '4000.evil.example', '4000/x', '4000#'].map((port) => ({ ...ok, port })),
      { port: ok.port, state: ok.state }, { challenge, state: ok.state }, { challenge, port: ok.port },
    ];
    for (const q of bad) await isError(await h.handle(new Request(startUrl(q), { redirect: 'manual' })), 'bad_request');
  });

  run('HTTP start：呼叫端不能指定別的回呼位址', async (h) => {
    const { challenge } = pkce();
    const res = await h.handle(new Request(startUrl({ challenge, port: '50000', state: 'app-state-0123456789', redirect_uri: 'https://evil.example/', host: 'evil.example' }), { redirect: 'manual' }));
    if (res.status === 400) return;
    assert.equal(res.status, 302);
    assert.ok(!res.headers.get('location')!.includes('evil.example'));
    const done = await h.approveGoogle(res.headers.get('location')!, newUser());
    assert.equal(new URL(done.headers.get('location')!).origin, 'http://127.0.0.1:50000');
  });

  run('HTTP token：回 access、到期時間、refresh；identify 認得出帳號', async (h, time) => {
    const user = newUser(), t = await login(h, user);
    assert.ok(t.access_expires_at > time.now(), 'access_expires_at 是未來的 epoch 毫秒');
    const me = await who(h, t.access);
    assert.equal(me?.email, user.email);
    assert.ok(me?.id);
    assert.deepEqual(Object.keys(me!).sort(), ['email', 'id']);
    assert.equal((await who(h, (await login(h, user)).access))?.id, me!.id, '同一個 Google 帳號是同一個帳號');
    assert.notEqual((await who(h, (await login(h)).access))?.id, me!.id);
  });

  run('identify：沒帶、亂帶、被改過的憑證都是 null', async (h) => {
    const t = await login(h);
    assert.equal(await who(h), null);
    assert.equal(await who(h, 'not-a-token'), null);
    assert.equal(await who(h, t.refresh), null, 'refresh 不能當 access 用');
    for (const i of [2, Math.floor(t.access.length / 2), t.access.length - 5]) {
      const other = t.access[i] === 'A' ? 'B' : 'A';
      assert.equal(await who(h, t.access.slice(0, i) + other + t.access.slice(i + 1)), null, `改了第 ${i} 個字`);
    }
  });

  run('HTTP token：別人的 verifier 或沒帶 verifier 拿不到', async (h) => {
    const b = await getCode(send(h), h.approveGoogle, newUser());
    const c = await getCode(send(h), h.approveGoogle, newUser());
    await isError(await exchange(h, b.code, c.verifier), 'bad_request');
    await isError(await h.handle(post('/v1/auth/token', { code: c.code })), 'bad_request');
  });

  run('HTTP token：verifier 錯過一次，那個 code 就作廢', async (h) => {
    const a = await getCode(send(h), h.approveGoogle, newUser());
    await isError(await exchange(h, a.code, pkce().verifier), 'bad_request');
    await isError(await exchange(h, a.code, a.verifier), 'bad_request');
  });

  for (const [name, verifier] of [['沒帶', undefined], ['null', null], ['數字', 5], ['布林', true], ['物件', {}], ['陣列', []], ['空字串', '']] as const) {
    run(`HTTP token：verifier ${name}回 400，那個 code 同時作廢`, async (h) => {
      const c = await getCode(send(h), h.approveGoogle, newUser());
      await isError(await h.handle(post('/v1/auth/token', { code: c.code, verifier })), 'bad_request');
      await isError(await exchange(h, c.code, c.verifier), 'bad_request');
    });
  }

  const begin = async (h: AuthHarness, state = 'app-state-0123456789', port = '50123') => {
    const { verifier, challenge } = pkce();
    const res = await h.handle(new Request(startUrl({ challenge, port, state }), { redirect: 'manual' }));
    assert.equal(res.status, 302);
    return { verifier, google: new URL(res.headers.get('location')!).searchParams.get('state')! };
  };
  const callback = (h: AuthHarness, q: Record<string, string>) =>
    h.handle(new Request(`${BASE}/v1/auth/callback?${new URLSearchParams(q)}`, { redirect: 'manual' }));
  const refused = async (res: Response) => {
    assert.equal(res.headers.get('location'), null, '不能轉址');
    await isError(res, 'bad_request');
  };

  for (const [how, block] of [
    ['刪除帳號', (h: AuthHarness, id: string) => h.remove(id)],
    ['停用', (h: AuthHarness, id: string) => h.disable(id)],
    ['管理指令停用＋reload', async (h: AuthHarness, id: string) => { await h.dbDisable(id); await h.auth.reload(id); }],
  ] as const) {
    run(`${how}之前就開始的登入，之後走到 callback 回 400；別人的照常`, async (h, time) => {
      const user = newUser(), other = newUser();
      const t = await tokens(await (async () => {
        const c = await getCode(send(h), h.approveGoogle, user);
        return exchange(h, c.code, c.verifier);
      })());
      const id = (await who(h, t.access))!.id;
      const mine = await begin(h), theirs = await begin(h);
      time.advance(1000);
      await block(h, id);
      time.advance(1000);
      await refused(await callback(h, { code: await h.googleCode(user), state: mine.google }));
      const ok = await callback(h, { code: await h.googleCode(other), state: theirs.google });
      assert.equal(ok.status, 302, await ok.clone().text());
      if (how !== '刪除帳號') return;
      const again = await signIn(send(h), h.approveGoogle, user); // 重新登入就可以，是新帳號
      assert.notEqual((await who(h, again.access))!.id, id);
    });
  }

  // 資料庫卡住時，刪除／停用排在換碼前面：放開後它先生效，換碼的那筆交易才跑
  for (const how of ['刪除帳號', '停用'] as const) {
    run(`HTTP token：換碼進行中（資料庫卡住）被${how}：回 400、沒有建出新帳號`, async (h) => {
      const user = newUser();
      await login(h, user);
      const id = (await h.audit()).find((e) => e.action === 'login')!.account!;
      const c = await getCode(send(h), h.approveGoogle, user);
      if (how === '停用') await h.dbDisable(id); // 資料庫已停用，換碼進行中 reload 才生效
      h.db.mode('hang');
      const blocking = how === '刪除帳號' ? h.remove(id) : h.auth.reload(id);
      const before = h.db.calls();
      const exchanging = exchange(h, c.code, c.verifier);
      await until(() => h.db.calls() > before, '換碼走到資料庫');
      h.db.mode('ok');
      await within(blocking, how);
      await isError(await within(exchanging, '換碼'), 'bad_request');
      const logins = (await h.audit()).filter((e) => e.action === 'login');
      assert.ok(logins.every((e) => e.account === id), '建出了新帳號');
      assert.equal(logins.length, how === '刪除帳號' ? 0 : 1, '不能多一筆登入');
    });
  }

  run('HTTP callback：帶對的 state 就 302 到本機位址，換得到憑證', async (h) => {
    const user = newUser(), s = await begin(h);
    const res = await callback(h, { code: await h.googleCode(user), state: s.google });
    assert.equal(res.status, 302);
    const back = new URL(res.headers.get('location')!);
    assert.equal(back.origin, 'http://127.0.0.1:50123');
    assert.deepEqual([...back.searchParams.keys()].sort(), ['code', 'state']);
    assert.equal(back.searchParams.get('state'), 'app-state-0123456789');
    const t = await tokens(await exchange(h, back.searchParams.get('code')!, s.verifier));
    assert.equal((await who(h, t.access))?.email, user.email);
  });

  run('HTTP callback：state 不對、沒帶、缺 code 回 400 不轉址', async (h) => {
    const s = await begin(h), code = await h.googleCode(newUser());
    await refused(await callback(h, { code, state: 'made-up-state' }));
    await refused(await callback(h, { code, state: 'app-state-0123456789' }));
    await refused(await callback(h, { code }));
    await refused(await callback(h, { state: s.google }));
  });

  run('HTTP callback：同一個 state 不能用兩次，同時送也只成功一次', async (h) => {
    const s = await begin(h);
    assert.equal((await callback(h, { code: await h.googleCode(newUser()), state: s.google })).status, 302);
    await refused(await callback(h, { code: await h.googleCode(newUser()), state: s.google }));
    const t = await begin(h);
    const codes = await Promise.all(Array.from({ length: 5 }, () => h.googleCode(newUser())));
    const all = await Promise.all(codes.map((code) => callback(h, { code, state: t.google })));
    assert.equal(all.filter((r) => r.status === 302).length, 1);
  });

  run('HTTP callback：state 10 分鐘過期', async (h, time) => {
    const early = await begin(h);
    time.advance(AUTH_STATE_MS - 1000);
    assert.equal((await callback(h, { code: await h.googleCode(newUser()), state: early.google })).status, 302);
    const late = await begin(h);
    time.advance(AUTH_STATE_MS + 1000);
    await refused(await callback(h, { code: await h.googleCode(newUser()), state: late.google }));
  });

  run('503：換憑證時資料庫連不上回 unavailable', async (h) => {
    const a = await getCode(send(h), h.approveGoogle, newUser());
    h.db.mode('error');
    await isError(await exchange(h, a.code, a.verifier), 'unavailable');
  });

  run('503：整個登入流程碰到資料庫壞掉，只會是照常轉址或 unavailable', async (h) => {
    const s = await begin(h);
    h.db.mode('error');
    const res = await callback(h, { code: await h.googleCode(newUser()), state: s.google });
    if (res.status === 302) await isError(await exchange(h, new URL(res.headers.get('location')!).searchParams.get('code')!, s.verifier), 'unavailable');
    else await isError(res, 'unavailable');
  });

  run('503：refresh 時資料庫連不上，恢復後同一個 refresh 還能用', async (h) => {
    const t = await login(h);
    h.db.mode('error');
    await isError(await refresh(h, t.refresh), 'unavailable');
    h.db.mode('ok');
    const next = await tokens(await refresh(h, t.refresh));
    assert.ok(await who(h, next.access));
  });

  run('HTTP token：code 只能用一次，同時送也只成功一次', async (h) => {
    const a = await getCode(send(h), h.approveGoogle, newUser());
    await tokens(await exchange(h, a.code, a.verifier));
    await isError(await exchange(h, a.code, a.verifier), 'bad_request');
    const b = await getCode(send(h), h.approveGoogle, newUser());
    const all = await Promise.all(Array.from({ length: 10 }, () => exchange(h, b.code, b.verifier)));
    assert.equal(all.filter((r) => r.status === 200).length, 1);
  });

  run('HTTP token：code 60 秒內有效', async (h, time) => {
    const a = await getCode(send(h), h.approveGoogle, newUser());
    time.advance(59_000);
    await tokens(await exchange(h, a.code, a.verifier));
    const b = await getCode(send(h), h.approveGoogle, newUser());
    time.advance(61_000);
    await isError(await exchange(h, b.code, b.verifier), 'bad_request');
  });

  run('access 過了 access_expires_at 就失效；refresh 換一組新的', async (h, time) => {
    const t = await login(h);
    time.set(t.access_expires_at + 1000);
    assert.equal(await who(h, t.access), null);
    const next = await tokens(await refresh(h, t.refresh));
    assert.notEqual(next.refresh, t.refresh);
    assert.notEqual(next.access, t.access);
    assert.ok(await who(h, next.access));
  });

  run('HTTP refresh：舊的立即作廢；再拿舊的來用就登出這台裝置，別台不受影響', async (h) => {
    const user = newUser(), one = await login(h, user), two = await login(h, user);
    const next = await tokens(await refresh(h, one.refresh));
    const third = await tokens(await refresh(h, next.refresh));
    await isError(await refresh(h, one.refresh), 'signed_out');
    await isError(await refresh(h, third.refresh), 'signed_out');
    assert.equal(await who(h, third.access), null, '這台裝置的 access 下一個請求就失效');
    assert.ok(await who(h, two.access), '另一台裝置仍在');
    await tokens(await refresh(h, two.refresh));
  });

  run('HTTP refresh：同一個 refresh 同時送，最多一個成功', async (h) => {
    const t = await login(h);
    const all = await Promise.all(Array.from({ length: 10 }, () => refresh(h, t.refresh)));
    assert.ok(all.filter((r) => r.status === 200).length <= 1);
    for (const r of all) if (r.status !== 200) await isError(r, 'signed_out');
    await isError(await refresh(h, 'made-up-refresh-token-000000000000'), 'signed_out');
  });

  run('HTTP logout：204，下一個請求就失效（憑證還沒到期），別台不受影響', async (h) => {
    const user = newUser(), one = await login(h, user), two = await login(h, user);
    assert.ok(await who(h, one.access));
    const res = await h.handle(post('/v1/auth/logout', undefined, one.access));
    assert.equal(res.status, 204);
    assert.equal(await who(h, one.access), null);
    await isError(await refresh(h, one.refresh), 'signed_out');
    assert.ok(await who(h, two.access));
    await isError(await h.handle(post('/v1/auth/logout')), 'signed_out');
  });

  for (const act of ['disable', 'remove'] as const) {
    run(`${act === 'disable' ? '停用' : '刪除帳號'}後，下一個請求就失效，所有裝置都是`, async (h) => {
      const user = newUser(), one = await login(h, user), two = await login(h, user), bystander = await login(h);
      const me = (await who(h, one.access))!;
      await h[act](me.id);
      assert.equal(await who(h, one.access), null);
      assert.equal(await who(h, two.access), null);
      await isError(await refresh(h, one.refresh), 'signed_out');
      await isError(await refresh(h, two.refresh), 'signed_out');
      assert.ok(await who(h, bystander.access));
    });
  }

  run('停用的帳號重新登入也進不來', async (h) => {
    const user = newUser(), me = (await who(h, (await login(h, user)).access))!;
    await h.disable(me.id);
    const got = await login(h, user).then((t) => t, () => null);
    if (got) assert.equal(await who(h, got.access), null);
  });

  run('audit：登入、登出、停用各記一筆；刪除帳號留一筆不含身分的紀錄', async (h) => {
    const user = newUser(), one = await login(h, user), two = await login(h, user);
    const me = (await who(h, one.access))!;
    const mine = async () => (await h.audit()).filter((e) => e.account === me.id).map((e) => e.action).sort();
    assert.deepEqual(await mine(), ['login', 'login']);
    await h.handle(post('/v1/auth/logout', undefined, two.access));
    assert.deepEqual(await mine(), ['login', 'login', 'logout']);
    await h.disable(me.id);
    assert.deepEqual(await mine(), ['disable', 'login', 'login', 'logout']);
    const deletions = async () => (await h.audit()).filter((e) => e.action === 'delete');
    assert.equal((await deletions()).length, 0);
    await h.remove(me.id);
    assert.deepEqual(await deletions(), [{ account: null, action: 'delete' }]);
    assert.deepEqual(await mine(), []);
    assert.ok(!JSON.stringify(await h.audit()).includes(user.email));
  });

  run('reload：資料庫改成停用後，reload 之前還認得，reload 之後所有裝置都失效', async (h) => {
    const user = newUser(), one = await login(h, user), two = await login(h, user), bystander = await login(h);
    const me = (await who(h, one.access))!;
    await h.dbDisable(me.id);
    assert.ok(await who(h, one.access), '只改資料庫不會動到記憶體');
    await h.auth.reload(me.id);
    assert.equal(await who(h, one.access), null);
    assert.equal(await who(h, two.access), null);
    await isError(await refresh(h, one.refresh), 'signed_out');
    assert.ok(await who(h, bystander.access));
  });

  run('reload：資料庫作廢登入後，reload 之後裝置登出；帳號還能重新登入', async (h) => {
    const user = newUser(), one = await login(h, user);
    const me = (await who(h, one.access))!;
    await h.dbSignOut(me.id);
    assert.ok(await who(h, one.access), '只改資料庫不會動到記憶體');
    await h.auth.reload(me.id);
    assert.equal(await who(h, one.access), null);
    await isError(await refresh(h, one.refresh), 'signed_out');
    assert.equal((await who(h, (await login(h, user)).access))?.id, me.id);
  });

  run('reload：什麼都沒改時不影響登入、不寫紀錄，可重複呼叫；沒有這個帳號也不出錯', async (h) => {
    const t = await login(h), me = (await who(h, t.access))!;
    const before = await h.audit();
    await h.auth.reload(me.id);
    await h.auth.reload(me.id);
    await h.auth.reload(randomUUID());
    assert.equal((await who(h, t.access))?.id, me.id);
    assert.deepEqual(await h.audit(), before);
    await tokens(await refresh(h, t.refresh));
  });

  run('reload：資料庫連不上回 unavailable（管理指令要重試）', async (h) => {
    const t = await login(h), me = (await who(h, t.access))!;
    h.db.mode('error');
    await rejectsWith(h.auth.reload(me.id), 'unavailable');
  });

  run('refresh 從發出起 90 天沒用就失效；每次換新重新起算', async (h, time) => {
    let t = await login(h);
    const idle = await login(h);
    for (let i = 0; i < 2; i++) {
      time.advance(REFRESH_MS - 60_000);
      t = await tokens(await refresh(h, t.refresh));
    }
    await isError(await refresh(h, idle.refresh), 'signed_out');
    time.advance(REFRESH_MS + 60_000);
    await isError(await refresh(h, t.refresh), 'signed_out');
  });

  run('HTTP start：state 只收 16 到 128 個英數字、-、_', async (h) => {
    const { challenge } = pkce();
    const at = (state: string) => h.handle(new Request(startUrl({ challenge, port: '50000', state }), { redirect: 'manual' }));
    for (const ok of ['a'.repeat(16), 'Z9_-'.repeat(32)]) assert.equal((await at(ok)).status, 302, ok);
    for (const bad of ['', 'a'.repeat(15), 'a'.repeat(129), ...['.', ' ', '%', '/', '=', '+', '&', '\n', '中'].map((c) => 'a'.repeat(16) + c)]) {
      await isError(await at(bad), 'bad_request');
    }
  });

  run('identify 只查記憶體：不查資料庫，資料庫壞掉或卡住也認得、登出照樣認不得', async (h) => {
    const t = await login(h), gone = await login(h);
    await h.handle(post('/v1/auth/logout', undefined, gone.access));
    const before = h.db.calls();
    for (const m of ['ok', 'error', 'hang'] as const) {
      h.db.mode(m);
      assert.ok(await within(who(h, t.access), `identify（資料庫 ${m}）`));
      assert.equal(await within(who(h, gone.access), 'identify'), null);
    }
    assert.equal(h.db.calls(), before);
  });
}
