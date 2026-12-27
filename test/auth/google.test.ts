// 和 Google 之間：送出去的內容、id_token 的檢查、金鑰輪替、要信任誰（設定）
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HOUR, isError } from '../contract/harness.ts';
import { BASE, pkce, startUrl } from '../contract/signin.ts';
import { CLIENT_ID, CLIENT_SECRET, REAL, TEST_ISSUER, encode, encodeHmac, encodeUnsigned, jwk, newKey, pem, testUrls, type Token } from './google.ts';
import { ADMIN_KEY, check, code, exchange, login, makeReal, newUser, tokens, who, type RealHarness, type Settings } from './real.ts';

const attacker = newKey();
const none = async (h: RealHarness) => {
  const rows = await h.rows();
  assert.deepEqual([rows.accounts, rows.logins, rows.audit], [[], [], []], '不該建出帳號或登入');
};
const begin = async (h: RealHarness, state = 'app-state-0123456789') => {
  const { verifier, challenge } = pkce();
  const res = await h.handle(new Request(startUrl({ challenge, port: '50123', state }), { redirect: 'manual' }));
  assert.equal(res.status, 302, await res.clone().text());
  const to = new URL(res.headers.get('location')!);
  return { verifier, to, state: to.searchParams.get('state')! };
};
const back = (h: RealHarness, q: Record<string, string>) => h.handle(new Request(`${BASE}/v1/auth/callback?${new URLSearchParams(q)}`, { redirect: 'manual' }));
const refused = async (res: Response, status: 'bad_request' | 'unavailable' = 'bad_request') => {
  assert.equal(res.headers.get('location'), null, '不能轉址');
  const { text } = await isError(res, status);
  assert.ok(!text.includes('GOOGLE-INTERNAL'), '帶出 Google 的原始錯誤');
};
/** 走到 callback 為止 */
const attempt = async (h: RealHarness, user = newUser()) => {
  const s = await begin(h);
  return back(h, { code: await h.googleCode(user), state: s.state });
};

check('Google：start 帶對的參數，每次的 state 和 nonce 都不同，不把 App 的 state 交給 Google', async (h) => {
  const all = [await begin(h), await begin(h)];
  for (const { to } of all) {
    const q = to.searchParams;
    assert.equal(to.origin + to.pathname, REAL.authorize);
    assert.equal(q.get('client_id'), CLIENT_ID);
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('redirect_uri'), `${BASE}/v1/auth/callback`);
    assert.deepEqual(q.get('scope')!.split(' ').sort(), ['email', 'openid'], '只要 openid 和 email');
    assert.ok(q.get('state')!.length >= 22 && q.get('nonce')!.length >= 22, 'state 和 nonce 要夠長');
    assert.notEqual(q.get('state'), q.get('nonce'));
    assert.ok(!to.href.includes('app-state-0123456789') && !to.href.includes(CLIENT_SECRET));
  }
  for (const k of ['state', 'nonce']) assert.notEqual(all[0]!.to.searchParams.get(k), all[1]!.to.searchParams.get(k));
});

check('Google：密鑰和授權碼只在內文送到 token 網址，不出現在任何網址，也不送到別處', async (h) => {
  await login(h);
  const calls = h.google.seen.filter((s) => s.url === REAL.token);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'POST');
  for (const s of h.google.seen) {
    for (const secret of [CLIENT_SECRET, ...h.google.secrets]) assert.ok(!s.url.includes(encodeURIComponent(secret)) && !s.url.includes(secret), '秘密在網址裡');
    if (s.url !== REAL.token) assert.equal(s.body + s.authorization, '');
  }
});

// ── id_token 的每一種不合格：callback 回 400、不轉址、沒有建出帳號 ──
const claims = (over: Record<string, unknown>) => (t: Token) => encode({ ...t, claims: { ...t.claims, ...over } });
const header = (over: Record<string, unknown>) => (t: Token) => encode({ ...t, header: { ...t.header, ...over } });
const seconds = (t: Token) => t.claims.iat as number;
const bad: Record<string, (t: Token) => unknown> = {
  '簽章：內容被改過': (t) => { const [a, , c] = encode(t).split('.'), [, b] = encode({ ...t, claims: { ...t.claims, sub: 'sub-someone-else' } }).split('.'); return `${a}.${b}.${c}`; },
  '簽章：別人的金鑰冒用同一個 kid': (t) => encode({ ...t, key: attacker }),
  '簽章：空的': (t) => encodeUnsigned(t),
  '簽章：別人的金鑰放在標頭 jwk 裡': (t) => encode({ ...t, key: attacker, header: { ...t.header, jwk: jwk(attacker) } }),
  '簽章：標頭 jku 指到別人的清單': (t) => encode({ ...t, key: attacker, header: { ...t.header, kid: attacker.kid, jku: 'https://evil.example/jwks' } }),
  '演算法：none': (t) => encodeUnsigned({ ...t, header: { ...t.header, alg: 'none' } }),
  '演算法：None（大小寫）': (t) => encodeUnsigned({ ...t, header: { ...t.header, alg: 'None' } }),
  '演算法：HS256，拿公開金鑰當密碼': (t) => encodeHmac({ ...t, header: { ...t.header, alg: 'HS256' } }, pem(t.key)),
  '演算法：HS256，拿 client secret 當密碼': (t) => encodeHmac({ ...t, header: { ...t.header, alg: 'HS256' } }, CLIENT_SECRET),
  '演算法：標頭寫 RS512': header({ alg: 'RS512' }),
  '演算法：沒寫': header({ alg: undefined }),
  'kid：查不到': header({ kid: 'no-such-key' }),
  'kid：沒帶': header({ kid: undefined }),
  '簽發者：測試簽發者': claims({ iss: TEST_ISSUER }),
  '簽發者：別人': claims({ iss: 'https://evil.example' }),
  '簽發者：開頭一樣': claims({ iss: 'https://accounts.google.com.evil.example' }),
  '簽發者：多一個斜線': claims({ iss: 'https://accounts.google.com/' }),
  '簽發者：沒帶': claims({ iss: undefined }),
  'aud：別的用戶端': claims({ aud: 'other-client.apps.example.com', azp: undefined }),
  'aud：開頭一樣': claims({ aud: `${CLIENT_ID}.evil.example`, azp: undefined }),
  'aud：清單裡夾帶別人': claims({ aud: [CLIENT_ID, 'other-client.apps.example.com'] }),
  'aud：沒帶': claims({ aud: undefined, azp: undefined }),
  'azp：發給別的用戶端': claims({ azp: 'other-client.apps.example.com' }),
  '時效：10 分鐘前過期': (t) => claims({ iat: seconds(t) - 4200, exp: seconds(t) - 600 })(t),
  '時效：沒有 exp': claims({ exp: undefined }),
  '時效：exp 不是數字': claims({ exp: '9999999999' }),
  '時效：一小時後才簽發': (t) => claims({ iat: seconds(t) + 3600, exp: seconds(t) + 7200 })(t),
  'nonce：不對': claims({ nonce: 'made-up-nonce-0123456789' }),
  'nonce：沒帶': claims({ nonce: undefined }),
  'nonce：空字串': claims({ nonce: '' }),
  'sub：沒帶': claims({ sub: undefined }),
  'sub：空字串': claims({ sub: '' }),
  'sub：不是文字': claims({ sub: 12345 }),
  'email：沒帶': claims({ email: undefined }),
  'email：沒驗證過': claims({ email_verified: false }),
  '格式：不是 JWT': () => 'not-a-jwt',
  '格式：四段': (t) => `${encode(t)}.extra`,
  '格式：內容不是 JSON': () => 'e30.bm90LWpzb24.AAAA',
  '格式：不是文字': () => ({ sub: 'x' }),
  '格式：沒有 id_token': () => undefined,
};
for (const [name, bend] of Object.entries(bad)) {
  check(`id_token｜${name} → 400，不轉址、不建帳號`, async (h) => {
    h.google.bend = bend;
    await refused(await attempt(h));
    await none(h);
    // 同一個環境下，好的照樣過：確認擋下的原因是這一項，不是整個壞掉
    h.google.bend = encode;
    await login(h);
  });
}

check('id_token：簽發者寫成 accounts.google.com（Google 文件列的另一種）也收', async (h) => {
  h.google.bend = claims({ iss: 'accounts.google.com' });
  assert.ok(await who(h, (await login(h)).access));
});

check('nonce：兩個同時進行的登入，憑證不能互換', async (h) => {
  const a = await begin(h), b = await begin(h), nonce = b.to.searchParams.get('nonce')!;
  h.google.bend = (t) => encode({ ...t, claims: { ...t.claims, nonce } });
  await refused(await back(h, { code: await h.googleCode(newUser()), state: a.state }));
  assert.equal((await back(h, { code: await h.googleCode(newUser()), state: b.state })).status, 302);
});

check('金鑰輪替：Google 換了新金鑰，不必等快取到期就能登入', async (h) => {
  await login(h);
  h.google.key = newKey();
  h.google.published = [h.google.key, ...h.google.published];
  await login(h);
});

check('金鑰輪替：已經從清單拿掉的舊金鑰，快取到期後就不收', async (h, time) => {
  await login(h);
  h.google.published = [newKey()];
  time.advance(2 * HOUR); // 清單的 max-age 是 1 小時
  await refused(await attempt(h));
});

check('金鑰：查不到的 kid 最多重抓一次就拒絕', async (h) => {
  await login(h);
  const before = h.google.count(REAL.jwks);
  h.google.bend = header({ kid: 'no-such-key' });
  await refused(await attempt(h));
  assert.ok(h.google.count(REAL.jwks) - before <= 1, '重抓太多次');
});

for (const [name, answer] of [
  ['連不上', async () => { throw new TypeError('fetch failed'); }],
  ['回 500', async () => new Response('GOOGLE-INTERNAL', { status: 500 })],
  ['內容不是 JSON', async () => new Response('GOOGLE-INTERNAL')],
] as const) {
  for (const what of ['jwks', 'token'] as const) {
    check(`Google 的 ${what} ${name} → 503，不轉址、不建帳號；恢復後可以登入`, async (h) => {
      h.google.override = async (r) => (r.url === REAL[what] ? answer() : undefined);
      await refused(await attempt(h), 'unavailable');
      await none(h);
      h.google.override = async () => undefined;
      await login(h);
    });
  }
}

check('Google 說授權碼不對、使用者按取消 → 400，不轉址，不照抄對方的文字', async (h) => {
  const a = await begin(h), b = await begin(h);
  await refused(await back(h, { code: '4/made-up-google-code-0123456789', state: a.state }));
  const res = await back(h, { error: 'access_denied', error_description: '<b>EVIL-TEXT</b>', state: b.state });
  assert.ok(!(await res.clone().text()).includes('EVIL-TEXT'));
  await refused(res);
  await none(h);
});

// ── 設定決定信任誰 ──
check('設定：正式環境不收測試簽發者簽的憑證，也不去找它', async (h) => {
  const urls = testUrls(TEST_ISSUER);
  h.google.bend = (t) => encode({ ...t, key: attacker, header: { ...t.header, kid: attacker.kid }, claims: { ...t.claims, iss: TEST_ISSUER } });
  await refused(await attempt(h));
  await none(h);
  assert.ok(h.google.seen.every((s) => !s.url.startsWith(new URL(urls.iss).origin)));
});

/** 登入整個不能用：建立時就丟錯，或 start 回 503；兩種都不能連到任何地方 */
async function refusesToStart(settings: Settings) {
  let h: RealHarness;
  try { h = await makeReal({ now: Date.now, settings }); } catch (e) {
    assert.ok(!/ERR_MODULE_NOT_FOUND|Cannot find module/.test(`${(e as { code?: string }).code} ${e}`), String(e));
    return;
  }
  try {
    const { challenge } = pkce();
    await refused(await h.handle(new Request(startUrl({ challenge, port: '50123', state: 'app-state-0123456789' }), { redirect: 'manual' })), 'unavailable');
    assert.deepEqual(h.google.seen, []);
  } finally { await h.close!(); }
}
const wrong: Record<string, Settings> = {
  '正式環境給了測試簽發者': { ENVIRONMENT: 'production', TEST_ISSUER },
  '環境沒設定，給了測試簽發者': { ENVIRONMENT: undefined as never, TEST_ISSUER },
  '環境名稱不認得，給了測試簽發者': { ENVIRONMENT: 'staging', TEST_ISSUER },
  '測試簽發者不在本機': { ENVIRONMENT: 'development', TEST_ISSUER: 'https://evil.example' },
  '測試簽發者的主機名稱只是開頭像本機': { ENVIRONMENT: 'development', TEST_ISSUER: 'http://127.0.0.1.evil.example' },
  '測試簽發者把本機寫在帳號的位置': { ENVIRONMENT: 'development', TEST_ISSUER: 'http://127.0.0.1:8788@evil.example' },
  '正式環境的資料庫是 Neon 的直連網址': { DATABASE_URL: 'postgresql://ow_app:x@ep-test-example-000000.us-east-2.aws.neon.tech/db?sslmode=require' },
  '正式環境的資料庫只有網域中段像連線池': { DATABASE_URL: 'postgresql://ow_app:x@ep-test-example-000000.x-pooler.us-east-2.aws.neon.tech/db' },
  '正式環境的資料庫名稱像連線池，但不是 Neon': { DATABASE_URL: 'postgresql://ow_app:x@ep-test-pooler.neon.tech.example.com/db' },
  '正式環境的資料庫把連線池寫在帳號的位置': { DATABASE_URL: 'postgresql://ep-test-pooler.us-east-2.aws.neon.tech:x@db.example.com/db' },
  '環境名稱不認得，資料庫是直連網址': { ENVIRONMENT: 'staging', DATABASE_URL: 'postgresql://ow_app:x@ep-test-example-000000.us-east-2.aws.neon.tech/db' },
  '沒有 DATABASE_URL': { DATABASE_URL: '' },
  'DATABASE_URL 不是網址': { DATABASE_URL: 'ow_app' },
  '缺 GOOGLE_CLIENT_ID': { GOOGLE_CLIENT_ID: '' },
  '缺 GOOGLE_CLIENT_SECRET': { GOOGLE_CLIENT_SECRET: '' },
};
for (const [name, settings] of Object.entries(wrong)) {
  check(`設定：${name} → 登入不能用，不會悄悄改用別的`, async () => { await refusesToStart(settings); });
}

check('設定：Neon 的連線池網址可以開始登入', async (h) => {
  assert.equal((await begin(h)).to.origin, new URL(REAL.authorize).origin);
}, { DATABASE_URL: 'postgresql://ow_app:x@ep-test-example-000000-pooler.us-east-2.aws.neon.tech/db?sslmode=require' });

check('設定：資料庫不是連線池時，withAccount 直接丟錯，一條連線都不開', async (h) => {
  const env = { ...h.env, DATABASE_URL: 'postgresql://ow_app:x@ep-test-example-000000.us-east-2.aws.neon.tech/db' };
  let ran = false;
  await assert.rejects(h.withAccount(env, randomUUID(), async () => { ran = true; }));
  assert.equal(ran, false);
}); // 有沒有想連出去，結束時會查

const development = { ENVIRONMENT: 'development', TEST_ISSUER };
check('設定：開發環境用本機的測試簽發者可以登入，只連它的網址', async (h) => {
  const user = newUser(), c = await code(h, user);
  assert.equal((await who(h, (await tokens(await exchange(h, c))).access))?.email, user.email);
  assert.ok(h.google.seen.length > 0 && h.google.seen.every((s) => new URL(s.url).origin === TEST_ISSUER));
}, development);

check('設定：開發環境用測試簽發者時，不收寫著 Google 的憑證', async (h) => {
  h.google.bend = claims({ iss: REAL.iss });
  await refused(await attempt(h));
  await none(h);
}, development);

check('設定：開發環境沒給測試簽發者，信任的還是 Google', async (h) => {
  assert.equal((await begin(h)).to.origin, new URL(REAL.authorize).origin);
}, { ENVIRONMENT: 'development' });

for (const [name, key] of [['沒設定', undefined], ['空字串', '']] as const) {
  check(`設定：ADMIN_KEY ${name}時，reload 一律 404`, async (h) => {
    const id = (await who(h, (await login(h)).access))!.id;
    for (const given of ['', 'undefined', 'null', ADMIN_KEY]) {
      await isError(await h.handle(new Request(`${BASE}/v1/admin/accounts/${id}/reload`, { method: 'POST', headers: { authorization: `Bearer ${given}` } })), 'not_found');
    }
  }, { ADMIN_KEY: key as never });
}
