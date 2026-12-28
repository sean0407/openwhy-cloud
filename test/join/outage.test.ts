// 接線：資料庫連不上、剛恢復、很慢的時候。寫功能的人不能改 test/join。
// 資料庫斷線有兩種：直接切斷（驅動程式馬上放棄）、接起來又好好道別（驅動程式自己一直重試，間隔愈來愈久）。後一種最容易拖很久。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sleep } from '../contract/harness.ts';
import { formTo } from '../pay/kit.ts';
import { MIN, check, type Person, type World } from './kit.ts';

/** 3 秒放棄，另外留給慢的機器 */
const SOON = 7000;
async function quick<T>(what: string, work: Promise<T>): Promise<T> {
  const t = Date.now(), v = await work;
  assert.ok(Date.now() - t < SOON, `${what}等了 ${Date.now() - t} 毫秒`);
  return v;
}
const open = (w: World, p: Person) => w.api('PUT', `/v1/interviews/${randomUUID()}`, p.t, { kind: 'prep' });

check('資料庫接起來就道別：付款頁幾秒內回 503', async (w) => {
  const p = await w.signIn(), { b } = await w.visit(p);
  w.db.hangUp('polite');
  w.db.control.mode('error');
  assert.equal((await quick('付款頁', b.page())).status, 503);
});
check('資料庫接起來就道別：App 看訂單幾秒內回 503', async (w) => {
  const p = await w.signIn();
  w.db.hangUp('polite');
  w.db.control.mode('error');
  assert.equal((await quick('看訂單', w.api('GET', '/v1/pay', p.t))).status, 503);
});
check('資料庫接起來就道別：開場幾秒內回 503；恢復後 2 秒內就開得了', async (w) => {
  const p = await w.signIn();
  w.db.hangUp('polite');
  w.db.control.mode('error');
  assert.equal((await quick('開場', open(w, p))).status, 503);
  for (let i = 0; i < 12; i++) { assert.equal((await quick('再開', open(w, p))).status, 503); await sleep(100); }
  w.db.control.mode('ok');
  await w.db.settled();
  const t = Date.now();
  let r = await open(w, p);
  for (; r.status === 503 && Date.now() - t < SOON; r = await open(w, p)) await sleep(100);
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t < 3000, `恢復後又等了 ${Date.now() - t} 毫秒`);
});
check('資料庫接起來就道別：排程很快做完、不卡住', async (w) => {
  w.db.hangUp('polite');
  w.db.control.mode('error');
  await quick('排程', w.scheduled());
});

// ── 退款遇到 503 ──
async function bought(w: World, used: boolean) {
  const p = await w.signIn();
  await w.scheduled();
  const t = await w.paid(p), { b, html } = await w.visit(p);
  if (used) {
    await w.answer(p, await w.open(p));
    await w.settled();
  }
  w.time.advance(11 * MIN);
  const { form, lang } = formTo(html, '/pay/buy').fields, order = (await w.order(t)).id;
  return { p, t, press: () => b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang: lang!, order } }) };
}
const broken = {
  '資料庫斷線': (w: World) => { w.db.hangUp('polite'); w.db.control.mode('error'); return async () => { w.db.control.mode('ok'); await w.db.settled(); }; },
  '帳號物件壞掉': (w: World) => {
    w.objects.restart();
    w.objects.hook.storage = (room, key) => { if (room.binding === 'ACCOUNTS' && key.startsWith('q:')) throw new Error('storage down'); };
    return async () => { w.objects.hook.storage = () => {}; };
  },
};
for (const [what, damage] of Object.entries(broken)) for (const used of [false, true])
  check(`按退款時${what}：503、錢和場次都不動；恢復後再按一次${used ? '，用過的還是不退（409）' : '就退好，只退一次'}`, async (w) => {
    const { p, t, press } = await bought(w, used), repair = damage(w), before = used ? 0 : 1;
    assert.equal((await quick('退款', press())).status, 503);
    assert.deepEqual([(await w.order(t)).status, t.refunded], ['paid', 0]);
    await repair();
    assert.equal(await w.left(p), before, '場次沒動');
    let page = await press();
    for (const end = Date.now() + 3000; page.status === 503 && Date.now() < end; page = await press()) await sleep(100);
    assert.equal(page.status, used ? 409 : 200);
    const after = async () => [(await w.order(t)).status, t.refunded, await w.left(p)];
    assert.deepEqual(await after(), used ? ['paid', 0, 0] : ['refunded', 129, 0]);
    await press();
    assert.deepEqual(await after(), used ? ['paid', 0, 0] : ['refunded', 129, 0], '再按也一樣');
  });
check('資料庫很慢：按退款不會因為慢就變 503；連按兩下只退一次', async (w) => {
  const { p, t, press } = await bought(w, false);
  w.db.jitter(40); // 每一段多等 0 到 40 毫秒
  const pages = await Promise.all([press(), press()]);
  w.db.jitter(0);
  assert.ok(pages.some((x) => x.status === 200), pages.map((x) => x.status).join());
  assert.ok(pages.every((x) => x.status !== 503), pages.map((x) => x.status).join());
  assert.deepEqual([(await w.order(t)).status, t.refunded, await w.left(p)], ['refunded', 129, 0]);
});
