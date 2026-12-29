// 約定「HTTP」整張表、錯誤表、messages 的限制、audit，接上假的 AI
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CODE_MS, INTERVIEW_MS, MAX_IMAGES, MAX_TEXT_BYTES, MAX_TOKENS, MODELS } from '../../../src/contract.ts';
import { clock, isError, until, within, type AiFetch, type AppHarness, type AppOptions, type GoogleUser, type MakeApp } from '../harness.ts';
import { agree, BASE, getCode, IN_FORCE, newUser, post, signIn, VERSIONS } from '../signin.ts';
import { captureLogs, done, reading, start, textDelta } from '../sse.ts';

const KEY = 'test-key-not-real-9876543210';
const QUESTION = 'QUESTION-NEVER-STORED';
const ANSWER = 'ANSWER-NEVER-STORED';
const SSE = start + textDelta(ANSWER) + done;
const ADMIN = 'test-admin-key-not-real-1234567890';
// 一題：預扣約 1,400 micros，上面的回答實際記 5,517。上限 5,000 放得下第一題，記帳後放不下第二題
const ONE_QUESTION = 5_000;
const message = (over: Record<string, unknown> = {}) => ({ model: MODELS[0], max_tokens: 128, stream: true, messages: [{ role: 'user', content: QUESTION }], ...over });

type Ctx = { h: AppHarness; time: ReturnType<typeof clock>; sent: () => string[]; ai(next: AiFetch): void };

export function appContract(make: MakeApp) {
  const run = (name: string, fn: (c: Ctx) => Promise<void>, o: Partial<AppOptions> = {}) =>
    test(`http｜${name}`, { timeout: 15_000 }, async () => {
      const time = clock(), sent: string[] = [], logs = captureLogs();
      let answer: AiFetch = async () => new Response(SSE, { headers: { 'content-type': 'text/event-stream' } });
      try {
        const h = await make({
          now: time.now, apiKey: KEY, adminKey: ADMIN, versions: VERSIONS, perAccountMicros: 1_000_000_000, globalMicros: 10_000_000_000,
          fetch: async (r) => { sent.push(await r.clone().text()); return answer(r); }, ...o,
        });
        try { await fn({ h, time, sent: () => sent, ai: (next) => { answer = next; } }); }
        finally { h.db.mode('ok'); await h.flush(); await h.close?.(); }
      } finally { logs.restore(); }
      for (const secret of [KEY, ADMIN, QUESTION, ANSWER]) assert.ok(!logs.text().includes(secret), `紀錄裡出現 ${secret}`);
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
  const user = async (h: AppHarness, credits = 0, agrees = true) => {
    const google = newUser(), t = await signIn((r) => h.fetch(r), h.approveGoogle, google);
    const me = await json(await call(h, 'GET', '/v1/me', t.access));
    if (agrees) await agree((r) => h.fetch(r), t.access);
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

  run('429 daily_limit：今天的練習用完，說明天再試，不說場次用完', async ({ h }) => {
    const u = await user(h, 1);
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      await json(await put(h, u.access, id, 'practice'));
      await json(await call(h, 'POST', path(id, '/end'), u.access));
    }
    const res = await put(h, u.access, randomUUID(), 'practice');
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: { code: 'daily_limit', message: '今天的次數用完了，明天再試。' } });
    await json(await put(h, u.access, randomUUID())); // 正式面試照常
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

  const accept = (h: AppHarness, access: string | undefined, body: unknown = IN_FORCE) => call(h, 'POST', '/v1/agreements', access, body);
  const accepted = async (res: Response) => assert.deepEqual([res.status, await res.text()], [204, '']);
  const refused = async (res: Response) => assert.equal((await isError(res, 'agreement_required')).body.error.message, '請先在 App 閱讀並同意最新的隱私權告知與服務條款。');
  const OLD = { privacy: VERSIONS.privacy[0]!, terms: VERSIONS.terms[0]! };
  run('同意｜沒同意就開場（三種都是）：403，不扣場、不算次數；同意後同一個 id 就開得了', async ({ h }) => {
    const u = await user(h, 1, false), id = randomUUID();
    for (let i = 0; i < 4; i++) for (const kind of ['interview', 'practice', 'prep']) await refused(await put(h, u.access, randomUUID(), kind));
    await refused(await put(h, u.access, id));
    await isError(await call(h, 'POST', path(id, '/end'), u.access), 'not_found');
    await isError(await say(h, u.access, id), 'not_found');
    assert.equal(await left(h, u.access), 1);
    await accepted(await accept(h, u.access));
    assert.deepEqual(await json(await put(h, u.access, id)), { id, kind: 'interview', state: 'open', charged: false });
    for (let i = 0; i < 3; i++) {
      const practice = randomUUID();
      await json(await put(h, u.access, practice, 'practice'));
      await json(await call(h, 'POST', path(practice, '/end'), u.access));
    }
  });
  run('同意｜先後：401、400、403，再來才是沒有場次的 402', async ({ h }) => {
    const u = await user(h, 0, false);
    for (const access of [undefined, 'garbage']) for (const body of [IN_FORCE, {}]) await isError(await accept(h, access, body), 'signed_out');
    await isError(await call(h, 'PUT', path(randomUUID()), u.access, { kind: 'exam' }), 'bad_request');
    await refused(await put(h, u.access, randomUUID()));
    await accepted(await accept(h, u.access));
    await isError(await put(h, u.access, randomUUID()), 'no_interviews_left');
  });
  run('同意｜內容不是剛好兩個認得的版本：400，不算同意', async ({ h }) => {
    const u = await user(h, 0, false), { privacy, terms } = IN_FORCE;
    for (const b of [{}, { privacy }, { terms }, { ...IN_FORCE, more: 1 }, { ...IN_FORCE, more: null }, [privacy, terms], '{', 'null', '', { privacy: terms, terms: privacy }, { privacy: null, terms }, { privacy: [privacy], terms }, { privacy, terms: 43 },
      { privacy: privacy.slice(1), terms }, { privacy, terms: `${terms}A` }, { privacy, terms: `${terms}\n` }, { privacy: 'x'.repeat(43), terms }, { privacy, terms: VERSIONS.terms.join(',') }, { privacy: 'constructor', terms }])
      await isError(await accept(h, u.access, b), 'bad_request');
    await refused(await put(h, u.access, randomUUID(), 'practice'));
  });
  run('同意｜認得但不是現行的：204，但開不了場；分在兩筆也不算；別人同意不算', async ({ h }) => {
    const u = await user(h, 0, false), other = await user(h);
    for (const b of [OLD, { ...OLD, privacy: IN_FORCE.privacy }, { ...OLD, terms: IN_FORCE.terms }]) {
      await accepted(await accept(h, u.access, b));
      await refused(await put(h, u.access, randomUUID(), 'practice'));
    }
    await json(await put(h, other.access, randomUUID(), 'practice'));
    await accepted(await accept(h, u.access));
    await json(await put(h, u.access, randomUUID(), 'practice'));
  });
  run('同意｜同一組重送、同時送：都是 204，只記一筆；刪除帳號就沒了，再登入要重新同意', async ({ h }) => {
    const u = await user(h, 0, false), times = async () => (await h.dump()).split(IN_FORCE.privacy).length - 1;
    for (const res of await Promise.all(Array.from({ length: 5 }, () => accept(h, u.access)))) await accepted(res);
    await accepted(await accept(h, u.access));
    assert.equal(await times(), 1);
    assert.equal((await call(h, 'DELETE', '/v1/me', u.access, { confirm: u.email })).status, 204);
    await h.flush();
    assert.equal(await times(), 0);
    await isError(await accept(h, u.access), 'signed_out');
    const again = await signIn((r) => h.fetch(r), h.approveGoogle, u.google);
    await refused(await put(h, again.access, randomUUID(), 'practice'));
  });
  run('同意｜資料庫連不上：同意與開場都是 503，沒有記一半；恢復後再送就好', async ({ h }) => {
    const u = await user(h, 0, false);
    h.db.mode('error');
    await isError(await accept(h, u.access), 'unavailable');
    await isError(await put(h, u.access, randomUUID(), 'practice'), 'unavailable');
    h.db.mode('ok');
    await refused(await put(h, u.access, randomUUID(), 'practice'));
    await accepted(await accept(h, u.access));
    await json(await put(h, u.access, randomUUID(), 'practice'));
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
  }, { globalMicros: ONE_QUESTION });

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
  }, { globalMicros: ONE_QUESTION });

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

  const image = (size: number) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(size) } });
  const content = (...blocks: unknown[]) => message({ messages: [{ role: 'user', content: blocks }] });

  run('messages：內容超過 6 MB 回 413，接近上限可以', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    await isError(await say(h, u.access, id, content(image(6_400_000))), 'too_large');
    assert.equal(sent().length, 0);
    const res = await say(h, u.access, id, content(image(5_900_000)));
    assert.equal(res.status, 200);
    await res.text();
  });

  run('messages：扣掉圖片的 base64 之後超過 400 KB 回 413（算位元組，system 也算）', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const bytes = (b: unknown) => Buffer.byteLength(JSON.stringify(b));
    /** 除了圖片的 base64 之外剛好 size 位元組 */
    const sized = (size: number, image_size = 0) => {
      const text = { type: 'text', text: '' };
      const b = content(...(image_size ? [image(image_size)] : []), text);
      text.text = 'x'.repeat(size - (bytes(b) - image_size));
      return b;
    };
    const over = MAX_TEXT_BYTES + 200;
    for (const b of [
      sized(over), sized(over, 1_000_000),
      message({ system: 'x'.repeat(over) }),
      message({ messages: [{ role: 'user', content: '字'.repeat(Math.ceil(over / 3)) }] }), // 字數只有三分之一
    ]) await isError(await say(h, u.access, id, b), 'too_large');
    assert.equal(sent().length, 0);
    for (const b of [sized(MAX_TEXT_BYTES - 200), sized(MAX_TEXT_BYTES - 200, 1_000_000)]) {
      const res = await say(h, u.access, id, b);
      assert.equal(res.status, 200, await res.clone().text());
      await res.text();
    }
  });

  run('messages：只收文字與 base64 圖片、快取不可帶 ttl，巢狀也查', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const text = { type: 'text', text: 't' }, cached = { type: 'ephemeral' }, long = { type: 'ephemeral', ttl: '1h' };
    const bad: unknown[] = [
      content({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }),
      content({ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }),
      content({ type: 'image', source: { type: 'file', file_id: 'file_1' } }),
      content({ type: 'tool_use', id: 't', name: 'n', input: {} }),
      content({ type: 'tool_result', tool_use_id: 't', content: [text] }),
      content({ type: 'search_result', source: 'https://example.com', title: 't', content: [text] }),
      content(text, { type: 'made_up' }),
      content('not-a-block'),
      message({ messages: [{ role: 'user', content: 7 }] }),
      // 第二則訊息裡的也要查
      message({ messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }, { role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'd' } }] }] }),
      // 巢狀
      content({ ...text, content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }),
      content({ ...text, cache_control: long }),
      content({ ...text, cache_control: { type: 'ephemeral', ttl: '5m' } }),
      content({ ...image(4), cache_control: long }),
      message({ system: [{ ...text, cache_control: long }] }),
      message({ system: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] }),
      message({ system: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'd' } }] }),
    ];
    for (const b of bad) {
      const res = await say(h, u.access, id, b);
      assert.equal(res.status, 400, `${JSON.stringify(b).slice(0, 300)} → ${res.status}`);
      await isError(res, 'bad_request');
    }
    assert.equal(sent().length, 0);
    const good = message({
      system: [{ ...text, cache_control: cached }],
      messages: [{ role: 'user', content: [{ ...image(4), cache_control: cached }, { ...text, cache_control: cached }] }, { role: 'assistant', content: [text] }, { role: 'user', content: 'q' }],
    });
    const res = await say(h, u.access, id, good);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.deepEqual(JSON.parse(sent().at(-1)!), good);
  });

  run('messages：圖片最多 20 張，第 21 張回 400（分散在各則訊息、巢狀、system 裡的都算）', async ({ h, sent }) => {
    assert.equal(MAX_IMAGES, 20);
    const { u, id } = await opened(h);
    const images = (n: number) => Array.from({ length: n }, () => image(4));
    const text = { type: 'text', text: 't' };
    const two = (first: unknown[], second: unknown[], over: Record<string, unknown> = {}) => message({
      messages: [{ role: 'user', content: first }, { role: 'assistant', content: 'a' }, { role: 'user', content: second }], ...over,
    });
    for (const b of [
      content(...images(21)),
      two(images(11), images(10)),
      content(...images(20), { ...text, content: [image(4)] }),
      two(images(10), images(10), { system: [image(4)] }),
      message({ system: [image(4)] }), // 圖片只能放在 messages 裡，一張也不行
      message({ system: [{ ...text, content: [image(4)] }] }),
    ]) await isError(await say(h, u.access, id, b), 'bad_request');
    assert.equal(sent().length, 0);
    for (const b of [content(...images(20)), two(images(10), images(10))]) {
      const res = await say(h, u.access, id, b);
      assert.equal(res.status, 200, await res.clone().text());
      await res.text();
      assert.deepEqual(JSON.parse(sent().at(-1)!), b);
    }
  });

  run('messages：thinking 只收 adaptive／disabled＋display，output_config 只收 effort、format', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const long = { type: 'ephemeral', ttl: '1h' };
    for (const over of [
      ...[
        { type: 'disabled', cache_control: long }, { type: 'adaptive', budget_tokens: 1000 }, { type: 'enabled', budget_tokens: 1000 }, { type: 'enabled' },
        { type: 'adaptive', display: { cache_control: long } }, { display: 'summarized' }, {}, 'adaptive', [], 1,
      ].map((thinking) => ({ thinking })),
      ...[{ effort: 'low', cache_control: long }, { effort: 'low', task_budget: { total: 1 } }, 'low', [], 1].map((output_config) => ({ output_config })),
    ]) {
      const res = await say(h, u.access, id, message(over));
      assert.equal(res.status, 400, `${JSON.stringify(over)} → ${res.status}`);
      await isError(res, 'bad_request');
    }
    assert.equal(sent().length, 0);
    // App 實際會送的
    for (const over of [
      { thinking: { type: 'disabled' }, output_config: { effort: 'low' } }, { thinking: { type: 'disabled' }, output_config: { effort: 'medium' } },
      { thinking: { type: 'adaptive' } }, { thinking: { type: 'adaptive', display: 'summarized' } },
      { output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } },
    ]) {
      const b = message({ ...over, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] }] });
      const res = await say(h, u.access, id, b);
      assert.equal(res.status, 200, await res.clone().text());
      await res.text();
      assert.deepEqual(JSON.parse(sent().at(-1)!), b);
    }
  });

  run('messages：圖片只收 jpeg、png、webp、gif，而且要是合法的 base64', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    const picture = (data: string, media_type = 'image/png') => content({ type: 'image', source: { type: 'base64', media_type, data } });
    for (const b of [
      ...['image/svg+xml', 'image/bmp', 'image/jpg', 'IMAGE/PNG', 'application/pdf', 'text/plain', ''].map((t) => picture('AAAA', t)),
      ...['', '!!!!', 'AAA', 'AA=A', 'A===', '====', 'AAAA====', 'AAAA\n', ' AAA', 'AA-_', 'data:image/png;base64,AAAA', '圖圖圖圖'].map((d) => picture(d)),
    ]) {
      const res = await say(h, u.access, id, b);
      assert.equal(res.status, 400, `${JSON.stringify(b.messages).slice(0, 200)} → ${res.status}`);
      await isError(res, 'bad_request');
    }
    // 不合法的 base64 不能從 400 KB 裡扣掉
    await isError(await say(h, u.access, id, picture('!'.repeat(420_000))), 'bad_request', 'too_large');
    await isError(await say(h, u.access, id, picture(`${'A'.repeat(420_000)}!`)), 'bad_request', 'too_large');
    assert.equal(sent().length, 0);
    for (const b of [...['image/jpeg', 'image/png', 'image/webp', 'image/gif'].map((t) => picture('AAAA', t)), picture('AA=='), picture('AAA='), picture('+/+/')]) {
      const res = await say(h, u.access, id, b);
      assert.equal(res.status, 200, await res.clone().text());
      await res.text();
    }
  });

  /** 走完 Google，拿到還沒交換的登入碼 */
  const pending = (h: AppHarness, google: GoogleUser) => getCode((r) => h.fetch(r), h.approveGoogle, google);
  const exchange = (h: AppHarness, c: { code: string; verifier: string }) => h.fetch(post('/v1/auth/token', { code: c.code, verifier: c.verifier }));
  const times = (all: string, what: string) => all.split(what).length - 1;

  run('刪除帳號：還沒交換的登入碼一起作廢，什麼都查不到；重新登入是新帳號', async ({ h }) => {
    const u = await user(h), other = newUser();
    const codes = [await pending(h, u.google), await pending(h, u.google)], theirs = await pending(h, other);
    assert.equal((await call(h, 'DELETE', '/v1/me', u.access, { confirm: u.email })).status, 204);
    await h.flush();
    const all = await h.dump();
    for (const gone of [u.email, u.google.sub]) assert.ok(!all.includes(gone), `刪除後還查得到 ${gone}`);
    for (const c of codes) await isError(await exchange(h, c), 'bad_request');
    assert.equal((await exchange(h, theirs)).status, 200, '別人的碼不受影響');
    const again = await signIn((r) => h.fetch(r), h.approveGoogle, u.google);
    assert.notEqual((await json(await call(h, 'GET', '/v1/me', again.access))).id, u.id);
  });

  for (const [how, disable] of [
    ['停用', (h: AppHarness, id: string) => h.disable(id)],
    ['管理指令停用＋reload', async (h: AppHarness, id: string) => { await h.dbDisable(id); assert.equal((await reload(h, id)).status, 204); }],
  ] as const) {
    run(`${how}：還沒交換的登入碼作廢、碼裡的個資清掉`, async ({ h }) => {
      const u = await user(h), other = newUser();
      await h.flush();
      const before = times(await h.dump(), u.email);
      const mine = await pending(h, u.google), theirs = await pending(h, other);
      assert.ok(times(await h.dump(), u.email) > before, 'dump 要包含還沒交換的登入碼');
      await disable(h, u.id);
      await h.flush();
      assert.ok(times(await h.dump(), u.email) <= before, '登入碼裡的 email 沒清掉');
      await isError(await exchange(h, mine), 'bad_request');
      assert.equal((await exchange(h, theirs)).status, 200);
    });
  }

  run('過期的登入碼自己清掉，不必等下一次登入', async ({ h, time }) => {
    const google = newUser(), c = await pending(h, google);
    assert.ok((await h.dump()).includes(google.email), 'dump 要包含還沒交換的登入碼');
    time.advance(CODE_MS + 1000);
    await h.flush();
    const all = await h.dump();
    for (const gone of [google.email, google.sub]) assert.ok(!all.includes(gone), `過期後還查得到 ${gone}`);
    await isError(await exchange(h, c), 'bad_request');
  });

  const reload = (h: AppHarness, accountId: string, key: string | undefined = ADMIN, method = 'POST') =>
    call(h, method, `/v1/admin/accounts/${accountId}/reload`, key);

  run('管理 reload：只改資料庫時還能問，reload（204）之後就是 401', async ({ h, sent }) => {
    const { u, id } = await opened(h), other = await user(h);
    await h.dbDisable(u.id);
    const before = await say(h, u.access, id);
    assert.equal(before.status, 200, '每一題只查記憶體');
    await before.text();
    await h.flush();
    assert.equal((await reload(h, u.id)).status, 204);
    await isError(await say(h, u.access, id), 'signed_out');
    await isError(await call(h, 'GET', '/v1/me', u.access), 'signed_out');
    await isError(await h.fetch(post('/v1/auth/refresh', { refresh: u.refresh })), 'signed_out');
    assert.equal(sent().length, 1);
    assert.equal(await left(h, other.access), 0);
  });

  run('管理 reload：不改任何資料、可重複呼叫', async ({ h }) => {
    const u = await user(h, 2);
    const before = await h.dump();
    for (let i = 0; i < 2; i++) assert.equal((await reload(h, u.id)).status, 204);
    await h.flush();
    assert.equal(await h.dump(), before);
    assert.equal(await left(h, u.access), 2);
  });

  run('管理 reload：沒帶或不對的密鑰回 404，和沒有這條路徑一模一樣，也不生效', async ({ h }) => {
    const u = await user(h);
    await h.dbDisable(u.id);
    const unknown = await isError(await call(h, 'POST', '/v1/nothing'), 'not_found');
    for (const key of ['wrong', `${ADMIN}x`, ADMIN.slice(0, -1), ADMIN.toUpperCase(), u.access, u.refresh]) {
      assert.deepEqual(await isError(await reload(h, u.id, key), 'not_found'), unknown, key);
    }
    // undefined 會套用預設值，沒帶 header 要另外寫
    assert.deepEqual(await isError(await call(h, 'POST', `/v1/admin/accounts/${u.id}/reload`), 'not_found'), unknown);
    assert.deepEqual(await isError(await reload(h, u.id, ADMIN, 'GET'), 'not_found'), unknown);
    assert.equal((await call(h, 'GET', '/v1/me', u.access)).status, 200, '記憶體狀態沒被重讀');
  });

  run('管理 reload：資料庫連不上回 503，管理指令要重試', async ({ h }) => {
    const u = await user(h);
    h.db.mode('error');
    await isError(await reload(h, u.id), 'unavailable');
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

  run('429 spend_limit：AI 停止，其他功能照常', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    await (await say(h, u.access, id)).text();
    await until(async () => (await h.spent(u.id)) > 0, '費用');
    await h.flush();
    await isError(await say(h, u.access, id), 'spend_limit');
    assert.equal(sent().length, 1, '被拒的那一題不送 AI');
    assert.equal(await left(h, u.access), 2);
    assert.equal((await json(await call(h, 'POST', path(id, '/end'), u.access))).state, 'ended');
  }, { perAccountMicros: ONE_QUESTION });

  run('429 spend_limit：第一題的預扣就超過上限時完全不送 AI', async ({ h, sent }) => {
    const { u, id } = await opened(h);
    await isError(await say(h, u.access, id), 'spend_limit');
    assert.equal(sent().length, 0);
    await h.flush();
    assert.equal(await left(h, u.access), 3);
    assert.equal(await h.spent(u.id), 0);
  }, { perAccountMicros: 100 });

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
