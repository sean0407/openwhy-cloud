// 約定不變的規則 1–3、內部模組 Relay、轉送中出錯
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, costMicros, ERRORS, MODELS, SEND_MS, STREAM_ERROR,type Checked, type ErrorCode, type Grant, type Quota, type Usage } from '../../../src/contract.ts';
import { clock, deferred, isError, sleep, until, within, type AiFetch, type MakeRelay } from '../harness.ts';
import { captureLogs, done, ev, reading, start, startWith, textDelta, thinkingDelta, upstream } from '../sse.ts';

const KEY = 'test-key-not-real-0123456789';
const QUESTION = 'QUESTION-ONLY-PASSING-THROUGH';
const ANSWER = 'ANSWER-ONLY-PASSING-THROUGH';
const grant: Grant = { interview: '11111111-1111-4111-8111-111111111111', account: '22222222-2222-4222-8222-222222222222', kind: 'interview', expiresAt: Date.parse('2027-01-05T06:00:00Z') };
const body: Checked = { model: MODELS[0]!, max_tokens: 256, stream: true, system: 'sys', messages: [{ role: 'user', content: QUESTION }] };

function spy(over: Partial<Quota>) {
  // settle 只收「用量不是 null」的；每一次 settle（含 null）另記在 settled
  const calls = { allow: [] as string[], reserve: [] as number[], firstText: 0, settle: [] as Usage[], settled: [] as { call: string; usage: Usage | null }[], texted: [] as boolean[] };
  const quota: Quota = {
    open: async () => assert.fail('relay 不該呼叫 open'),
    end: async () => assert.fail('relay 不該呼叫 end'),
    grant: async () => assert.fail('relay 不該呼叫 grant'),
    allow: async (g, call, reserve) => {
      assert.deepEqual(g, grant);
      assert.ok(typeof call === 'string' && call.length >= 16, `call ${call}`);
      assert.ok(Number.isInteger(reserve) && reserve > 0, `reserve ${reserve}`);
      calls.allow.push(call); calls.reserve.push(reserve);
      await over.allow?.(g, call, reserve);
    },
    firstText: async (g) => { assert.deepEqual(g, grant); calls.firstText++; await over.firstText?.(g); },
    settle: async (g, call, u, texted) => {
      assert.deepEqual(g, grant);
      assert.equal(typeof texted, 'boolean', 'settle 要帶 texted');
      calls.texted.push(texted);
      calls.settled.push({ call, usage: u });
      if (u) calls.settle.push(u);
    },
  };
  return { quota, calls };
}

export function relayContract(make: MakeRelay) {
  const run = (name: string, fn: (t: TestContext) => Promise<void>) => test(`relay｜${name}`, { timeout: 10_000 }, async (t) => {
    const logs = captureLogs();
    try { await fn(t); } finally { logs.restore(); }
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
    assert.notEqual(sent.redirect, 'follow', '跟著轉址走會把金鑰帶去別的網站');
    assert.equal(new URL(sent.url).protocol, 'https:');
    assert.ok(new URL(sent.url).pathname.endsWith('/v1/messages'));
    assert.equal(sent.headers.get('x-api-key'), KEY);
    assert.ok(sent.headers.get('anthropic-version'));
    assert.deepEqual(JSON.parse(ai.state.bodies[0]!), body);
    assert.ok(!ai.state.bodies[0]!.includes(KEY));
    assert.equal(s.calls.allow.length, 1);
  });

  run('allow 過了才送往 AI', async () => {
    const ai = upstream(), gate = deferred(), s = await setup(ai.fetch, { allow: () => gate.promise });
    const sending = send(s);
    sending.catch(() => {});
    await until(() => s.calls.allow.length === 1, 'allow');
    await sleep(100);
    assert.equal(ai.state.requests.length, 0, 'allow 查完之前不能送');
    gate.resolve();
    await within(ai.called, 'allow 通過後要送出');
    ai.push(start + textDelta('a') + done); ai.close();
    await reading(await within(sending, '回應')).all();
  });

  for (const code of ['signed_out', 'conflict', 'spend_limit', 'too_fast', 'unavailable'] satisfies ErrorCode[]) {
    run(`allow 拒絕（${code}）：一次都不送往 AI、settle(null)、不扣場`, async () => {
      const ai = upstream(), s = await setup(ai.fetch, { allow: async () => { throw new ApiError(code, undefined, code === 'too_fast' ? 17 : undefined); } });
      const got = await within(send(s).then((res) => res, (e: unknown) => e), 'send 要有結果');
      if (got instanceof Response) {
        if (code === 'too_fast') assert.equal(got.headers.get('retry-after'), '17');
        await isError(got, code);
      } else {
        assert.ok(got instanceof ApiError, String(got));
        assert.equal(got.code, code);
        assert.equal(got.status, ERRORS[code].status);
        if (code === 'too_fast') assert.equal(got.retryAfter, 17);
      }
      await sleep(50);
      assert.equal(ai.state.requests.length, 0);
      assert.equal(s.calls.firstText, 0);
      assert.deepEqual(s.calls.settled, [{ call: s.calls.allow[0], usage: null }]);
    });
  }

  run('allow 還沒回來 App 就斷線：之後放行也不送、settle(null)', async () => {
    const ai = upstream(), gate = deferred(), s = await setup(ai.fetch, { allow: () => gate.promise }), c = new AbortController();
    const sending = send(s, c.signal).then(async (res) => { await res.body?.cancel(); }, () => {});
    await until(() => s.calls.allow.length === 1, 'allow');
    c.abort();
    gate.resolve();
    await within(sending, 'send');
    await sleep(50);
    assert.equal(ai.state.requests.length, 0);
    assert.deepEqual(s.calls.settled, [{ call: s.calls.allow[0], usage: null }]);
  });

  const image = (size: number) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(size) } });
  const pictured: Checked = { ...body, messages: [{ role: 'user', content: [image(300_000), image(200_000), { type: 'text', text: '請問這一題'.repeat(400) }] }] };

  for (const [name, asked] of [['只有文字', body], ['含圖片', pictured], ['haiku', { ...body, model: 'claude-haiku-5-5' }], ['max_tokens 16000', { ...body, max_tokens: 16000 }]] as const) {
    run(`預扣（${name}）：輸入估算加 max_tokens 全部用完`, async () => {
      const ai = upstream(), s = await setup(ai.fetch);
      const sending = s.relay.send(grant, structuredClone(asked), new AbortController().signal);
      await within(ai.called, '送往 AI');
      ai.push(start + done); ai.close();
      await reading(await within(sending, '回應')).all();
      const sent = ai.state.bodies[0]!, images = asked === pictured ? 2 : 0;
      const input = Math.floor((Buffer.byteLength(sent) - (images ? 500_000 : 0)) / 2) + images * 4784;
      const low = costMicros(asked.model, { input: 0, output: asked.max_tokens, cacheRead: 0, cacheWrite: input }); // 最貴的情況：全部寫進快取
      // 上限：輸入全部當快取寫（最貴的輸入價）再多一點餘裕
      const high = costMicros(asked.model, { input: 0, output: asked.max_tokens, cacheRead: 0, cacheWrite: input + 60 });
      const got = s.calls.reserve[0]!;
      assert.ok(got >= low && got <= high, `reserve ${got}，應在 ${low}～${high}`);
    });
  }

  /** 送出的內容扣掉圖片 base64 後剛好 textBytes 位元組，含 n 張圖（分散在兩則訊息） */
  const measured = (model: string, textBytes: number, n: number): Checked => {
    const text = { type: 'text', text: '' };
    const images = Array.from({ length: n }, () => image(1000));
    const asked: Checked = { ...body, model, messages: [{ role: 'user', content: images.slice(0, 5) }, { role: 'user', content: [...images.slice(5), text] }] };
    text.text = 'x'.repeat(textBytes - (Buffer.byteLength(JSON.stringify(asked)) - n * 1000));
    return asked;
  };
  const reserved = async (asked: Checked) => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = s.relay.send(grant, structuredClone(asked), new AbortController().signal);
    await within(ai.called, '送往 AI');
    ai.push(start + done); ai.close();
    await reading(await within(sending, '回應')).all();
    return s.calls.reserve[0]!;
  };

  run('預扣（20 張圖）：每張至少 4784', async () => {
    const got = await reserved(measured(MODELS[0]!, 4000, 20));
    const low = costMicros(MODELS[0]!, { input: 0, output: body.max_tokens, cacheRead: 0, cacheWrite: 2000 + 20 * 4784 });
    assert.ok(got >= low && got <= low + 500, `reserve ${got}，應在 ${low}～${low + 500}`);
  });

  // 門檻看「文字位元組＋圖片數×4784」（位元組不除以 2）；單價寫死，避免測試和實作用同一個算法
  for (const [name, textBytes, n, long] of [
    ['圖加文字剛好 100,000', 100_000 - 20 * 4784, 20, true],
    ['只有文字 100,000 位元組', 100_000, 0, true],
    ['圖加文字 99,900', 99_900 - 20 * 4784, 20, false],
    ['只有文字 99,900 位元組', 99_900, 0, false],
  ] as const) {
    run(`預扣（haiku，${name}）：${long ? '用長文單價' : '用一般單價'}`, async () => {
      const got = await reserved(measured('claude-haiku-5-5', textBytes, n));
      const tokens = Math.floor(textBytes / 2) + n * 4784;
      const [write, output] = long ? [0.625, 2.5] : [0.125, 0.5];
      const low = Math.ceil(tokens * write + body.max_tokens * output), high = Math.ceil((tokens + 60) * write + body.max_tokens * output);
      assert.ok(got >= low && got <= high, `reserve ${got}，應在 ${low}～${high}`);
    });
  }

  for (const [how, silent] of [['AI 一直不回', true], ['回到一半', false]] as const) {
    run(`超過 SEND_MS（${how}）：中止 AI 請求、只 settle 一次`, async (t) => {
      // 假時鐘：relay 要用 setTimeout 計時（AbortSignal.timeout 換不掉）
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const ai = upstream({ silent }), s = await setup(ai.fetch);
      const sending = send(s);
      const result = sending.then((res) => res, (e: unknown) => e);
      const request = await within(ai.called, '送往 AI');
      let r: ReturnType<typeof reading> | undefined;
      if (!silent) {
        ai.push(start + textDelta('partial'));
        r = reading(await within(sending, '回應'));
        await r.until('partial');
      }
      t.mock.timers.tick(SEND_MS - 1000);
      await sleep(20);
      assert.equal(request.signal.aborted, false, '還沒到時間');
      assert.equal(s.calls.settled.length, 0);
      t.mock.timers.tick(2000);
      await until(() => request.signal.aborted, '到時間要中止');
      // App 沒有來讀，也要自己 settle
      await until(() => s.calls.settled.length === 1, 'settle');
      if (r) assert.equal(await r.all(), start + textDelta('partial') + STREAM_ERROR);
      else {
        const got = await within(result, 'send');
        if (got instanceof Response) await isError(got, 'ai_failed');
        else { assert.ok(got instanceof ApiError, String(got)); assert.equal(got.code, 'ai_failed'); }
      }
      t.mock.timers.tick(SEND_MS);
      await sleep(30);
      assert.equal(s.calls.settled.length, 1);
      const u = s.calls.settle[0]!;
      assert.ok(u.input > 0 && u.micros > 0);
      assert.equal(u.output, body.max_tokens);
      assert.equal(u.micros, costMicros(u.model, u));
    });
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

  // texted：這一題送出過文字沒有（扣場的第二條路）
  const before = start + thinkingDelta('hmm');
  for (const [name, events, leave, texted] of [
    ['正常回答', [start, textDelta('a'), done], 'close', true],
    ['只有思考和 JSON', [before, ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }), done], 'close', false],
    ['空字串的 text_delta', [start, textDelta(''), done], 'close', false],
    ['出字後 AI 斷掉', [start, textDelta('a')], 'close', true],
    ['出字前 AI 斷掉', [before], 'close', false],
    ['出字後 App 取消', [start, textDelta('a')], 'cancel', true],
    ['出字前 App 取消', [before], 'cancel', false],
  ] as const) {
    run(`settle 的 texted（${name}）＝${texted}，firstText 失敗也一樣`, async () => {
      const ai = upstream(), s = await setup(ai.fetch, { firstText: () => Promise.reject(new Error('db down')) });
      const sending = send(s);
      await within(ai.called, '送往 AI');
      for (const e of events) ai.push(e);
      if (leave === 'close') ai.close();
      const r = reading(await within(sending, '回應'));
      if (leave === 'close') await r.all();
      else {
        await r.until(events.join(''));
        await r.reader.cancel();
      }
      await until(() => s.calls.settled.length === 1, 'settle');
      assert.deepEqual(s.calls.texted, [texted]);
    });
  }

  run('沒送出的題 texted＝false：allow 被拒、AI 回 4xx、連不上', async () => {
    for (const [fetch, over] of [
      [async () => new Response(start + done), { allow: async () => { throw new ApiError('spend_limit'); } }],
      [async () => new Response('no', { status: 400 }), {}],
      [async () => { throw new Error('connect'); }, {}],
    ] as [AiFetch, Partial<Quota>][]) {
      const s = await setup(fetch, over);
      await within(send(s).then(async (res) => { await res.body?.cancel(); }, () => {}), 'send');
      await until(() => s.calls.settled.length === 1, 'settle');
      assert.deepEqual(s.calls.texted, [false]);
    }
  });

  // 金額是照單價手算的；haiku 結算時輸入＋快取讀＋快取寫「超過」100000 才換價
  for (const [name, model, [input, cacheRead, cacheWrite], micros] of [
    ['haiku', 'claude-haiku-5-5', [111, 222, 333], 277],
    ['haiku 99999', 'claude-haiku-5-5', [98_999, 500, 500], 10_190],
    ['haiku 100000', 'claude-haiku-5-5', [99_000, 500, 500], 10_190],
    ['haiku 100001', 'claude-haiku-5-5', [99_001, 500, 500], 50_948],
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

  const estimated = (sent: string, input: number) => {
    const want = (Buffer.byteLength(sent) - 500_000) / 2 + 2 * 4784;
    assert.ok(Number.isInteger(input), `input ${input}`);
    assert.ok(input >= Math.floor(want) && input <= Math.ceil(want) + 50, `估算輸入應約 ${Math.ceil(want)}，實際 ${input}`);
  };

  for (const [how, silent] of [['AI 回應前 App 斷線', true], ['AI 回應後 App 斷線、沒給用量', false]] as const) {
    run(`估算輸入（${how}）：位元組除以 2，不含圖片 base64，圖片每張 4784`, async () => {
      const ai = upstream({ silent }), c = new AbortController();
      const s = await setup(ai.fetch);
      const sending = s.relay.send(grant, structuredClone(pictured), c.signal);
      sending.catch(() => {});
      await within(ai.called, '送往 AI');
      if (silent) c.abort();
      else {
        ai.push(textDelta('partial'));
        await reading(await within(sending, '回應')).until('partial');
        c.abort();
      }
      await until(() => s.calls.settle.length > 0, 'settle');
      const u = s.calls.settle[0]!;
      estimated(ai.state.bodies[0]!, u.input);
      assert.equal(u.output, pictured.max_tokens);
      assert.equal(u.micros, costMicros(u.model, u));
    });
  }

  // ── 沒收到最終用量：輸出一律記 max_tokens ──
  type Leave = 'cancel' | 'signal' | 'timeout' | 'close' | 'fail';
  const thought = start + ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })
    + ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'c2ln' } }) + ev('content_block_stop', { index: 0 });
  const usageOnly = ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 444 } });
  const cut = (events: string, read: boolean, leave: Leave, max_tokens = 4096, output = max_tokens) => async (t: TestContext) => {
    if (leave === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] }); // 等待用的是真的計時器，不受影響
    const ai = upstream(), s = await setup(ai.fetch), c = new AbortController();
    const sending = s.relay.send(grant, { ...structuredClone(body), max_tokens }, c.signal);
    await within(ai.called, '送往 AI');
    ai.push(events);
    const r = reading(await within(sending, '回應'));
    if (read) await r.until(events);
    if (leave === 'cancel') await r.reader.cancel();
    else if (leave === 'signal') c.abort();
    else if (leave === 'timeout') t.mock.timers.tick(SEND_MS + 1000);
    else {
      if (leave === 'close') ai.close(); else ai.fail(new Error('socket'));
      await r.all();
    }
    await until(() => s.calls.settled.length > 0, 'settle');
    if (leave !== 'close' && leave !== 'fail') await ai.aborted();
    // 之後再斷一次、再逾時一次，也不可以重複結帳
    c.abort();
    await r.reader.cancel().catch(() => {});
    if (leave === 'timeout') t.mock.timers.tick(SEND_MS);
    await sleep(30);
    assert.equal(s.calls.settled.length, 1, '一題只結帳一次');
    const u = s.calls.settle[0]!;
    assert.ok(u.input > 0);
    if (read) assert.deepEqual([u.input, u.cacheRead, u.cacheWrite], [111, 222, 333], '輸入照 AI 回報的');
    assert.equal(u.output, output);
    assert.equal(u.micros, costMicros(u.model, u));
    if (!read) assert.ok(u.micros <= s.calls.reserve[0]!, `記 ${u.micros}，預扣 ${s.calls.reserve[0]}`);
  };
  for (const [how, leave] of [['取消讀取', 'cancel'], ['連線中止', 'signal'], ['逾時', 'timeout']] as const) {
    run(`App 一個字都不讀就${how}：輸出記 max_tokens，不超過預扣，只結帳一次`, cut(start + textDelta('沒人讀') + done, false, leave));
    run(`思考文字省略，中途${how}：輸出記 max_tokens，只結帳一次`, cut(thought, true, leave));
    run(`出了幾個字後${how}：輸出記 max_tokens，不用收到的字數推算`, cut(start + textDelta('幾個字'), true, leave));
  }
  run('AI 中途關閉連線：輸出記 max_tokens', cut(start + textDelta('a'), true, 'close'));
  run('AI 中途連線錯誤：輸出記 max_tokens', cut(start + textDelta('a'), true, 'fail'));
  run('AI 給了輸出用量但沒有 message_stop：不算最終用量，記 max_tokens', cut(start + textDelta('a') + usageOnly, true, 'close'));
  run('AI 已回報的輸出比 max_tokens 多：照回報的', cut(start + textDelta('a') + usageOnly, true, 'close', 10, 444));

  run('正常說完：用 AI 回報的實際用量，不是 max_tokens；之後再斷線也只結帳一次', async () => {
    const ai = upstream(), s = await setup(ai.fetch), c = new AbortController();
    const sending = s.relay.send(grant, { ...body, max_tokens: 4096 }, c.signal);
    await within(ai.called, '送往 AI');
    ai.push(thought + textDelta('a') + done); ai.close();
    await reading(await within(sending, '回應')).all();
    await until(() => s.calls.settle.length > 0, 'settle');
    c.abort();
    await sleep(30);
    assert.deepEqual(s.calls.settled, [{ call: s.calls.allow[0], usage: { model: MODELS[0], input: 111, output: 444, cacheRead: 222, cacheWrite: 333, micros: 5517 } }]);
  });

  run('AI 回報的實際用量不封頂', async () => {
    const ai = upstream(), s = await setup(ai.fetch);
    const sending = s.relay.send(grant, { ...body, max_tokens: 10 }, new AbortController().signal);
    await within(ai.called, '送往 AI');
    ai.push(start + textDelta('a') + done); ai.close(); // done 回報 444
    await reading(await within(sending, '回應')).all();
    await until(() => s.calls.settle.length > 0, 'settle');
    assert.equal(s.calls.settle[0]!.output, 444);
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
      assert.deepEqual([u.input, u.cacheRead, u.cacheWrite, u.output], [111, 222, 333, body.max_tokens]);
      assert.equal(u.micros, costMicros(u.model, u));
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
    assert.equal(s.calls.settle[0]!.output, body.max_tokens);
  });

  const failures: [string, AiFetch][] = [
    ...[400, 401, 403, 429, 500, 529].map((status): [string, AiFetch] => [`AI 回 ${status}`, async () =>
      new Response(JSON.stringify({ type: 'error', error: { type: 'x', message: `UPSTREAM-SECRET ${KEY} ${QUESTION}` } }), { status, headers: { 'content-type': 'application/json', 'x-upstream': 'UPSTREAM-SECRET' } })]),
    ...[301, 302, 304, 307].map((status): [string, AiFetch] => [`AI 轉址 ${status}`, async () => new Response(null, { status, headers: { location: `https://example.com/?UPSTREAM-SECRET=${KEY}` } })]),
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
      // AI 明確拒絕：settle(null)。轉址、連不上可能已經收費：往高估
      const u = s.calls.settled[0]!.usage;
      if (name.startsWith('AI 回')) assert.equal(u, null);
      else {
        assert.ok(u && u.input > 0, '要照估算記');
        assert.equal(u.output, body.max_tokens);
        assert.equal(u.micros, costMicros(u.model, u));
      }
    });
  }
}
