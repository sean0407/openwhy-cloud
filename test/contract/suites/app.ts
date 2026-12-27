// 約定「HTTP」整張表、錯誤表、messages 的限制、audit，接上假的 AI
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { INTERVIEW_MS, MAX_TOKENS, MODELS } from '../../../src/contract.ts';
import { clock, isError, until, within, type AiFetch, type AppHarness, type AppOptions, type MakeApp } from '../harness.ts';
import { BASE, getCode, newUser, post, signIn } from '../signin.ts';
import { captureLogs, done, reading, start, textDelta } from '../sse.ts';

const KEY = 'test-key-not-real-9876543210';
const QUESTION = 'QUESTION-NEVER-STORED';
const ANSWER = 'ANSWER-NEVER-STORED';
const SSE = start + textDelta(ANSWER) + done;
const message = (over: Record<string, unknown> = {}) => ({ model: MODELS[0], max_tokens: 128, stream: true, messages: [{ role: 'user', content: QUESTION }], ...over });

type Ctx = { h: AppHarness; time: ReturnType<typeof clock>; sent: () => string[]; ai(next: AiFetch): void };

export function appContract(make: MakeApp) {
  const run = (name: string, fn: (c: Ctx) => Promise<void>, o: Partial<AppOptions> = {}) =>
    test(`http｜${name}`, { timeout: 15_000 }, async () => {
      const time = clock(), sent: string[] = [], logs = captureLogs();
      let answer: AiFetch = async () => new Response(SSE, { headers: { 'content-type': 'text/event-stream' } });
      try {
        const h = await make({
          now: time.now, apiKey: KEY, perAccountMicros: 1_000_000_000, globalMicros: 10_000_000_000,
          fetch: async (r) => { sent.push(await r.clone().text()); return answer(r); }, ...o,
        });
        try { await fn({ h, time, sent: () => sent, ai: (next) => { answer = next; } }); }
        finally { h.db.mode('ok'); await h.flush(); await h.close?.(); }
      } finally { logs.restore(); }
      for (const secret of [KEY, QUESTION, ANSWER]) assert.ok(!logs.text().includes(secret), `紀錄裡出現 ${secret}`);
    });

  const call = (h: AppHarness, method: string, path: string, access?: string, body?: unknown) => h.fetch(new Request(BASE + path, {
    method,
    headers: { ...(access ? { authorization: `Bearer ${access}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  }));
  const json = async (res: Response) => {
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    return JSON.parse(text);
  };
  const user = async (h: AppHarness, credits = 0) => {
    const google = newUser(), t = await signIn((r) => h.fetch(r), h.approveGoogle, google);
    const me = await json(await call(h, 'GET', '/v1/me', t.access));
    if (credits) await h.addCredits(me.id, credits);
    return { ...t, id: me.id as string, email: google.email, google };
  };
  const path = (id: string, tail = '') => `/v1/interviews/${id}${tail}`;
  const put = (h: AppHarness, access: string, id: string, kind = 'interview') => call(h, 'PUT', path(id), access, { kind });
  const say = (h: AppHarness, access: string, id: string, body: unknown = message()) => call(h, 'POST', path(id, '/messages'), access, body);
  const left = async (h: AppHarness, access: string) => (await json(await call(h, 'GET', '/v1/me', access))).interviews_left as number;
  const opened = async (h: AppHarness, credits = 3) => {
    const u = await user(h, credits), id = randomUUID();
    await json(await put(h, u.access, id));
    return { u, id };
  };

  run('沒列到的路徑和方法回 404 not_found', async ({ h }) => {
    const u = await user(h);
    for (const [m, p] of [['GET', '/'], ['GET', '/v1'], ['GET', '/v1/nothing'], ['POST', '/v1/me'], ['PUT', '/v1/me'], ['GET', '/v1/auth/token'], ['POST', '/v1/auth/start'], ['GET', path(randomUUID())], ['DELETE', path(randomUUID())], ['GET', '/v2/me'], ['GET', '/v1/me/extra']] as const) {
      await isError(await call(h, m, p, u.access), 'not_found');
    }
  });

  run('沒登入或憑證不對：每個登入後的路徑都回 401，不碰 AI', async ({ h, sent }) => {
    const id = randomUUID();
    for (const access of [undefined, 'garbage']) {
      for (const [m, p, b] of [['GET', '/v1/me', undefined], ['DELETE', '/v1/me', { confirm: 'a@example.com' }], ['PUT', path(id), { kind: 'interview' }], ['POST', path(id, '/messages'), message()], ['POST', path(id, '/end'), undefined], ['POST', '/v1/auth/logout', undefined]] as const) {
        await isError(await call(h, m, p, access, b), 'signed_out');
      }
    }
    assert.equal(sent().length, 0);
  });

  run('GET /v1/me 只回 id、email、interviews_left', async ({ h }) => {
    const u = await user(h, 2);
    assert.deepEqual(await json(await call(h, 'GET', '/v1/me', u.access)), { id: u.id, email: u.email, interviews_left: 2 });
  });

  run('PUT 開場、POST end：回應形狀固定，重送相同', async ({ h }) => {
    const u = await user(h, 1), id = randomUUID(), want = { id, kind: 'interview', state: 'open', charged: false };
    assert.deepEqual(await json(await put(h, u.access, id)), want);
    assert.deepEqual(await json(await put(h, u.access, id)), want);
    await isError(await put(h, u.access, id, 'practice'), 'conflict');
    await isError(await put(h, u.access, randomUUID()), 'no_interviews_left');
    const ended = { id, state: 'ended', charged: false };
    assert.deepEqual(await json(await call(h, 'POST', path(id, '/end'), u.access)), ended);
    assert.deepEqual(await json(await call(h, 'POST', path(id, '/end'), u.access)), ended);
    await isError(await put(h, u.access, id), 'conflict');
    await isError(await say(h, u.access, id), 'conflict');
    assert.equal(await left(h, u.access), 1);
  });

  run('PUT：kind 不對或內容不是 JSON 回 400', async ({ h }) => {
    const u = await user(h, 1);
    for (const b of [{ kind: 'exam' }, {}, '{', 'null', undefined]) await isError(await call(h, 'PUT', path(randomUUID()), u.access, b), 'bad_request');
  });

  run('messages：原樣轉送，出現文字扣 1 場，之後同一場不再扣', async ({ h }) => {
    const { u, id } = await opened(h, 3);
    for (let i = 0; i < 3; i++) {
      const res = await say(h, u.access, id);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
      assert.equal(await res.text(), SSE);
    }
    await h.flush();
    assert.equal(await left(h, u.access), 2);
    assert.equal((await json(await put(h, u.access, id))).charged, true);
    assert.equal((await json(await call(h, 'POST', path(id, '/end'), u.access))).charged, true);
    assert.ok((await h.spent(u.id)) > 0);
  });

  run('messages：practice 有文字也不扣場', async ({ h }) => {
    const u = await user(h, 1), id = randomUUID();
    await json(await put(h, u.access, id, 'practice'));
    await (await say(h, u.access, id)).text();
    await h.flush();
    assert.equal(await left(h, u.access), 1);
  });

  run('messages：max_tokens 上限依 kind：interview、practice 4096，prep 16000', async ({ h, sent }) => {
    const u = await user(h, 3);
    for (const [kind, max] of [['interview', 4096], ['practice', 4096], ['prep', 16000]] as const) {
      assert.equal(MAX_TOKENS[kind], max);
      const id = randomUUID();
      assert.deepEqual(await json(await put(h, u.access, id, kind)), { id, kind, state: 'open', charged: false });
      for (const max_tokens of [1, max]) {
        const res = await say(h, u.access, id, message({ max_tokens }));
        assert.equal(res.status, 200, `${kind} ${max_tokens}`);
        await res.text();
      }
      const before = sent().length;
      await isError(await say(h, u.access, id, message({ max_tokens: max + 1 })), 'bad_request');
      assert.equal(sent().length, before);
      await json(await call(h, 'POST', path(id, '/end'), u.access));
    }
  });

  run('429 too_fast：第 31 題帶 retry-after，之後可以再問', async ({ h, time }) => {
    const { u, id } = await opened(h);
    for (let i = 0; i < 30; i++) await (await say(h, u.access, id)).text();
    const res = await say(h, u.access, id);
    const wait = Number(res.headers.get('retry-after'));
    await isError(res, 'too_fast');
    time.advance(wait * 1000 + 1);
    const t = await json(await h.fetch(post('/v1/auth/refresh', { refresh: u.refresh })));
    const again = await say(h, t.access, id);
    assert.equal(again.status, 200);
    await again.text();
  });

  run('503：資料庫連不上時 /v1/me、開場、登入回 unavailable；問答照常', async ({ h }) => {
    const { u, id } = await opened(h);
    const a = await getCode((r) => h.fetch(r), h.approveGoogle, newUser());
    h.db.mode('error');
    await isError(await call(h, 'GET', '/v1/me', u.access), 'unavailable');
    await isError(await put(h, u.access, randomUUID()), 'unavailable');
    await isError(await h.fetch(post('/v1/auth/token', { code: a.code, verifier: a.verifier })), 'unavailable');
    const res = await say(h, u.access, id);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), SSE);
    h.db.mode('ok');
    await h.flush();
    assert.equal(await left(h, u.access), 2);
  });

  run('callback 走整個後端：state 不對回 400、不轉址', async ({ h }) => {
    const res = await h.fetch(new Request(`${BASE}/v1/auth/callback?code=x&state=made-up`, { redirect: 'manual' }));
    assert.equal(res.headers.get('location'), null);
    await isError(res, 'bad_request');
  });

  run('刪除帳號後，全站當天的費用還在', async ({ h }) => {
    const { u, id } = await opened(h), other = await opened(h);
    await (await say(h, u.access, id)).text();
    await until(async () => (await h.spent(u.id)) > 0, '費用');
    await h.flush();
    assert.equal((await call(h, 'DELETE', '/v1/me', u.access, { confirm: u.email })).status, 204);
    await isError(await say(h, other.u.access, other.id), 'spend_limit');
  }, { globalMicros: 1 });

  run('刪除帳號後才結束的回答，費用仍算進全站', async ({ h, ai }) => {
    const { u, id } = await opened(h), other = await opened(h);
    let finish!: () => void;
    ai(async () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(start + textDelta('partial')));
        finish = () => { c.enqueue(new TextEncoder().encode(done)); c.close(); };
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const r = reading(await say(h, u.access, id));
    await r.until('partial');
    await h.flush();
    assert.equal((await call(h, 'DELETE', '/v1/me', u.access, { confirm: u.email })).status, 204);
    finish();
    await r.all();
    await h.flush();
    ai(async () => new Response(SSE, { headers: { 'content-type': 'text/event-stream' } }));
    await isError(await say(h, other.u.access, other.id), 'spend_limit');
  }, { globalMicros: 1 });

  run('audit：管理加場次、登入、扣場、登出、刪除都有紀錄，內容不含題目', async ({ h }) => {
    const { u, id } = await opened(h);
    await (await say(h, u.access, id)).text();
    await h.flush();
    const mine = async () => (await h.audit()).filter((e) => e.account === u.id).map((e) => e.action).sort();
    assert.deepEqual(await mine(), ['admin', 'charge', 'login']);
    assert.equal((await call(h, 'POST', '/v1/auth/logout', u.access)).status, 204);
    assert.deepEqual(await mine(), ['admin', 'charge', 'login', 'logout']);
    assert.ok(!JSON.stringify(await h.audit()).includes(QUESTION));
    const again = await signIn((r) => h.fetch(r), h.approveGoogle, u.google);
    assert.equal((await call(h, 'DELETE', '/v1/me', again.access, { confirm: u.email })).status, 204);
    await h.flush();
    assert.deepEqual(await mine(), []);
    assert.deepEqual((await h.audit()).filter((e) => e.action === 'delete'), [{ account: null, action: 'delete' }]);
  });

  run('messages：允許的欄位原樣轉送', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const full = message({ system: [{ type: 'text', text: 's' }], thinking: { type: 'disabled' }, output_config: { effort: 'low' } });
    for (const model of MODELS) {
      const res = await say(h, u.access, id, { ...full, model });
      assert.equal(res.status, 200, await res.clone().text());
      await res.text();
      assert.deepEqual(JSON.parse(sent().at(-1)!), { ...full, model });
    }
  });

  run('messages：限制以外的內容回 400，不送 AI、不扣場', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const { stream: _s, ...noStream } = message(), { max_tokens: _m, ...noMax } = message(), { messages: _g, ...noMessages } = message(), { model: _o, ...noModel } = message();
    const bad: unknown[] = [
      noStream, noMax, noMessages, noModel,
      message({ stream: false }), message({ stream: 'true' }),
      message({ model: 'claude-opus-5-6' }), message({ model: 'gpt-x' }), message({ model: `${MODELS[0]}x` }),
      ...[0, -1, MAX_TOKENS.interview + 1, 1.5, '100', null].map((max_tokens) => message({ max_tokens })),
      ...['temperature', 'tools', 'tool_choice', 'metadata', 'stop_sequences', 'mcp_servers', 'service_tier', 'anything_else'].map((k) => message({ [k]: k === 'temperature' ? 1 : [] })),
      message({ messages: 'hi' }), '{', '[]', 'null',
    ];
    for (const b of bad) await isError(await say(h, u.access, id, b), 'bad_request');
    assert.equal(sent().length, 0);
    await h.flush();
    assert.equal(await left(h, u.access), 3);
  });

  run('messages：內容超過 6 MB 回 413，接近上限可以', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const sized = (bytes: number) => {
      const b = message({ messages: [{ role: 'user', content: '' }] });
      b.messages = [{ role: 'user', content: 'x'.repeat(bytes - JSON.stringify(b).length) }];
      return JSON.stringify(b);
    };
    await isError(await say(h, u.access, id, sized(6_400_000)), 'too_large');
    assert.equal(sent().length, 0);
    const res = await say(h, u.access, id, sized(5_900_000));
    assert.equal(res.status, 200);
    await res.text();
  });

  run('別人的場次和不存在的場次：404 而且回應完全相同', async ({ h, sent }) => {
    const { id } = await opened(h), other = await user(h, 1);
    for (const tail of ['/messages', '/end']) {
      const ask = async (target: string) =>
        isError(await call(h, 'POST', path(target, tail), other.access, tail === '/messages' ? message() : undefined), 'not_found');
      assert.deepEqual(await ask(id), await ask(randomUUID()));
    }
    assert.equal(sent().length, 0);
    // id＋帳號才是一場：別人用同一個 id 開的是自己的
    assert.deepEqual(await json(await put(h, other.access, id, 'practice')), { id, kind: 'practice', state: 'open', charged: false });
  });

  run('4 小時後 messages 回 409', async ({ h, time }) => {
    const { u, id } = await opened(h);
    time.advance(INTERVIEW_MS + 1000);
    // access 可能比場次先過期
    const t = await json(await h.fetch(post('/v1/auth/refresh', { refresh: u.refresh })));
    await isError(await say(h, t.access, id), 'conflict');
  });

  for (const [name, leave] of [
    ['登出', async (h: AppHarness, u: { access: string; id: string }) => { assert.equal((await call(h, 'POST', '/v1/auth/logout', u.access)).status, 204); }],
    ['停用', async (h: AppHarness, u: { access: string; id: string }) => { await h.disable(u.id); }],
  ] as const) {
    run(`${name}後下一個請求就是 401，不碰 AI`, async ({ h, sent }) => {
      const { u, id } = await opened(h);
      await leave(h, u);
      await isError(await say(h, u.access, id), 'signed_out');
      await isError(await call(h, 'GET', '/v1/me', u.access), 'signed_out');
      await isError(await put(h, u.access, id), 'signed_out');
      assert.equal(sent().length, 0);
    });
  }

  run('每題之前不等資料庫：資料庫卡住，文字照樣出來，扣場之後補上', async ({ h }) => {
    const { u, id } = await opened(h, 2);
    h.db.mode('hang');
    const res = await within(say(h, u.access, id), '回應', 2000);
    assert.equal(res.status, 200);
    assert.equal(await within(res.text(), '整段文字', 2000), SSE);
    h.db.mode('ok');
    await h.flush();
    assert.equal(await left(h, u.access), 1);
  });

  run('中途斷線也記費用', async ({ h, ai }) => {
    const { u, id } = await opened(h);
    ai(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(start + textDelta('partial'))); } }), { headers: { 'content-type': 'text/event-stream' } }));
    const r = reading(await say(h, u.access, id));
    await r.until('partial');
    await r.reader.cancel();
    await until(async () => (await h.spent(u.id)) > 0, '費用');
    await h.flush();
    assert.equal(await left(h, u.access), 2);
  });

  run('429 spend_limit：AI 停止，其他功能照常', async ({ h }) => {
    const { u, id } = await opened(h);
    await (await say(h, u.access, id)).text();
    await until(async () => (await h.spent(u.id)) > 0, '費用');
    await h.flush();
    await isError(await say(h, u.access, id), 'spend_limit');
    assert.equal(await left(h, u.access), 2);
    assert.equal((await json(await call(h, 'POST', path(id, '/end'), u.access))).state, 'ended');
  }, { perAccountMicros: 1 });

  run('502：AI 失敗不含原始內容與金鑰，不扣場', async ({ h, ai }) => {
    const { u, id } = await opened(h);
    ai(async () => new Response(`UPSTREAM-SECRET ${KEY}`, { status: 500 }));
    const e = await isError(await say(h, u.access, id), 'ai_failed');
    assert.ok(!e.text.includes(KEY) && !e.text.includes('UPSTREAM-SECRET'));
    await h.flush();
    assert.equal(await left(h, u.access), 3);
  });

  run('題目、回答、金鑰不寫進任何保存的地方', async ({ h }) => {
    const { u, id } = await opened(h);
    await (await say(h, u.access, id, message({ system: 'RESUME-NEVER-STORED' }))).text();
    await call(h, 'POST', path(id, '/end'), u.access);
    await h.flush();
    const all = await h.dump();
    assert.ok(all.includes(u.id), 'dump 要真的包含資料');
    for (const secret of [QUESTION, ANSWER, 'RESUME-NEVER-STORED', KEY]) assert.ok(!all.includes(secret), `保存了 ${secret}`);
    assert.ok(!all.includes(u.refresh), 'refresh 只能存雜湊');
    assert.ok(!all.includes(u.access));
  });

  run('DELETE /v1/me：confirm 不是自己的 email 就不刪', async ({ h }) => {
    const u = await user(h, 2), other = await user(h);
    for (const b of [{ confirm: other.email }, { confirm: '' }, {}, '{']) await isError(await call(h, 'DELETE', '/v1/me', u.access, b), 'bad_request');
    assert.equal(await left(h, u.access), 2);
    assert.equal(await left(h, other.access), 0);
  });

  run('DELETE /v1/me：204、立刻登出、資料查不到，別人不受影響', async ({ h }) => {
    const { u, id } = await opened(h), other = await user(h, 1);
    await (await say(h, u.access, id)).text();
    await h.flush();
    const res = await call(h, 'DELETE', '/v1/me', u.access, { confirm: u.email });
    assert.equal(res.status, 204);
    await isError(await call(h, 'GET', '/v1/me', u.access), 'signed_out');
    await isError(await say(h, u.access, id), 'signed_out');
    await isError(await h.fetch(post('/v1/auth/refresh', { refresh: u.refresh })), 'signed_out');
    await h.flush();
    const all = await h.dump();
    for (const gone of [u.id, u.email, u.google.sub]) assert.ok(!all.includes(gone), `刪除後還查得到 ${gone}`);
    assert.equal(await left(h, other.access), 1);
    const again = await signIn((r) => h.fetch(r), h.approveGoogle, u.google);
    const me = await json(await call(h, 'GET', '/v1/me', again.access));
    assert.notEqual(me.id, u.id);
    assert.equal(me.interviews_left, 0);
  });
}
