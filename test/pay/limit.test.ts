// 次數限制：手機條碼驗證、待付款。擋得住狂送，也不會把正常的人鎖住。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH } from './ecpay.ts';
import { HOUR, MIN, alertIn, formTo, orderIn, overlap, suite, value, words, type World } from './kit.ts';

const check = suite();
const GOOD = { carrier: 'mobile', barcode: '/AB+1-.9' }, WRONG = { carrier: 'mobile', barcode: '/ZZZZZZZ' };
const asked = (w: World) => w.ec.count(PATH.code);

// ── 手機條碼驗證 ──
/** 驗證 n 次不存在的條碼 */
async function tries(w: World, n: number) { for (let i = 0; i < n; i++) assert.equal((await w.buy(WRONG)).status, 400); }
async function tooMany(w: World) {
  const n = asked(w), p = await w.buy(WRONG);
  assert.equal(p.status, 429);
  assert.match(alertIn(p.html)!, /稍後再試/);
  assert.match(alertIn(p.html)!, /綠界載具/);
  assert.equal(formTo(p.html, '/pay/buy').fields.barcode, WRONG.barcode, '填的要留著');
  assert.equal(asked(w), n, '被擋的不能再問綠界');
}
check('一小時內第 11 次驗證回 429，說稍後再試；存在的條碼也算；不成立訂單。選綠界載具照樣能買，別人不受影響', async (w) => {
  w.ec.noBarcode(WRONG.barcode);
  await w.order(GOOD);
  await tries(w, 9);
  await tooMany(w);
  assert.equal((await w.buy(GOOD)).status, 429);
  const en = await w.buy(WRONG, w.a, 'en');
  assert.equal(en.status, 429);
  assert.match(alertIn(en.html)!, /try again later/i);
  assert.match(alertIn(en.html)!, /ECPay carrier/);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 1);
  await w.order({ carrier: 'ecpay' });
  await w.order({ carrier: 'ecpay', barcode: WRONG.barcode });
  assert.equal(asked(w), 10, '選綠界載具不用問，也不受次數限制');
  await w.order(GOOD, await w.person());
  assert.equal(asked(w), 11);
});
check('任意 60 分鐘都最多 10 次，不是整點歸零；被擋的不算次數，等到了就能再驗證', async (w) => {
  w.ec.noBarcode(WRONG.barcode);
  await tries(w, 5);
  w.later(30 * MIN);
  await tries(w, 5);
  for (let i = 0; i < 3; i++) { await tooMany(w); w.later(9 * MIN); }
  w.later(4 * MIN); // 第 61 分鐘：前 5 次過期
  await tries(w, 5);
  await tooMany(w);
});
check('只剩 1 次時兩個分頁同時送：第一個還沒記好，第二個要等；只有一個問得到綠界', async (w) => {
  w.ec.noBarcode(WRONG.barcode);
  await tries(w, 9);
  const { b, html } = await w.visit(), send = () => b.submit(formTo(html, '/pay/buy'), WRONG);
  assert.deepEqual((await overlap(w.pg, 'pay_barcode_checks', send, send)).map((r) => value(r).status), [400, 429]);
  assert.equal(asked(w), 10);
});
check('格式不對、選綠界載具的不算次數；問不到的算', async (w) => {
  w.ec.noBarcode(WRONG.barcode);
  await w.alive();
  for (let i = 0; i < 3; i++) assert.equal((await w.buy({ carrier: 'mobile', barcode: '/abc' })).status, 400);
  await w.order({ carrier: 'ecpay', barcode: WRONG.barcode });
  w.ec.trouble(PATH.code, 'down', 2);
  for (let i = 0; i < 2; i++) assert.equal((await w.buy(WRONG)).status, 503);
  await tries(w, 8);
  await tooMany(w);
});
check('驗證過的帳號照樣刪得掉，紀錄不留', async (w) => {
  w.ec.noBarcode(WRONG.barcode);
  await tries(w, 1);
  assert.equal((await w.root`select 1 from ow.pay_barcode_checks where account_id = ${w.a.id}`).length, 1);
  await w.remove();
  assert.equal((await w.root`select 1 from ow.pay_barcode_checks where account_id = ${w.a.id}`).length, 0);
});
/** 確認不了，不成立訂單；填的留著 */
async function unsure(w: World) {
  const n = await count(w), p = await w.buy(GOOD);
  assert.equal(p.status, 503);
  assert.match(alertIn(p.html)!, /沒辦法確認這個手機條碼.*稍後再試.*綠界載具/);
  assert.equal(formTo(p.html, '/pay/buy').fields.barcode, GOOD.barcode, '填的要留著');
  assert.equal(await count(w), n);
}
check('驗證條碼收到 403：手機條碼先擋下；30 分鐘內不再問，也不算次數，綠界載具、退款與發票照常；時間到再問', async (w) => {
  const back = await w.paid(), mine = await w.paid(GOOD);
  w.ec.trouble(PATH.code, '403');
  await unsure(w);
  await w.order({ carrier: 'ecpay' });
  await w.refund(back);
  await w.books(1, [[back, 'refunded'], [mine, 'paid']]);
  await w.sweep();
  assert.deepEqual([(await w.row(mine)).invoice, w.ec.invoice(mine.t)?.data.CarrierNum], ['issued', GOOD.barcode]);
  w.later(28 * MIN);
  await w.alive();
  for (let i = 0; i < 12; i++) await unsure(w);
  assert.equal(asked(w), 2);
  w.later(3 * MIN);
  await w.order(GOOD);
  assert.equal(asked(w), 3);
});
check('綠界要求全部暫停時，也不問條碼：手機條碼先擋下，綠界載具照樣能買', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.detail, '403');
  await w.refund(o);
  await unsure(w);
  await w.order({ carrier: 'ecpay' });
  assert.equal(asked(w), 0);
});
check('開發票時再驗證條碼也一樣：收到 403 不擋別張的退款與發票；暫停中不問，當成問不到，改存綠界載具', async (w) => {
  const a = await w.paid(WRONG), b = await w.paid(WRONG);
  w.ec.spoil(WRONG.barcode);
  for (let i = 0; i < 2; i++) { await w.sweep(); w.later(HOUR); }
  const back = await w.paid(), n = asked(w);
  w.ec.trouble(PATH.code, '403', 99);
  await w.sweep();
  assert.equal(asked(w), n + 1);
  assert.deepEqual([a, b, back].map((o) => w.ec.invoice(o.t)?.data.CarrierType), ['1', '1', '1']);
  await w.refund(back);
  assert.equal((await w.row(back)).status, 'refunded');
  assert.match(words(orderIn((await w.visit()).html, a.t.no)!), /改存綠界載具/);
});

// ── 待付款 ──
async function full(w: World) {
  const p = await w.buy(), en = await w.buy({}, w.a, 'en');
  assert.deepEqual([p.status, en.status], [409, 409]);
  assert.match(alertIn(p.html)!, /待付款.*稍後再試/);
  assert.match(alertIn(en.html)!, /waiting for payment.*try again later/i);
  // 頁面上沒有繼續付款的按鈕
  assert.doesNotMatch(alertIn(p.html)!, /完成|其中一張|明天/);
  assert.doesNotMatch(alertIn(en.html)!, /finish|complete|one of them|tomorrow/i);
}
check('一小時內最多 5 張待付款，說稍後再試；別人不受影響；滿一小時的不算，不必等逾時', async (w) => {
  for (let i = 0; i < 3; i++) await w.order();
  w.later(40 * MIN);
  for (let i = 0; i < 2; i++) await w.order();
  await full(w);
  await w.order({}, await w.person());
  w.later(21 * MIN); // 前 3 張滿一小時，仍是待付款
  for (let i = 0; i < 3; i++) await w.order();
  await full(w);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id} and status = 'pending'`).length, 8);
});
check('已付款、付款失敗的不算那 5 張', async (w) => {
  for (let i = 0; i < 3; i++) await w.paid();
  for (let i = 0; i < 4; i++) { const o = await w.order(); await w.notify(w.ec.notice(w.ec.decline(o.t))); }
  for (let i = 0; i < 5; i++) await w.order();
  await full(w);
});
const count = async (w: World) => (await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length;
const decline = async (w: World, o: { t: Parameters<World['ec']['decline']>[0] }) => { assert.equal(await w.notify(w.ec.notice(w.ec.decline(o.t))), '1|OK'); };
/** 稍後再試，而且沒有留下訂單 */
async function later(w: World) {
  const n = await count(w), p = await w.buy(), en = await w.buy({}, w.a, 'en');
  assert.deepEqual([p.status, en.status], [409, 409]);
  assert.match(alertIn(p.html)!, /稍後再試/);
  assert.match(alertIn(en.html)!, /try again later/i);
  assert.equal(await count(w), n);
}
check('24 小時內沒付成的最多 20 張：待付款、失敗、逾時合計；別人不受影響；滿 24 小時就空出來', async (w) => {
  // 5 張先下單、後來逾時，再加 11 張失敗、4 張待付款
  for (let i = 0; i < 5; i++) await w.order();
  const first = w.now();
  w.later(2 * HOUR);
  for (let i = 0; i < 11; i++) await decline(w, await w.order());
  await w.root`update ow.orders set status = 'expired' where account_id = ${w.a.id} and status = 'pending'`;
  for (let i = 0; i < 4; i++) await w.order();
  assert.deepEqual((await w.root`select status, count(*)::int as n from ow.orders where account_id = ${w.a.id} group by 1 order by 1`).map((r) => [r.status, r.n]), [['expired', 5], ['failed', 11], ['pending', 4]]);
  await w.alive();
  await later(w);
  await w.order({}, await w.person());
  w.later(first + 24 * HOUR - MIN - w.now() - 5 * MIN); // 最早的 5 張還差幾分鐘
  await w.alive();
  await later(w);
  w.later(7 * MIN);
  for (let i = 0; i < 5; i++) await w.order();
  await w.alive();
  await later(w);
});
check('付成的不算那 20 張；失敗的後來付成，也空出一張', async (w) => {
  for (let i = 0; i < 2; i++) await w.paid();
  const all = [];
  for (let i = 0; i < 20; i++) { const o = await w.order(); await decline(w, o); all.push(o); }
  await later(w);
  assert.equal(await w.notify(w.ec.notice(w.ec.pay(all[0]!.t))), '1|OK');
  await w.order();
  await w.alive();
  await later(w);
});
check('第 20 張還沒提交時又下一張：要等，然後說稍後再試', async (w) => {
  for (let i = 0; i < 19; i++) await decline(w, await w.order());
  await w.alive();
  const [x, y] = await overlap(w.pg, 'orders', () => w.buy(), () => w.buy());
  assert.deepEqual([value(x).status, value(y).status], [200, 409]);
  assert.equal(await count(w), 20);
});
