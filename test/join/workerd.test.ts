// 接線：把 src/index.ts 照 wrangler.jsonc 的設定放進真的 workerd（Cloudflare 的執行環境）走一次。
// Google、AI、綠界還是替身：workerd 對外的要求全部由這裡回答，不連網路；資料庫是這台電腦的 Postgres。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { Miniflare, Response as MfResponse, convertV4MiniflareOptions } from 'miniflare';
import { sleep, until } from '../contract/harness.ts';
import { agree, BASE, getCode, IN_FORCE, newUser, post, tokens, VERSION_ENV, VERSIONS, type Send } from '../contract/signin.ts';
import { done, start, textDelta } from '../contract/sse.ts';
import { CLIENT_ID, CLIENT_SECRET, REAL, fakeGoogle } from '../auth/google.ts';
import { makeDatabase } from '../auth/pg.ts';
import { ecpay } from '../pay/ecpay.ts';
import { browser, formTo } from '../pay/kit.ts';
import { ADMIN_KEY, AI_KEY, ENTRY, PAY, QUESTION, payUrl } from './kit.ts';
import { rawWrangler, wrangler } from './settings.ts';

async function open(t: TestContext) {
  const closing: (() => unknown)[] = [];
  t.after(async () => { for (const close of closing.reverse()) await close(); });
  const db = await makeDatabase();
  closing.push(() => db.close());
  const google = fakeGoogle(Date.now, REAL), ec = ecpay({ now: Date.now }), strays: string[] = [];
  /** 一題的回答：一直開著，直到 finish。後端放掉時這裡不一定收得到，所以用費用記了沒有判斷 */
  const asks: { push(s: string): void; finish(): void }[] = [];
  const answer = async (request: { url: string; method: string; headers: Iterable<[string, string]>; text(): Promise<string> }) => {
    const url = new URL(request.url), headers = Object.fromEntries(request.headers);
    delete headers['content-length'];
    if (url.href === 'https://api.anthropic.com/v1/messages') {
      assert.equal(headers['x-api-key'], AI_KEY);
      let c!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(x) { c = x; } });
      const push = (s: string) => { c.enqueue(new TextEncoder().encode(s)); };
      push(start); // 沒有內容之前，這裡連標頭都不會送出去
      asks.push({ push, finish: () => { push(done); c.close(); } });
      return new MfResponse(body as any, { headers: { 'content-type': 'text/event-stream' } });
    }
    const body = await request.text(), init = { method: request.method, headers, redirect: 'manual' as const, signal: AbortSignal.timeout(10_000), ...(body && { body }) };
    const from = Object.values(ec.hosts).includes(url.origin) ? ec.fetch : [REAL.token, REAL.jwks].includes(url.href) ? google.fetch : undefined;
    if (!from) { strays.push(url.origin); return new MfResponse('', { status: 599 }); }
    const r = await from(url, init);
    return new MfResponse(await r.text(), { status: r.status, headers: Object.fromEntries(r.headers) });
  };
  const { outputFiles } = await build({
    entryPoints: [ENTRY], bundle: true, write: false, format: 'esm', target: 'es2024', platform: 'node', conditions: ['workerd', 'worker'], external: ['cloudflare:*'], logLevel: 'silent',
  });
  const c = wrangler('staging'), sqlite = rawWrangler().migrations!.flatMap((m) => m.new_sqlite_classes ?? []);
  const lines: string[] = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0]!.text, compatibilityDate: c.compatibility_date!, compatibilityFlags: c.compatibility_flags!,
    durableObjects: Object.fromEntries(c.durable_objects!.bindings!.map((b) => [b.name, { className: b.class_name, useSQLite: sqlite.includes(b.class_name) }])),
    ratelimits: Object.fromEntries(c.ratelimits!.map((r) => [r.name, { namespace_id: r.namespace_id, simple: r.simple }])),
    // 只有這台電腦的資料庫才要 development；其他設定和正式的一樣
    bindings: { ENVIRONMENT: 'development', DATABASE_URL: db.url, PAY_DATABASE_URL: await payUrl(db), GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, ANTHROPIC_API_KEY: AI_KEY, ADMIN_KEY, ...VERSION_ENV, ...PAY },
    outboundService: answer as any,
    handleStructuredLogs: ({ message }: { message: string }) => { lines.push(message); },
  } as any));
  closing.push(() => mf.dispose());
  const base = await mf.ready;
  const send: Send = async (request) => {
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.text(), u = new URL(request.url);
    if (u.pathname === '/v1/auth/callback') google.bind(u.searchParams.get('code')!, u.searchParams.get('state')!);
    const res = await mf.dispatchFetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), redirect: 'manual', ...(body ? { body } : {}) });
    const headers = new Headers([...res.headers] as [string, string][]);
    return new Response([204, 302, 303].includes(res.status) ? null : await res.text(), { status: res.status, headers });
  };
  const approve = async (location: string, user: { sub: string; email: string }) => {
    google.begin(location);
    const q = new URL(location).searchParams, back = new URL(q.get('redirect_uri')!);
    back.search = new URLSearchParams({ code: google.issue(user), state: q.get('state')! }).toString();
    return send(new Request(back));
  };
  const at = (path: string, access: string, method = 'GET', body?: unknown) => send(new Request(BASE + path, { method, headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
  const w = {
    db, google, ec, strays, asks, lines, send, at, mf,
    async signIn(user = newUser(), agrees = true) {
      const code = await getCode(send, approve, user), { access } = await tokens(await send(post('/v1/auth/token', { code: code.code, verifier: code.verifier })));
      const { id } = await (await at('/v1/me', access)).json() as { id: string };
      if (agrees) await agree(send, access);
      await db.root`insert into ow.credits (account_id, delta) values (${id}, 2)`;
      return { access, id, email: user.email };
    },
    async open(access: string, kind = 'interview') {
      const id = randomUUID(), r = await at(`/v1/interviews/${id}`, access, 'PUT', { kind });
      assert.equal(r.status, 200, await r.text());
      return id;
    },
    /** 用真的 HTTP 連線問一題，可以中途切斷 */
    async ask(access: string, id: string) {
      for (let i = 0; ; i++) {
        const got = await new Promise<{ status: number; text: () => string; closed: () => boolean; cut(): void }>((ok, no) => {
          const req = httpRequest(new URL(`/v1/interviews/${id}/messages`, base), { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' } }, (res) => {
            let text = '', closed = false;
            res.setEncoding('utf8');
            res.on('data', (s) => { text += s; });
            res.on('close', () => { closed = true; });
            res.on('error', () => {});
            ok({ status: res.statusCode!, text: () => text, closed: () => closed, cut: () => { req.destroy(); } });
          });
          req.on('error', no);
          req.end(JSON.stringify(QUESTION));
        });
        if (got.status === 200) return got;
        assert.ok(got.status === 503 && i < 20, `${got.status} ${got.text()}`); // 全站物件第一次要先算今天的費用
        await sleep(300);
      }
    },
    spent: async (id: string) => Number((await db.root`select coalesce(sum(micros), 0) as n from ow.spend where account_id = ${id}`)[0]!.n),
    left: async (access: string) => (await (await at('/v1/me', access)).json() as { interviews_left: number }).interviews_left,
    scheduled: async () => { const worker = await mf.getWorker(); await worker.scheduled({ cron: '*/10 * * * *' }); },
    async clean() {
      assert.deepEqual([strays, google.strays, ec.problems], [[], [], []]);
      const text = lines.join('\n');
      for (const s of [...google.secrets, AI_KEY, ADMIN_KEY, CLIENT_SECRET, ...VERSIONS.privacy, ...VERSIONS.terms, 'QUESTION-TEXT', 'ANSWER-TEXT', '@example.com', 'code=', 'state=', 'ticket=']) assert.ok(!text.includes(s), `紀錄裡有 ${s.slice(0, 40)}`);
    },
  };
  return w;
}

test('workerd｜登入、開場、轉送、扣場、刪除帳號走得完；一段一段送，不是收完才給', { timeout: 90_000 }, async (t) => {
  const w = await open(t), p = await w.signIn(), id = await w.open(p.access), r = await w.ask(p.access, id), ai = w.asks.at(-1)!;
  ai.push(textDelta('ANSWER-TEXT 第一段'));
  await until(() => r.text().includes('第一段'), '第一段', 5000);
  assert.equal(r.closed(), false);
  ai.finish();
  await until(() => r.closed() && r.text().includes('message_stop'), '答完', 5000);
  await until(async () => await w.left(p.access) === 1, '扣場', 5000);
  assert.deepEqual(await (await w.at(`/v1/interviews/${id}/end`, p.access, 'POST')).json(), { id, state: 'ended', charged: true });
  assert.equal((await w.at('/v1/me', p.access, 'DELETE', { confirm: p.email })).status, 204);
  assert.equal((await w.at('/v1/me', p.access)).status, 401);
  assert.equal((await w.at(`/v1/interviews/${randomUUID()}`, p.access, 'PUT', { kind: 'practice' })).status, 401);
  assert.deepEqual([(await w.send(new Request(`${BASE}/nope`))).status, (await w.send(new Request(`${BASE}/v1/payments`))).status], [404, 404]);
  await w.clean();
});
test('workerd｜沒同意說明與條款開不了場；同意後馬上可以，刪除帳號一起刪', { timeout: 90_000 }, async (t) => {
  const w = await open(t), p = await w.signIn(undefined, false), id = randomUUID(), put = () => w.at(`/v1/interviews/${id}`, p.access, 'PUT', { kind: 'practice' });
  const no = await put();
  assert.deepEqual([no.status, (await no.json() as any).error.code], [403, 'agreement_required']);
  assert.equal((await w.at('/v1/agreements', p.access, 'POST', { ...IN_FORCE, more: 1 })).status, 400);
  const yes = await w.at('/v1/agreements', p.access, 'POST', IN_FORCE);
  assert.deepEqual([yes.status, await yes.text()], [204, '']);
  assert.equal((await put()).status, 200);
  assert.deepEqual([...await w.db.root`select account_id, privacy, terms from ow.agreements`], [{ account_id: p.id, ...IN_FORCE }]);
  assert.equal((await w.at('/v1/me', p.access, 'DELETE', { confirm: p.email })).status, 204);
  assert.equal((await w.db.root`select 1 from ow.agreements`).length, 0);
  await w.clean();
});
test('workerd｜App 斷線：不再等 AI，回應沒了之後照樣扣場、記費用', { timeout: 90_000 }, async (t) => {
  const w = await open(t), p = await w.signIn(), id = await w.open(p.access), r = await w.ask(p.access, id), ai = w.asks.at(-1)!;
  ai.push(textDelta('ANSWER-TEXT 第一段'));
  await until(() => r.text().includes('第一段'), '第一段', 5000);
  r.cut();
  // 本機的 miniflare 在下一段資料送不出去時才知道 App 斷了（正式環境馬上知道，上線前在測試環境核對），所以 AI 再說幾句；一直沒說完也要停
  await until(async () => { ai.push(textDelta('ANSWER-TEXT 還有')); await sleep(100); return await w.spent(p.id) > 0; }, '停下來並記費用', 10_000);
  assert.equal(await w.left(p.access), 1);
  await w.clean();
});
test('workerd｜停用帳號：正在轉送的那一題立刻停，下一題 401', { timeout: 90_000 }, async (t) => {
  const w = await open(t), p = await w.signIn(), id = await w.open(p.access), r = await w.ask(p.access, id), ai = w.asks.at(-1)!;
  ai.push(textDelta('ANSWER-TEXT 第一段'));
  await until(() => r.text().includes('第一段'), '第一段', 5000);
  await w.db.admin.begin(async (tx) => {
    await tx`update ow.accounts set disabled_at = now() where id = ${p.id}`;
    await tx`insert into ow.audit (account_id, action) values (${p.id}, 'disable')`;
  });
  assert.equal((await w.send(post(`/v1/admin/accounts/${p.id}/reload`, undefined, ADMIN_KEY))).status, 204);
  await until(async () => r.closed() && await w.spent(p.id) > 0, '正在轉送的停下來並記費用', 5000);
  assert.ok(!r.text().includes('message_stop'));
  assert.equal((await w.at(`/v1/interviews/${id}/messages`, p.access, 'POST', QUESTION)).status, 401);
  await w.clean();
});
test('workerd｜付款、排程開發票：AES-128-CBC 加密和對外的要求都通', { timeout: 90_000 }, async (t) => {
  const w = await open(t), p = await w.signIn();
  await w.scheduled();
  const link = await (await w.at('/v1/pay/link', p.access, 'POST', {})).json() as { url: string };
  const b = browser({ handle: w.send, sweep: async () => ({ done: true, stuck: [] }) }), page = await b.go(link.url);
  const go = await b.submit(formTo(page.html, '/pay/buy'), { carrier: 'mobile', barcode: '/AB+1-.9' }); // 驗證手機條碼要加密
  assert.equal(go.status, 200, go.html.slice(0, 300));
  const f = formTo(go.html, /AioCheckOut/), trade = w.ec.checkout(f.action, f.fields);
  const told = await w.send(new Request('https://pay.example.com/pay/notify', { method: 'POST', body: w.ec.notice(w.ec.pay(trade)), headers: { 'content-type': 'application/x-www-form-urlencoded' } }));
  assert.equal(await told.text(), '1|OK');
  assert.equal(await w.left(p.access), 3);
  await w.scheduled();
  const made = w.ec.invoice(trade);
  assert.equal(made?.data.CarrierNum, '/AB+1-.9');
  assert.equal((await w.db.root`select number from ow.pay_invoices`)[0]!.number, made!.number);
  await w.clean();
});
test('workerd｜開始登入太頻繁：第 21 次回 429', { timeout: 90_000 }, async (t) => {
  const w = await open(t), codes: number[] = [];
  // 視窗是整分鐘：快到下一分鐘就等一下，不然會重新計算
  const left = 60_000 - Date.now() % 60_000;
  if (left < 15_000) await sleep(left + 100);
  for (let i = 0; i < 21; i++) codes.push((await w.send(new Request(`${BASE}/v1/auth/start?challenge=bad`, { headers: { 'cf-connecting-ip': '192.0.2.7' } }))).status);
  assert.deepEqual(codes, [...Array(20).fill(400), 429]);
});
test('workerd｜資料庫連線：一個帳號同時很多請求，登入與場次各最多 1 條、全站 1 條；做完會還', { timeout: 90_000 }, async (t) => {
  const w = await open(t), p = await w.signIn();
  await w.db.root`insert into ow.credits (account_id, delta) values (${p.id}, 50)`;
  const r = await w.ask(p.access, await w.open(p.access, 'prep'));
  w.asks.at(-1)!.finish();
  await until(() => r.closed(), '答完', 5000);
  await until(() => w.db.count().open === 0, '閒置的連線要關掉', 20_000);
  w.db.jitter(20); // 每一段慢一點，才會真的同時
  w.db.count(true);
  const all = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? w.at('/v1/me', p.access) : w.at(`/v1/interviews/${randomUUID()}`, p.access, 'PUT', { kind: 'prep' }))));
  assert.deepEqual([...new Set(all.map((x) => x.status))].filter((s) => ![200, 409, 429].includes(s)), []);
  const { peak } = w.db.count();
  assert.ok(peak >= 1 && peak <= 3, `同時開了 ${peak} 條`);
  w.db.jitter(0);
  await until(() => w.db.count().open === 0, '閒置的連線要關掉', 20_000);
});
