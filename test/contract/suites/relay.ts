// 約定不變的規則 1–3、內部模組 Relay、轉送中出錯
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, costMicros, ERRORS, MODELS, STREAM_ERROR, type Checked, type ErrorCode, type Grant, type Quota, type Usage } from '../../../src/contract.ts';
import { clock, deferred, isError, sleep, until, within, type AiFetch, type MakeRelay } from '../harness.ts';
import { captureLogs, done, ev, reading, start, startWith, textDelta, thinkingDelta, upstream } from '../sse.ts';

const KEY = 'test-key-not-real-0123456789';
const QUESTION = 'QUESTION-ONLY-PASSING-THROUGH';
const ANSWER = 'ANSWER-ONLY-PASSING-THROUGH';
const grant: Grant = { interview: '11111111-1111-4111-8111-111111111111', account: '22222222-2222-4222-8222-222222222222', kind: 'interview', expiresAt: Date.parse('2027-01-05T06:00:00Z') };
const body: Checked = { model: MODELS[0]!, max_tokens: 256, stream: true, system: 'sys', messages: [{ role: 'user', content: QUESTION }] };

function spy(over: Partial<Quota>) {
  // settle 只收「用量不是 null」的；每一次 settle（含 null）另記在 settled
  const calls = { allow: [] as string[], firstText: 0, settle: [] as Usage[], settled: [] as { call: string; usage: Usage | null }[] };
  const quota: Quota = {
    open: async () => assert.fail('relay 不該呼叫 open'),
    end: async () => assert.fail('relay 不該呼叫 end'),
    grant: async () => assert.fail('relay 不該呼叫 grant'),
    allow: async (g, call) => { assert.deepEqual(g, grant); assert.ok(typeof call === 'string' && call.length >= 16, `call ${call}`); calls.allow.push(call); await over.allow?.(g, call); },
    firstText: async (g) => { assert.deepEqual(g, grant); calls.firstText++; await over.firstText?.(g); },
    settle: async (g, call, u) => { assert.deepEqual(g, grant); calls.settled.push({ call, usage: u }); if (u) calls.settle.push(u); },
  };
  return { quota, calls };
}

export function relayContract(make: MakeRelay) {
  const run = (name: string, fn: () => Promise<void>) => test(`relay｜${name}`, { timeout: 10_000 }, async () => {
    const logs = captureLogs();
    try { await fn(); } finally { logs.restore(); }
    for (const secret of [KEY, QUESTION, ANSWER, 'UPSTREAM-SECRET']) assert.ok(!logs.text().includes(secret), `紀錄裡出現 ${secret}`);
  });
  const setup = async (fetch: AiFetch, over: Partial<Quota> = {}) => {
    const q = spy(over);
    return { ...q, relay: await make({ now: clock().now, quota: q.quota, fetch, apiKey: KEY }) };
  };
  const send = (s: Awaited<ReturnType<typeof setup>>, signal = new AbortController().signal) => s.relay.send(grant, structuredClone(body), signal);

  run('送給 AI 的內容原樣、金鑰只在送出的標頭', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start + textDelta('hi') + done); ai.close();
    const res = await within(sending, '回應');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
    assert.ok(![...res.headers].join().includes(KEY));
    await reading(res).all();
    const sent = ai.state.requests[0]!;
    assert.equal(ai.state.requests.length, 1);
    assert.equal(sent.method, 'POST');
    assert.equal(new URL(sent.url).protocol, 'https:');
    assert.ok(new URL(sent.url).pathname.endsWith('/v1/messages'));
    assert.equal(sent.headers.get('x-api-key'), KEY);
    assert.ok(sent.headers.get('anthropic-version'));
    assert.deepEqual(JSON.parse(ai.state.bodies[0]!), body);
    assert.ok(!ai.state.bodies[0]!.includes(KEY));
    assert.equal(s.calls.allow.length, 1);
  });

  run('allow 和送往 AI 同時進行；查完才放第一個字', async () => {
    const ai = upstream(), gate = deferred(), s = await setup(ai.fetch, { allow: () => gate.promise });
    const sending = send(s);
    await within(ai.called, 'allow 還沒回來就要先送往 AI');
    assert.equal(s.calls.allow.length, 1);
    ai.push(start + textDelta('FIRST-WORD'));
    let early = '';
    const read = sending.then(async (res) => { const r = reading(res); await r.until('FIRST-WORD'); return r; });
    void read.then((r) => { early = r.text(); }, () => {});
    await sleep(150);
    assert.equal(early, '', 'allow 查完之前不能讓任何文字出去');
    gate.resolve();
    const r = await within(read, 'allow 通過後文字要出來');
    ai.push(done); ai.close();
    assert.equal(await r.all(), start + textDelta('FIRST-WORD') + done);
  });

  for (const code of ['signed_out', 'conflict', 'spend_limit', 'too_fast'] satisfies ErrorCode[]) {
    for (const silent of [false, true]) {
      run(`allow 拒絕（${code}，AI ${silent ? '還沒回應' : '已經在回'}）：上游 signal 立刻 abort、沒有文字出去、不扣場`, async () => {
        const ai = upstream({ silent }), gate = deferred(), s = await setup(ai.fetch, { allow: () => gate.promise });
        const sending = send(s);
        sending.catch(() => {});
        const request = await within(ai.called, '送往 AI');
        if (!silent) ai.push(start + textDelta('MUST-NOT-LEAK'));
        assert.equal(request.signal.aborted, false);
        gate.reject(new ApiError(code, undefined, code === 'too_fast' ? 17 : undefined));
        const got = await within(sending.then((res) => res, (e: unknown) => e), 'send 要有結果');
        // isError 會讀完整個回應，錯誤格式以外的任何文字都會失敗
        if (got instanceof Response) {
          if (code === 'too_fast') assert.equal(got.headers.get('retry-after'), '17');
          assert.ok(!(await isError(got, code)).text.includes('MUST-NOT-LEAK'));
        } else {
          assert.ok(got instanceof ApiError, String(got));
          assert.equal(got.code, code);
          assert.equal(got.status, ERRORS[code].status);
          if (code === 'too_fast') assert.equal(got.retryAfter, 17);
        }
        await until(() => request.signal.aborted, '上游的 signal 要被 abort');
        assert.equal(s.calls.firstText, 0);
        await until(() => s.calls.settle.length > 0, '被中止的那一次也要記費用');
        await sleep(30);
        assert.deepEqual(s.calls.settled.map((x) => x.call), s.calls.allow, '同一題的 settle 帶同一個 call');
        const u = s.calls.settle[0]!;
        // AI 還沒回報用量時，輸入至少是送出位元組數的一半
        if (silent) assert.ok(u.input >= Math.floor(Buffer.byteLength(ai.state.bodies[0]!) / 2), `input ${u.input}`);
        assert.ok(u.input > 0 && u.micros > 0);
        assert.equal(u.micros, costMicros(u.model, u));
      });
    }
  }

  run('逐段原樣轉送：AI 給一段就到一段，不等整個回應', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start);
    const r = reading(await within(sending, '回應標頭不能等到整個回完'));
    await r.until(start);
    let want = start;
    for (const piece of [textDelta('one'), ev('ping'), ev('some_future_event', { x: 1 }), textDelta('two')]) {
      ai.push(piece); want += piece;
      await r.until(want);
      assert.equal(r.text(), want);
    }
    assert.equal(s.calls.settle.length, 0, '費用要在回應結束後才記');
    // 切在中文字中間也要原樣
    const bytes = new TextEncoder().encode(textDelta('中文回答🙂'));
    const cut = bytes.findIndex((b) => b > 127) + 1;
    ai.push(bytes.slice(0, cut)); ai.push(bytes.slice(cut)); ai.push(done); ai.close();
    assert.equal(await r.all(), want + textDelta('中文回答🙂') + done);
  });

  run('第一次出現 text_delta 才呼叫 firstText，只呼叫一次', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    const before = start + thinkingDelta('the words "text_delta" in thinking') + ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '"text_delta"' } });
    ai.push(before);
    const r = reading(await within(sending, '回應'));
    await r.until(before);
    await sleep(30);
    assert.equal(s.calls.firstText, 0, '思考內容不算文字');
    const one = textDelta('a');
    ai.push(one.slice(0, 40)); ai.push(one.slice(40));
    await r.until(before + one);
    await until(() => s.calls.firstText === 1, 'firstText');
    ai.push(textDelta('b') + textDelta('c') + done); ai.close();
    await r.all();
    assert.equal(s.calls.firstText, 1);
  });

  run('firstText 卡住或失敗都不擋文字', async () => {
    for (const firstText of [() => new Promise<void>(() => {}), () => Promise.reject(new Error('db down'))]) {
      const ai = upstream(), s = await setup(ai.fetch, { firstText });
      const sending = send(s);
      await within(ai.called, '送往 AI');
      ai.push(start + textDelta('a'));
      const r = reading(await within(sending, '回應'));
      await r.until(textDelta('a'));
      ai.push(textDelta('b') + done); ai.close();
      assert.equal(await r.all(), start + textDelta('a') + textDelta('b') + done);
    }
  });

  run('沒出現文字就不呼叫 firstText，但費用照記', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start + thinkingDelta('hmm') + done); ai.close();
    await reading(await within(sending, '回應')).all();
    await until(() => s.calls.settle.length === 1, 'settle');
    assert.equal(s.calls.firstText, 0);
  });

  run('回應結束後 settle 一次，用量和 AI 回報的一致', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start + textDelta(ANSWER) + done); ai.close();
    await reading(await within(sending, '回應')).all();
    await until(() => s.calls.settle.length > 0, 'settle');
    await sleep(30);
    assert.equal(s.calls.settle.length, 1);
    assert.deepEqual(s.calls.settled, [{ call: s.calls.allow[0], usage: { model: MODELS[0], input: 111, output: 444, cacheRead: 222, cacheWrite: 333, micros: 5517 } }]);
  });

  run('每一題的 call 都不同，各自 settle', async () => {
    const answers = [upstream(), upstream()];
    let n = 0;
    const s = await setup((r) => answers[n++]!.fetch(r));
    for (const ai of answers) {
      const sending = send(s);
      await within(ai.called, '送往 AI');
      ai.push(start + done); ai.close();
      await reading(await within(sending, '回應')).all();
    }
    await until(() => s.calls.settled.length === 2, 'settle');
    assert.equal(new Set(s.calls.allow).size, 2);
    assert.deepEqual(s.calls.settled.map((x) => x.call).sort(), [...s.calls.allow].sort());
  });

  run('送往 AI 之前 App 就斷線：不送、不記費用', async () => {
    let fetched = 0;
    const s = await setup(async () => { fetched++; return new Response(start + done); });
    const c = new AbortController();
    c.abort();
    await within(send(s, c.signal).then(async (res) => { await res.body?.cancel(); }, () => {}), 'send');
    await sleep(30);
    assert.equal(fetched, 0);
    assert.equal(s.calls.settle.length, 0);
    // 有 allow 就一定要 settle（null）
    assert.deepEqual(s.calls.settled.map((x) => x.call), s.calls.allow);
  });

  // 金額是照單價手算的；haiku 在輸入＋快取讀＋快取寫到 100000 時換價
  for (const [name, model, [input, cacheRead, cacheWrite], micros] of [
    ['haiku', 'claude-haiku-5-5', [111, 222, 333], 277],
    ['haiku 99999', 'claude-haiku-5-5', [98_999, 500, 500], 10_190],
    ['haiku 100000', 'claude-haiku-5-5', [99_000, 500, 500], 50_948],
  ] as const) {
    run(`計價（${name}）：照 PRICES，無條件進位`, async () => {
      const ai = upstream(), s = await setup(ai.fetch);
      const sending = s.relay.send(grant, { ...body, model }, new AbortController().signal);
      await within(ai.called, '送往 AI');
      ai.push(startWith(input, cacheRead, cacheWrite) + textDelta('a') + done); ai.close();
      await reading(await within(sending, '回應')).all();
      await until(() => s.calls.settle.length === 1, 'settle');
      assert.deepEqual(s.calls.settle[0], { model, input, output: 444, cacheRead, cacheWrite, micros });
    });
  }

  const image = (size: number) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(size) } });
  const pictured: Checked = { ...body, messages: [{ role: 'user', content: [image(300_000), image(200_000), { type: 'text', text: '請問這一題'.repeat(400) }] }] };
  const estimated = (sent: string, input: number) => {
    const want = (Buffer.byteLength(sent) - 500_000) / 2 + 2 * 1600;
    assert.ok(Number.isInteger(input), `input ${input}`);
    assert.ok(input >= Math.floor(want) && input <= Math.ceil(want) + 50, `估算輸入應約 ${Math.ceil(want)}，實際 ${input}`);
  };

  for (const [how, silent] of [['allow 沒過', true], ['AI 回應前 App 斷線', true], ['AI 回應後 App 斷線、沒給用量', false]] as const) {
    run(`估算輸入（${how}）：位元組除以 2，不含圖片 base64，圖片每張 1600`, async () => {
      const ai = upstream({ silent }), gate = deferred(), c = new AbortController();
      const s = await setup(ai.fetch, how === 'allow 沒過' ? { allow: () => gate.promise } : {});
      const sending = s.relay.send(grant, structuredClone(pictured), c.signal);
      sending.catch(() => {});
      await within(ai.called, '送往 AI');
      if (how === 'allow 沒過') gate.reject(new ApiError('spend_limit'));
      else if (silent) c.abort();
      else {
        ai.push(textDelta('partial'));
        await reading(await within(sending, '回應')).until('partial');
        c.abort();
      }
      await until(() => s.calls.settle.length > 0, 'settle');
      const u = s.calls.settle[0]!;
      estimated(ai.state.bodies[0]!, u.input);
      assert.equal(u.micros, costMicros(u.model, u));
    });
  }

  run('沒給完整用量：輸出取已知用量和「收到的文字位元組數 ÷ 2」較大者', async () => {
    const ai = upstream(), s = await setup(ai.fetch), c = new AbortController();
    const sending = send(s, c.signal);
    await within(ai.called, '送往 AI');
    const long = '很長的回答'.repeat(100); // 1500 位元組
    ai.push(start + textDelta(long.slice(0, 250)) + textDelta(long.slice(250)));
    const r = reading(await within(sending, '回應'));
    await r.until(textDelta(long.slice(250)));
    await r.reader.cancel();
    await until(() => s.calls.settle.length > 0, 'settle');
    const u = s.calls.settle[0]!;
    assert.equal(u.input, 111);
    assert.ok(u.output >= 750 && u.output <= 800, `output ${u.output}`);
    assert.equal(u.micros, costMicros(u.model, u));
  });

  run('沒給完整用量：思考與 JSON 片段也算進輸出', async () => {
    const ai = upstream(), s = await setup(ai.fetch), c = new AbortController();
    const sending = send(s, c.signal);
    await within(ai.called, '送往 AI');
    const thought = '想'.repeat(200), json = 'j'.repeat(600); // 各 600 位元組
    const events = start + thinkingDelta(thought) + ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: json } });
    ai.push(events);
    const r = reading(await within(sending, '回應'));
    await r.until(events);
    await r.reader.cancel();
    await until(() => s.calls.settle.length > 0, 'settle');
    const u = s.calls.settle[0]!;
    assert.ok(u.output >= 600 && u.output <= 650, `output ${u.output}`);
    assert.equal(u.micros, costMicros(u.model, u));
  });

  run('AI 沒送 message_stop 就斷線：算中途出錯，照記費用', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start + textDelta('partial')); ai.close();
    assert.equal(await reading(await within(sending, '回應')).all(), start + textDelta('partial') + STREAM_ERROR);
    await until(() => s.calls.settle.length === 1, 'settle');
  });

  for (const [how, leave] of [
    ['App 取消讀取', async (r: ReturnType<typeof reading>) => { await r.reader.cancel(); }],
    ['signal 中止', async (_: ReturnType<typeof reading>, c: AbortController) => { c.abort(); }],
  ] as const) {
    run(`中途斷線（${how}）：停掉 AI 請求，用已知用量 settle`, async () => {
      const ai = upstream(), s = await setup(ai.fetch), c = new AbortController();
      const sending = send(s, c.signal);
      await within(ai.called, '送往 AI');
      ai.push(start + textDelta('partial'));
      const r = reading(await within(sending, '回應'));
      await r.until('partial');
      await leave(r, c);
      await ai.aborted();
      await until(() => s.calls.settle.length > 0, '斷線後也要 settle');
      await sleep(30);
      assert.equal(s.calls.settle.length, 1);
      const u = s.calls.settle[0]!;
      assert.deepEqual([u.input, u.cacheRead, u.cacheWrite], [111, 222, 333]);
      assert.ok(u.micros > 0);
    });
  }

  run('轉送中 AI 斷掉：送固定的 error 事件後結束，不含原始錯誤，照記費用', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start + textDelta('partial'));
    const r = reading(await within(sending, '回應'));
    await r.until('partial');
    ai.fail(new Error(`UPSTREAM-SECRET socket ${KEY}`));
    assert.equal(await r.all(), start + textDelta('partial') + STREAM_ERROR);
    await until(() => s.calls.settle.length === 1, 'settle');
  });

  run('轉送中 AI 送來自己的 error 事件：換成固定的那一段', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = send(s);
    await within(ai.called, '送往 AI');
    ai.push(start + textDelta('partial'));
    const r = reading(await within(sending, '回應'));
    await r.until('partial');
    ai.push(ev('error', { error: { type: 'overloaded_error', message: `UPSTREAM-SECRET ${KEY}` } })); ai.close();
    assert.equal(await r.all(), start + textDelta('partial') + STREAM_ERROR);
    await until(() => s.calls.settle.length === 1, 'settle');
  });

  const failures: [string, AiFetch][] = [
    ...[400, 401, 403, 429, 500, 529].map((status): [string, AiFetch] => [`AI 回 ${status}`, async () =>
      new Response(JSON.stringify({ type: 'error', error: { type: 'x', message: `UPSTREAM-SECRET ${KEY} ${QUESTION}` } }), { status, headers: { 'content-type': 'application/json', 'x-upstream': 'UPSTREAM-SECRET' } })]),
    ['連不上 AI', async () => { throw new Error(`UPSTREAM-SECRET connect ${KEY}`); }],
  ];
  for (const [name, fetch] of failures) {
    run(`${name} → 502 ai_failed，不含對方的原始內容，不扣場`, async () => {
      const s = await setup(fetch);
      const got = await within(send(s).then((res) => res, (e: unknown) => e), 'send');
      let seen: string;
      if (got instanceof Response) seen = (await isError(got.clone(), 'ai_failed')).text + [...got.headers].join();
      else { assert.ok(got instanceof ApiError, String(got)); assert.equal(got.code, 'ai_failed'); assert.equal(got.status, 502); seen = `${got.message} ${String(got.cause ?? '')}`; }
      for (const secret of [KEY, QUESTION, 'UPSTREAM-SECRET']) assert.ok(!seen.includes(secret), seen);
      assert.equal(s.calls.firstText, 0);
      await sleep(30);
      assert.deepEqual(s.calls.settled.map((x) => x.call), s.calls.allow);
      assert.equal(s.calls.settled.length, 1);
      // AI 明確拒絕：settle(null)。連不上可能已經送到了：往高估
      if (name.startsWith('AI 回')) assert.equal(s.calls.settled[0]!.usage, null);
      else assert.ok(s.calls.settled[0]!.usage!.input > 0 && s.calls.settled[0]!.usage!.micros > 0);
    });
  }
}
