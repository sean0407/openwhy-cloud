// 同意說明與條款：營運工具看到的不比以前多。寫功能的人不能改 test/agreements。
import assert from 'node:assert/strict';
import { VERSIONS } from '../contract/signin.ts';
import { ops } from '../ops/kit.ts';
import { agrees, OLD, kept } from './kit.ts';

ops('同意說明與條款之後：查帳號、訂單、狀態、紀錄、完整的個資，都沒有版本與同意的事；營運身分讀不到那張表', async (w, o) => {
  const p = await w.signIn(), t = await w.paid(p);
  await agrees(w, p, OLD);
  assert.equal((await kept(w, p)).length, 2);
  const out: string[] = [];
  for (const args of [['account', p.id], ['orders', p.id], ['orders', t.no], ['account', p.id, '--reveal', '--reason', 'legal'], ['status'], ['log']]) out.push(await o.does(...args));
  const text = `${out.join('\n')}\n${JSON.stringify(await o.log())}`;
  for (const x of [...VERSIONS.privacy, ...VERSIONS.terms]) assert.ok(!text.includes(x));
  assert.doesNotMatch(text, /agreement|privacy|terms|同意|條款|隱私/i);
  await assert.rejects(o.call('select * from ow.agreements'), { code: '42501' });
});
