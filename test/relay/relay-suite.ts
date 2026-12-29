// AI 轉送在整個後端上的檢查（HTTP 層）：逐段轉送、不等資料庫、內容不外洩、斷線、擋下。
// 只靠 AppHarness，所以接上真的登入、額度與資料庫後可以原封不動再跑一次。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MAX_BODY_BYTES, MODELS, STREAM_ERROR } from '../../src/contract.ts';
import { clock, HOUR, isError, sleep, until, within, type AiFetch, type AppHarness, type AppOptions, type MakeApp } from '../contract/harness.ts';
import { agree, BASE, post, signIn, VERSIONS } from '../contract/signin.ts';
import { done, ev, start, textDelta, thinkingDelta, upstream } from '../contract/sse.ts';
import { clean, KEY, MARKS, watchOutput } from './relay-watch.ts';

/** 只用來判斷「永遠不會來」，不是速度門檻，所以放很寬 */
const SLOW = 15_000;
const ADMIN = 'test-admin-key-not-real-relay-123';
const CREDITS = 5;

const ask = (over: Record<string, unknown> = {}) => ({ model: MODELS[0], max_tokens: 128, stream: true, messages: [{ role: 'user', content: MARKS.question }], ...over });
const sse = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
const jsonDelta = (partial_json: string) => ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json } });

/** 讀回應，記下每一段抵達的時間 */
export function arrivals(res: Response) {
  const reader = res.body!.getReader(), decoder = new TextDecoder();
  let text = '', pending: ReturnType<typeof reader.read> | null = null;
  const seen: { at: number; length: number }[] = [];
  const next = async () => {
    pending ??= reader.read();
    const r = await within(pending, `下一段回應；目前收到 ${text.length} 字`, SLOW);
    pending = null;
    if (r.done) return false;
    text += decoder.decode(r.value, { stream: true });
    seen.push({ at: performance.now(), length: text.length });
    return true;
  };
  return {
    reader,
    text: () => text,
    /** 收到第 length 個字的時間 */
    at: (length: number) => seen.find((s) => s.length >= length)!.at,
    async until(want: string) { while (!text.includes(want)) assert.ok(await next(), `回應結束了還沒看到 ${want}：${text}`); },
    async all() { while (await next()); return text; },
  };
}

/** 照 SSE 的規則拆成事件；最後沒有空行收尾的半段也留著 */
const events = (text: string) => text.split('\n\n').filter((e) => e !== '');

export const gone = (ai: ReturnType<typeof upstream>) => until(() => ai.aborted().then(() => true, () => false), '停掉送往 AI 的請求', SLOW);

type Ctx = { h: AppHarness; t: TestContext; time: ReturnType<typeof clock>; sent: Request[]; bodies: string[]; ai(next: AiFetch): void };

export function relaySuite(make: MakeApp) {
  const run = (name: string, fn: (c: Ctx) => Promise<void>, o: Partial<AppOptions> = {}) =>
    test(`轉送｜${name}`, { timeout: 60_000 }, async (t) => {
      const time = clock(), sent: Request[] = [], bodies: string[] = [], out = watchOutput();
      let answer: AiFetch = async () => sse(start + textDelta(MARKS.answer) + done);
      try {
        const h = await make({
          now: time.now, apiKey: KEY, adminKey: ADMIN, versions: VERSIONS, perAccountMicros: 1_000_000_000, globalMicros: 10_000_000_000, ...o,
          fetch: async (r) => { sent.push(r); bodies.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await r.clone().arrayBuffer())); return answer(r); },
        });
        try {
          await fn({ h, t, time, sent, bodies, ai: (next) => { answer = next; } });
          h.db.mode('ok');
          await h.flush();
          clean('保存的資料', await h.dump());
        } finally { h.db.mode('ok'); await h.flush(); await h.close?.(); }
      } finally { out.restore(); }
      clean('紀錄輸出', out.text());
      assert.deepEqual(out.outside(), [], '除了送往 AI，不可以往外送東西');
    });

  const path = (id: string, tail = '') => `/v1/interviews/${id}${tail}`;
  const user = async (h: AppHarness, credits = CREDITS) => {
    const t = await signIn((r) => h.fetch(r), h.approveGoogle);
    const me = await (await h.fetch(new Request(`${BASE}/v1/me`, { headers: { authorization: `Bearer ${t.access}` } }))).json() as { id: string };
    await agree((r) => h.fetch(r), t.access);
    await h.addCredits(me.id, credits);
    return { access: t.access, id: me.id };
  };
  const left = async (h: AppHarness, access: string) => {
    await h.flush();
    return (await (await h.fetch(new Request(`${BASE}/v1/me`, { headers: { authorization: `Bearer ${access}` } }))).json() as { interviews_left: number }).interviews_left;
  };
  const open = async (h: AppHarness, access: string, kind = 'interview') => {
    const id = randomUUID(), res = await h.fetch(new Request(BASE + path(id), { method: 'PUT', headers: { authorization: `Bearer ${access}` }, body: JSON.stringify({ kind }) }));
    assert.equal(res.status, 200, await res.text());
    return id;
  };
  const say = (h: AppHarness, access: string, id: string, body: unknown = ask(), init: RequestInit & { duplex?: 'half' } = {}) => h.fetch(new Request(BASE + path(id, '/messages'), {
    method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
    body: typeof body === 'string' || body instanceof ReadableStream ? body : JSON.stringify(body), ...init,
  }));
  const ready = async (h: AppHarness, kind = 'interview') => {
    const u = await user(h);
    return { ...u, interview: await open(h, u.access, kind) };
  };

  // ── 逐段轉送、每題之前不等資料庫 ──

  for (const mode of ['ok', 'hang', 'error'] as const) {
    run(`AI 給一段，App 就先收到那一段，AI 才給下一段（資料庫 ${mode}，連問 3 題，含登入與額度檢查）`, async ({ h, ai }) => {
      const u = await ready(h);
      h.db.mode(mode);
      for (let q = 0; q < 3; q++) {
        const up = upstream();
        ai(up.fetch);
        const asking = say(h, u.access, u.interview);
        await within(up.called, '送往 AI', SLOW);
        up.push(start);
        const res = await within(asking, '回應標頭不能等整個回答', SLOW);
        assert.equal(res.status, 200);
        const r = arrivals(res);
        await r.until(start);
        let want = start;
        for (let i = 0; i < 12; i++) {
          const piece = textDelta(`第${q}題第${i}段`);
          up.push(piece);
          want += piece;
          await r.until(piece); // 沒收到就不會往下送，所以攢著不送的一定卡在這裡
          assert.equal(r.text(), want);
        }
        up.push(done); up.close();
        assert.equal(await r.all(), want + done);
      }
      if (mode !== 'ok') assert.ok(h.db.calls() > 0);
    });
  }

  run('從收到題目到送往 AI，查資料庫 0 次', async ({ h, ai }) => {
    const u = await ready(h);
    let atSend = -1;
    ai(async () => { atSend = h.db.calls(); return sse(start + textDelta('a') + done); });
    for (let q = 0; q < 5; q++) {
      const spent = await h.spent(u.id), before = h.db.calls();
      const res = await within(say(h, u.access, u.interview), '回應', SLOW);
      assert.equal(atSend, before, `第 ${q + 1} 題送出前查了 ${atSend - before} 次資料庫`);
      await arrivals(res).all();
      await until(async () => (await h.spent(u.id)) > spent, '這一題的費用記好', SLOW);
      await h.flush();
    }
  });

  run('AI 自己照時間分段送：每一段都在下一段送出之前到，順序不亂', async ({ h, t, ai }) => {
    const u = await ready(h), up = upstream(), pieces = Array.from({ length: 10 }, (_, i) => textDelta(`段${i}。`));
    ai(up.fetch);
    const asked = performance.now(), asking = say(h, u.access, u.interview);
    await within(up.called, '送往 AI', SLOW);
    const called = performance.now();
    up.push(start);
    const r = arrivals(await within(asking, '回應', SLOW)), reading = r.all();
    const pushed: number[] = [];
    // 一段送完才排下一段：電腦再慢，間隔也只會變長
    for (const p of pieces) { await sleep(40); pushed.push(performance.now()); up.push(p); }
    await sleep(40);
    up.push(done); up.close();
    assert.equal(await reading, start + pieces.join('') + done);
    let length = start.length;
    const got = pieces.map((p) => r.at(length += p.length)), delay = got.map((at, i) => at - pushed[i]!);
    t.diagnostic(`送往 AI 前 ${(called - asked).toFixed(1)} 毫秒；每段延遲（毫秒）${delay.map((d) => d.toFixed(1)).join(' ')}`);
    for (let i = 0; i < pieces.length; i++) {
      assert.ok(got[i]! >= pushed[i]!, `第 ${i} 段還沒送就到了`);
      if (i) assert.ok(got[i - 1]! < pushed[i]!, `第 ${i - 1} 段在第 ${i} 段送出後才到（延遲 ${delay[i - 1]!.toFixed(1)} 毫秒）`);
    }
  });

  run('事件被切成一個位元組一個位元組：收齊一個事件就送，內容不變', async ({ h, ai }) => {
    const u = await ready(h), up = upstream(), piece = textDelta('中文🙂');
    ai(up.fetch);
    const asking = say(h, u.access, u.interview);
    await within(up.called, '送往 AI', SLOW);
    up.push(start);
    const r = arrivals(await within(asking, '回應', SLOW));
    await r.until(start);
    for (let n = 1; n <= 2; n++) {
      for (const b of new TextEncoder().encode(piece)) up.push(new Uint8Array([b]));
      while (r.text().length < start.length + n * piece.length) await r.until(start + piece.repeat(n));
      assert.equal(r.text(), start + piece.repeat(n));
    }
    up.push(done); up.close();
    assert.equal(await r.all(), start + piece + piece + done);
  });

  // ── 內容只經過 ──

  run('跑完整場（含每一種錯誤）：資料表、記憶體、紀錄都沒有題目、回答、履歷、截圖、金鑰', async ({ h, time, ai, bodies }) => {
    const u = await user(h), other = await ready(h);
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: MARKS.screenshot.repeat(40) } };
    const full = {
      ...ask({ max_tokens: 4096 }), thinking: { type: 'adaptive', display: 'summarized' },
      system: [{ type: 'text', text: `${MARKS.resume} 虛構履歷 ${MARKS.resume}`, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', properties: { [MARKS.schema]: { type: 'string' } } } } },
      messages: [{ role: 'user', content: MARKS.history }, { role: 'assistant', content: MARKS.history }, { role: 'user', content: [picture, { type: 'text', text: `${MARKS.question}？` }] }],
    };
    const everything = Object.values(MARKS).join(' '), secrets = [...Object.values(MARKS), KEY];
    const answer = start + thinkingDelta(MARKS.thinking) + jsonDelta(MARKS.json) + textDelta(MARKS.answer) + done;
    const scan = async (when: string) => clean(`${when}：保存的資料`, await h.dump(), secrets);
    /** 錯誤回應也不可以把內容或金鑰帶回去 */
    const fails = async (when: string, res: Response, ...codes: Parameters<typeof isError> extends [Response, ...infer C] ? C : never) => {
      clean(`${when}：回應標頭`, [...res.headers].join());
      clean(`${when}：回應`, (await isError(res, ...codes)).text);
      await scan(when);
    };

    const ids: Record<string, string> = {};
    for (const kind of ['prep', 'practice', 'interview']) {
      const id = ids[kind] = await open(h, u.access, kind), up = upstream();
      ai(up.fetch);
      const asking = say(h, u.access, id, full);
      await within(up.called, '送往 AI', SLOW);
      up.push(answer.slice(0, -done.length));
      const res = await within(asking, '回應', SLOW), r = arrivals(res);
      clean('成功的回應標頭', [...res.headers].join());
      await r.until(MARKS.answer);
      await scan(`${kind} 回答到一半`);
      up.push(done); up.close();
      assert.equal(await r.all(), answer);
      await scan(`${kind} 回答完`);
    }
    // 內容真的有經過，上面的掃描才有意義
    for (const [name, m] of Object.entries(MARKS)) if (!['answer', 'thinking', 'json'].includes(name)) assert.ok(bodies[0]!.includes(m), `送往 AI 的內容要有 ${name}`);

    const id = ids.interview!, bad = (status: number) => async () => new Response(JSON.stringify({ type: 'error', error: { type: 'x', message: `${KEY} ${everything}` } }), { status, headers: { 'content-type': 'application/json', 'x-echo': `${KEY} ${MARKS.question}` } });
    for (const status of [400, 401, 413, 429, 500, 529]) {
      ai(bad(status));
      await fails(`AI 回 ${status}`, await say(h, u.access, id, full), 'ai_failed');
    }
    ai(async () => { throw Object.assign(new Error(`${KEY} ${everything}`, { cause: new Error(everything) }), { body: full }); });
    await fails('連不上 AI', await say(h, u.access, id, full), 'ai_failed');

    for (const [when, broken] of [
      ['AI 斷在一半', (up: ReturnType<typeof upstream>) => up.fail(new Error(`${KEY} ${everything}`))],
      ['AI 給 error 事件', (up: ReturnType<typeof upstream>) => { up.push(ev('error', { error: { type: 'overloaded_error', message: `${KEY} ${MARKS.question}` } })); up.close(); }],
      ['AI 給看不懂的內容', (up: ReturnType<typeof upstream>) => { up.push(`data: {"broken ${MARKS.answer}`); up.close(); }],
    ] as const) {
      const up = upstream();
      ai(up.fetch);
      const asking = say(h, u.access, id, full);
      await within(up.called, '送往 AI', SLOW);
      up.push(start + textDelta('a'));
      const r = arrivals(await within(asking, '回應', SLOW));
      await r.until(textDelta('a'));
      broken(up);
      const tail = (await r.all()).slice((start + textDelta('a')).length);
      clean(`${when}：回應`, tail);
      await scan(when);
    }
    {
      const up = upstream();
      ai(up.fetch);
      const asking = say(h, u.access, id, full);
      await within(up.called, '送往 AI', SLOW);
      up.push(start + textDelta(MARKS.answer));
      const r = arrivals(await within(asking, '回應', SLOW));
      await r.until(MARKS.answer);
      await r.reader.cancel(new Error(MARKS.answer));
      await gone(up);
      await h.flush();
      await scan('App 斷線');
    }

    ai(async () => sse(answer));
    const refused = bodies.length;
    await fails('多的欄位', await say(h, u.access, id, { ...full, [MARKS.resume]: MARKS.question }), 'bad_request');
    await fails('不允許的模型', await say(h, u.access, id, { ...full, model: MARKS.question }), 'bad_request');
    await fails('不是 JSON', await say(h, u.access, id, `{"messages": ${everything}`), 'bad_request');
    await fails('整個內容就是一句話', await say(h, u.access, id, MARKS.question), 'bad_request'); // 解析錯誤的訊息會帶出原文
    await fails('太大', await say(h, u.access, id, ask({ system: MARKS.resume.repeat(30_000) })), 'too_large');
    await fails('沒登入', await say(h, `${u.access}x`, id, full), 'signed_out');
    await fails('別人的場次', await say(h, u.access, other.interview, full), 'not_found');
    assert.equal(bodies.length, refused, '被擋下的不可以送往 AI');

    for (const mode of ['error', 'hang'] as const) {
      h.db.mode(mode);
      assert.equal(await arrivals(await say(h, u.access, id, full)).all(), answer);
      await scan(`資料庫 ${mode}`);
    }
    h.db.mode('ok');
    await h.flush();
    for (let i = 0; ; i++) {
      assert.ok(i <= 30, '應該要被 too_fast 擋下');
      const res = await say(h, u.access, id, full);
      if (res.status !== 200) { await fails('太快', res, 'too_fast'); break; }
      await arrivals(res).all();
    }
    time.advance(HOUR / 30);
    for (const i of Object.values(ids)) await h.fetch(post(path(i, '/end'), undefined, u.access));
    await fails('已結束', await say(h, u.access, id, full), 'conflict');
    await h.flush();
    await scan('整場結束');
    assert.ok((await h.spent(u.id)) > 0);
  });

  run('到費用上限被擋下：不送往 AI，回應與保存的資料都沒有內容', async ({ h, bodies }) => {
    const u = await ready(h);
    const res = await say(h, u.access, u.interview);
    clean('回應', (await isError(res, 'spend_limit')).text);
    assert.equal(bodies.length, 0);
    assert.equal(await left(h, u.access), CREDITS);
  }, { perAccountMicros: 100 });

  // ── 金鑰與標頭 ──

  run('App 的憑證、Cookie、自訂標頭不轉給 AI；AI 的標頭不轉給 App', async ({ h, ai, sent }) => {
    const u = await ready(h);
    ai(async () => new Response(start + textDelta('a') + done, { headers: { 'content-type': 'text/event-stream', 'anthropic-organization-id': 'org-example', 'request-id': 'req-example', 'set-cookie': 'a=b', 'x-echo': KEY } }));
    const res = await say(h, u.access, u.interview, ask(), { headers: {
      authorization: `Bearer ${u.access}`, 'content-type': 'application/json', cookie: 'session=example', 'x-api-key': 'from-app', 'anthropic-beta': 'example-beta', 'anthropic-version': '1999-01-01', 'x-forwarded-for': '192.0.2.1', 'user-agent': 'example-app',
    } });
    await arrivals(res).all();
    const names = [...sent[0]!.headers.keys()];
    assert.deepEqual(names.filter((n) => !['accept', 'content-length', 'content-type', 'x-api-key', 'anthropic-version'].includes(n)), []);
    assert.equal(sent[0]!.headers.get('x-api-key'), KEY);
    assert.notEqual(sent[0]!.headers.get('anthropic-version'), '1999-01-01');
    assert.ok(![...sent[0]!.headers].join().includes(u.access));
    const back = [...res.headers].join('\n');
    for (const s of ['org-example', 'req-example', 'a=b', KEY]) assert.ok(!back.includes(s), back);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  });

  // ── 內容原樣、限制 ──

  const odd = `  前後空白\t\r\n\u00e9 e\u0301 \ufeff\u2028 🙂 "引號" \\u4e2d </script> ${MARKS.resume}  \n`;
  const cached = { type: 'ephemeral' };
  const long = (last: string) => ({
    output_config: { format: { type: 'json_schema', schema: { type: 'object', properties: { zeta: { type: 'string' }, alpha: { type: 'number', maximum: 1.5 } }, required: ['zeta', 'alpha'] } }, effort: 'low' },
    system: [{ type: 'text', text: odd, cache_control: cached }, { type: 'text', text: '' }],
    messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: MARKS.screenshot.repeat(100) } }, { cache_control: cached, text: odd, type: 'text' }] },
      { role: 'assistant', content: odd },
      { role: 'user', content: last },
    ],
    stream: true, max_tokens: 64, model: MODELS[0],
  });

  run('快取用的內容原樣保留：文字一個位元組都不變、欄位順序與快取記號不動', async ({ h, bodies }) => {
    const u = await ready(h), asked = long('甲');
    for (const raw of [JSON.stringify(asked), JSON.stringify(asked, null, 2)]) {
      const res = await say(h, u.access, u.interview, raw);
      assert.equal(res.status, 200, await res.clone().text());
      await arrivals(res).all();
      const got = JSON.parse(bodies.at(-1)!);
      // 最外層欄位的先後不影響快取，裡面的一律要一樣
      assert.deepEqual(Object.keys(got).sort(), Object.keys(asked).sort());
      for (const [k, v] of Object.entries(asked)) assert.equal(JSON.stringify(got[k]), JSON.stringify(v), k);
    }
  });

  run('同一段前文連問兩題：送往 AI 的位元組只有最後一題不同', async ({ h, bodies }) => {
    const u = await ready(h);
    for (const q of ['QQfirst', 'QQother']) await arrivals(await say(h, u.access, u.interview, long(q))).all();
    assert.notEqual(bodies[0], bodies[1]);
    assert.equal(bodies[0]!.replace('QQfirst', 'QQother'), bodies[1]);
  });

  for (const [name, twice, hidden] of [
    ['model', `"model":"claude-opus-5-6","model":"${MODELS[1]}","max_tokens":64`, 'claude-opus-5-6'],
    ['max_tokens', `"model":"${MODELS[1]}","max_tokens":987654,"max_tokens":64`, '987654'],
  ] as const) {
    run(`同一個欄位寫兩次（${name}）：不能把不允許的值夾帶給 AI`, async ({ h, bodies }) => {
      const u = await ready(h);
      const res = await say(h, u.access, u.interview, `{${twice},"stream":true,"messages":[{"role":"user","content":"q"}]}`);
      if (res.status === 200) {
        await arrivals(res).all();
        assert.equal(bodies.length, 1);
        assert.ok(!bodies[0]!.includes(hidden), bodies[0]);
      } else {
        await isError(res, 'bad_request');
        assert.equal(bodies.length, 0);
      }
    });
  }

  /** 一直送、不說多大的內容；taken＝後端讀走了幾個位元組 */
  const endless = (max = 40 * 1024 * 1024) => {
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024)), state = { taken: 0 };
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (state.taken >= max) return c.close();
        state.taken += chunk.length;
        c.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
    return { stream, state };
  };

  run('沒寫大小的超大內容：讀到超過 6 MB 就停，回 413，不全部收下', async ({ h, bodies }) => {
    const u = await ready(h), { stream, state } = endless();
    await isError(await within(say(h, u.access, u.interview, stream, { duplex: 'half' }), '回應', SLOW), 'too_large');
    assert.ok(state.taken <= MAX_BODY_BYTES + 1024 * 1024, `讀了 ${state.taken} 位元組`);
    assert.equal(bodies.length, 0);
  });

  run('登入失效、不是自己的場次、已結束：不讀內容就擋下，不送往 AI、不扣場', async ({ h, bodies }) => {
    const u = await ready(h), other = await ready(h), ended = await open(h, u.access);
    await h.fetch(post(path(ended, '/end'), undefined, u.access));
    const refused = async (access: string, id: string, ...codes: ['signed_out' | 'not_found' | 'conflict']) => {
      const { stream, state } = endless();
      await isError(await within(say(h, access, id, stream, { duplex: 'half' }), '回應', SLOW), ...codes);
      assert.ok(state.taken <= 256 * 1024, `還沒確認身分與場次就讀了 ${state.taken} 位元組`);
    };
    await refused('garbage', u.interview, 'signed_out');
    await refused(u.access, other.interview, 'not_found');
    await refused(u.access, ended, 'conflict');
    assert.equal(await left(h, u.access), CREDITS);
    await h.fetch(post('/v1/auth/logout', undefined, u.access));
    await refused(u.access, u.interview, 'signed_out');
    await h.disable(other.id);
    await refused(other.access, other.interview, 'signed_out');
    assert.equal(bodies.length, 0);
  });

  // ── 斷線與 AI 出錯；一句回答都沒出現就不扣場 ──

  for (const [name, shown, leave, charged] of [
    ['AI 還沒回應', null, 'signal', 0],
    ['只出現思考，App 取消讀取', thinkingDelta('想'), 'cancel', 0],
    ['只出現思考，連線中止', thinkingDelta('想'), 'signal', 0],
    ['已經出字，App 取消讀取', textDelta('字'), 'cancel', 1],
    ['已經出字，連線中止', textDelta('字'), 'signal', 1],
  ] as const) {
    run(`App 斷線（${name}）：停掉 AI、記費用、${charged ? '扣 1 場' : '不扣場'}`, async ({ h, ai, sent }) => {
      const u = await ready(h), up = upstream({ silent: shown === null }), c = new AbortController();
      ai(up.fetch);
      const asking = say(h, u.access, u.interview, ask(), { signal: c.signal });
      asking.catch(() => {});
      await within(up.called, '送往 AI', SLOW);
      if (shown !== null) {
        up.push(start + shown);
        const r = arrivals(await within(asking, '回應', SLOW));
        await r.until(shown);
        if (leave === 'cancel') await r.reader.cancel(); else c.abort();
      } else c.abort();
      await gone(up);
      await until(async () => { await h.flush(); return (await h.spent(u.id)) > 0; }, '斷線也要記費用', SLOW);
      assert.equal(sent.length, 1);
      assert.equal(await left(h, u.access), CREDITS - charged);
    });
  }

  run('一直送、不讀就斷線：費用照最多的記，很快就到每日上限', async ({ h, ai, sent }) => {
    const u = await ready(h);
    ai(async () => sse(start + textDelta('沒人讀') + done));
    for (let i = 0; i < 2; i++) { // 每題約 41,000，上限 100,000
      const res = await say(h, u.access, u.interview, ask({ max_tokens: 4096 })), before = await h.spent(u.id);
      assert.equal(res.status, 200);
      await res.body!.cancel();
      await until(async () => { await h.flush(); return (await h.spent(u.id)) >= before + 40_960; }, '這一題要記滿 max_tokens', SLOW);
    }
    await isError(await say(h, u.access, u.interview, ask({ max_tokens: 4096 })), 'spend_limit');
    assert.equal(sent.length, 2);
  }, { perAccountMicros: 100_000 });

  run('回答到一半做收尾工作：不會卡住，也不會提早結帳', async ({ h, ai }) => {
    const u = await ready(h), up = upstream();
    ai(up.fetch);
    const asking = say(h, u.access, u.interview);
    await within(up.called, '送往 AI', SLOW);
    up.push(start + textDelta('a'));
    const r = arrivals(await within(asking, '回應', SLOW));
    await r.until(textDelta('a'));
    await within(h.flush(), '還在回答時 flush 要能返回', SLOW);
    assert.equal(await h.spent(u.id), 0);
    up.push(done); up.close();
    await r.all();
    await until(async () => { await h.flush(); return (await h.spent(u.id)) > 0; }, '說完要記費用', SLOW);
  });

  const nothing: [string, () => Promise<Response>][] = [
    ...[400, 401, 403, 429, 500, 503, 529].map((status): [string, () => Promise<Response>] => [`AI 回 ${status}`, async () => new Response('{}', { status, headers: { 'retry-after': '1' } })]),
    ['AI 轉址', async () => new Response(null, { status: 302, headers: { location: 'https://example.com/' } })],
    ['連不上 AI', async () => { throw new Error('connect'); }],
    ['一開始就是 error 事件', async () => sse(ev('error', { error: { type: 'overloaded_error', message: 'x' } }))],
    ['一個字都沒給就結束', async () => sse('')],
    ['只有開頭就斷', async () => sse(start)],
    ['只有思考', async () => sse(start + thinkingDelta('想') + done)],
    ['只有空字串', async () => sse(start + textDelta('') + done)],
  ];
  for (const [name, answer] of nothing) {
    run(`${name}：不扣場、不自己重試；之後正常回答才扣 1 場`, async ({ h, ai, sent }) => {
      const u = await ready(h);
      ai(answer);
      const res = await within(say(h, u.access, u.interview), '回應', SLOW);
      if (res.status === 200) await arrivals(res).all(); else await isError(res, 'ai_failed');
      assert.equal(sent.length, 1, '重試由 App 決定，否則會多花一次錢');
      assert.equal(await left(h, u.access), CREDITS);
      ai(async () => sse(start + textDelta('有字') + done));
      await arrivals(await say(h, u.access, u.interview)).all();
      assert.equal(await left(h, u.access), CREDITS - 1);
    });
  }

  for (const [how, end] of [['正常關閉', 'close'], ['連線錯誤', 'fail']] as const) {
    run(`AI 斷在事件中間（${how}）：App 看得懂的最後一段是固定的 error 事件`, async ({ h, ai }) => {
      const u = await ready(h), up = upstream();
      ai(up.fetch);
      const asking = say(h, u.access, u.interview);
      await within(up.called, '送往 AI', SLOW);
      up.push(start + textDelta('前半'));
      const r = arrivals(await within(asking, '回應', SLOW));
      await r.until(textDelta('前半'));
      up.push(textDelta('後半').slice(0, 60));
      await sleep(20);
      if (end === 'close') up.close(); else up.fail(new Error('socket'));
      const got = events(await r.all());
      assert.deepEqual(got.slice(0, 2), events(start + textDelta('前半')));
      assert.equal(`${got.at(-1)}\n\n`, STREAM_ERROR, '前面不可以黏著沒送完的半段');
    });
  }
}
