// 接線：為什麼連線字串不收 channel_binding=require。資料庫套件在真的 workerd 裡拿不到伺服器憑證，算不出要綁的值。
// 對面是這台電腦上假裝的 Postgres，只談到要密碼那一步。哪天這條失敗了，代表套件或 workerd 已經支援，可以重新考慮要不要收。
import assert from 'node:assert/strict';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { wrangler } from './settings.ts';

/** 「可以用這兩種方式驗證」：Neon 也是這樣回 */
const OFFER = (() => {
  const body = Buffer.from('SCRAM-SHA-256-PLUS\0SCRAM-SHA-256\0\0'), head = Buffer.alloc(9);
  head.write('R');
  head.writeInt32BE(body.length + 8, 1);
  head.writeInt32BE(10, 5);
  return Buffer.concat([head, body]);
})();
const WORKER = `import postgres from 'postgres';
export default { async fetch(request) {
  const sql = postgres(await request.text(), { max: 1, prepare: false, fetch_types: false, connect_timeout: 2, onnotice() {} });
  try { await sql\`select 1\`; return new Response('ok'); } catch (e) { return new Response(String(e.code)); } finally { sql.end({ timeout: 0 }).catch(() => {}); }
} };`;

test('workerd｜資料庫套件遇到 channel_binding=require 就放棄；prefer 或沒寫會改用一般的 SCRAM', { timeout: 60_000 }, async (t) => {
  const chosen: string[] = [], open = new Set<Socket>();
  const server = createServer((c) => {
    open.add(c);
    c.on('error', () => {});
    c.on('close', () => open.delete(c));
    c.once('data', () => {
      c.write(OFFER);
      c.once('data', (b: Buffer) => { chosen.push(b.toString('latin1', 5, b.indexOf(0, 5))); c.destroy(); }); // 選了哪一種
    });
  });
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  t.after(() => { for (const c of open) c.destroy(); server.close(); });
  const { outputFiles } = await build({
    stdin: { contents: WORKER, resolveDir: import.meta.dirname }, bundle: true, write: false, format: 'esm', target: 'es2024', platform: 'node', conditions: ['workerd', 'worker'], external: ['cloudflare:*'], logLevel: 'silent',
  });
  const c = wrangler('staging');
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0]!.text, compatibilityDate: c.compatibility_date!, compatibilityFlags: c.compatibility_flags! }));
  t.after(() => mf.dispose());
  const url = `postgres://u:not-a-real-pass@127.0.0.1:${(server.address() as AddressInfo).port}/d`;
  const tryIt = async (query: string) => { chosen.length = 0; return (await mf.dispatchFetch('http://x/', { method: 'POST', body: url + query })).text(); };
  assert.equal(await tryIt('?channel_binding=require'), 'CHANNEL_BINDING_REQUIRED');
  assert.deepEqual(chosen, []);
  for (const query of ['', '?channel_binding=prefer']) {
    assert.notEqual(await tryIt(query), 'CHANNEL_BINDING_REQUIRED');
    assert.equal(chosen[0], 'SCRAM-SHA-256', query);
  }
});
