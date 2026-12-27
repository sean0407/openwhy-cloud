// 個人發票：綠界載具或手機條碼；一張訂單最多一張；退款時作廢或折讓。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH, type Trouble } from './ecpay.ts';
import { DAY, HOUR, MIN, PRICE, orderIn, raises, suite, words, type Order, type World } from './kit.ts';

const check = suite();
type Any = Record<string, any>;
const issues = (w: World) => w.ec.invoices.size;
const row = async (w: World, o: Order) => { const r = await w.row(o); return [r.invoice, r.number]; };

check('付款後開一張：個人、沒有統編、含稅總額、綠界載具、寄到帳號的 Email；頁面看得到號碼', async (w) => {
  const o = await w.paid();
  assert.deepEqual(await row(w, o), ['todo', null]);
  assert.match(words(orderIn((await w.visit()).html, o.t.no)!), /發票：開立中/);
  await w.sweep();
  const x = w.ec.invoice(o.t)!;
  assert.deepEqual([x.amount, x.data.CarrierType, x.data.CarrierNum, x.data.CustomerIdentifier, x.data.CustomerEmail, x.data.Print, x.data.Donation], [PRICE, '1', '', '', w.a.email, '0', '0']);
  assert.match(x.data.Items[0].ItemName, /1 場/);
  assert.deepEqual(await row(w, o), ['issued', x.number]);
  assert.ok(words(orderIn((await w.visit()).html, o.t.no)!).includes(x.number));
});
check('手機條碼：格式對才能下單，送出去一字不差', async (w) => {
  const o = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' });
  await w.sweep();
  const { data } = w.ec.invoice(o.t)!;
  assert.deepEqual([data.CarrierType, data.CarrierNum], ['3', '/AB+1-.9']);
});
check('選了綠界載具又填手機條碼：以選的為準，條碼不存', async (w) => {
  const o = await w.paid({ carrier: 'ecpay', barcode: '/AB+1-.9' });
  assert.equal((await w.row(o)).barcode, null);
  await w.sweep();
  assert.equal(w.ec.invoice(o.t)!.data.CarrierType, '1');
});
check('沒付、付款失敗、模擬付款：不開', async (w) => {
  const [, b, c] = [await w.order(), await w.order(), await w.order()];
  await w.notify(w.ec.notice(w.ec.decline(b.t)));
  await w.notify(w.ec.notice(w.ec.pay(c.t), { SimulatePaid: '1' }));
  await w.sweep();
  assert.equal(w.ec.count(PATH.issue), 0);
});
check('發票服務沒有回應：付款照樣成立、場次能用；綠界開票不在付款通知裡做', async (w) => {
  w.ec.trouble(PATH.issue, 'down', 9);
  const o = await w.paid();
  assert.equal(w.ec.calls.length, 0, '通知要馬上回，不能等開票');
  await w.sweep();
  await w.open();
  await w.books(1, [[o, 'paid']]);
  assert.deepEqual(await row(w, o), ['todo', null]);
});
for (const how of ['down', 'lost', 'refuse', 'garbage', 'moved'] as Trouble[])
  check(`開票不順（${how}）：之後補開，最後剛好一張`, async (w) => {
    const o = await w.paid();
    w.ec.trouble(PATH.issue, how);
    await w.sweep();
    for (let i = 0; i < 3; i++) { w.later(HOUR); await w.sweep(); }
    assert.equal(issues(w), 1);
    assert.deepEqual(await row(w, o), ['issued', w.ec.invoice(o.t)!.number]);
  });
check('一直開不成：間隔拉長，不會每 10 分鐘都送', async (w) => {
  await w.paid();
  w.ec.trouble(PATH.issue, 'down', 99);
  for (let i = 0; i < 36; i++) { await w.sweep(); w.later(11 * MIN); }
  const n = w.ec.count(PATH.issue);
  assert.ok(n >= 4 && n <= 8, `6 小時多送了 ${n} 次`);
});
check('兩個排程同時跑：還是一張', async (w) => {
  const o = await w.paid();
  await Promise.all([w.sweep(), w.sweep(), w.sweep()]);
  assert.equal(w.ec.count(PATH.issue), 1);
  assert.equal((await row(w, o))[0], 'issued');
});
check('一張開不成，不影響另一張', async (w) => {
  const a = await w.paid(), b = await w.paid();
  w.ec.trouble(`${PATH.issue}#${a.t.no}`, 'refuse');
  await w.sweep();
  assert.deepEqual([(await row(w, a))[0], (await row(w, b))[0]], ['todo', 'issued']);
});
check('退款成立就作廢，只作廢一次；頁面寫已作廢', async (w) => {
  const o = await w.paid();
  await w.sweep();
  await w.refund(o);
  assert.match(words(orderIn((await w.visit()).html, o.t.no)!), /作廢處理中/);
  for (let i = 0; i < 2; i++) { await w.sweep(); w.later(HOUR); }
  assert.equal(w.ec.count(PATH.void), 1);
  assert.equal(w.ec.invoice(o.t)!.void, true);
  assert.equal((await row(w, o))[0], 'void');
  assert.match(words(orderIn((await w.visit()).html, o.t.no)!), /已作廢/);
});
check('退款還沒有結果：發票先不動；退款沒成功：發票照樣有效', async (w) => {
  const a = await w.paid(), b = await w.paid();
  await w.sweep();
  w.ec.trouble(PATH.act, 'down', 1);
  await w.refund(b);
  w.ec.trouble(PATH.detail, 'down', 9);
  w.later(11 * MIN);
  await w.sweep();
  assert.equal(w.ec.count(PATH.void), 0);
  w.ec.calm();
  w.ec.trouble(PATH.act, 'refuse', 1);
  await w.refund(a);
  assert.deepEqual([(await row(w, a))[0], (await w.row(a)).status], ['issued', 'paid']);
});
check('還沒開就退款：不再開', async (w) => {
  const o = await w.paid();
  await w.refund(o);
  assert.equal((await row(w, o))[0], 'none');
  await w.sweep();
  assert.equal(w.ec.count(PATH.issue), 0);
});
check('其實開好了只是沒收到回覆，接著退款：要找出那一張並作廢', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.issue, 'lost');
  await w.sweep();
  await w.refund(o);
  for (let i = 0; i < 4; i++) { w.later(HOUR); await w.sweep(); }
  assert.equal(issues(w), 1);
  assert.equal(w.ec.invoice(o.t)!.void, true);
  assert.equal((await row(w, o))[0], 'void');
});
check('送過但確定沒開成，接著退款：查清楚，不用開', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.issue, 'down');
  await w.sweep();
  await w.refund(o);
  for (let i = 0; i < 3; i++) { w.later(HOUR); await w.sweep(); }
  assert.deepEqual([issues(w), (await row(w, o))[0]], [0, 'none']);
});
check('作廢沒收到回覆：不會變成折讓，也不會一直送', async (w) => {
  const o = await w.paid();
  await w.sweep();
  await w.refund(o);
  w.ec.trouble(PATH.void, 'lost');
  for (let i = 0; i < 3; i++) { await w.sweep(); w.later(HOUR); }
  assert.deepEqual([w.ec.count(PATH.void), w.ec.count(PATH.allow), (await row(w, o))[0]], [1, 0, 'void']);
});
check('過了作廢期限（單數月 13 日）才退款：改開全額折讓，沒收到回覆也只開一次', async (w) => {
  const o = await w.paid();
  await w.sweep();
  w.ec.settle(o.t, '已關帳');
  w.until('2027-03-14T00:30:00+08:00');
  // 7 天早就過了，頁面不能退；這裡直接放成已退款，只看發票怎麼處理
  await w.root`update ow.orders set status = 'refunded', refund_at = ${new Date(w.now())}, refunded_at = ${new Date(w.now())} where trade_no = ${o.t.no}`;
  w.ec.trouble(PATH.allow, 'lost');
  for (let i = 0; i < 3; i++) { await w.sweep(); w.later(HOUR); }
  assert.deepEqual([w.ec.count(PATH.void), w.ec.invoice(o.t)!.allowances], [0, [PRICE]]);
  assert.equal((await row(w, o))[0], 'allowance');
}, { at: '2027-02-28T10:00:00+08:00' });
// 實測：已經折讓完的再折讓，回 2000035；沒折讓過的發票，剩餘可折讓是全額
for (const [name, path, how, sent] of [
  ['回 2000035，但剩餘不是 0', PATH.find, (v) => ({ ...v, IIS_Remain_Allowance_Amt: PRICE }), true],
  ...[null, undefined, '', ' ', false, []].map((x) => [`回 2000035，但剩餘是 ${JSON.stringify(x)}`, PATH.find, (v: Any) => ({ ...v, IIS_Remain_Allowance_Amt: x }), true]),
  ['剩餘是 0，但回的是別的錯誤', PATH.allow, () => ({ RtnCode: 5000004, RtnMsg: '超過可折讓金額，無法折讓' }), true],
  ['剩餘是全額，回的是別的錯誤', PATH.allow, () => ({ RtnCode: 1999999, RtnMsg: '該發票可折讓的金額已經為 0 元' }), false],
] as [string, string, (v: Any) => Any, boolean][])
  check(`折讓沒收到成功的回覆（${name}）：不當成折讓好了；看得出做成了才算，只折讓一次`, async (w) => {
    const o = await w.paid();
    await w.sweep();
    w.until('2027-03-14T00:30:00+08:00');
    await w.root`update ow.orders set status = 'refunded', refund_at = ${new Date(w.now())}, refunded_at = ${new Date(w.now())} where trade_no = ${o.t.no}`;
    if (sent) { w.ec.trouble(PATH.allow, 'lost'); await w.sweep(); w.later(4 * HOUR); }
    assert.deepEqual(w.ec.invoice(o.t)!.allowances, sent ? [PRICE] : []);
    w.ec.edit(path, how);
    const n = w.ec.count(PATH.allow);
    for (let i = 0; i < 2; i++) { await w.sweep(); w.later(4 * HOUR); }
    assert.ok(w.ec.count(PATH.allow) > n, '要真的再送過');
    assert.equal((await row(w, o))[0], 'issued');
    w.ec.edit(path);
    w.later(DAY);
    await w.sweep();
    assert.deepEqual([(await row(w, o))[0], w.ec.invoice(o.t)!.allowances, w.ec.count(PATH.void)], ['allowance', [PRICE], 0]);
  }, { at: '2027-02-28T10:00:00+08:00' });
check('期限前一刻還是作廢；11、12 月的跨年算到 1 月 13 日', async (w) => {
  const o = await w.paid();
  await w.sweep();
  w.until('2027-01-13T23:30:00+08:00');
  // 7 天早就過了，頁面不能退；這裡直接放成已退款，只看發票怎麼處理
  await w.root`update ow.orders set status = 'refunded', refund_at = ${new Date(w.now())}, refunded_at = ${new Date(w.now())} where trade_no = ${o.t.no}`;
  await w.sweep();
  assert.equal((await row(w, o))[0], 'void');
}, { at: '2026-12-30T10:00:00+08:00' });
check('發票的自訂編號就是訂單編號，重試不變', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.issue, 'refuse', 2);
  for (let i = 0; i < 4; i++) { await w.sweep(); w.later(HOUR); }
  assert.deepEqual([...new Set(w.ec.calls.filter((c) => c.path === PATH.issue).map((c) => c.ref))], [o.t.no]);
});

// ── 手機條碼開不成 ──
const CODE = '/ZZZZZZZ';
/** 發票因為條碼被拒。實測只有格式錯才會拒，不存在的照開；這是萬一遇到時的退路 */
async function wrongCode(w: World) {
  const o = await w.paid({ carrier: 'mobile', barcode: CODE });
  w.ec.spoil(CODE);
  return o;
}
check('條碼被拒、再驗證也說不存在：連續 3 次開不成就改存綠界載具，剛好一張；頁面說得清楚，下單時選的不改', async (w) => {
  const o = await wrongCode(w);
  for (let i = 0; i < 2; i++) { await w.sweep(); w.later(HOUR); }
  assert.equal(issues(w), 0);
  assert.doesNotMatch(words(orderIn((await w.visit()).html, o.t.no)!), /綠界載具/);
  for (let i = 0; i < 2; i++) { await w.sweep(); w.later(HOUR); }
  const x = w.ec.invoice(o.t)!;
  assert.deepEqual([issues(w), x.data.CarrierType, x.data.CarrierNum, x.data.CustomerEmail], [1, '1', '', w.a.email]);
  assert.deepEqual([...await row(w, o), (await w.row(o)).carrier], ['issued', x.number, 'mobile']);
  assert.match(words(orderIn((await w.visit()).html, o.t.no)!), /手機條碼.*改存綠界載具.*Email/);
  assert.match(words(orderIn((await w.visit(w.a, 'en')).html, o.t.no)!), /mobile barcode.*ECPay carrier/);
});
check('一直被拒，也問不到條碼在不在：一樣改存綠界載具', async (w) => {
  const o = await wrongCode(w);
  w.ec.treasury('down');
  for (let i = 0; i < 4; i++) { await w.sweep(); w.later(HOUR); }
  assert.equal(w.ec.invoice(o.t)?.data.CarrierType, '1');
});
check('條碼確定存在、被拒是別的原因（例如字軌用完）；或只是連不上：都不換，最後還是存進手機條碼', async (w) => {
  const a = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' }), b = await w.paid({ carrier: 'mobile', barcode: '/CD+1-.9' });
  w.ec.trouble(`${PATH.issue}#${a.t.no}`, 'refuse', 4);
  w.ec.trouble(`${PATH.issue}#${b.t.no}`, 'down', 4);
  for (let i = 0; i < 9; i++) { await w.sweep(); w.later(3 * HOUR); }
  assert.deepEqual([a, b].map((o) => w.ec.invoice(o.t)?.data.CarrierNum), ['/AB+1-.9', '/CD+1-.9']);
  assert.doesNotMatch(words(orderIn((await w.visit()).html, a.t.no)!), /綠界載具/);
});

// ── 人工處理發票 ──
check('營運改用綠界載具重開：排程馬上重開，剛好一張；剛送出的 5 分鐘內不能動；理由留紀錄', async (w) => {
  const o = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' }), go = (why = '客人說條碼停用了') => w.ops((c, at) => c`select ow.pay_invoice_ecpay(${o.t.no}, ${why}, ${at})`);
  w.ec.trouble(PATH.issue, 'refuse', 1);
  await w.sweep();
  await raises(go(), 'invoice_busy');
  w.later(6 * MIN);
  await raises(go(''), 'bad_reason');
  await go();
  await w.sweep();
  assert.deepEqual([issues(w), w.ec.invoice(o.t)!.data.CarrierType], [1, '1']);
  w.later(6 * MIN);
  await raises(go(), 'invoice_state');
  const { closings } = await w.row(o);
  assert.deepEqual(closings.map((x: { by: string; result: string; reason: string }) => [x.by, x.result, x.reason]), [['ow_test_ops', 'invoice_ecpay', '客人說條碼停用了']]);
});
check('營運在後台自己開好：記下號碼，排程不再開；之後退款，也由人記下已作廢，排程不再送', async (w) => {
  const o = await w.paid(), hand = (status: string, number: string | null, why = '後台手動處理') => w.ops((c, at) => c`select ow.pay_invoice_by_hand(${o.t.no}, ${status}, ${number}, ${number ? at : null}, ${why}, ${at})`);
  w.ec.trouble(PATH.issue, 'refuse', 99);
  await w.sweep();
  await raises(hand('issued', 'AB12345678'), 'invoice_busy');
  w.later(6 * MIN);
  await raises(hand('issued', null), 'pay_mismatch');
  await raises(hand('void', null), 'invoice_state');
  await raises(hand('none', null), 'pay_mismatch');
  await raises(hand('issued', 'AB12345678', '  '), 'bad_reason');
  assert.equal((await w.row(o)).closings.length, 0, '沒做成的不能留下紀錄');
  await hand('issued', 'AB12345678');
  assert.deepEqual(await row(w, o), ['issued', 'AB12345678']);
  const n = w.ec.count(PATH.issue);
  w.later(DAY);
  await w.sweep();
  assert.equal(w.ec.count(PATH.issue), n);
  await raises(hand('void', null), 'invoice_state');
  await w.refund(o);
  await hand('void', null);
  w.later(DAY);
  await w.sweep();
  assert.deepEqual([(await row(w, o))[0], w.ec.count(PATH.void)], ['void', 0]);
  assert.deepEqual((await w.row(o)).closings.map((x: { result: string }) => x.result), ['invoice_issued', 'invoice_void']);
});

// ── 用不到的個資 ──
const personal = async (w: World, o: Order) => { const r = await w.row(o); return [r.email, r.barcode]; };
check('發票開好而且過了 7 天退款期：手機條碼與 Email 副本清掉，帳號不受影響；還沒過的不清', async (w) => {
  const o = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' });
  await w.sweep();
  w.later(7 * DAY - HOUR);
  await w.sweep();
  assert.deepEqual(await personal(w, o), [w.a.email, '/AB+1-.9']);
  w.later(2 * HOUR);
  await w.sweep();
  assert.deepEqual(await personal(w, o), [null, null]);
  assert.equal((await row(w, o))[0], 'issued');
  assert.equal((await w.root`select email from ow.accounts where id = ${w.a.id}`)[0]!.email, w.a.email);
  assert.ok((await w.visit()).html.includes(w.a.email));
});
check('過了 7 天但發票還沒開好：留著，開好了下一次才清', async (w) => {
  const o = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' });
  w.ec.trouble(PATH.issue, 'down', 1);
  await w.sweep();
  w.ec.trouble(PATH.issue, 'down', 1);
  w.later(8 * DAY);
  await w.sweep();
  assert.deepEqual(await personal(w, o), [w.a.email, '/AB+1-.9']);
  for (let i = 0; i < 3; i++) { w.later(DAY); await w.sweep(); }
  assert.equal(w.ec.invoice(o.t)!.data.CarrierNum, '/AB+1-.9');
  assert.deepEqual(await personal(w, o), [null, null]);
});
check('退款、折讓還沒處理完：Email 留到處理完，折讓通知寄得到；處理完就清', async (w) => {
  const o = await w.paid();
  await w.sweep();
  w.until('2027-02-28T11:00:00+08:00');
  w.ec.settle(o.t, '已關帳');
  w.ec.trouble(PATH.detail, 'down', 99);
  await w.refund(o);
  w.until('2027-03-14T00:30:00+08:00');
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, (await personal(w, o))[0]], ['refunding', w.a.email]);
  w.ec.calm();
  w.later(11 * MIN);
  w.ec.trouble(PATH.allow, 'refuse', 1);
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, (await personal(w, o))[0]], ['refunded', w.a.email]);
  for (let i = 0; i < 2; i++) { w.later(HOUR); await w.sweep(); }
  assert.deepEqual([(await row(w, o))[0], (await personal(w, o))[0]], ['allowance', null]);
}, { at: '2027-02-28T10:00:00+08:00' });
check('沒付成的（失敗、逾時）：下單滿 30 天才清；待付款與已付款不受影響；別的欄位都不動', async (w) => {
  const code = { carrier: 'mobile', barcode: '/AB+1-.9' }, full = [w.a.email, '/AB+1-.9'];
  const failed = await w.order(code), expired = await w.order(code);
  await w.notify(w.ec.notice(w.ec.decline(failed.t)));
  w.later(29 * DAY);
  await w.sweep();
  assert.deepEqual([(await w.row(failed)).status, (await w.row(expired)).status], ['failed', 'expired']);
  for (const o of [failed, expired]) assert.deepEqual(await personal(w, o), full, '29 天還在');
  const before = [await w.row(failed), await w.row(expired)];
  w.later(DAY - HOUR);
  await w.sweep();
  for (const o of [failed, expired]) assert.deepEqual(await personal(w, o), full, '差一小時滿 30 天，還在');
  const pending = await w.order(code), paid = await w.paid(code);
  w.later(HOUR + MIN);
  await w.sweep();
  for (const [i, o] of [failed, expired].entries()) assert.deepEqual(await w.row(o), { ...before[i], email: null, barcode: null }, '滿 30 天');
  assert.deepEqual([(await w.row(pending)).status, (await w.row(paid)).status], ['pending', 'paid']);
  for (const o of [pending, paid]) assert.deepEqual(await personal(w, o), full);
  assert.equal((await w.root`select email from ow.accounts where id = ${w.a.id}`)[0]!.email, w.a.email);
});
