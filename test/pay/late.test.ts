// 退款前的補寫失敗：前一次可能已經受理，要看過訂單才能說話。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH } from './ecpay.ts';
import { alertIn, orderIn, suite, words } from './kit.ts';

const check = suite();
check('第一次退款已經受理，再按一次時補寫失敗：顯示處理中，不說沒有變動', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'down');
  await w.refund(o);
  w.flushing('down');
  const p = await w.refund(o);
  assert.equal(p.status, 200, alertIn(p.html));
  assert.doesNotMatch(words(p.html), /沒有變動|沒有扣款/);
  assert.match(words(orderIn(p.html, o.t.no)!), /退款處理中/);
  await w.books(0, [[o, 'refunding']]);
});
check('補寫失敗、訂單還是已付款：說沒有變動', async (w) => {
  const o = await w.paid();
  w.flushing('down');
  const p = await w.refund(o);
  assert.equal(p.status, 503);
  assert.match(alertIn(p.html)!, /錢和場次都沒有變動/);
  await w.books(1, [[o, 'paid']]);
});
