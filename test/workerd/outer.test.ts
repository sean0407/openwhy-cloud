// 外層的鬧鐘：登入和扣場兩半共用一個，同時跑，各自接住錯誤。用替身在 Node 裡跑；正式的 src/index.ts 要照同樣的寫法
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../auth/durable.ts'; // 讓 cloudflare:workers 在 Node 裡找得到

const where = './outer.ts'; // 用變數：要等上面那行先生效
const { Accounts } = await import(where) as { Accounts: { prototype: { alarm(this: unknown): Promise<void> } } };
const ring = (login: () => unknown, quota: () => unknown) => Accounts.prototype.alarm.call({ auth: { alarm: login }, flush: quota });

const failures: Record<string, () => unknown> = {
  '還沒回傳就丟錯': () => { throw new Error('test'); },
  '之後才失敗': async () => { throw new Error('test'); },
};
for (const [how, fail] of Object.entries(failures)) {
  test(`外層鬧鐘｜一方${how}，另一方照做，整個不丟錯`, async () => {
    const done: string[] = [];
    await ring(fail, async () => { done.push('扣場'); });
    await ring(async () => { done.push('登入'); }, fail);
    await ring(fail, fail);
    assert.deepEqual(done, ['扣場', '登入']);
  });
}

test('外層鬧鐘｜兩方同時跑，而且等兩方都做完', { timeout: 5000 }, async () => {
  const started: string[] = [], finish: Record<string, () => void> = {};
  let over = false;
  const half = (name: string) => async () => { started.push(name); await new Promise<void>((ok) => { finish[name] = ok; }); };
  const all = ring(half('登入'), half('扣場')).then(() => { over = true; });
  await new Promise((ok) => { setImmediate(ok); });
  assert.deepEqual(started.sort(), ['扣場', '登入'].sort(), '一方在等另一方');
  for (const name of ['登入', '扣場']) {
    assert.equal(over, false, '沒等做完');
    finish[name]!();
    await new Promise((ok) => { setImmediate(ok); });
  }
  await all;
});
