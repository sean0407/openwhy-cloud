// 讀 App 上傳的內容：整個最多 60 秒，連續 15 秒沒有新資料就提早停；都是可以再試的 503。
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ApiError, MODELS } from '../../src/contract.ts';
import { readChecked } from '../../src/relay/check.ts';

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
