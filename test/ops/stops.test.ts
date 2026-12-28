// 緊急停止與連線網址的死角。寫程式的人補的檢查。
import assert from 'node:assert/strict';
import { openDb } from '../../scripts/ops.ts';
import { login, ops } from './kit.ts';

ops('停止註冊：網站確認過、提交後才斷線，也說不確定、叫人再做一次，不說沒有做', async (w, o) => {
  const args = ['signup', 'stop', '--reason', 'abuse', '--yes'];
  o.hook.tx = async (n, run) => { const v = await run(); if (n === 2) throw new Error('LEAK'); return v; };
  const r = await o.go(...args);
  o.hook.tx = null;
  assert.equal(r.code, 1);
  assert.match(r.text, /不確定[^]*再執行同一行/);
  assert.doesNotMatch(r.text, /LEAK|沒有做：|做完了/);
  assert.equal((await w.root`select stopped from ow.ops_switches where name = 'signup'`)[0]!.stopped, true);
  await o.does(...args);
  assert.equal((await o.last()).code, 'done');
});

ops('連線網址：沒寫資料庫名稱、或用參數換成別的資料庫都不收，不然印出來的不是真的', async (w) => {
  const url = await login(w, 'ow_test_op_e'), bare = new URL(url);
  bare.pathname = '/';
  for (const bad of [bare.href, `${url}?dbname=postgres`]) await assert.rejects(openDb(bad), /bad url/);
  await (await openDb(url)).end();
});
