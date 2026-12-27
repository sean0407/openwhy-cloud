// 開始登入：不用登入就能叫，所以什麼都不留；要記得的都加密放在給 Google 的 state 裡，被改、過期、拿別的東西充當都不收
import assert from 'node:assert/strict';
import crypto, { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { AUTH_STATE_MS, CODE_MS } from '../../src/contract.ts';
import { HOUR, isError } from '../contract/harness.ts';
import { BASE, pkce, post, startUrl } from '../contract/signin.ts';
import { CLIENT_ID, CLIENT_SECRET, REAL, encode, encodeHmac } from './google.ts';
import { ADMIN_KEY, bearer, check, code, exchange, login, newUser, refresh, tokens, who, type RealHarness } from './real.ts';

const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
type Handler = { handle(r: Request): Promise<Response> };
const APP_STATE = 'app-state-0123456789', PORT = '50123';
const ask = (h: Handler, challenge: string, state = APP_STATE) => h.handle(new Request(startUrl({ challenge, port: PORT, state }), { redirect: 'manual' }));
async function begin(h: Handler, state = APP_STATE) {
  const { verifier, challenge } = pkce(), res = await ask(h, challenge, state);
  assert.equal(res.status, 302, await res.clone().text());
  const to = new URL(res.headers.get('location')!);
  return { verifier, challenge, to, state: to.searchParams.get('state')! };
}
const back = (h: Handler, given: string, state: string) =>
  h.handle(new Request(`${BASE}/v1/auth/callback?${new URLSearchParams({ code: given, state })}`, { redirect: 'manual' }));
const codeIn = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('code')!;
const refused = async (res: Response, status: 'bad_request' | 'unavailable' = 'bad_request') => {
  assert.equal(res.headers.get('location'), null, '不能轉址');
  await isError(res, status);
};
/** 這些 state 都不收，而且連問都不問 Google、什麼都不存 */
async function rejects(h: RealHarness, all: Record<string, string>) {
  const seen = h.google.seen.length, before = h.storage();
  for (const [what, state] of Object.entries(all)) {
    const res = await back(h, await h.googleCode(newUser()), state);
    assert.equal(res.status, 400, `${what}：回 ${res.status}`);
    await refused(res);
    assert.equal(h.google.seen.length, seen, `${what}：還是去問了 Google`);
  }
  assert.equal(h.storage(), before);
}

// ── 1. 什麼都不留 ──
check('開始登入一萬次：不呼叫、不寫入任何物件，不排鬧鐘，不碰資料庫；別人照常登入，早就開始的也走得完', async (h, time) => {
  const a = await login(h), early = await begin(h), user = newUser();
  const storage = h.storage(), traffic = h.objects.traffic(), rings = h.objects.rings.length, calls = h.db.calls();
  const { challenge } = pkce();
  for (let i = 0; i < 100; i++) assert.ok((await Promise.all(many(100, () => ask(h, challenge)))).every((r) => r.status === 302), '有人被擋下');
  assert.deepEqual(h.objects.traffic(), traffic, '碰了 Durable Object');
  assert.equal(h.storage(), storage);
  assert.equal(h.db.calls(), calls, '碰了資料庫');
  assert.equal(h.objects.rings.length, rings);

  const done = await back(h, await h.googleCode(user), early.state);
  assert.equal(done.status, 302);
  await tokens(await exchange(h, { code: codeIn(done), verifier: early.verifier }));
  await login(h);
  assert.ok(await who(h, a.access));
  time.advance(AUTH_STATE_MS + 1000);
  await h.flush();
  assert.ok(!h.storage().includes('SIGNINS'));
}, undefined, 60_000);

check('只有人開始登入、沒有人走完：鬧鐘一次都不響', async (h, time) => {
  for (let i = 0; i < 60; i++) { await begin(h); time.advance(20_000); await h.flush(); }
  assert.deepEqual(h.objects.rings, []);
  assert.equal(h.storage(), '');
});

check('全站物件沒回應、資料庫連不上：開始登入照樣 302', async (h) => {
  h.objects.hang(true);
  h.db.mode('error');
  await begin(h);
});

for (const [name, spoil] of Object.entries<(h: RealHarness) => string | void>({
  'token 網址回 500': (h) => { h.google.override = async (r) => (r.url === REAL.token ? new Response(null, { status: 500 }) : undefined); },
  'jwks 回 500': (h) => { h.google.override = async (r) => (r.url === REAL.jwks ? new Response(null, { status: 500 }) : undefined); },
  'nonce 不對': (h) => { h.google.bend = (t) => encode({ ...t, claims: { ...t.claims, nonce: 'made-up-nonce-0123456789' } }); },
  '授權碼不對': () => '4/made-up-google-code-0123456789',
})) {
  check(`Google 那一步失敗（${name}）：全站物件什麼都沒寫，不占名額`, async (h) => {
    const s = await begin(h), given = await h.googleCode(newUser());
    const res = await back(h, spoil(h) ?? given, s.state);
    await refused(res, res.status === 503 ? 'unavailable' : 'bad_request');
    assert.equal(h.objects.traffic().writes.SIGNINS ?? 0, 0);
    assert.equal(h.storage(), '');
  });
}

// ── 2. 網址裡看得到什麼 ──
check('給 Google 的網址：帶 PKCE（S256）；看不出 App 的 challenge、App 的 state、port、PKCE verifier；不會太長', async (h) => {
  const longest = 'x-APP-state_'.repeat(11).slice(0, 128), s = await begin(h, longest), q = s.to.searchParams;
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(q.get('code_challenge') ?? '', /^[\w-]{43}$/);
  assert.notEqual(q.get('code_challenge'), s.challenge, '直接拿 App 的 challenge 去用');
  assert.ok(s.to.href.length < 2000, `${s.to.href.length} 個字`);

  assert.equal((await back(h, await h.googleCode(newUser()), s.state)).status, 302);
  const sent = new URLSearchParams(h.google.seen.find((r) => r.url === REAL.token)!.body), verifier = sent.get('code_verifier') ?? '';
  assert.match(verifier, /^[\w.~-]{43,128}$/);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), q.get('code_challenge'));

  // 原文、每一段用 base64url 解開之後，都找不到
  const values = [...q.values()], seen = [s.to.href, ...values, ...values.flatMap((v) => v.split('.')).map((v) => Buffer.from(v, 'base64url').toString('latin1'))].join('\n');
  for (const [what, secret] of Object.entries({ 'App 的 state': longest, 'App 的 challenge': s.challenge, 'PKCE verifier': verifier, 'client secret': CLIENT_SECRET, port: `${PORT}` })) {
    assert.ok(!seen.includes(secret), `看得到${what}`);
    if (what !== 'port') assert.ok(!seen.includes(Buffer.from(secret, 'base64url').toString('latin1')), `解開後看得到${what}`);
  }
  assert.ok(!(await h.dump()).includes(verifier));
});

check('開始登入：同樣的參數送 200 次，state、nonce、code_challenge 每次都不同', async (h) => {
  const { challenge } = pkce(), all = await Promise.all(many(200, async () => new URL((await ask(h, challenge)).headers.get('location')!).searchParams));
  for (const k of ['state', 'nonce', 'code_challenge']) assert.equal(new Set(all.map((q) => q.get(k))).size, 200, `${k} 重複了`);
  assert.equal(new Set(all.map((q) => q.get('state')!.slice(0, 24))).size, 200, 'state 的開頭重複：加密用的隨機值不能固定');
});

check('授權碼綁在開始的那一次：拿 A 的授權碼配 B 的 state 換不到', async (h) => {
  const a = await begin(h), b = await begin(h), given = await h.googleCode(newUser());
  h.google.bind(given, a.state);
  h.google.bend = (t) => encode({ ...t, claims: { ...t.claims, nonce: b.to.searchParams.get('nonce') } }); // 就算 nonce 對得上
  await refused(await back(h, given, b.state));
});

// ── 3. state 的完整性、期限、用途 ──
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** 換掉一個字，而且換的是一定算數的位元：最後一個字的低位元可能本來就沒有用到 */
const flip = (s: string, i: number) => s.slice(0, i) + DIGITS[(DIGITS.indexOf(s[i]!) + 32) % 64] + s.slice(i + 1);

check('state：改任何一個字、截短、加長、兩個拼在一起都回 400，不去問 Google；原本的還能用', async (h) => {
  const a = await begin(h), b = await begin(h), half = Math.floor(a.state.length / 2);
  await rejects(h, {
    ...Object.fromEntries(many(a.state.length, (i) => [`改第 ${i} 個字`, flip(a.state, i)]).filter(([, s]) => /^[\w.-]+$/.test(s!))),
    少一個字: a.state.slice(0, -1), 少四個字: a.state.slice(0, -4), 少開頭: a.state.slice(4), 只剩一半: a.state.slice(0, half), 一個字: 'A',
    多四個字: `${a.state}AAAA`, 多一段: `${a.state}.AAAA`, 重複: a.state + a.state, 前後拼接: a.state.slice(0, half) + b.state.slice(half),
    '多了等號': `${a.state}=`, '前面多空白': ` ${a.state}`,
  });
  assert.equal((await back(h, await h.googleCode(newUser()), a.state)).status, 302);
}, undefined, 60_000);

check('state：放不下 IV（12）加驗證碼（16）的，先擋掉，不拿去解密；拿去解密的，IV 和驗證碼一定是完整長度', async (h) => {
  const s = await begin(h), raw = Buffer.from(s.state, 'base64url'), real = crypto.createDecipheriv;
  const opened: { iv: number; tag: number }[] = [];
  crypto.createDecipheriv = ((...args: Parameters<typeof real>) => {
    const d = real(...args), one = { iv: (args[2] as Buffer).length, tag: 0 }, set = d as unknown as { setAuthTag(tag: Buffer): unknown }, keep = set.setAuthTag.bind(d);
    opened.push(one);
    set.setAuthTag = (tag) => { one.tag = tag.length; keep(tag); return d; };
    return d;
  }) as typeof real;
  syncBuiltinESMExports(); // 程式裡用名稱匯入的也會換成這一個
  try {
    const short = (n: number) => [raw.subarray(0, n), raw.subarray(-n), Buffer.alloc(n)].map((b, i) => [`${n} 個位元組（${i}）`, b.toString('base64url')]);
    await rejects(h, Object.fromEntries(many(27, (i) => short(i + 1)).flat()));
    assert.equal(opened.length, 0, `有 ${opened.length} 次太短還拿去解密`);
    await rejects(h, Object.fromEntries(many(20, (i) => [`少 ${i + 1} 個位元組`, raw.subarray(0, -1 - i).toString('base64url')])));
    assert.equal((await back(h, await h.googleCode(newUser()), s.state)).status, 302);
    assert.ok(opened.length > 0, '對照組：正常的有拿去解密');
    for (const one of opened) assert.deepEqual(one, { iv: 12, tag: 16 });
  } finally { crypto.createDecipheriv = real; syncBuiltinESMExports(); }
});

check('state：過期就回 400，不去問 Google、什麼都不存；再久也一樣，重新啟動也一樣', async (h, time) => {
  const s = await begin(h);
  time.advance(AUTH_STATE_MS);
  await rejects(h, { '剛好 10 分鐘': s.state });
  h.restart();
  time.advance(100 * HOUR);
  await rejects(h, { 很久以後: s.state });
  assert.equal(h.storage(), '');
});

check('state：等 Google 的時候過期，也回 400，不發登入碼', async (h, time) => {
  const s = await begin(h);
  h.google.override = async (r) => { if (r.url === REAL.token) time.advance(AUTH_STATE_MS + 1000); return undefined; };
  h.google.bend = (t) => { const now = Math.floor(time.now() / 1000); return encode({ ...t, claims: { ...t.claims, iat: now, exp: now + 3600 } }); };
  await refused(await back(h, await h.googleCode(newUser()), s.state));
  assert.equal(h.storage(), '');
});

check('state：別的東西不能拿來充當——憑證、登入碼、nonce、PKCE、自己簽的都回 400，不去問 Google', async (h, time) => {
  const t = await login(h), c = await code(h), s = await begin(h), q = s.to.searchParams;
  const claims = { challenge: s.challenge, port: Number(PORT), state: APP_STATE, iss: BASE, aud: CLIENT_ID, iat: Math.floor(time.now() / 1000), exp: Math.floor(time.now() / 1000) + 600 };
  const token = { header: { alg: 'HS256', typ: 'JWT' }, claims, key: h.google.key };
  await rejects(h, {
    access: t.access, 'access 後段': t.access.split('.').at(-1)!, refresh: t.refresh, 'refresh 後段': t.refresh.split('.').at(-1)!, 登入碼: c.code,
    nonce: q.get('nonce')!, code_challenge: q.get('code_challenge') ?? 'x'.repeat(43), 'App 的 challenge': s.challenge, 'App 的 state': APP_STATE,
    '拿 client secret 簽的 JWT': encodeHmac(token, CLIENT_SECRET), '拿管理密鑰簽的 JWT': encodeHmac(token, ADMIN_KEY), 'Google 簽的 JWT': encode({ ...token, header: { alg: 'RS256', kid: h.google.key.kid } }),
    沒簽的內容: Buffer.from(JSON.stringify(claims)).toString('base64url'),
  });
});

check('用途分離：state 不能當登入碼或憑證；PKCE verifier、nonce、state 的金鑰各不相同，也不是直接拿密鑰來用', async (h) => {
  const s = await begin(h), q = s.to.searchParams, nonce = q.get('nonce')!;
  await isError(await h.handle(post('/v1/auth/token', { code: s.state, verifier: s.verifier })), 'bad_request');
  await isError(await refresh(h, s.state), 'signed_out');
  await isError(await h.handle(bearer(s.state)), 'signed_out');

  assert.equal((await back(h, await h.googleCode(newUser()), s.state)).status, 302);
  const verifier = new URLSearchParams(h.google.seen.find((r) => r.url === REAL.token)!.body).get('code_verifier') ?? '';
  assert.ok(verifier, '沒有 PKCE verifier');
  assert.notEqual(verifier, nonce, 'nonce 在網址上，等於把 verifier 公開');
  for (const seen of [nonce, s.state]) {
    for (const key of ['', CLIENT_SECRET, ADMIN_KEY]) {
      for (const form of ['base64url', 'hex'] as const) assert.notEqual(verifier, key ? createHmac('sha256', key).update(seen).digest(form) : createHash('sha256').update(seen).digest(form), '從網址就算得出 verifier，或直接拿密鑰來算');
    }
  }
  // 常見的偷懶寫法：密鑰本身、補齊或雜湊一次就當金鑰
  const raw = Buffer.from(CLIENT_SECRET), keys = [Buffer.concat([raw, Buffer.alloc(32)]).subarray(0, 32), createHash('sha256').update(raw).digest(), createHmac('sha256', raw).digest()];
  const sealed = Buffer.from(s.state, 'base64url');
  for (const key of keys) {
    for (const [iv, body, tag] of [[sealed.subarray(0, 12), sealed.subarray(12, -16), sealed.subarray(-16)], [sealed.subarray(0, 12), sealed.subarray(28), sealed.subarray(12, 28)]] as const) {
      assert.throws(() => { const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }).setAuthTag(tag); d.update(body); d.final(); }, 'state 直接拿密鑰當金鑰');
    }
  }
});

check('state：密鑰換掉之後，舊密鑰發的 state 不收；密鑰相同的另一台 Worker 收', async (h) => {
  const other = h.worker({ GOOGLE_CLIENT_SECRET: 'another-client-secret-not-real-97531' }), same = h.worker({});
  await rejects(h, { 別的密鑰: (await begin(other)).state });
  const s = await begin(same);
  h.restart();
  assert.equal((await back(h, await h.googleCode(newUser()), s.state)).status, 302);
});

// ── 4. 重放 ──
check('state 重放：同一個 Google 授權碼、同時送到三台 Worker，只換得出一組登入', async (h) => {
  const user = newUser();
  for (let i = 0; i < 5; i++) {
    h.jitter(0, 10);
    const s = await begin(h), given = await h.googleCode(user), all = await Promise.all(many(6, () => back(h, given, s.state)));
    h.jitter(0);
    const ok = all.filter((r) => r.status === 302);
    assert.equal(ok.length, 1);
    for (const r of all) if (r.status !== 302) await refused(r);
    await tokens(await exchange(h, { code: codeIn(ok[0]!), verifier: s.verifier }));
    await refused(await back(h, given, s.state));
  }
  assert.equal((await h.rows()).logins!.length, 5);
});

check('state 重放：換新的 Google 授權碼也不行——登入碼換掉之後、過期之後、重新啟動之後，到 state 過期為止都一樣', async (h, time) => {
  const user = newUser(), s = await begin(h), first = await back(h, await h.googleCode(user), s.state);
  const again = async () => { await refused(await back(h, await h.googleCode(user), s.state)); };
  await again();
  await tokens(await exchange(h, { code: codeIn(first), verifier: s.verifier }));
  await again();
  h.restart();
  await again();
  for (let t = CODE_MS + 1000; t < AUTH_STATE_MS; t += CODE_MS) { time.advance(CODE_MS); await h.flush(); await again(); }
  time.advance(2 * CODE_MS);
  await again();
  await h.flush();
  assert.ok(!h.storage().includes('SIGNINS'), '過期後還留著');
  assert.equal((await h.rows()).logins!.length, 1);
});
