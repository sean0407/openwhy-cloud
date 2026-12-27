// AI 轉送：約定的案例（relay-contract.test.ts）以外的部分
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, ERRORS, MODELS, type Account, type Auth, type ErrorCode, type Grant, type Quota } from '../../src/contract.ts';
import { clock, deferred, isError, sleep, until, within, type AiFetch } from '../contract/harness.ts';
import { BASE, post } from '../contract/signin.ts';
import { done, start, textDelta, upstream } from '../contract/sse.ts';
import { makeRelayApp, relayModule, type RelayOptions } from './relay-app.ts';
import { arrivals, relaySuite } from './relay-suite.ts';
import { clean, KEY, MARKS, watchOutput } from './relay-watch.ts';

relaySuite(makeRelayApp);

// ── 直接叫 src/relay，登入與額度由檢查控制 ──

const SLOW = 15_000;
const me: Account = { id: '22222222-2222-4222-8222-222222222222', email: 'someone@example.com' };
const grant: Grant = { interview: '11111111-1111-4111-8111-111111111111', account: me.id, kind: 'interview', expiresAt: Date.parse('2027-01-05T06:00:00Z') };
const body = { model: MODELS[0], max_tokens: 64, stream: true, system: MARKS.resume, messages: [{ role: 'user', content: MARKS.question }] };
const answer: AiFetch = async () => new Response(start + textDelta(MARKS.answer) + done, { headers: { 'content-type': 'text/event-stream' } });

const run = (name: string, fn: (t: TestContext) => Promise<void>) => test(`轉送模組｜${name}`, { timeout: 60_000 }, async (t) => {
  const out = watchOutput();
  try { await fn(t); } finally { out.restore(); }
  clean('紀錄輸出', out.text());
  assert.deepEqual(out.outside(), []);
});

/** steps＝依序發生的事；given＝交給登入與額度模組的所有東西（它們會寫進資料庫） */
async function setup(over: Partial<Auth & Quota> & { fetch?: AiFetch } = {}, more: Partial<RelayOptions> = {}) {
  const steps: string[] = [], given: unknown[] = [];
  const spy = <A extends unknown[], R>(name: string, f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => { steps.push(name); if (name !== 'identify') given.push(a); return f(...a); };
  const never = (name: string) => async () => assert.fail(`一題之中不該呼叫 ${name}`);
  const auth: Auth = { identify: spy('identify', over.identify ?? (async () => me)), reload: never('reload') };
  const quota: Quota = {
    open: never('open'), end: never('end'),
    grant: spy('grant', over.grant ?? (async () => grant)), allow: spy('allow', over.allow ?? (async () => {})),
    firstText: spy('firstText', over.firstText ?? (async () => {})), settle: spy('settle', over.settle ?? (async () => {})),
  };
  const { makeMessages } = await relayModule();
  const fetch: AiFetch = async (r) => { steps.push('ai'); return (over.fetch ?? answer)(r); };
  const handle = makeMessages({ now: clock().now, auth, quota, fetch, apiKey: KEY, ...more });
  const ask = (b: unknown = body) => handle(post(`/v1/interviews/${grant.interview}/messages`, b, 'example-access'), grant.interview);
  return { steps, given, ask };
}

run('送往 AI 之前只等三次：登入、場次、額度，各一次，照順序', async () => {
  const gates = { identify: deferred(), grant: deferred(), allow: deferred() }, up = upstream();
  const s = await setup({
    identify: async () => { await gates.identify.promise; return me; },
    grant: async () => { await gates.grant.promise; return grant; },
    allow: () => gates.allow.promise, fetch: up.fetch,
  });
  const asking = s.ask(), want: string[] = [];
  for (const name of ['identify', 'grant', 'allow'] as const) {
    want.push(name);
    await until(() => s.steps.length >= want.length, name, SLOW);
    await sleep(30);
    assert.deepEqual(s.steps, want, `${name} 還沒過之前不可以往下做`);
    gates[name].resolve();
  }
  await within(up.called, '三個都過了就要送往 AI', SLOW);
  assert.deepEqual(s.steps, [...want, 'ai']);
  up.push(start + textDelta('a') + done); up.close();
  await arrivals(await within(asking, '回應', SLOW)).all();
  await until(() => s.steps.includes('settle'), 'settle', SLOW);
  assert.deepEqual(s.steps, [...want, 'ai', 'firstText', 'settle']);
});

run('內容不對就不占額度：不呼叫 allow，也不送往 AI', async () => {
  const s = await setup();
  await isError(await s.ask({ ...body, tools: [] }), 'bad_request');
  await isError(await s.ask('{'), 'bad_request');
  assert.ok(!s.steps.includes('allow') && !s.steps.includes('ai'), s.steps.join());
});

run('交給登入與額度模組的只有編號、用量與金額，沒有內容', async () => {
  const s = await setup();
  await arrivals(await s.ask()).all();
  const refused = await setup({ fetch: async () => new Response(`${KEY} ${MARKS.question}`, { status: 400 }) });
  await refused.ask();
  const broken = await setup({ fetch: async () => { throw new Error(`${KEY} ${MARKS.question}`); } });
  await broken.ask();
  for (const x of [s, refused, broken]) {
    await until(() => x.steps.includes('settle'), 'settle', SLOW);
    clean('交出去的東西', JSON.stringify(x.given));
  }
});

for (const step of ['identify', 'grant', 'allow'] as const) {
  run(`${step} 出了約定以外的錯：503，不含內部訊息，不送往 AI`, async () => {
    const s = await setup({ [step]: async () => { throw new Error(`internal ${KEY} ${MARKS.question}`); } });
    clean('回應', (await isError(await s.ask(), 'unavailable')).text);
    assert.ok(!s.steps.includes('ai'));
  });
}

for (const [step, code] of [['grant', 'not_found'], ['grant', 'conflict'], ['allow', 'signed_out'], ['allow', 'conflict'], ['allow', 'spend_limit'], ['allow', 'too_fast'], ['allow', 'unavailable']] satisfies [string, ErrorCode][]) {
  run(`${step} 擋下（${code}）：回約定的錯誤，不送往 AI`, async () => {
    const s = await setup({ [step]: async () => { throw new ApiError(code, undefined, code === 'too_fast' ? 17 : undefined); } });
    const res = await s.ask();
    if (code === 'too_fast') assert.equal(res.headers.get('retry-after'), '17');
    assert.equal((await isError(res, code)).body.error.message, ERRORS[code].message);
    assert.ok(!s.steps.includes('ai'));
  });
}

run('金鑰只送去 https://api.anthropic.com，而且不跟著轉址走', async () => {
  let sent: Request | undefined;
  const s = await setup({ fetch: async (r) => { sent = r; return answer(r); } });
  await arrivals(await s.ask()).all();
  assert.equal(sent!.url, 'https://api.anthropic.com/v1/messages');
  assert.notEqual(sent!.redirect, 'follow', '自動轉址會把 x-api-key 一起帶去別的網站');
  assert.notEqual(new URL(sent!.url).origin, BASE);
});

for (const how of ['正常結束', 'App 斷線'] as const) {
  run(`waitUntil（${how}）：扣場與記費用做完之前，平台不可以收掉`, async () => {
    const gates = { firstText: deferred(), settle: deferred() }, up = upstream();
    const jobs: Promise<unknown>[] = [], over: boolean[] = [];
    const s = await setup({ firstText: () => gates.firstText.promise, settle: () => gates.settle.promise, fetch: up.fetch }, {
      waitUntil: (p) => { const i = jobs.push(p) - 1; over[i] = false; void p.then(() => { over[i] = true; }, () => {}); },
    });
    const waiting = () => over.filter((x) => !x).length;
    const asking = s.ask();
    await within(up.called, '送往 AI', SLOW);
    up.push(start + textDelta('a'));
    const r = arrivals(await within(asking, '回應', SLOW));
    await r.until(textDelta('a'));
    await until(() => s.steps.includes('firstText') && waiting() > 0, 'firstText 要交給 waitUntil', SLOW);
    if (how === '正常結束') { up.push(done); up.close(); await r.all(); } else await r.reader.cancel();
    await until(() => s.steps.includes('settle'), 'settle', SLOW);
    gates.firstText.resolve();
    await sleep(30);
    assert.ok(waiting() > 0, 'settle 還沒做完，waitUntil 要還在等');
    gates.settle.resolve();
    await within(Promise.all(jobs), '做完就要放手，而且不可以失敗', SLOW);
  });
}

run('扣場與記費用失敗：回答照常，錯誤不外流', async () => {
  const jobs: Promise<unknown>[] = [], fail = async () => { throw new Error(`internal ${KEY} ${MARKS.question}`); };
  const s = await setup({ firstText: fail, settle: fail }, { waitUntil: (p) => { jobs.push(p); } });
  assert.equal(await arrivals(await s.ask()).all(), start + textDelta(MARKS.answer) + done);
  await until(() => s.steps.includes('settle'), 'settle', SLOW);
  await sleep(30);
  // 失敗的 promise 交給平台會被記成錯誤，連同裡面的訊息
  await within(Promise.all(jobs), 'waitUntil 收到的不可以是失敗的', SLOW);
});
