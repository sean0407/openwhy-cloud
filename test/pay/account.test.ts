// 刪除帳號：付款紀錄只留依法要留的欄位、切斷關聯；處理中的付款與退款仍要結清，錢不會不見。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH } from './ecpay.ts';
import { DAY, HOUR, MIN, formTo, overlap, raises, suite, value, type Order, type World } from './kit.ts';

const check = suite();
/** 這張訂單還留著哪些個資 */
const personal = async (w: World, o: Order) => { const r = await w.row(o); return [r.account_id, r.email, r.barcode]; };
const NONE = [null, null, null];
/** 整個資料庫都找不到這個人 */
async function gone(w: World) {
  for (const { relname } of await w.root`select relname from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'r'`)
    for (const { x } of await w.root.unsafe(`select t::text as x from ow.${relname} t`)) for (const who of [w.a.id, w.a.email]) assert.ok(!String(x).includes(who), `${relname} 還有這個人`);
}

check('付款、發票都做完：留下編號、金額、時間、綠界編號、發票號碼；帳號、Email、手機條碼清掉', async (w) => {
  const o = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' }), u = await w.order();
  await w.sweep();
  const before = await w.row(o);
  assert.deepEqual([before.email, before.barcode], [w.a.email, '/AB+1-.9']);
  await w.remove();
  const r = await w.row(o);
  for (const k of ['trade_no', 'amount', 'status', 'ecpay_no', 'auth_no', 'number', 'invoice']) assert.deepEqual(r[k], before[k], k);
  assert.deepEqual([r.paid_at, r.created_at], [before.paid_at, before.created_at]);
  assert.deepEqual([await personal(w, o), await personal(w, u)], [NONE, NONE]);
  await gone(w);
  assert.equal((await w.root`select 1 from ow.credits where account_id = ${w.a.id}`).length, 0);
});
check('發票還沒開就刪帳號：Email 先留著把發票開好，開好就清掉', async (w) => {
  const o = await w.paid({ carrier: 'mobile', barcode: '/AB+1-.9' });
  await w.remove();
  assert.deepEqual(await personal(w, o), [null, w.a.email, '/AB+1-.9']);
  await w.sweep();
  const x = w.ec.invoice(o.t)!;
  assert.deepEqual([x.data.CustomerEmail, x.data.CarrierNum], [w.a.email, '/AB+1-.9']);
  assert.equal((await w.row(o)).number, x.number);
  assert.deepEqual(await personal(w, o), NONE);
  await gone(w);
});
for (const how of ['通知', '排程'])
  check(`刪帳號之後付款才成功（${how}）：沒有地方加場次，錢自動全額退回，不開發票`, async (w) => {
    const o = await w.order();
    await w.remove();
    assert.deepEqual(await personal(w, o), NONE);
    w.ec.pay(o.t);
    if (how === '通知') assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
    for (let i = 0; i < 2; i++) { w.later(11 * MIN); await w.sweep(); }
    await w.books(0, [[o, 'refunded']]);
    assert.deepEqual([w.ec.invoices.size, (await w.row(o)).invoice], [0, 'none']);
    assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
    await w.books(0, [[o, 'refunded']]);
    await gone(w);
  });
check('逾時或失敗之後刪帳號，後來才查到付了：一樣退回', async (w) => {
  const o = await w.order();
  w.later(DAY + MIN);
  await w.sweep();
  await w.remove();
  w.ec.pay(o.t);
  for (let i = 0; i < 2; i++) { w.later(13 * HOUR); await w.sweep(); }
  await w.books(0, [[o, 'refunded']]);
});
check('退款處理中刪帳號：排程照樣退完、發票照樣作廢，個資都清掉', async (w) => {
  const o = await w.paid();
  await w.sweep();
  w.ec.trouble(PATH.act, 'down');
  await w.refund(o);
  await w.remove();
  for (let i = 0; i < 2; i++) { w.later(11 * MIN); await w.sweep(); }
  await w.books(0, [[o, 'refunded']]);
  assert.equal(w.ec.invoice(o.t)!.void, true);
  await gone(w);
});
check('退款處理中、發票可能開好了，這時刪帳號：找出那一張作廢，最後不留個資', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.issue, 'lost');
  await w.sweep();
  w.ec.trouble(PATH.act, 'down');
  await w.refund(o);
  await w.remove();
  for (let i = 0; i < 5; i++) { w.later(HOUR); await w.sweep(); }
  await w.books(0, [[o, 'refunded']]);
  assert.equal(w.ec.invoice(o.t)!.void, true);
  await gone(w);
});
check('等綠界回覆退款時刪帳號，接著綠界明確拒絕：場次沒有地方加，不能當作結清；留在處理中並列進卡住清單', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'refuse', 99);
  const [r] = await Promise.all([(async () => { w.ec.trouble(PATH.detail, 'hang'); const p = w.refund(o); await w.ec.hanging(); await w.remove(); w.ec.release(); return p; })()]);
  assert.ok(r.status < 500);
  assert.equal((await w.row(o)).status, 'refunding');
  w.later(25 * HOUR);
  const { stuck } = await w.sweep();
  assert.deepEqual(stuck.map((s) => s.trade_no), [o.t.no]);
  w.later(6 * MIN);
  await raises(w.close(o, false), 'account_gone');
  w.ec.calm();
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('已刪帳號、還沒退完的，營運可以結成已退', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'lost');
  await w.refund(o);
  await w.remove();
  w.later(6 * MIN);
  await w.close(o, true);
  await w.books(0, [[o, 'refunded']]);
});
check('付款正在存、還沒提交時刪帳號：刪除要等；付款算成立，發票照開，不留下孤兒場次', async (w) => {
  const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t));
  const [x, y] = await overlap(w.pg, 'credits', () => w.notify(body), () => w.remove());
  assert.equal(value(x), '1|OK');
  value(y);
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, (await w.row(o)).invoice, w.ec.invoices.size], ['paid', 'issued', 1]);
  assert.equal((await w.root`select 1 from ow.credits where account_id = ${w.a.id}`).length, 0);
  await gone(w);
});
check('刪帳號還沒提交時付款通知到了：通知要等，然後走退款，錢不會不見', async (w) => {
  const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t));
  const [x, y] = await overlap(w.pg, 'accounts', () => w.remove(), () => w.notify(body));
  value(x);
  assert.equal(value(y), '1|OK');
  assert.equal((await w.row(o)).status, 'refunding');
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('刪帳號還沒提交時按退款：不會退，也不會卡死', async (w) => {
  const o = await w.paid(), { b, html } = await w.visit(), id = (await w.row(o)).id, f = formTo(html, '/pay/buy').fields;
  const [x, y] = await overlap(w.pg, 'accounts', () => w.remove(), () => b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: f.form!, lang: 'zh', order: id } }), false);
  value(x);
  assert.ok([401, 404, 409].includes(value(y).status), String(value(y).status));
  await w.books(0, [[o, 'paid']]);
});
check('刪帳號還沒提交時下單、打開連結：都不成立，也不會卡死', async (w) => {
  await w.alive();
  const { b, html } = await w.visit(), url = await w.link();
  const [x, y] = await overlap(w.pg, 'accounts', () => w.remove(), () => Promise.all([b.submit(formTo(html, '/pay/buy')), w.pay.handle(new Request(url, { redirect: 'manual' }))]), false);
  value(x);
  assert.deepEqual(value(y).map((r) => r.status), [401, 401]);
  assert.equal((await w.root`select 1 from ow.orders where created_at > ${new Date(w.now() - HOUR)} and status = 'pending'`).length, 0);
  assert.equal((await w.root`select 1 from ow.pay_links where account_id = ${w.a.id}`).length, 0);
});
check('下單還沒提交時刪帳號：刪除要等，訂單留下但不帶個資；付款頁馬上失效', async (w) => {
  await w.alive();
  const { b, html } = await w.visit();
  const [x, y] = await overlap(w.pg, 'orders', () => b.submit(formTo(html, '/pay/buy')), () => w.remove());
  value(y);
  const f = formTo(value(x).html, /AioCheckOut/), o = { t: w.ec.checkout(f.action, f.fields) };
  assert.deepEqual(await personal(w, o), NONE);
  assert.equal((await b.page()).status, 401);
  await gone(w);
});
check('刪除帳號其他該做的不變：費用留每日總數、稽核留一筆沒有身分的刪除紀錄', async (w) => {
  const g = await w.open();
  await w.quota.allow(g.grant, 'c1', 1000);
  await w.quota.settle(g.grant, 'c1', { model: 'claude-sonnet-5-6', input: 0, output: 0, cacheRead: 5000, cacheWrite: 0, micros: 0 }, true);
  const [n] = await w.root`select coalesce(sum(micros), 0)::int as n from ow.deleted_spend`;
  const mine = await w.bench.spent(w.a);
  assert.ok(mine > 0);
  await w.remove();
  assert.equal((await w.root`select coalesce(sum(micros), 0)::int as n from ow.deleted_spend`)[0]!.n, n!.n + mine);
  assert.deepEqual({ ...(await w.root`select account_id, action from ow.audit order by id desc limit 1`)[0] }, { account_id: null, action: 'delete' });
}, { credits: 1 });
