// 排程跑完的定義、綠界要求暫停、卡住清單、人工結案、記錄。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH } from './ecpay.ts';
import { BASE, DAY, HOUR, MIN, alertIn, browser, denied, formTo, forms, overlap, raises, suite, value, words, orderIn, type Order, type World } from './kit.ts';

const check = suite();
/** 退款送出去就斷線：停在處理中 */
async function stuck(w: World): Promise<Order> {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'down');
  await w.refund(o);
  assert.equal((await w.row(o)).status, 'refunding');
  return o;
}

// ── 排程 ──
check('跑完才記時間；記不進資料庫、領不到工作就不算', async (w) => {
  await w.root`update ow.pay_state set swept_at = null`;
  assert.equal((await w.sweep()).done, true);
  assert.ok(Math.abs((await w.swept())!.getTime() - w.now()) < 5000);
  await w.root`update ow.pay_state set swept_at = null`;
  const o = await w.order();
  await w.root`update ow.pay_state set swept_at = null`;
  w.ec.pay(o.t);
  w.later(11 * MIN);
  await w.root`revoke execute on function ow.pay_paid(text, integer, text, text, timestamptz, timestamptz) from ow_pay`;
  try { assert.equal((await w.sweep()).done, false); } finally { await w.root`grant execute on function ow.pay_paid(text, integer, text, text, timestamptz, timestamptz) to ow_pay`; }
  assert.equal(await w.swept(), null);
  await w.root`alter role ow_pay nologin`;
  try { assert.equal((await w.sweep()).done, false); } finally { await w.root`alter role ow_pay login`; }
  assert.equal(await w.swept(), null);
});
check('綠界整個連不上：個別問不到不算失敗，照樣算跑完，不會讓所有人都不能買', async (w) => {
  const o = await w.order();
  w.later(11 * MIN);
  w.ec.trouble(PATH.query, 'down');
  await w.root`update ow.pay_state set swept_at = null`;
  assert.equal((await w.sweep()).done, true);
  assert.ok(await w.swept());
  await w.books(0, [[o, 'pending']]);
});
check('一次排程送給綠界的要求不超過 50 個（Workers 免費方案的上限）；沒做完的下次做，也算跑完', async (w) => {
  const bill = await w.paid();
  for (let i = 0; i < 60; i++) await w.root`insert into ow.orders (account_id, email, created_at) values (${w.a.id}, ${w.a.email}, ${new Date(w.now() - HOUR)})`;
  let from = w.ec.calls.length, all = 0;
  for (let i = 0; i < 7; i++) {
    assert.equal((await w.sweep()).done, true);
    const n = w.ec.calls.length - from;
    assert.ok(n <= 50, `一次送了 ${n} 個`);
    assert.ok(w.ec.calls.slice(from).filter((c) => c.path === PATH.query).length <= 10, '待付款一次最多查 10 筆');
    if (i === 0) assert.equal((await w.row(bill)).invoice, 'issued', '查訂單不能把開發票的份用光');
    from = w.ec.calls.length;
    all += n;
    w.later(MIN);
  }
  assert.equal(new Set(w.ec.calls.filter((c) => c.path === PATH.query).map((c) => c.ref)).size, 60);
  assert.equal(all, 61);
});
check('做滿 45 秒就停手，也算跑完', async (w) => {
  const a = await w.order(), b = await w.order();
  w.later(11 * MIN);
  w.ec.trouble(PATH.query, 'hang', 1);
  const going = w.sweep();
  await w.ec.hanging();
  w.later(46_000);
  w.ec.release();
  assert.equal((await going).done, true);
  assert.equal(w.ec.count(PATH.query), 1);
  void a; void b;
});

check('待付款再多：退款、發票、回頭查失敗的，每次排程都輪得到，退款與發票先做', async (w) => {
  const late = await w.order();
  await w.notify(w.ec.notice(w.ec.decline(late.t)));
  w.ec.pay(late.t);
  w.later(13 * HOUR);
  const back = await stuck(w), bill = await w.paid();
  for (let i = 0; i < 80; i++) await w.root`insert into ow.orders (account_id, email, created_at) values (${w.a.id}, ${w.a.email}, ${new Date(w.now() - HOUR)})`;
  w.later(11 * MIN);
  const from = w.ec.calls.length;
  await w.sweep();
  assert.deepEqual([(await w.row(back)).status, (await w.row(bill)).invoice, (await w.row(late)).status], ['refunded', 'issued', 'paid']);
  const order = w.ec.calls.slice(from).map((c) => (c.path === PATH.query ? 'query' : 'first'));
  assert.ok(order.lastIndexOf('first') < order.indexOf('query'), order.join());
});
check('查待付款一直被綠界擋（403）：退款與發票照樣每次先輪到', async (w) => {
  for (let i = 0; i < 3; i++) await w.order();
  w.ec.trouble(PATH.query, '403', 99);
  w.later(11 * MIN);
  await w.sweep();
  for (let i = 0; i < 2; i++) {
    // 這時正在暫停：退款先記下來，等排程送
    const back = await w.paid(), bill = await w.paid();
    await w.refund(back);
    assert.equal((await w.row(back)).status, 'refunding');
    w.later(31 * MIN);
    await w.sweep();
    assert.deepEqual([(await w.row(back)).status, (await w.row(bill)).invoice], ['refunded', 'issued']);
  }
});

// ── 只停止下單 ──
check('暫停購買：不能下單、說得清楚；看紀錄、退款、通知、發票、排程照常', async (w) => {
  const a = await w.paid(), b = await w.order(), off = w.make({ PAY_SALES: 'off' });
  assert.deepEqual([(await w.api('GET', '/v1/pay')).body.open, (await w.api('GET', '/v1/pay', w.a, undefined, off)).body.open], [true, false]);
  // 停賣前就打開的分頁按付款
  const old = await w.visit(), late = browser(off);
  late.setCookie(old.b.cookie());
  const p = await late.submit(formTo(old.html, '/pay/buy'));
  assert.equal(p.status, 503);
  assert.match(alertIn(p.html)!, /暫停購買.*沒有扣款/);
  const { b: tab, html } = await w.visit(w.a, 'zh', off);
  assert.equal(forms(html).filter((f) => f.action === '/pay/buy').length, 0);
  assert.match(words(html), /暫停購買/);
  assert.equal((await tab.submit(formTo(orderIn(html, a.t.no)!, '/pay/refund'))).status, 200);
  const r = await off.handle(new Request(`${BASE}/pay/notify`, { method: 'POST', body: w.ec.notice(w.ec.pay(b.t)) }));
  assert.equal(await r.text(), '1|OK');
  assert.equal((await off.sweep()).done, true);
  assert.equal((await w.row(b)).invoice, 'issued');
  await w.books(1, [[a, 'refunded'], [b, 'paid']]);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 2);
});
check('暫停購買的設定寫錯：先當作暫停，其他照做，但排程不能說做完；記下變數名稱', async (w) => {
  const o = await w.paid();
  for (const v of ['OFF', 'off ', 'false', '1']) {
    let bad: ReturnType<typeof w.make> | undefined;
    const lines = await w.said(async () => { bad = w.make({ PAY_SALES: v }); });
    assert.ok(lines.some((l) => l.includes('[pay]') && l.includes('PAY_SALES')), v);
    assert.equal((await w.api('GET', '/v1/pay', w.a, undefined, bad)).body.open, false, v);
    assert.equal((await bad!.sweep()).done, false, v);
  }
  assert.equal((await w.row(o)).invoice, 'issued');
  for (const v of [undefined, '', 'on']) assert.equal((await w.make({ PAY_SALES: v }).sweep()).done, true);
});

// ── 暫停 ──
check('綠界回 403：馬上停手，發票也不送；30 分鐘內怎麼跑都不問，時間到就全部補上', async (w) => {
  const a = await w.paid();
  await w.sweep();
  const b = await w.order(), c = await w.order(), before = w.ec.calls.length;
  w.ec.pay(b.t);
  w.ec.pay(c.t);
  w.later(11 * MIN);
  w.ec.trouble(PATH.query, '403');
  assert.equal((await w.sweep()).done, true);
  assert.equal(w.ec.calls.length, before + 1);
  assert.equal(await w.notify(w.ec.notice(b.t)), '1|OK');
  for (let i = 0; i < 2; i++) { w.later(13 * MIN); assert.equal((await w.sweep()).done, true); }
  assert.equal(w.ec.calls.length, before + 1);
  w.later(5 * MIN);
  await w.sweep();
  await w.books(3, [[a, 'paid'], [b, 'paid'], [c, 'paid']]);
  await w.sweep(); // 先開發票才查訂單，所以剛查到的下一次才開
  assert.equal(w.ec.invoices.size, 3);
});
check('開發票遇到 403：一樣全部停；時間到再開，剛好一張', async (w) => {
  await w.paid();
  await w.paid();
  w.ec.trouble(PATH.issue, '403');
  await w.sweep();
  assert.equal(w.ec.calls.length, 1);
  for (let i = 0; i < 3; i++) { w.later(31 * MIN); await w.sweep(); }
  assert.equal(w.ec.invoices.size, 2);
});
check('退款時遇到 403：停在處理中，30 分鐘後由排程做完', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.detail, '403');
  await w.refund(o);
  assert.deepEqual([(await w.row(o)).status, await w.left()], ['refunding', 0]);
  w.later(11 * MIN);
  await w.sweep();
  assert.equal(w.ec.calls.length, 1);
  w.later(21 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('暫停中按退款：場次先收回、不送出去，說處理中；時間到排程做完。通知與下單照常', async (w) => {
  const o = await w.paid();
  await w.sys((tx) => tx`select ow.pay_pause(${new Date(w.now())})`);
  const p = await w.refund(o);
  assert.match(words(orderIn(p.html, o.t.no)!), /退款處理中/);
  assert.equal(w.ec.calls.length, 0);
  const next = await w.paid();
  await w.books(1, [[o, 'refunding'], [next, 'paid']]);
  w.later(31 * MIN);
  await w.sweep();
  await w.books(1, [[o, 'refunded'], [next, 'paid']]);
});

// ── 卡住清單 ──
check('卡超過 24 小時的退款與發票：回報並寫進記錄，最久的在前，只有訂單編號；沒卡住的不列', async (w) => {
  const bill = await w.paid();
  w.ec.trouble(`${PATH.issue}#${bill.t.no}`, 'refuse', 99);
  w.later(HOUR);
  const o = await stuck(w);
  w.ec.trouble(PATH.detail, 'garbage', 999);
  const fine = await w.paid();
  w.later(23 * HOUR - 10 * MIN);
  assert.deepEqual((await w.sweep()).stuck, []);
  w.later(2 * HOUR);
  let r: Awaited<ReturnType<typeof w.sweep>> | undefined;
  const lines = await w.said(async () => { r = await w.sweep(); });
  assert.deepEqual(r!.stuck.map((s) => [s.kind, s.trade_no]), [['invoice', bill.t.no], ['refund', o.t.no]]);
  const line = lines.find((l) => l.includes('[pay]') && l.includes(bill.t.no) && l.includes(o.t.no));
  assert.ok(line, lines.join('\n'));
  assert.ok(!lines.join('\n').includes(fine.t.no));
});

// ── 人工結案 ──
check('後台查到真的退了：變已退款，場次不回來，發票照常作廢，不會再送一次退款', async (w) => {
  const o = await w.paid();
  await w.sweep();
  w.ec.trouble(PATH.act, 'lost');
  await w.refund(o);
  w.later(6 * MIN);
  await w.close(o, true);
  const n = w.ec.count(PATH.act);
  w.later(11 * MIN);
  await w.sweep();
  assert.equal(w.ec.count(PATH.act), n);
  assert.equal((await w.row(o)).invoice, 'void');
  await w.books(0, [[o, 'refunded']]);
});
check('後台查到一毛都沒退：回到已付款，場次加回來、能用，排程不會再送；紀錄有時間、帳號、結果、理由', async (w) => {
  const o = await stuck(w);
  w.later(6 * MIN);
  await w.close(o, false, ' 後台顯示未退款 ');
  w.later(11 * MIN);
  await w.sweep();
  assert.equal(w.ec.count(PATH.act), 1);
  await w.books(1, [[o, 'paid']]);
  const { closings } = await w.row(o);
  assert.deepEqual([closings.length, closings[0].by, closings[0].result, closings[0].reason], [1, 'ow_test_ops', 'not_refunded', '後台顯示未退款']);
  await assert.rejects(async () => { await w.root`update ow.orders set closings = '[]' where trade_no = ${o.t.no}`; }, /append_only/);
  await w.use();
});
check('一定要說退了沒、寫理由；不是退款中的、已經結過的、沒有的訂單不能結', async (w) => {
  const o = await stuck(w), fine = await w.paid();
  w.later(6 * MIN);
  await raises(w.close(o, null), 'pay_mismatch');
  for (const why of [null, '', '  \n', '\u200b', '字'.repeat(501)]) await raises(w.close(o, true, why), 'bad_reason');
  await raises(w.close(fine, true), 'refund_state');
  await raises(w.close({ t: { ...o.t, no: 'OWNOTHERE' } }, true), 'not_found');
  await w.close(o, false);
  await raises(w.close(o, true), 'refund_state');
});
check('5 分鐘內剛送出的不能結；排程又送一次就重新算 5 分鐘', async (w) => {
  const o = await stuck(w);
  w.later(4 * MIN);
  await raises(w.close(o, false), 'refund_busy');
  w.later(7 * MIN);
  w.ec.trouble(PATH.detail, 'down');
  await w.sweep();
  await raises(w.close(o, false), 'refund_busy');
  w.later(6 * MIN);
  await w.close(o, false);
  await w.books(1, [[o, 'paid']]);
});
check('結案說沒退、還沒提交時排程剛好跑：不會把退款送出去', async (w) => {
  const o = await stuck(w);
  w.later(11 * MIN);
  const [x, y] = await overlap(w.pg, 'credits', () => w.close(o, false), () => w.sweep(), false);
  value(x);
  value(y);
  assert.equal(w.ec.count(PATH.act), 1);
  await w.books(1, [[o, 'paid']]);
});
check('排程剛領走、還沒提交時結案說沒退：要等，然後說剛送出；退款照樣做完', async (w) => {
  const o = await stuck(w);
  w.later(11 * MIN);
  const [, y] = await overlap(w.pg, 'orders', () => w.sweep(), () => w.close(o, false));
  assert.ok(!y.ok && (y.error as Error).message === 'refund_busy', JSON.stringify(y));
  await w.books(0, [[o, 'refunded']]);
});
check('兩個人同時結案、答案不同：只有先到的算', async (w) => {
  const o = await stuck(w);
  w.later(6 * MIN);
  const [x, y] = await overlap(w.pg, 'orders', () => w.close(o, false), () => w.close(o, true));
  value(x);
  assert.ok(!y.ok && (y.error as Error).message === 'refund_state');
  await w.books(1, [[o, 'paid']]);
});
check('營運身分只有卡住清單與人工處理的函式；網站與收款身分不能結案', async (w) => {
  const o = await stuck(w);
  w.later(6 * MIN);
  const fns = await w.root`select p.proname from pg_proc p where p.pronamespace = 'ow'::regnamespace and has_function_privilege('ow_ops', p.oid, 'execute') order by 1`;
  assert.deepEqual(fns.map((f) => f.proname), ['pay_close_refund', 'pay_invoice_by_hand', 'pay_invoice_ecpay', 'pay_set_auth', 'pay_stuck']);
  for (const { relname } of await w.root`select relname from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'r'`)
    assert.equal((await w.root`select has_any_column_privilege('ow_ops', ${`ow.${relname}`}, 'select,insert,update') as yes`)[0]!.yes, false, relname);
  await denied(w.sys((tx) => tx`select ow.pay_close_refund(${o.t.no}, true, 'x', ${new Date(w.now())})`), '收款身分');
  await denied(w.as(w.a, (tx) => tx`select ow.pay_close_refund(${o.t.no}, true, 'x', ${new Date(w.now())})`), '網站');
});

// ── 記錄 ──
check('查詢、退款、開發票、作廢失敗：記錄都寫得出是哪一張', async (w) => {
  const [a, b, c, d] = [await w.order(), await w.paid(), await w.paid(), await w.paid()];
  w.ec.trouble(`${PATH.issue}#${b.t.no}`, 'refuse', 9);
  await w.sweep();
  w.ec.trouble(`${PATH.query}#${a.t.no}`, 'garbage');
  w.ec.trouble(PATH.act, 'lost');
  const lines = await w.said(async () => {
    await w.refund(c);
    await w.refund(d);
    w.ec.trouble(PATH.void, 'refuse', 2); // 兩張都要作廢，誰先不一定
    w.later(11 * MIN);
    await w.sweep();
  });
  const pay = lines.filter((l) => l.includes('[pay]')).join('\n');
  for (const o of [a, b, c, d]) assert.ok(pay.includes(o.t.no), `沒有寫出 ${o.t.no}：\n${pay}`);
});
check('外面送來的編號不照抄：寫「沒有這張訂單，或資料對不上」', async (w) => {
  const o = await w.order(), t = w.ec.pay({ ...o.t, no: 'EVILORDER123' });
  const lines = await w.said(async () => { assert.equal(await w.notify(w.ec.notice(t)), '0|Error'); });
  assert.ok(lines.some((l) => l.includes('[pay]') && l.includes('沒有這張訂單，或資料對不上')), lines.join('\n'));
  assert.ok(!lines.join('\n').includes('EVILORDER123'));
});
check('付款頁出錯的記錄不含網址上的代碼、cookie 與表單內容', async (w) => {
  const { b } = await w.visit(), url = await w.link();
  const lines = await w.said(async () => {
    await w.root`alter role ow_app nologin`;
    try {
      assert.equal((await b.page()).status, 503);
      assert.equal((await w.pay.handle(new Request(url))).status, 503);
      assert.equal((await w.pay.handle(new Request(`${BASE}/pay/buy`, { method: 'POST', headers: { cookie: b.cookie() }, body: 'carrier=mobile&barcode=%2FSECRET1' }))).status, 503);
    } finally { await w.root`alter role ow_app login`; }
  });
  assert.doesNotMatch(lines.join('\n'), /SECRET1|ticket=/);
  // 代碼沒有被用掉：恢復後還能打開
  assert.equal((await w.pay.handle(new Request(url, { redirect: 'manual' }))).status, 303);
  void DAY;
});
