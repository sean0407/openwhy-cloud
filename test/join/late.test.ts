// 接線：超過時限之後。畫面只能說確定的事、上傳的時間不算進 8 秒、對方已經收到 503 的場次不能占著位子。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sleep } from '../contract/harness.ts';
import { BASE } from '../contract/signin.ts';
import { PATH } from '../pay/ecpay.ts';
import { formTo, words } from '../pay/kit.ts';
import { MIN, QUESTION, check, isCode, type World } from './kit.ts';

const CLAIMS = /沒有扣款|沒有退款|沒有變動|not been charged|have not changed/i;
const UNSURE = {
  zh: /還不能確定[^]*重新整理付款頁[^]*仍是已付款，請再按一次[^]*不會退兩次/,
  en: /cannot confirm[^]*reload the payment page[^]*still says Paid, press refund again[^]*not refund you twice/i,
};
async function bought(w: World, lang: string) {
  const p = await w.signIn();
  await w.scheduled();
  const t = await w.paid(p), { b, html } = await w.visit(p), { form } = formTo(html, '/pay/buy').fields, order = (await w.order(t)).id as string;
  const press = async () => { const r = await b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang, order } }); return { status: r.status, text: words(r.html) }; };
  return { p, t, order, press };
}

for (const lang of ['zh', 'en'] as const)
  check(`連按兩下退款，第一次已經受理，第二次資料庫連不上（${lang}）：說還不能確定，不說錢沒有動`, async (w) => {
    const x = await bought(w, lang);
    w.ec.trouble(PATH.act, 'down');
    assert.equal((await x.press()).status, 200);
    assert.equal((await w.order(x.t)).status, 'refunding');
    w.db.control.mode('error');
    const r = await x.press();
    w.db.control.mode('ok');
    await w.db.settled();
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.text, CLAIMS);
    assert.match(r.text, UNSURE[lang]);
    for (let i = 0; i < 2; i++) { w.time.advance(11 * MIN); await w.scheduled(); }
    assert.deepEqual([(await w.order(x.t)).status, x.t.refunded], ['refunded', 129]);
    assert.equal((await w.root`select 1 from ow.credits where order_id = ${x.order} and delta = -1`).length, 1);
  });
for (const lang of ['zh', 'en'] as const)
  check(`按退款時一開始就連不上，其實沒有送出（${lang}）：請對方看訂單還是已付款就再按；照做就退好，連按也只退一次`, async (w) => {
    const x = await bought(w, lang);
    w.db.control.mode('error');
    const r = await x.press();
    w.db.control.mode('ok');
    await w.db.settled();
    assert.deepEqual([r.status, (await w.order(x.t)).status], [503, 'paid']);
    assert.match(r.text, UNSURE[lang]);
    assert.doesNotMatch(r.text, /不用再按|do not need/i);
    for (let i = 0; i < 2; i++) await x.press();
    for (let i = 0; i < 2; i++) { w.time.advance(11 * MIN); await w.scheduled(); }
    assert.deepEqual([(await w.order(x.t)).status, x.t.refunded], ['refunded', 129]);
    assert.equal((await w.root`select 1 from ow.credits where order_id = ${x.order} and delta = -1`).length, 1);
  });
check('退款不知道收了沒有、重讀到了：紀錄用資料庫讀到的訂單編號，不抄送來的 id', async (w) => {
  const x = await bought(w, 'zh');
  w.db.loseCommit(1, 'cut');
  assert.equal((await x.press()).status, 200);
  const lines = w.logs().split('\n').filter((l) => l.includes('[pay]') && l.includes('refund'));
  assert.ok(lines.some((l) => l.includes(x.t.no)), w.logs());
  assert.ok(!lines.join().includes(x.order));
});
check('退款不知道收了沒有：兩行紀錄都看得出是哪一張訂單、標明還沒核對，沒有個資', async (w) => {
  const x = await bought(w, 'zh');
  w.db.loseCommit(1, 'held');
  assert.equal((await x.press()).status, 503);
  w.db.land(true);
  const lines = w.logs().split('\n').filter((l) => l.includes('[pay]') && l.includes(`未核對的訂單 id=${x.order}`));
  assert.equal(lines.length, 2, w.logs());
  for (const s of [x.p.id, x.p.user.email, x.p.user.sub]) assert.ok(!lines.join().includes(s));
});
for (const [lang, still] of [['zh', /這一次沒有扣款/], ['en', /not been charged this time/i]] as const)
  check(`按下單時資料庫連不上（${lang}）：確定沒有建單才說這一次沒有扣款`, async (w) => {
    const p = await w.signIn();
    await w.scheduled();
    const { b, html } = await w.visit(p), f = formTo(html, '/pay/buy'), orders = async () => (await w.root`select 1 from ow.orders where account_id = ${p.id}`).length;
    w.db.control.mode('error');
    const none = await b.submit(f, { lang });
    w.db.control.mode('ok');
    await w.db.settled();
    assert.equal(none.status, 503);
    assert.match(words(none.html), still);
    assert.equal(await orders(), 0);
    w.db.loseCommit(1, 'cut'); // 第一個提交是認出是誰
    const lost = await b.submit(f, { lang });
    assert.equal(lost.status, 503);
    assert.doesNotMatch(words(lost.html), CLAIMS);
    assert.equal(await orders(), 1);
  });

check('慢慢上傳超過 8 秒：照樣送往 AI；上傳時不佔資料庫連線、不佔場次的鎖', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice'), other = await w.open(p, 'prep');
  await w.answer(p, id); // 全站今天的費用先算好
  await w.settled();
  await w.until(() => w.db.count().open === 0, '登入留著的連線關了', 20_000);
  const bytes = new TextEncoder().encode(JSON.stringify(QUESTION)), n = 10, step = Math.ceil(bytes.length / n);
  let i = 0;
  const body = new ReadableStream<Uint8Array>({ async pull(c) { await sleep(950); c.enqueue(bytes.slice(i * step, ++i * step)); if (i === n) c.close(); } });
  const t = Date.now(), asked = w.asked.length;
  const asking = w.send(new Request(`${BASE}/v1/interviews/${id}/messages`, { method: 'POST', body, duplex: 'half', headers: { authorization: `Bearer ${p.t.access}` } } as RequestInit));
  await sleep(4000);
  assert.equal(w.db.count().open, 0, '上傳時沒有資料庫連線');
  assert.equal((await w.api('POST', `/v1/interviews/${other}/end`, p.t)).status, 200);
  assert.ok(Date.now() - t < 7000, '同一個帳號的別的事不用等上傳');
  const r = await asking;
  assert.ok(Date.now() - t > 8000);
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(w.asked.length, asked + 1);
});

check('開場寫好、提交前已經過了時限：整筆退回，只剩 1 場的人換一個 id 也開得了', async (w) => {
  const p = await w.signIn(), late = randomUUID();
  await w.credits(p, 1);
  let free!: () => void;
  const gate = new Promise<void>((ok) => { free = ok; }), held = Promise.withResolvers<void>();
  // 新增場次要鎖帳號那一列，讓它停在這裡
  const locking = w.root.begin(async (tx) => { await tx`select 1 from ow.accounts where id = ${p.id} for update`; held.resolve(); await gate; });
  await held.promise;
  const r = await w.objects.call('ACCOUNTS', p.id).open!(late, 'interview', Date.now() + 1000);
  assert.deepEqual([r.ok, r.code], [false, 'unavailable']);
  free();
  await locking;
  await w.settled();
  isCode(await w.api('POST', `/v1/interviews/${late}/end`, p.t), 404, 'not_found');
  assert.equal((await w.root`select 1 from ow.interviews where id = ${late}`).length, 0);
  await w.open(p);
});
