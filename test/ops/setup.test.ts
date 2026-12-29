// 營運工具：連線身分的死角、停止開關重讀的先後、排程什麼時候不讀、既有的測試資料庫怎麼補上 0003。寫程式的人補的檢查。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer as listen, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import { prepare } from '../../scripts/staging-db.ts';
import { openDb, REASON, REASONS } from '../../scripts/ops.ts';
import { makeSite, type Store } from '../../src/quota/index.ts';
import { check, flip, login, ops } from './kit.ts';

ops('連線身分：沒有寫主機或帳號的網址不收；另外給了權限的登入不收，只多了連線權限的可以', async (w) => {
  const url = await login(w, 'ow_test_op_d'), bare = new URL(url);
  bare.username = bare.password = '';
  for (const bad of [bare.href, `${url}?host=127.0.0.1`]) await assert.rejects(openDb(bad), /bad url/);
  await w.root.unsafe(`grant connect on database ${w.root.options.database} to ow_test_op_d`);
  await (await openDb(url)).end();
  await w.root`grant select on ow.accounts to ow_test_op_d`;
  await assert.rejects(openDb(url), /not an operator/);
});

ops('理由的代碼、句子與每個動作的清單：工具和資料庫一樣', async (w) => {
  for (const [code, text] of Object.entries(REASON)) assert.equal((await w.root`select ow.ops_reason_text(${code}) as t`)[0]!.t, text);
  for (const [action, list] of Object.entries(REASONS)) assert.deepEqual((await w.root`select ow.ops_reasons(${action}) as l`)[0]!.l, list, action);
});

ops('停用提交後斷線：說不確定、叫人再做一次；再做一次就通知網站、記 done', async (w, o) => {
  const p = await w.signIn(), args = ['account-stop', p.id, '--reason', 'abuse', '--yes'];
  o.hook.tx = async (n, run) => { const v = await run(); if (n === 2) throw new Error('LEAK'); return v; };
  const r = await o.go(...args);
  assert.equal(r.code, 1);
  assert.match(r.text, /不確定[^]*再執行同一行/);
  assert.doesNotMatch(r.text, /LEAK|沒有做：/);
  assert.deepEqual([o.calls, (await o.last()).code], [[], 'unavailable']);
  o.hook.tx = null;
  await o.does(...args);
  assert.deepEqual([o.calls.length, (await o.last()).code], [1, 'done']);
});

check('設定不對時排程不讀開關；只有付款的設定不對照樣讀', async (w) => {
  const reads = async () => { const n = w.objects.calls.length; await w.scheduled(); return w.objects.calls.slice(n).filter((c) => c.binding === 'SITE' && c.method === 'reload').length; };
  assert.equal(await reads(), 1);
  const keep = w.env.GOOGLE_CLIENT_ID;
  delete w.env.GOOGLE_CLIENT_ID;
  assert.equal(await reads(), 0);
  w.env.GOOGLE_CLIENT_ID = keep;
  delete w.env.ECPAY_HASH_KEY;
  await flip(w, 'ai', true);
  assert.equal(await reads(), 1);
});

test('營運｜全站物件：較早開始的重讀晚回來，不能蓋掉較新的；重開後照新的', async () => {
  const data = new Map<string, any>([['today', { day: new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10), micros: 0 }]]);
  const store: Store = {
    get: async (k) => data.get(k), put: async (k, v) => { data.set(k, structuredClone(v)); }, delete: async (k) => data.delete(k),
    list: async ({ prefix = '' } = {}) => new Map([...data].filter(([k]) => k.startsWith(prefix))), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
  };
  const asked: PromiseWithResolvers<boolean>[] = [], aiOn = () => { const p = Promise.withResolvers<boolean>(); asked.push(p); return p.promise; };
  const make = () => makeSite({ store, sql: null as never, now: Date.now, aiOn }), site = make();
  const first = site.reload(), second = site.reload();
  while (asked.length < 2) await new Promise((ok) => { setImmediate(ok); });
  asked[1]!.resolve(false);
  assert.equal((await second).ok, true);
  asked[0]!.resolve(true);
  await first;
  for (const s of [site, make()]) assert.deepEqual(await s.reserve('x', 1), { ok: false, code: 'ai_stopped' });
});

test('營運｜準備測試資料庫：只有 0001、0002 的補上後面每一份，資料還在；再跑一次什麼都不套用', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openwhy-ops-')), password = randomBytes(12).toString('hex');
  const port = await new Promise<number>((ok) => { const s = listen().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)); }); });
  const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), port, user: 'postgres', password, authMethod: 'scram-sha-256', persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C', '--no-sync'], postgresFlags: ['-c', 'fsync=off'], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  t.after(async () => { await pg.stop(); rmSync(dir, { recursive: true, force: true }); });
  const root = postgres({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 1, onnotice: () => {} });
  await root.unsafe(`create role ow_boss login password '${password}' createrole`);
  await root.unsafe('create database ow owner ow_boss');
  await root.end();
  const url = `postgres://ow_boss:${password}@127.0.0.1:${port}/ow`, boss = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const later = readdirSync(new URL('../../db/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort().slice(2); // 0003 之後的每一份
    assert.equal(later[0], '0003_ops.sql');
    for (const f of ['0001_core.sql', '0002_pay.sql']) await boss.begin((tx) => tx.unsafe(readFileSync(new URL(`../../db/${f}`, import.meta.url), 'utf8')));
    await boss`select * from ow.sign_in('sub-1', 'someone@example.com')`;
    const { first, added } = await prepare(url);
    assert.deepEqual([first, added], [false, later]);
    assert.deepEqual((await prepare(url)).added, []);
    assert.deepEqual([...await boss`select a.email, ow.switch_on('ai') as ai from ow.accounts a`], [{ email: 'someone@example.com', ai: true }]);
  } finally { await boss.end(); }
});
