// 接線：退款做到一半斷線。提交了但沒收到回覆、還在路上、綠界退了但記不回來。錢和場次只動一次，畫面不能亂說。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { formTo, words } from '../pay/kit.ts';
import { MIN, check, type World } from './kit.ts';

const DOWN = /暫時不能使用|Temporarily unavailable/, UNSURE = /還不能確定[^]*重新整理付款頁[^]*仍是已付款，請再按一次[^]*不會退兩次/, CHANGED = /沒有變動/;
async function bought(w: World, lang = 'zh') {
  const p = await w.signIn();
  await w.scheduled();
  const t = await w.paid(p), { b, html } = await w.visit(p), { form } = formTo(html, '/pay/buy').fields, order = (await w.order(t)).id;
  const press = async () => { const r = await b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang, order } }); return { status: r.status, text: words(r.html) }; };
  const left = async () => Number((await w.root`select sum(delta) as n from ow.credits where account_id = ${p.id}`)[0]!.n);
  return { t, press, left, taken: async () => (await w.root`select 1 from ow.credits where order_id = ${order} and delta = -1`).length };
}
type Bought = Awaited<ReturnType<typeof bought>>;
/** 排程做完；再跑、再按都不會多做 */
async function onlyOnce(w: World, { t, press, left, taken }: Bought) {
  for (let i = 0; i < 2; i++) { w.time.advance(11 * MIN); await w.scheduled(); }
  await press();
  assert.deepEqual([(await w.order(t)).status, t.refunded, await taken(), await left(), w.ec.acts()], ['refunded', 129, 1, 0, 'N']);
}

for (const [what, how] of [['連線斷掉', 'cut'], ['連線開著、一直沒有回覆', 'silent']] as const)
  check(`退款已經收下，但回覆遺失（${what}）：重讀訂單，畫面說處理中；場次只收回一次，只退一次`, async (w) => {
    const x = await bought(w);
    w.db.loseCommit(1, how); // 第一個提交是認出是誰
    const t = Date.now(), r = await x.press();
    assert.ok(Date.now() - t < 8000, `等了 ${Date.now() - t} 毫秒`);
    assert.doesNotMatch(r.text, DOWN);
    assert.doesNotMatch(r.text, CHANGED);
    assert.match(r.text, /退款處理中/);
    assert.equal(r.status, 200);
    assert.equal(await x.taken(), 1);
    await onlyOnce(w, x);
  });
for (const lang of ['zh', 'en'])
  check(`退款已經收下、回覆遺失，連重讀也連不上（${lang}）：說還不能確定、怎麼確認；之後由排程退完`, async (w) => {
    const x = await bought(w, lang);
    w.db.loseCommit(1, 'silent');
    const pressing = x.press();
    await w.until(async () => await x.taken() === 1, '已經提交', 5000);
    w.db.control.mode('error');
    const r = await pressing;
    w.db.control.mode('ok');
    await w.db.settled();
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.text, DOWN);
    assert.match(r.text, lang === 'en' ? /cannot confirm[^]*reload the payment page[^]*still says Paid, press refund again[^]*not refund you twice/i : UNSURE);
    await onlyOnce(w, x);
  });
for (const landed of [true, false])
  check(`退款的提交還在路上（最後${landed ? '有到' : '沒到'}）：不能說沒有變動，也不能說收了`, async (w) => {
    const x = await bought(w);
    w.db.loseCommit(1, 'held');
    const r = await x.press();
    assert.equal(w.db.land(landed), true);
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.text, DOWN);
    assert.doesNotMatch(r.text, CHANGED);
    assert.match(r.text, UNSURE);
    await w.until(async () => await x.taken() === Number(landed), '有了結果');
    if (!landed) {
      await w.until(async () => (await w.root`select 1 from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())`).length === 0, '鎖放掉了');
      assert.equal((await x.press()).status, 200);
    }
    await onlyOnce(w, x);
  });
check('退款沒送到資料庫就斷線：重讀還是已付款，說錢和場次沒有變動；再按一次就退好', async (w) => {
  const x = await bought(w);
  w.db.loseCommit(1, 'never');
  const r = await x.press();
  assert.equal(r.status, 503);
  assert.match(r.text, CHANGED);
  assert.deepEqual([(await w.order(x.t)).status, await x.taken()], ['paid', 0]);
  assert.equal((await x.press()).status, 200);
  await onlyOnce(w, x);
});

// ── 綠界退成了，寫回資料庫之前斷線 ──
/** 綠界一說退成，資料庫就斷線 */
function cutAfterRefund(w: World) {
  const real = w.ec.fetch;
  w.ec.fetch = (async (input: Request, init?: RequestInit) => {
    const n = w.ec.acts().length, r = await real(input, init);
    if (w.ec.acts().length > n) { w.db.control.mode('error'); w.ec.fetch = real; }
    return r;
  }) as typeof fetch;
}
check('綠界退成了，寫回資料庫之前斷線：先說處理中；下次排程看明細記為已退，不再送', async (w) => {
  const x = await bought(w);
  cutAfterRefund(w);
  await x.press();
  w.db.control.mode('ok');
  await w.db.settled();
  assert.deepEqual([(await w.order(x.t)).status, x.t.refunded], ['refunding', 129]);
  await onlyOnce(w, x);
});
check('人工補的單號，綠界退成了、寫回之前斷線：下次排程不再送，也不自己當成退完，轉給人看', async (w) => {
  const x = await bought(w);
  w.ec.trouble('/CreditDetail/DoAction', 'down');
  await x.press();
  await w.root`update ow.orders set auth_by_hand = true where trade_no = ${x.t.no}`;
  w.time.advance(11 * MIN);
  cutAfterRefund(w);
  await w.scheduled();
  w.db.control.mode('ok');
  await w.db.settled();
  const acts = w.ec.acts();
  assert.deepEqual([(await w.order(x.t)).status, x.t.refunded], ['refunding', 129]);
  w.alerts.length = 0;
  for (let i = 0; i < 2; i++) { w.time.advance(11 * MIN); await w.scheduled(); }
  const o = await w.order(x.t);
  assert.deepEqual([o.status, w.ec.acts(), await x.taken(), x.t.refunded], ['refunding', acts, 1, 129]);
  assert.ok(o.auth_bad_at, '要人看');
  assert.ok(w.logs().includes(`auth ${x.t.no}`), '通知裡有這一張');
});
