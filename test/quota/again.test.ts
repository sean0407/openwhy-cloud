// 一題做完要扣場與記費用時，帳號物件剛好叫不到：要試多久、什麼時候停。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { makeQuota, type AccountObject } from '../../src/quota/index.ts';

const g = { account: 'a', interview: '00000000-0000-4000-8000-000000000001', kind: 'interview' as const, expiresAt: 0 };
const turns = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

/** 物件壞掉 down 毫秒：這段時間每次都失敗。回傳什麼時候叫過、最後怎麼了 */
async function broken(down: number, work: (q: ReturnType<typeof makeQuota>) => Promise<unknown>) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  try {
    const asked: number[] = [], done: number[] = [];
    let end: string | undefined;
    const go = async () => { asked.push(Date.now()); if (Date.now() < down) throw new Error('壞了'); done.push(Date.now()); };
    work(makeQuota(() => ({ settle: go, firstText: go }) as unknown as AccountObject)).then(() => { end = 'ok'; }, (e) => { end = e.code; });
    for (let t = 0; t <= 60_000 && !end; t += 50) { await turns(); if (!end) mock.timers.tick(50); }
    return { asked, done, end };
  } finally { mock.timers.reset(); }
}

for (const [name, work] of [
  ['settle', (q: ReturnType<typeof makeQuota>) => q.settle(g, 'c', null, true)],
  ['firstText', (q: ReturnType<typeof makeQuota>) => q.firstText(g)],
] as const) {
  test(`${name}：帳號物件壞掉 20 秒，好了就補上，只成功一次`, async () => {
    const r = await broken(20_000, work);
    assert.equal(r.end, 'ok');
    assert.equal(r.done.length, 1);
    assert.ok(r.asked.length <= 7, `試了 ${r.asked.length} 次，太密`);
  });
  test(`${name}：一直壞著就在 25 秒內放棄，平台最多只多等 30 秒`, async () => {
    const r = await broken(Infinity, work);
    assert.equal(r.end, 'unavailable');
    assert.ok(r.asked.at(-1)! <= 25_000);
  });
}
