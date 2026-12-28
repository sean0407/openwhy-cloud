// 讀 App 上傳的內容：整個最多 60 秒，連續 15 秒沒有新資料就提早停，都是可以再試的 503；同一個帳號同時最多 4 條。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { ApiError, MAX_BODY_BYTES, MODELS, type Grant } from '../../src/contract.ts';
import { readChecked } from '../../src/relay/check.ts';
import { makeMessages } from '../../src/relay/index.ts';

const text = JSON.stringify({ model: MODELS[0], max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'x'.repeat(200) }] });
const turn = () => new Promise((ok) => { setImmediate(ok); });
function upload(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let to!: ReadableStreamDefaultController<Uint8Array>, cancelled = false, at = 0;
  const body = new ReadableStream<Uint8Array>({ start(c) { to = c; }, cancel() { cancelled = true; } });
  let result: string | undefined;
  void readChecked(new Request('https://api.example.com/', { method: 'POST', body, duplex: 'half' } as RequestInit), 'practice')
    .then(() => { result = 'ok'; }, (e: unknown) => { result = e instanceof ApiError ? e.code : String(e); });
  return {
    /** 過 seconds 秒，再送 n 個字（沒寫就不送） */
    async wait(seconds: number, n = 0) { await turn(); t.mock.timers.tick(seconds * 1000); await turn(); if (n) { to.enqueue(new TextEncoder().encode(text.slice(at, at += n))); await turn(); } },
    async end() { to.enqueue(new TextEncoder().encode(text.slice(at))); to.close(); await turn(); await turn(); },
    result: () => result, cancelled: () => cancelled,
  };
}
test('上傳｜很慢但一直有資料，不到 60 秒：收下', async (t) => {
  const u = upload(t);
  for (let i = 0; i < 4; i++) await u.wait(14, 10);
  await u.end();
  assert.equal(u.result(), 'ok');
});
test('上傳｜15 秒沒有新資料：停，回可以再試的錯誤', async (t) => {
  const u = upload(t);
  await u.wait(10, 10);
  await u.wait(14);
  assert.equal(u.result(), undefined);
  await u.wait(1);
  assert.deepEqual([u.result(), u.cancelled()], ['unavailable', true]);
});
test('上傳｜一直有資料，但超過 60 秒：停', async (t) => {
  const u = upload(t);
  for (let i = 0; i < 5; i++) await u.wait(11, 10);
  assert.equal(u.result(), undefined);
  await u.wait(5);
  assert.deepEqual([u.result(), u.cancelled()], ['unavailable', true]);
});

// ── 同一個帳號同時上傳幾條 ──
const LIMIT = 4;
/** 每次都是新的一條；內容由 to 送，不送就一直占著 */
function uploads(account: string) {
  const none = async () => assert.fail('不該呼叫'), grant: Grant = { interview: randomUUID(), account, kind: 'practice', expiresAt: Date.now() + 3_600_000 };
  const o = {
    now: Date.now, apiKey: 'example-key', auth: { identify: none, reload: none }, admit: async () => grant,
    quota: { open: none, grant: none, end: none, allow: async () => { throw new ApiError('spend_limit'); }, firstText: none, settle: async () => {} },
    fetch: none,
  };
  return async () => {
    let to!: ReadableStreamDefaultController<Uint8Array>, code: string | undefined, after: string | null = null, pulled = 0;
    const leave = new AbortController(), send = (s: string) => to.enqueue(new TextEncoder().encode(s));
    const body = new ReadableStream<Uint8Array>({ start(c) { to = c; }, pull() { pulled++; } }, { highWaterMark: 0 });
    void makeMessages(o)(new Request('https://api.example.com/', { method: 'POST', body, duplex: 'half', signal: leave.signal } as RequestInit), grant.interview)
      .then(async (r) => { after = r.headers.get('retry-after'); code = (await r.json() as { error: { code: string } }).error.code; });
    for (let i = 0; i < 5; i++) await turn();
    return { code: () => code, after: () => after, pulled: () => pulled, send, leave: () => leave.abort(), end: () => to.close(), error: () => to.error(new Error('gone')) };
  };
}
test(`上傳｜同一個帳號同時最多 ${LIMIT} 條：多的回 429，不讀內容；別的帳號照常`, async () => {
  const mine = uploads('a'), open = [];
  for (let i = 0; i < LIMIT; i++) open.push(await mine());
  assert.deepEqual(open.map((u) => u.code()), Array(LIMIT).fill(undefined));
  const more = await mine(), other = await uploads('b')();
  assert.deepEqual([more.code(), Number(more.after()) > 0, more.pulled()], ['too_fast', true, 0]);
  assert.equal(other.code(), undefined);
  for (const u of [...open, other]) u.error();
  for (let i = 0; i < 5; i++) await turn();
});
type One = Awaited<ReturnType<ReturnType<typeof uploads>>>;
const ways: [string, string, (u: One, t: TestContext) => void][] = [
  ['讀完了', 'spend_limit', (u) => { u.send(text); u.end(); }],
  ['內容不對', 'bad_request', (u) => { u.send('{'); u.end(); }],
  ['太大', 'too_large', (u) => u.send('x'.repeat(MAX_BODY_BYTES + 1))],
  ['15 秒沒有新資料', 'unavailable', (_, t) => t.mock.timers.tick(15_000)],
  ['App 斷線，讀內容沒有出錯', 'unavailable', (u) => u.leave()],
  ['讀到一半斷了', 'bad_request', (u) => u.error()],
];
for (const [how, code, finish] of ways)
  test(`上傳｜名額會歸還：${how}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mine = uploads(how);
    for (let round = 0; round < 2; round++) {
      const open: One[] = [];
      for (let i = 0; i < LIMIT; i++) open.push(await mine());
      assert.deepEqual([...open.map((u) => u.code()), (await mine()).code()], [...Array(LIMIT).fill(undefined), 'too_fast']);
      for (const u of open) finish(u, t);
      for (let i = 0; i < 10; i++) await turn();
      assert.deepEqual(open.map((u) => u.code()), Array(LIMIT).fill(code));
    }
  });
