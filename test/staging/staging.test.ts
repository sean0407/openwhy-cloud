// 假的 AI 只在測試環境有效：正式環境的程式裡沒有它；就算放錯環境也不回假的答案。
import '../auth/durable.ts'; // 讓 cloudflare:workers 在 Node 裡找得到
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { closeAll, measure } from '../../scripts/measure-staging.ts';
import { workerUrl } from '../../scripts/staging-db.ts';
import { wrangler } from '../join/settings.ts';

const root = fileURLToPath(new URL('../../', import.meta.url)), ADMIN_KEY = 'example-admin-key';
const worker = await import('../../staging/index.ts'), entry = worker.default, FAKE = '【測試用的假回答】';
const ctx = { waitUntil() {} }, env = (more: object = {}) => ({ ENVIRONMENT: 'staging', ANTHROPIC_API_KEY: 'fake-staging-has-no-key', ADMIN_KEY, ...more });
const ask = (e: object, path = '/__fake/messages', method = 'POST', key = ADMIN_KEY) =>
  entry.fetch(new Request(`https://api.example.com${path}`, { method, headers: { authorization: `Bearer ${key}` }, ...(method === 'POST' && { body: '{}' }) }), e, ctx);

const pack = async (file: string) => {
  const { outputFiles, metafile } = await build({ entryPoints: [root + file], bundle: true, write: false, metafile: true, format: 'esm', target: 'es2024', platform: 'node', conditions: ['workerd', 'worker'], external: ['cloudflare:*'], logLevel: 'silent' });
  return { text: outputFiles[0]!.text, files: Object.keys(metafile.inputs) };
};
test('測試環境｜進入點只匯出處理程式與三個類別：多一個別的，workerd 就起不來', () => {
  assert.deepEqual(Object.keys(worker).sort(), ['Accounts', 'Signins', 'Site', 'default']);
});
test('測試環境｜照設定打包的正式後端裡沒有假的 AI；檢查本身看得出差別', async () => {
  const real = await pack('src/index.ts'), fake = await pack('staging/index.ts');
  const found = ({ text, files }: typeof real) => [files.some((f) => /^(staging|scripts|test)\//.test(f)), text.includes('/__fake'), text.includes('measure:')];
  assert.match(wrangler('production').main!, /(^|\/)src\/index\.ts$/);
  assert.deepEqual([found(real), found(fake)], [[false, false, false], [true, true, true]]);
  for (const f of readdirSync(`${root}src`, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))) assert.doesNotMatch(readFileSync(`${root}src/${f}`, 'utf8'), /__fake|\/staging\//, f);
});
test('測試環境｜放到正式環境或環境沒寫對：每一條路都 503，沒有假的回答，排程也不跑', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const ENVIRONMENT of ['production', 'Production', 'staging ', '', undefined])
    for (const [method, path] of [['POST', '/__fake/messages'], ['POST', '/__fake/login'], ['GET', '/__fake/'], ['GET', '/v1/me'], ['POST', '/v1/interviews/00000000-0000-4000-8000-000000000000/messages']] as const) {
      const r = await ask(env({ ENVIRONMENT }), path, method), text = await r.text();
      assert.deepEqual([r.status, text.includes(FAKE), text.includes('fake')], [503, false, false], `${ENVIRONMENT} ${path}`);
    }
  const e = env({ ENVIRONMENT: 'production', ECPAY_MERCHANT_ID: '1' });
  await entry.scheduled({}, Object.defineProperty(e, 'DATABASE_URL', { get: () => assert.fail('排程跑了') }));
});
test('測試環境｜放了真的 AI 金鑰就不能用：那時要部署真的後端', async (t) => {
  t.mock.method(console, 'error', () => {});
  assert.equal((await ask(env({ ANTHROPIC_API_KEY: 'sk-ant-example' }))).status, 503);
});
test('測試環境｜測試用的路徑要管理密鑰，不對就和沒有一樣', async () => {
  for (const [e, key] of [[env(), 'wrong'], [env({ ADMIN_KEY: undefined }), 'undefined'], [env({ ADMIN_KEY: '' }), '']] as const)
    for (const [method, path] of [['POST', '/__fake/messages'], ['GET', '/__fake/'], ['POST', '/__fake/login'], ['DELETE', '/__fake/marks']] as const) assert.equal((await ask(e, path, method, key)).status, 404);
  assert.equal((await ask(env(), '/__fake/nope', 'GET')).status, 404);
});
test('測試環境｜登入工具只發給它自己編的虛構人，不收外面指定的人', async () => {
  const given: any[] = [], SIGNINS = { idFromName: String, get: () => ({ issue: async (_: unknown, user: object) => { given.push(user); return { value: 'code' }; } }) };
  const e = env({ SIGNINS }), headers = { authorization: `Bearer ${ADMIN_KEY}` }, body = JSON.stringify({ sub: '123', email: 'someone@example.com' });
  for (let i = 0; i < 2; i++) assert.equal((await entry.fetch(new Request('https://api.example.com/__fake/login', { method: 'POST', headers, body }), e, ctx)).status, 200);
  for (const { sub, email } of given) { assert.match(sub, /^measure-[\da-f-]{36}$/); assert.equal(email, `${sub}@example.com`); }
  assert.notEqual(given[0].sub, given[1].sub);
});
test('測試環境｜假的 AI 自己回答，不連到外面', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('連到外面'));
  const r = await ask(env()), text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(text.includes(FAKE) && text.trimEnd().endsWith('{"type":"message_stop"}'));
});
test('測試環境｜給 Worker 的連線字串：連線池、一定加密、沒有 channel_binding，擁有者的帳密不帶過去', () => {
  const query = '?sslmode=require&channel_binding=require', want = 'postgresql://ow_app:p@ep-a-1-pooler.region.aws.neon.tech/db?sslmode=require';
  for (const host of ['ep-a-1', 'ep-a-1-pooler']) assert.equal(workerUrl(`postgresql://owner:secret@${host}.region.aws.neon.tech/db${query}`, 'ow_app', 'p'), want);
});
test('測試環境｜量測腳本：對面不是假的 AI、或一直不回，就停下說卡在哪，不碰資料庫', async (t) => {
  const { createServer } = await import('node:http');
  const server = createServer((q, res) => { if (q.headers.authorization !== 'Bearer silent') res.writeHead(404).end('{}'); });
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const place = (key: string) => ({ url, key, callMs: 1, idleMs: 1, replyMs: key === 'silent' ? 50 : 5000, get db(): string { return assert.fail('碰了資料庫'); } });
  await assert.rejects(measure(place('k'), []), /對面不是 staging\/index\.ts/);
  await assert.rejects(measure(place('silent'), []), /卡在「確認對面是假的 AI」，等 GET \/__fake\/，超過 0\.05 秒/);
});
test('測試環境｜量測腳本收尾：一個丟錯、一個卡住，其他的照樣收掉', async () => {
  const closed: string[] = [];
  await closeAll([() => { throw new Error('同步丟錯'); }, async () => { throw new Error('起不來'); }, () => new Promise(() => {}), async () => { closed.push('資料庫'); }], 20);
  assert.deepEqual(closed, ['資料庫']);
});

// ---- 接在管線中間：前一個指令（neon）要幾秒才送出連線字串，不能沒等到就放棄 ----
for (const script of ['staging-db.ts', 'measure-staging.ts']) {
  test(`${script} 等得到慢一點才來的連線字串`, { timeout: 30_000 }, async () => {
    const run = spawn(process.execPath, [fileURLToPath(new URL(`../../scripts/${script}`, import.meta.url))],
      { stdio: 'pipe', env: { ...process.env, STAGING_URL: 'https://staging.example.com', MEASURE_ADMIN_KEY: 'k'.repeat(48) } });
    let said = '';
    run.stdout.on('data', (d) => { said += d; });
    run.stderr.on('data', (d) => { said += d; });
    const closed = once(run, 'close');
    await new Promise((ok) => { setTimeout(ok, 2_000); });
    run.stdin.on('error', () => {}); // 已經放棄的程式收不到
    run.stdin.end('https://not-a-database.example.com');
    const [code] = await closed;
    assert.equal(code, 1);
    assert.doesNotMatch(said, /EAGAIN/);
    assert.match(said, /Neon (擁有者)?的連線字串/); // 讀到了，而且看得出不是資料庫
  });
}
