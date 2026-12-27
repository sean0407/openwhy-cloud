// 量測腳本的計算：全用假資料，不連外
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { QUESTION_WINDOW_MS, QUESTIONS_PER_WINDOW } from '../../src/contract.ts';
import { done, ev, start, textDelta, thinkingDelta } from '../contract/sse.ts';
import { firstTextMs, GAP_MS, measure, median, MIN_QUESTIONS, percentile, sampleBodies, summarize, type Pair } from './relay-latency.ts';

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const pairs = (n: number, relay: (i: number) => number | null, direct: (i: number) => number | null): Pair[] => range(n).map((i) => ({ relay: relay(i), direct: direct(i) }));

test('量測｜中位數與第 95 百分位：不必先排序、不改到原本的資料', () => {
  const mixed = range(100).reverse(), copy = [...mixed];
  assert.equal(percentile(mixed, 95), 95);
  assert.equal(median(mixed), 50.5);
  assert.deepEqual(mixed, copy);
  assert.equal(percentile(range(101), 95), 96);
  assert.equal(median([9, 100, 10]), 10); // 照數字排，不是照字串排
  assert.equal(percentile([7], 95), 7);
  assert.throws(() => percentile([], 50));
});

test('量測｜中位數和第 95 百分位都不慢於直接呼叫才算過', () => {
  assert.equal(summarize(pairs(100, (i) => i, (i) => i)).passed, true);
  assert.equal(summarize(pairs(100, (i) => i + 1, (i) => i)).passed, false);
  const tail = summarize(pairs(100, (i) => (i > 90 ? 500 : 10), (i) => (i > 90 ? 400 : 20)));
  assert.deepEqual([tail.relay.median, tail.direct.median, tail.relay.p95, tail.direct.p95, tail.passed], [10, 20, 500, 400, false]);
  assert.equal(summarize(pairs(100, (i) => (i > 90 ? 100 : 21), (i) => (i > 90 ? 400 : 20))).passed, false);
});

test('量測｜不到 100 題成功的不下結論；後端失敗比較多算沒過', () => {
  const few = summarize(pairs(100, (i) => (i === 1 ? null : 1), () => 2));
  assert.deepEqual([few.compared, few.enough, few.passed], [99, false, false]);
  const worse = summarize(pairs(110, (i) => (i <= 2 ? null : 1), (i) => (i === 1 ? null : 2)));
  assert.deepEqual([worse.compared, worse.enough, worse.relay.failed, worse.direct.failed, worse.passed], [108, true, 2, 1, false]);
  assert.equal(summarize(pairs(110, (i) => (i <= 2 ? null : 1), (i) => (i <= 2 ? null : 2))).passed, true);
  assert.equal(summarize([]).passed, false);
});

const reply = (parts: string[], tick: () => void) => new Response(new ReadableStream<Uint8Array>({
  pull(c) { const p = parts.shift(); if (p === undefined) return c.close(); tick(); c.enqueue(new TextEncoder().encode(p)); },
}, { highWaterMark: 0 }));

test('量測｜第一個字：思考、空字串、半段都不算，錯誤算失敗', async () => {
  const ask = async (parts: string[], status = 200) => {
    let t = 0;
    const res = reply(parts, () => { t += 10; });
    return firstTextMs(async () => (status === 200 ? res : new Response('{}', { status })), new Request('https://api.example.com'), () => t);
  };
  const one = textDelta('字');
  assert.equal(await ask([start, thinkingDelta('想'), textDelta(''), one.slice(0, 50), one.slice(50), done]), 50);
  assert.equal(await ask([start + one]), 10);
  assert.equal(await ask([start, done]), null);
  assert.equal(await ask([start, ev('error', { error: { type: 'ai_failed' } }), one]), null);
  assert.equal(await ask([one], 502), null);
  assert.equal(await firstTextMs(async () => { throw new Error('connect'); }, new Request('https://api.example.com')), null);
});

test('量測｜同一批內容兩邊各跑一次，誰先跑輪流', async () => {
  const order: string[] = [], bodies = sampleBodies(4);
  let t = 0, paused = 0;
  const to = (side: string) => (body: string) => new Request(`https://${side}.example.com/`, { method: 'POST', body });
  const got = await measure(bodies, { relay: to('relay'), direct: to('direct') }, {
    now: () => t, pause: async () => { paused++; },
    send: async (r) => {
      const side = new URL(r.url).hostname.split('.')[0]!;
      order.push(`${side} ${bodies.indexOf(await r.text())}`);
      return reply([textDelta('a')], () => { t += side === 'relay' ? 7 : 5; });
    },
  });
  assert.deepEqual(order, ['relay 0', 'direct 0', 'direct 1', 'relay 1', 'relay 2', 'direct 2', 'direct 3', 'relay 3']);
  assert.deepEqual(got, Array.from({ length: 4 }, () => ({ relay: 7, direct: 5 })));
  assert.equal(paused, 3);
  assert.ok(GAP_MS * QUESTIONS_PER_WINDOW > QUESTION_WINDOW_MS, '不能快到被 too_fast 擋下');
  assert.equal(new Set(sampleBodies(MIN_QUESTIONS)).size, MIN_QUESTIONS);
});

test('量測｜沒加 --spend 就不跑，也不印出金鑰', () => {
  const file = fileURLToPath(new URL('./relay-latency.ts', import.meta.url));
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: 'not-a-real-key', OPENWHY_URL: 'https://api.example.com', OPENWHY_ACCESS: 'not-a-real-token' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--spend/);
  assert.ok(!(r.stdout + r.stderr).includes('not-a-real'));
});
