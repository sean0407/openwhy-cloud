// 在真的 workerd（Cloudflare 的執行環境）裡走一次：外層類別、跨物件呼叫、資料庫連線、假 Google 都是真的網路和真的程序。
// 細節由 test/auth/ 的檢查負責；這裡只證明接得起來。只連這台電腦。
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { BASE, getCode, newUser, pkce, post, startUrl, tokens, type Send } from '../contract/signin.ts';
import { CLIENT_ID, CLIENT_SECRET, fakeGoogle, testUrls, type FakeGoogle } from '../auth/google.ts';
import { makeDatabase, type Database } from '../auth/pg.ts';

let db: Database, web: Server, google: FakeGoogle, mf: Miniflare;

async function open(t: TestContext) {
  const closing: (() => unknown)[] = [];
  t.after(async () => { for (const close of closing.reverse()) await close(); });
  db = await makeDatabase();
  closing.push(() => db.close());
  web = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const back = await google.fetch(`${google.urls.iss}${req.url}`, {
      method: req.method!, headers: req.headers as Record<string, string>, ...(parts.length ? { body: Buffer.concat(parts) } : {}),
    }).catch(() => new Response(null, { status: 500 }));
    res.writeHead(back.status, Object.fromEntries(back.headers)).end(Buffer.from(await back.arrayBuffer()));
  });
  await new Promise<void>((ok) => { web.listen(0, '127.0.0.1', ok); });
  closing.push(() => { web.closeAllConnections(); web.close(); });
  const issuer = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  google = fakeGoogle(Date.now, testUrls(issuer));

  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./outer.ts', import.meta.url))], bundle: true, write: false, format: 'esm', target: 'es2024',
    platform: 'node', conditions: ['workerd', 'worker'], external: ['cloudflare:*'], logLevel: 'silent',
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0]!.text, compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { ACCOUNTS: 'Accounts', SIGNINS: 'Signins' },
    bindings: { DATABASE_URL: db.url, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, ENVIRONMENT: 'development', TEST_ISSUER: issuer },
  }));
  closing.push(() => mf.dispose());
  await mf.ready;
}

const send: Send = async (request) => {
  const body = request.method === 'POST' || request.method === 'DELETE' ? await request.text() : undefined;
  const res = await mf.dispatchFetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), redirect: 'manual', ...(body ? { body } : {}) });
  return new Response(res.status === 204 || res.status === 302 ? null : await res.text(), { status: res.status, headers: Object.fromEntries(res.headers) });
};
/** 使用者在 Google 按同意，瀏覽器帶著授權碼回到後端 */
const approve = async (location: string, user: { sub: string; email: string }) => {
  google.begin(location);
  const q = new URL(location).searchParams, given = google.issue(user), back = new URL(q.get('redirect_uri')!);
  google.bind(given, q.get('state')!);
  back.search = new URLSearchParams({ code: given, state: q.get('state')! }).toString();
  return send(new Request(back));
};
const at = (path: string, access: string, method = 'GET', body?: unknown) =>
  send(new Request(BASE + path, { method, headers: { authorization: `Bearer ${access}` }, ...(body ? { body: JSON.stringify(body) } : {}) }));

test('workerd｜登入、換新、登出、刪除走得完；登入和扣場兩半在同一個物件裡互相叫得到', { timeout: 90_000 }, async (t) => {
  await open(t);
  const user = newUser(), login = async () => {
    const c = await getCode(send, approve, user);
    return tokens(await send(post('/v1/auth/token', { code: c.code, verifier: c.verifier })));
  };
  const one = await login(), two = await login();
  const me = await at('/v1/me', one.access);
  assert.equal(me.status, 200, await me.clone().text());
  const { id, email } = await me.json() as { id: string; email: string };
  assert.equal(email, user.email);
  const quota = async () => (await send(new Request(`${BASE}/test/quota/${id}`))).json();
  assert.equal(await quota(), null);

  const next = await tokens(await send(post('/v1/auth/refresh', { refresh: one.refresh })));
  assert.equal((await at('/v1/auth/logout', two.access, 'POST')).status, 204);
  assert.equal((await at('/v1/me', two.access)).status, 401);
  assert.equal((await at('/v1/me', next.access)).status, 200);

  const gone = await at('/v1/me', next.access, 'DELETE', { confirm: user.email });
  assert.equal(gone.status, 204, await gone.text());
  assert.equal((await at('/v1/me', next.access)).status, 401);
  assert.equal(await quota(), 'deleted');
  assert.deepEqual([...await db.root`select 1 from ow.accounts`], []);
  assert.deepEqual([...await db.root`select 1 from ow.logins`], []);
  assert.deepEqual(google.strays, []);
});

// 防止退步：a0c6e61 上就會過。workerd 不理會 authTagLength，截短的驗證碼它照樣收，所以長度要由程式自己擋；這件事在 Node 裡測不出來
test('workerd｜state 被改、截短（驗證碼少幾個位元組、短到放不下 IV 加驗證碼）都回 400，不問 Google、不留東西；原本的照樣能用', { timeout: 90_000 }, async (t) => {
  await open(t);
  const stored = async () => (await (await send(new Request(`${BASE}/test/signins`))).json() as string[]).length;
  const start = await send(new Request(startUrl({ challenge: pkce().challenge, port: '50123', state: 'app-state-0123456789' })));
  assert.equal(start.status, 302);
  const location = start.headers.get('location')!, state = new URL(location).searchParams.get('state')!;
  google.begin(location);
  const back = (s: string) => {
    const given = google.issue(newUser());
    google.bind(given, state);
    return send(new Request(`${BASE}/v1/auth/callback?${new URLSearchParams({ code: given, state: s })}`));
  };
  const raw = Buffer.from(state, 'base64url'), all: [string, string][] = [];
  for (let i = 0; i < raw.length; i += i < raw.length - 20 && i > 14 ? 9 : 1) {
    const other = Buffer.from(raw);
    other[i]! ^= 1;
    all.push([`改第 ${i} 個位元組`, other.toString('base64url')]);
  }
  for (let n = 1; n <= 20; n++) all.push([`少 ${n} 個位元組`, raw.subarray(0, -n).toString('base64url')], [`少 ${n} 個字`, state.slice(0, -n)]);
  for (let n = 1; n <= 30; n++) all.push([`只剩 ${n} 個位元組`, raw.subarray(0, n).toString('base64url')], [`${n} 個 0`, Buffer.alloc(n).toString('base64url')]);
  for (const [what, s] of all) {
    const res = await back(s);
    assert.equal(res.status, 400, `${what}：回 ${res.status}`);
    assert.equal(res.headers.get('location'), null);
  }
  assert.deepEqual(google.seen, []);
  assert.equal(await stored(), 0, '占了名額');
  assert.equal((await back(state)).status, 302);
  assert.ok(await stored() > 0, '對照組：成功的會留');
});
