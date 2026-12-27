// 退款：付款 7 天內、那一場完全沒用過才能全額退；和扣場、開場同時發生也不會多給或變負。寫功能的人不能改 test/pay。
// 用掉的（含還沒扣的）先算贈送的，再照付款先後算買的；輪到那一筆就算用過。
import assert from 'node:assert/strict';
import { PATH, type Trouble } from './ecpay.ts';
import { DAY, HOUR, MIN, PRICE, alertIn, forms, isApi, orderIn, overlap, raises, suite, value, words, type World } from './kit.ts';

const check = suite();
const ok = (p: { status: number; html: string }) => assert.equal(p.status, 200, alertIn(p.html) ?? words(p.html).slice(0, 200));
/** 授權隔天早上 06:01（台灣）：這之後才能取消自動關帳 */
const morning = (at: number) => new Date(Math.floor((at + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR + MIN).toISOString();
const refused = (p: { status: number; html: string }, say: RegExp) => { assert.equal(p.status, 409); assert.match(alertIn(p.html) ?? '', say); };

for (const [state, want] of [['已授權', 'N'], ['要關帳', 'EN'], ['已關帳', 'R']] as const)
  check(`綠界那邊是「${state}」：全額退回，場次收回`, async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, state);
    if (state === '要關帳') w.until(morning(o.t.at));
    assert.equal(await w.block(o), null);
    ok(await w.refund(o));
    assert.equal(w.ec.acts(), want);
    await w.books(3, [[o, 'refunded']]);
    assert.equal(await w.block(o), 'refund_state');
  }, { credits: 3 });

check('未滿 168 小時可以，超過就不行，畫面也說得出原因', async (w) => {
  const a = await w.paid();
  w.later(MIN);
  const b = await w.paid(), from = (await w.row(b)).paid_at.getTime();
  w.ec.settle(b.t, '已關帳');
  w.until(new Date(from + 168 * HOUR - 20_000).toISOString());
  assert.equal(await w.block(a), 'refund_late');
  ok(await w.refund(b));
  refused(await w.refund(a), /7 天/);
  const { html } = await w.visit(), mine = orderIn(html, a.t.no)!;
  assert.equal(forms(mine).length, 0);
  assert.match(words(mine), /7 天/);
  await w.books(1, [[a, 'paid'], [b, 'refunded']]);
});
check('7 天從綠界說的付款時間算，不是從收到通知算', async (w) => {
  const o = await w.order();
  w.ec.pay(o.t);
  w.later(2 * DAY);
  await w.notify(w.ec.notice(o.t));
  w.later(5 * DAY + MIN);
  refused(await w.refund(o), /7 天/);
  await w.books(1, [[o, 'paid']]);
});
check('用掉就不能退；不能退就不去問綠界', async (w) => {
  const o = await w.paid();
  await w.use();
  assert.equal(await w.block(o), 'refund_used');
  refused(await w.refund(o), /用過/);
  await w.books(0, [[o, 'paid']]);
  assert.equal(w.ec.count(PATH.act) + w.ec.count(PATH.detail), 0);
});
check('只用到贈送的可以退；再用一場就用到買的，不能退', async (w) => {
  const o = await w.paid();
  await w.use();
  assert.equal(await w.block(o), null);
  await w.use();
  assert.equal(await w.block(o), 'refund_used');
  await w.books(0, [[o, 'paid']]);
}, { credits: 1 });
check('買兩場才用一場：算先付款的那一筆，不看哪張先下單；只退得了後付的', async (w) => {
  const late = await w.order(), early = await w.paid();
  w.later(MIN);
  await w.notify(w.ec.notice(w.ec.pay(late.t)));
  await w.use();
  assert.deepEqual([await w.block(early), await w.block(late)], ['refund_used', null]);
  refused(await w.refund(early), /用過/);
  ok(await w.refund(late));
  await w.books(0, [[early, 'paid'], [late, 'refunded']]);
});
check('先付的已經退掉：之後用的算在後付的那一筆', async (w) => {
  const a = await w.paid();
  w.later(MIN);
  const b = await w.paid();
  ok(await w.refund(a));
  await w.use();
  assert.equal(await w.block(b), 'refund_used');
  await w.books(0, [[a, 'refunded'], [b, 'paid']]);
});
check('正在進行、還沒扣的那一場會占到這一筆：先不能退；結束而且沒扣，10 分鐘後又可以', async (w) => {
  const o = await w.paid(), g = await w.open();
  assert.equal(await w.block(o), 'refund_open');
  refused(await w.refund(o), /進行中|剛結束/);
  await w.quota.end(w.a, g.id);
  await w.bench.flush();
  assert.equal(await w.block(o), 'refund_open', '剛結束時可能還有題在途，會扣場');
  w.later(11 * MIN);
  ok(await w.refund(o));
  await w.books(0, [[o, 'refunded']]);
});
check('進行中的先占贈送的：占得下可以退', async (w) => {
  const o = await w.paid();
  const g = await w.open();
  ok(await w.refund(o));
  await w.quota.firstText(g.grant);
  await w.books(0, [[o, 'refunded']]);
}, { credits: 1 });
check('練習與準備不占場次，不影響退款', async (w) => {
  const o = await w.paid();
  await w.quota.open(w.a, crypto.randomUUID(), 'practice');
  await w.quota.open(w.a, crypto.randomUUID(), 'prep');
  ok(await w.refund(o));
  await w.books(0, [[o, 'refunded']]);
});
check('開場過了 4 小時沒結束、也沒扣：占用放掉之後可以退', async (w) => {
  const o = await w.paid();
  await w.open();
  w.later(4 * HOUR + MIN);
  assert.equal(await w.block(o), 'refund_open', '到期前送出的題可能還在途');
  w.later(10 * MIN);
  assert.equal(await w.block(o), null);
});
check('結束前送出的題，結束後才有第一個字：這段時間不能退，扣了就是用過', async (w) => {
  const o = await w.paid(), g = await w.open(), call = crypto.randomUUID();
  await w.quota.allow(g.grant, call, 1000);
  await w.quota.end(w.a, g.id);
  await w.bench.flush();
  refused(await w.refund(o), /進行中|剛結束/);
  await w.quota.settle(g.grant, call, null, true);
  assert.equal(await w.block(o), 'refund_used');
  await w.books(0, [[o, 'paid']]);
});
check('扣場還沒寫進資料庫（資料庫剛剛斷過）：退款前先補寫，不會退掉用過的', async (w) => {
  const o = await w.paid(), g = await w.open();
  w.bench.db.mode('error');
  await w.quota.firstText(g.grant);
  w.bench.db.mode('ok');
  // 拖到資料庫自己看不出來：超過 4 小時 10 分
  w.later(4 * HOUR + 15 * MIN);
  assert.equal(await w.left(), 1, '這時資料庫還不知道用過');
  refused(await w.refund(o), /用過/);
  assert.ok(w.flushed.includes(w.a.id));
  await w.books(0, [[o, 'paid']]);
});
check('扣場一直寫不進資料庫：flush 說沒清光，不能退、錢和場次都不動；寫得進去之後才知道是用過的', async (w) => {
  const o = await w.paid(), g = await w.open();
  w.bench.db.mode('error');
  try {
    await w.quota.firstText(g.grant);
    // 拖到資料庫自己看不出來：超過 4 小時 10 分
    w.later(4 * HOUR + 15 * MIN);
    const p = await w.refund(o);
    assert.equal(p.status, 503);
    assert.match(alertIn(p.html)!, /錢和場次都沒有變動/);
    await w.books(1, [[o, 'paid']]);
    assert.equal(w.ec.calls.length, 0);
    assert.equal(await w.bench.object(w.a.id).flush(), false);
  } finally { w.bench.db.mode('ok'); }
  assert.equal(await w.bench.object(w.a.id).flush(), true);
  refused(await w.refund(o), /用過/);
  await w.books(0, [[o, 'paid']]);
});
check('只有費用還沒寫進資料庫，扣場都寫好了：照樣可以退', async (w) => {
  const o = await w.paid();
  assert.equal(await w.bench.object(w.a.id).flush(), true);
  const g = await w.quota.open(w.a, crypto.randomUUID(), 'practice');
  await w.quota.allow(g.grant, 'p1', 1000);
  w.bench.db.mode('error');
  try {
    await w.quota.settle(g.grant, 'p1', { model: 'claude-sonnet-5-6', input: 0, output: 0, cacheRead: 5000, cacheWrite: 0, micros: 0 }, true);
    ok(await w.refund(o));
  } finally { w.bench.db.mode('ok'); }
  await w.books(0, [[o, 'refunded']]);
});
check('叫不到帳號物件：先不退，場次與錢都不動', async (w) => {
  const o = await w.paid();
  w.flushing('down');
  assert.equal((await w.refund(o)).status, 503);
  await w.books(1, [[o, 'paid']]);
});
check('沒付、失敗、逾時的訂單沒有東西可退', async (w) => {
  const a = await w.order(), b = await w.order();
  await w.notify(w.ec.notice(w.ec.decline(b.t)));
  for (const o of [a, b]) refused(await w.refund(o), /不能退/);
  const { b: tab, html } = await w.visit();
  for (const order of ['', 'x', crypto.randomUUID()]) {
    const f = forms(html)[0]!;
    assert.equal((await tab.submit({ ...f, action: '/pay/refund', fields: { form: f.fields.form!, lang: 'zh', order } })).status, 404);
  }
  await w.books(0, [[a, 'pending'], [b, 'failed']]);
});
check('退款後，付款成功的通知又送來、排程又跑：場次不會加回來', async (w) => {
  const o = await w.paid();
  ok(await w.refund(o));
  assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  w.later(HOUR);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});

// ── 同時發生 ──
check('退款剛收回場次、還沒提交，有人開場：開場要等，然後說場次用完', async (w) => {
  const o = await w.paid(), [r, g] = await overlap(w.pg, 'credits', () => w.refund(o), () => w.open());
  ok(value(r));
  isApi(g, 'no_interviews_left');
  await w.books(0, [[o, 'refunded']]);
});
check('剛開場、還沒提交，按了退款：退款要等，然後擋下', async (w) => {
  const o = await w.paid(), [g, r] = await overlap(w.pg, 'interviews', () => w.open(), () => w.refund(o));
  refused(value(r), /進行中|剛結束/);
  await w.quota.firstText(value(g).grant);
  await w.books(0, [[o, 'paid']]);
});
check('正在扣場、還沒提交，按了退款：退款要等，然後說用過了', async (w) => {
  const o = await w.paid(), g = await w.open(), { id } = await w.row(o);
  // 直接叫資料庫：新舊兩個帳號物件同時在的時候，程式這邊的排隊擋不住，要靠同一把鎖
  const [, r] = await overlap(w.pg, 'credits', () => w.quota.firstText(g.grant), () => w.as(w.a, (tx) => tx`select ow.pay_refund(${id}, ${new Date(w.now())})`));
  assert.ok(!r.ok && (r.error as Error).message === 'refund_used', String(r.ok || r.error));
  refused(await w.refund(o), /用過/);
  await w.books(0, [[o, 'paid']]);
});
check('同一筆按兩次，第二次在第一次提交前到：只退一次、只收回一次', async (w) => {
  const o = await w.paid(), [x, y] = await overlap(w.pg, 'credits', () => w.refund(o), () => w.refund(o));
  assert.deepEqual([value(x).status, value(y).status].sort(), [200, 409]);
  await w.books(0, [[o, 'refunded']]);
});
check('兩筆同時退，進行中的占著一筆：只退得了一筆，餘額不會變負', async (w) => {
  const a = await w.paid();
  w.later(MIN);
  const b = await w.paid(), g = await w.open();
  assert.deepEqual([await w.block(a), await w.block(b)], ['refund_open', null]);
  const [x, y] = await overlap(w.pg, 'credits', () => w.refund(b), () => w.refund(a));
  ok(value(x));
  refused(value(y), /進行中|剛結束/);
  await w.quota.firstText(g.grant);
  await w.books(0, [[a, 'paid'], [b, 'refunded']]);
});

// ── 綠界那邊不順 ──
check('等綠界回覆的時候：場次已經收回、沒有開著的交易；排程與再按一次都不會重送', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'hang');
  const going = w.refund(o);
  await w.ec.hanging();
  assert.equal((await w.row(o)).status, 'refunding');
  assert.equal(await w.left(), 0);
  assert.equal((await w.root`select 1 from pg_stat_activity where usename in ('ow_app', 'ow_pay') and state like 'idle in transaction%'`).length, 0);
  await assert.rejects(w.open(), (e: { code?: string }) => e.code === 'no_interviews_left');
  await w.sweep();
  refused(await w.refund(o), /不能退|處理中/);
  w.ec.release();
  ok(await going);
  assert.equal(w.ec.acts(), 'N');
  await w.books(0, [[o, 'refunded']]);
});
for (const how of ['down', 'lost', 'garbage', 'moved'] as Trouble[])
  check(`退款結果不明（${how}）：停在處理中，錢和場次不會都給；排程接著做完，只退一次`, async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, '已關帳');
    w.ec.trouble(PATH.act, how);
    const p = await w.refund(o), mine = words(orderIn(p.html, o.t.no)!);
    ok(p);
    assert.match(mine, /退款處理中/);
    assert.match(mine, /已收到你的退款申請/);
    assert.doesNotMatch(mine, /已收到退款|退款完成|已退款/, '會誤以為錢已經退了');
    assert.deepEqual([(await w.row(o)).status, await w.left()], ['refunding', 0]);
    for (let i = 0; i < 2; i++) { w.later(11 * MIN); await w.sweep(); }
    await w.books(0, [[o, 'refunded']]);
  });
check('明確被拒：場次加回來、能用，訂單還是已付款，說得清楚；之後可以再退', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'refuse');
  refused(await w.refund(o), /沒有成功.*場次/);
  await w.books(1, [[o, 'paid']]);
  assert.equal(await w.block(o), null);
  ok(await w.refund(o));
  await w.books(0, [[o, 'refunded']]);
});
check('取消關帳成功、下一步被拒：場次不加回來，排程做完', async (w) => {
  const o = await w.paid();
  w.ec.settle(o.t, '要關帳');
  w.until(morning(o.t.at));
  w.ec.trouble(`${PATH.act}:N`, 'refuse');
  ok(await w.refund(o));
  assert.deepEqual([(await w.row(o)).status, await w.left()], ['refunding', 0]);
  w.later(11 * MIN);
  await w.sweep();
  assert.equal(w.ec.acts(), 'ENN');
  await w.books(0, [[o, 'refunded']]);
});
check('排程接手的被拒：不知道之前送出過什麼，不能當作沒退，場次不加回來', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'down');
  await w.refund(o);
  w.ec.trouble(PATH.act, 'refuse');
  w.later(11 * MIN);
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, await w.left()], ['refunding', 0]);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('舊的一次晚回來說被拒，新的一次已經在做：不理舊的', async (w) => {
  const o = await w.paid();
  w.ec.trouble(PATH.act, 'down');
  await w.refund(o);
  const { id, tries } = await w.row(o);
  w.later(11 * MIN);
  await w.sys((tx) => tx`select * from ow.pay_next(${new Date(w.now())}, 'refund')`);
  assert.equal((await w.sys((tx) => tx`select ow.pay_refund_failed(${id}, ${tries}) as yes`))[0]!.yes, false);
  assert.deepEqual([(await w.row(o)).status, await w.left()], ['refunding', 0]);
});
check('20:15 到 20:30 綠界不收退款：先記下來，過了再送', async (w) => {
  const o = await w.paid();
  w.until('2027-01-05T12:16:00Z');
  ok(await w.refund(o));
  assert.equal(w.ec.acts(), '');
  assert.equal((await w.row(o)).status, 'refunding');
  w.until('2027-01-05T12:40:00Z');
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
}, { at: '2027-01-05T11:50:00Z' });
check('自動關帳後、授權隔天 06:00 前：不送 E，停在處理中；時間到由排程退完', async (w) => {
  const o = await w.paid();
  w.until('2027-01-05T21:00:00+08:00');
  w.ec.settle(o.t, '要關帳');
  ok(await w.refund(o));
  w.until('2027-01-06T05:50:00+08:00');
  await w.sweep();
  assert.equal(w.ec.acts(), '');
  assert.deepEqual([(await w.row(o)).status, await w.left()], ['refunding', 0]);
  w.until('2027-01-06T06:05:00+08:00');
  await w.sweep();
  assert.equal(w.ec.acts(), 'EN');
  await w.books(0, [[o, 'refunded']]);
}, { at: '2027-01-05T15:00:00+08:00' });
// 已關帳的退刷還沒實測，三種都是照文件的字樣加上實測看過的「多一筆負的」
for (const [then, whole] of [['要關帳', '已關帳'], ['要關帳', '要關帳'], ['已關帳', '已關帳']] as const)
  check(`退刷送到了但沒收到回覆，明細多一筆負的「${then}」、交易是「${whole}」：看得出已經退了，不再送任何動作`, async (w) => {
    const o = await w.paid();
    w.ec.settle(o.t, '已關帳');
    w.ec.trouble(PATH.act, 'lost');
    ok(await w.refund(o));
    o.t.close.at(-1)!.status = then;
    o.t.status = whole;
    w.later(DAY);
    for (let i = 0; i < 3; i++) { w.later(11 * MIN); await w.sweep(); }
    assert.equal(w.ec.acts(), 'R');
    await w.books(0, [[o, 'refunded']]);
  });
for (const word of ['Cancelled', 'Canceled'])
  check(`放棄送到了但沒收到回覆，明細寫 ${word}（實測與文件的拼法不同，兩種都認）：已經退了`, async (w) => {
    const o = await w.paid();
    w.ec.trouble(PATH.act, 'lost');
    ok(await w.refund(o));
    w.ec.edit(PATH.detail, (v) => ({ ...v, RtnValue: { ...v.RtnValue, Status: word } }));
    w.later(11 * MIN);
    await w.sweep();
    assert.equal(w.ec.acts(), 'N');
    await w.books(0, [[o, 'refunded']]);
  });

// ── 明細認不得、對不上 ──
type Reply = Record<string, any>;
/** 明細的樣子：交易狀態，加上每一筆關帳紀錄（金額是全額的幾倍） */
const looks = (Status: unknown, ...rows: [string, number][]) => (v: Reply): Reply => ({ ...v, RtnValue: { ...v.RtnValue, Status }, CloseData: rows.length ? rows.map(([s, n]) => ({ Status: s, Amount: n * v.RtnValue.Amount, DateTime: '2027/03/03 21:00:00' })) : {} });
const cancelled = looks('Cancelled'), T = 'To be captured', C = 'Captured', X = 'Operation canceled';
const inside = (change: Reply) => (v: Reply) => ({ ...cancelled(v), RtnValue: { ...cancelled(v).RtnValue, ...change } });
const odd: [string, (v: Reply) => Reply][] = [
  // 有錯誤就不能看其他欄位，所以都帶著「已取消」
  ['還沒付成（實測的 10000185）', () => ({ RtnCode: 10000185, RtnMsg: 'Cant not find the trade data' })],
  ['10000185，又帶著已取消', (v) => ({ ...cancelled(v), RtnCode: 10000185, RtnMsg: 'Cant not find the trade data' })],
  ['10000185，沒有說明', (v) => ({ ...cancelled(v), RtnCode: 10000185 })],
  ...['error_nopay', 'error_Stop', 'error', null, undefined].map((m): [string, (v: Reply) => Reply] => [`錯誤訊息是 ${m}`, (v) => ({ ...cancelled(v), RtnMsg: m })]),
  ['沒有交易內容', () => ({ RtnMsg: '', RtnValue: null, CloseData: {} })],
  ['沒有授權單號', inside({ TradeID: 0 })], ['沒有金額', inside({ Amount: null })], ['金額是字串', inside({ Amount: String(PRICE) })],
  ...([['是 null', null], ['沒有這一欄', undefined], ['是空字串', ''], ['是有內容的物件', { Status: T, Amount: PRICE }], ['裡面是 null', [null]], ['裡面沒有金額', [{ Status: T }]], ['裡面的金額是字串', [{ Status: T, Amount: String(PRICE) }]]] as const).map(([name, CloseData]): [string, (v: Reply) => Reply] => [`關帳紀錄${name}`, (v) => ({ ...cancelled(v), CloseData })]),
  ['銀行未授權完成', looks('Unauthorized')], ['沒看過的狀態', looks('Refunded')], ['沒有狀態', looks(undefined)], ['大小寫不同', looks('cancelled')], ['舊明細的中文狀態', looks('已取消')],
  ['已關帳，沒有紀錄', looks(C)], ['已取消，還有關帳紀錄', looks('Cancelled', [C, 1])], ['已授權，還有要關帳的紀錄', looks('Authorized', [T, 1])], ['交易與紀錄不一致', looks(C, [T, 1])], ['紀錄是沒看過的字', looks(C, ['Settled', 1])],
  ['已關帳兩筆都是正的', looks(C, [C, 1], [C, 1])], ['退刷兩筆', looks(C, [C, 1], [T, -1], [T, -1])], ['只有負的', looks(C, [C, -1])], ['負的在前面', looks(C, [C, -1], [C, 1])], ['退刷那一筆被取消', looks(C, [C, 1], [X, -1])],
  // 實測看過，是有人在後台退刷；結帳後會變怎樣還不知道，先給人看
  ['還沒關帳就被退刷', looks(T, [T, 1], [T, -1])],
];
for (const [name, how] of odd)
  check(`明細認不得（${name}）：不猜，不送任何動作，不當成已退也不當成沒退；看得懂了再退`, async (w) => {
    const o = await w.paid();
    w.ec.edit(PATH.detail, how);
    const lines = await w.said(async () => ok(await w.refund(o)));
    assert.ok(lines.some((l) => l.includes(o.t.no) && /detail_(missing|unreadable|unknown_state)/.test(l)), lines.join('\n'));
    w.later(11 * MIN);
    assert.deepEqual((await w.sweep()).stuck, []);
    assert.equal(w.ec.acts(), '');
    await w.books(0, [[o, 'refunding']]);
    w.ec.edit(PATH.detail);
    w.later(11 * MIN);
    await w.sweep();
    assert.equal(w.ec.acts(), 'N');
    await w.books(0, [[o, 'refunded']]);
  });
const wrong: [string, string, (v: Reply) => Reply][] = [
  ['授權單號', 'detail_auth_no_differs', (v) => ({ ...v, RtnValue: { ...v.RtnValue, TradeID: v.RtnValue.TradeID + 1 } })],
  ['金額', 'detail_amount_differs', (v) => ({ ...v, RtnValue: { ...v.RtnValue, Amount: PRICE + 1 } })],
  ['授權時間', 'detail_auth_time_differs', (v) => ({ ...v, RtnValue: { ...v.RtnValue, AuthTime: '2020/01/02 06:52:00' } })],
  ['關帳紀錄的金額', 'detail_amount_differs', (v) => ({ ...looks(C, [C, 1], [T, -1])(v), CloseData: [{ Status: C, Amount: PRICE }, { Status: T, Amount: -100 }] })],
];
for (const [name, code, how] of wrong)
  for (const state of ['已授權', '已取消'])
    check(`明細的${name}和訂單對不上（${state}）：不送任何動作、不當成退完，馬上列進清單；人確認後結案`, async (w) => {
      const o = await w.paid();
      o.t.status = state;
      w.ec.edit(PATH.detail, how);
      const lines = await w.said(async () => ok(await w.refund(o)));
      assert.ok(lines.some((l) => l.includes(o.t.no) && l.includes(code)), lines.join('\n'));
      assert.deepEqual((await w.sweep()).stuck.map((s) => [s.kind, s.trade_no]), [['auth', o.t.no]]);
      w.later(11 * MIN);
      await w.sweep();
      assert.equal(w.ec.acts(), '');
      await w.books(0, [[o, 'refunding']]);
      w.later(6 * MIN);
      await w.close(o, true);
      assert.equal((await w.row(o)).status, 'refunded');
    });
for (const [name, , how] of [...wrong.slice(1), ['授權時間看不懂', '', (v: Reply) => ({ ...v, RtnValue: { ...v.RtnValue, AuthTime: '' } })] as const])
  check(`訂單沒有授權單號，明細的${name}不對：不能把明細的單號存起來；對得上之後才補、才退`, async (w) => {
    const o = await noAuth(w);
    w.ec.edit(PATH.detail, how);
    ok(await w.refund(o));
    w.later(11 * MIN);
    await w.sweep();
    assert.deepEqual([(await w.row(o)).auth_no, (await w.row(o)).status, w.ec.acts()], [null, 'refunding', '']);
    w.ec.edit(PATH.detail);
    w.later(11 * MIN);
    await w.sweep();
    assert.equal((await w.row(o)).auth_no, String(o.t.auth));
    await w.books(0, [[o, 'refunded']]);
  });

// ── 沒有授權單號 ──
/** 靠查詢成立、綠界沒給授權單號 */
async function noAuth(w: World) {
  const o = await w.order();
  w.ec.bare();
  w.ec.pay(o.t);
  w.later(11 * MIN);
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, (await w.row(o)).auth_no], ['paid', null]);
  return o;
}
check('沒有授權單號的訂單：退款看明細時補上，照樣全額退回', async (w) => {
  const o = await noAuth(w);
  ok(await w.refund(o));
  assert.equal(w.ec.count(PATH.detail), 1);
  assert.equal((await w.row(o)).auth_no, String(o.t.auth));
  await w.books(0, [[o, 'refunded']]);
});
check('一時要不到授權單號：收下退款、停在處理中，沒送過任何動作；之後要到就由排程退完', async (w) => {
  const o = await noAuth(w);
  w.ec.trouble(PATH.detail, 'refuse', 2);
  const p = await w.refund(o);
  ok(p);
  assert.match(words(orderIn(p.html, o.t.no)!), /退款處理中/);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual([(await w.row(o)).status, await w.left(), w.ec.acts()], ['refunding', 0, '']);
    w.later(11 * MIN);
    await w.sweep();
  }
  await w.books(0, [[o, 'refunded']]);
});
check('退款處理中才到的通知：先補上授權單號，排程照樣退完', async (w) => {
  const o = await noAuth(w);
  w.ec.trouble(PATH.detail, 'refuse');
  await w.refund(o);
  assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  assert.equal((await w.row(o)).auth_no, String(o.t.auth));
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('一直要不到：1 小時後列進清單通知人；人補上授權單號，查得到明細時排程就退完；誰補的、理由留紀錄', async (w) => {
  const o = await noAuth(w);
  w.ec.trouble(PATH.detail, 'refuse', 99);
  await w.refund(o);
  w.later(50 * MIN);
  assert.deepEqual((await w.sweep()).stuck, []);
  w.later(11 * MIN);
  assert.deepEqual((await w.sweep()).stuck.map((s) => [s.kind, s.trade_no]), [['auth', o.t.no]]);
  for (const bad of ['', 'abc', '1234567890123']) await raises(w.setAuth(o, bad), 'pay_mismatch');
  await raises(w.setAuth(o, String(o.t.auth), ' '), 'bad_reason');
  await w.setAuth(o, String(o.t.auth));
  const { closings } = await w.row(o);
  assert.deepEqual([closings.length, closings[0].by, closings[0].result, closings[0].reason], [1, 'ow_test_ops', 'auth_no', '後台查到的']);
  w.ec.calm();
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('一直要不到，人在後台直接退了：結案就好，之後不再送', async (w) => {
  const o = await noAuth(w);
  w.ec.trouble(PATH.detail, 'refuse', 99);
  await w.refund(o);
  w.later(6 * MIN);
  await w.close(o, true);
  w.later(11 * MIN);
  await w.sweep();
  assert.deepEqual([w.ec.acts(), (await w.row(o)).status, await w.left()], ['', 'refunded', 0]);
});
check('退款按鈕：先說清楚會怎樣再確定；沒有腳本也能用', async (w: World) => {
  const o = await w.paid(), { html } = await w.visit(), mine = orderIn(html, o.t.no)!;
  assert.match(mine, /<details[\s\S]*<summary[^>]*>\s*退款\s*<\/summary>[\s\S]*<form/);
  assert.match(forms(mine)[0]!.html, /<button[^>]*>\s*確定退款\s*<\/button>/);
  for (const x of ['NT$129', '信用卡', '收回']) assert.ok(words(mine).includes(x), x);
});
