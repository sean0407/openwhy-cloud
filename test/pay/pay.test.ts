// 下單、付款通知、排程補查。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { form, signed, PATH, type Fields } from './ecpay.ts';
import { DAY, HOUR, MIN, PRICE, alertIn, denied, formTo, overlap, suite, value, words, type World } from './kit.ts';

const check = suite();

// ── 下單 ──
check('下單：送去綠界的是 NT$129、1 場、一次付清；付款前沒有場次', async (w) => {
  const o = await w.order(), other = await w.order();
  assert.equal(o.t.amount, PRICE);
  assert.match(o.t.fields.ItemName!, /1 場/);
  for (const k of ['CreditInstallment', 'PeriodAmount', 'InstallmentAmount']) assert.ok(!(k in o.t.fields), `不是一次付清：${k}`);
  assert.notEqual(o.t.no, other.t.no);
  await w.books(0, [[o, 'pending'], [other, 'pending']]);
});
check('瀏覽器另外送金額、場數、帳號、狀態：一律不看', async (w) => {
  const other = await w.person(), o = await w.order({ amount: '1', credits: '99', account_id: other.id, status: 'paid', TotalAmount: '1', email: 'x@example.com' });
  const row = await w.row(o);
  assert.deepEqual([o.t.amount, row.amount, row.account_id, row.status, row.email], [PRICE, PRICE, w.a.id, 'pending', w.a.email]);
});
check('發票存到哪裡只收兩種；手機條碼格式不對不成立訂單', async (w) => {
  await w.alive();
  for (const change of [{ carrier: '' }, { carrier: 'donate' }, { carrier: 'mobile' }, { carrier: 'mobile', barcode: 'ABC1234' }, { carrier: 'mobile', barcode: '/abc1234' }, { carrier: 'mobile', barcode: '/ABC12345' }] as Fields[]) {
    const p = await w.buy(change);
    assert.equal(p.status, 400, JSON.stringify(change));
    assert.ok(alertIn(p.html));
  }
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 0);
});
check('手機條碼不存在：付款前就擋，說得清楚，填的留著，不成立訂單；改對了就能買', async (w) => {
  await w.alive();
  w.ec.noBarcode('/ZZZZZZZ');
  const p = await w.buy({ carrier: 'mobile', barcode: '/ZZZZZZZ' });
  assert.equal(p.status, 400);
  assert.match(alertIn(p.html)!, /查不到這個手機條碼/);
  assert.equal(formTo(p.html, '/pay/buy').fields.barcode, '/ZZZZZZZ');
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 0);
  const o = await w.order({ carrier: 'mobile', barcode: '/AB+1-.9' });
  assert.equal((await w.row(o)).barcode, '/AB+1-.9');
  assert.equal(w.ec.count(PATH.code), 2);
});
check('手機條碼確認不了（連不上、財政部維護、看不懂）：先擋下，中英文都說稍後再試或改選綠界載具，填的留著，不成立訂單；改選綠界載具馬上能買', async (w) => {
  await w.alive();
  const code = '/QW+1-.9', mobile = { carrier: 'mobile', barcode: code }, odd = (v: Record<string, unknown>) => () => w.ec.edit(PATH.code, () => v);
  const cases: [string, () => unknown][] = [
    ['財政部維護', () => w.ec.treasury('down')], ...(['down', 'garbage', 'refuse', 'lost'] as const).map((how): [string, () => unknown] => [how, () => w.ec.trouble(PATH.code, how, 2)]),
    ['格式錯的代碼', odd({ RtnCode: 2019001, RtnMsg: `手機條碼為8碼 ${code}`, IsExist: null })], ['沒有 IsExist', odd({ RtnCode: 1, RtnMsg: '' })], ['IsExist 是別的字', odd({ RtnCode: 1, RtnMsg: '', IsExist: code })],
    ['沒做成又說存在', odd({ RtnCode: 9000001, RtnMsg: '', IsExist: 'Y' })], ['沒做成又說不存在', odd({ RtnCode: 9000001, RtnMsg: '', IsExist: 'N' })],
  ];
  for (const [name, start] of cases) {
    const who = await w.person();
    start();
    const lines = await w.said(async () => {
      const p = await w.buy(mobile, who), en = await w.buy(mobile, who, 'en');
      assert.deepEqual([p.status, en.status], [503, 503], name);
      assert.match(alertIn(p.html)!, /沒辦法確認這個手機條碼.*沒有扣款.*稍後再試.*綠界載具/, name);
      assert.doesNotMatch(alertIn(p.html)!, /查不到/, '不是說條碼不存在');
      assert.match(alertIn(en.html)!, /cannot check this mobile barcode.*not been charged.*try again later.*ECPay carrier/i, name);
      for (const x of [p, en]) assert.equal(formTo(x.html, '/pay/buy').fields.barcode, code, '填的要留著');
    });
    // 記得出原因，只有固定的代碼
    assert.equal(lines.filter((l) => /^\[pay\] buy .*手機條碼 [a-z_0-9]+$/.test(l)).length, 2, `${name}：${lines.join('\n')}`);
    assert.ok(!lines.join('\n').includes(code), `${name}：記錄裡有手機條碼`);
    assert.equal((await w.root`select 1 from ow.orders where account_id = ${who.id}`).length, 0, name);
    await w.order({ carrier: 'ecpay' }, who);
    w.ec.treasury('ok');
    w.ec.calm();
    w.ec.edit(PATH.code);
  }
  assert.deepEqual(await w.said(() => w.order(mobile)), [], '查得到就不用記');
});
check('驗證條碼時自己的資料庫出錯：一樣先擋下，不成立訂單', async (w) => {
  await w.alive();
  w.ec.trouble(PATH.code, '403');
  const { b, html } = await w.visit(w.a, 'zh', w.make({ PAY_DATABASE_URL: w.pg.url('ow_nobody') })), p = await b.submit(formTo(html, '/pay/buy'), { carrier: 'mobile', barcode: '/AB+1-.9' });
  assert.equal(p.status, 503);
  assert.match(alertIn(p.html)!, /沒辦法確認這個手機條碼/);
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 0);
});
check('格式不對、選綠界載具：不去問條碼', async (w) => {
  await w.alive();
  assert.equal((await w.buy({ carrier: 'mobile', barcode: '/abc' })).status, 400);
  await w.order({ carrier: 'ecpay', barcode: '/AB+1-.9' });
  assert.equal(w.ec.count(PATH.code), 0);
});
check('Email 超過 80 字：下單時就擋，不會付了錢才開不出發票', async (w) => {
  await w.alive();
  const p = await w.buy();
  assert.equal(p.status, 409);
  assert.match(alertIn(p.html)!, /Email/);
}, { email: `${'a'.repeat(69)}@example.com` });
check('Email 剛好 80 字可以', async (w) => { await w.order(); }, { email: `${'b'.repeat(68)}@example.com` });
check('排程從來沒跑過、超過 60 分鐘沒跑完：不能下單，說得清楚，也不留下訂單；跑完一次就可以', async (w) => {
  const stopped = async () => {
    const p = await w.buy();
    assert.equal(p.status, 503);
    assert.match(alertIn(p.html)!, /付款暫時不能使用/);
    assert.match(alertIn(p.html)!, /沒有扣款/);
  };
  await w.root`update ow.pay_state set swept_at = null`;
  await stopped();
  await w.alive();
  w.later(61 * MIN);
  await stopped();
  assert.equal((await w.root`select 1 from ow.orders where account_id = ${w.a.id}`).length, 0);
  assert.equal((await w.sweep()).done, true);
  assert.equal((await w.buy()).status, 200);
});
check('排程停了：付款通知、看訂單照常', async (w) => {
  const o = await w.order();
  w.later(3 * HOUR);
  assert.equal(await w.notify(w.ec.notice(w.ec.pay(o.t))), '1|OK');
  await w.books(1, [[o, 'paid']]);
  assert.equal((await w.api('GET', '/v1/pay')).body.orders[0].status, 'paid');
});

// ── 通知 ──
check('同一個通知再送 4 次：每次都回 1|OK，只加一場', async (w) => {
  const o = await w.paid();
  for (let i = 0; i < 4; i++) assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  await w.books(1, [[o, 'paid']]);
});
check('第一個通知還沒存好，第二個就到：只加一場，兩個都回 1|OK', async (w) => {
  const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t));
  assert.deepEqual((await overlap(w.pg, 'credits', () => w.notify(body), () => w.notify(body))).map(value), ['1|OK', '1|OK']);
  await w.books(1, [[o, 'paid']]);
});
check('通知存到一半，排程剛好也查到已付款：只加一場', async (w) => {
  const o = await w.order();
  w.later(11 * MIN);
  const body = w.ec.notice(w.ec.pay(o.t));
  await overlap(w.pg, 'credits', () => w.notify(body), () => w.sweep(), false);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(1, [[o, 'paid']]);
});
check('竄改或偽造的通知：全部不收，訂單與場次不變，也不說原因', async (w) => {
  const o = await w.order(), theirs = await w.order({}, await w.person());
  w.ec.pay(o.t);
  const news = w.ec.news(o.t), good = signed(news), no = async (what: string, body: string) => assert.equal(await w.notify(body), '0|Error', what);
  await no('改金額沒重簽', form({ ...good, TradeAmt: '1' }));
  await no('沒有檢查碼', form(news));
  await no('檢查碼小寫', form({ ...good, CheckMacValue: good.CheckMacValue!.toLowerCase() }));
  await no('內容全對，只有檢查碼錯一碼', form({ ...good, CheckMacValue: (good.CheckMacValue![0] === 'A' ? 'B' : 'A') + good.CheckMacValue!.slice(1) }));
  await no('檢查碼空白', form({ ...good, CheckMacValue: '' }));
  await no('別的商店', form(signed({ ...news, MerchantID: '9999999' })));
  await no('同一格送兩次', `${form(good)}&TradeAmt=1`);
  await no('沒有這張訂單', form(signed({ ...news, MerchantTradeNo: 'OWNOTHERE' })));
  await no('空的', '');
  await no('太長', `${form(good)}&x=${'x'.repeat(30_000)}`);
  // 就算簽章對，金額、付款時間、編號不對也不收
  for (const more of [{ TradeAmt: '1' }, { TradeAmt: '129.5' }, { TradeAmt: '' }, { PaymentDate: '' }, { PaymentDate: '2026/13/99 00:00:00' }, { TradeNo: '' }] as Fields[]) await no(JSON.stringify(more), form(signed({ ...news, ...more })));
  await w.books(0, [[o, 'pending'], [theirs, 'pending']]);
  assert.equal(await w.notify(form(good)), '1|OK');
  // 成立後又來一個綠界編號不同的：不收
  await no('同一張訂單換了綠界編號', form(signed({ ...news, TradeNo: 'OTHER123' })));
  await w.books(1, [[o, 'paid'], [theirs, 'pending']]);
});
check('把自己付過的通知改成別人的訂單：不收；一筆綠界交易不能成立兩張訂單', async (w) => {
  const a = await w.paid(), b = await w.order();
  assert.equal(await w.notify(form(signed({ ...w.ec.news(a.t), MerchantTradeNo: b.t.no }))), '0|Error');
  await w.books(1, [[a, 'paid'], [b, 'pending']]);
});
check('模擬付款（SimulatePaid=1）：回 1|OK，但不加場次', async (w) => {
  const o = await w.order();
  assert.equal(await w.notify(w.ec.notice(w.ec.pay(o.t), { SimulatePaid: '1' })), '1|OK');
  await w.books(0, [[o, 'pending']]);
});
check('付款失敗：不加場次；結果未定的代碼不算失敗也不算成功', async (w) => {
  const [a, b] = [await w.order(), await w.order()];
  assert.equal(await w.notify(w.ec.notice(w.ec.decline(a.t))), '1|OK');
  assert.equal(await w.notify(w.ec.notice(b.t, { RtnCode: '10300066' })), '1|OK');
  await w.books(0, [[a, 'failed'], [b, 'pending']]);
});
check('失敗之後又成功：以成功為準；成功之後才到的失敗：不改', async (w) => {
  const o = await w.order();
  await w.notify(w.ec.notice(w.ec.decline(o.t)));
  await w.notify(w.ec.notice(w.ec.pay(o.t)));
  await w.books(1, [[o, 'paid']]);
  await w.notify(w.ec.notice(o.t, { RtnCode: '10100248' }));
  await w.books(1, [[o, 'paid']]);
});
check('存不進資料庫：不回 1|OK，綠界再送時補上', async (w) => {
  const o = await w.order(), body = w.ec.notice(w.ec.pay(o.t));
  await w.root`alter role ow_pay nologin`;
  try { assert.ok(!(await w.notify(body)).includes('1|OK')); } finally { await w.root`alter role ow_pay login`; }
  await w.books(0, [[o, 'pending']]);
  assert.equal(await w.notify(body), '1|OK');
  await w.books(1, [[o, 'paid']]);
});
check('下單後帳號被停用：錢收了，場次照加', async (w) => {
  const o = await w.order();
  await w.bench.disable(w.a.id);
  assert.equal(await w.notify(w.ec.notice(w.ec.pay(o.t))), '1|OK');
  await w.books(1, [[o, 'paid']]);
});
check('付款加的場次真的能開場；用完就不能再開', async (w) => {
  await w.paid();
  await w.use();
  assert.equal(await w.left(), 0);
  await assert.rejects(w.open(), (e: { code?: string }) => e.code === 'no_interviews_left');
});

// ── 沒收到通知 ──
check('待付款愈久查得愈慢：下單一小時內每 10 分鐘，之後每小時', async (w) => {
  await w.order();
  for (let i = 0; i < 24; i++) { w.later(11 * MIN); await w.sweep(); }
  const n = w.ec.count(PATH.query);
  assert.ok(n >= 7 && n <= 10, `4 個多小時問了 ${n} 次`);
});
check('通知沒收到：10 分鐘內不查；之後查到已付款就加場次，付款時間用綠界的；通知再到也不重複加', async (w) => {
  const o = await w.order();
  w.ec.pay(o.t);
  w.later(5 * MIN);
  await w.sweep();
  assert.equal(w.ec.count(PATH.query), 0);
  w.later(6 * MIN);
  assert.equal((await w.sweep()).done, true);
  await w.books(1, [[o, 'paid']]);
  assert.ok(Math.abs((await w.row(o)).paid_at.getTime() - o.t.at) < 1000);
  assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  await w.books(1, [[o, 'paid']]);
});
check('付到一半關掉：沒有場次；兩次查詢至少隔 10 分鐘；過了一天算逾時，之後 12 小時才再查一次，滿 7 天就不查', async (w) => {
  const o = await w.order(), asked = () => w.ec.count(PATH.query);
  w.later(11 * MIN);
  await w.sweep();
  w.later(5 * MIN);
  await w.sweep();
  assert.equal(asked(), 1);
  await w.books(0, [[o, 'pending']]);
  w.later(DAY);
  await w.sweep();
  await w.books(0, [[o, 'expired']]);
  const n = asked();
  w.later(11 * HOUR);
  await w.sweep();
  assert.equal(asked(), n);
  w.later(2 * HOUR);
  await w.sweep();
  assert.equal(asked(), n + 1);
  w.later(7 * DAY);
  await w.sweep();
  assert.equal(asked(), n + 1);
});
check('失敗、逾時的其實付了：回頭查的時候補上', async (w) => {
  const a = await w.order(), b = await w.order();
  await w.notify(w.ec.notice(w.ec.decline(a.t)));
  w.later(DAY + MIN);
  await w.sweep();
  await w.books(0, [[a, 'failed'], [b, 'expired']]);
  w.ec.pay(a.t);
  w.ec.pay(b.t);
  w.later(13 * HOUR);
  await w.sweep();
  await w.books(2, [[a, 'paid'], [b, 'paid']]);
});
check('回頭查失敗的，排在退款與待付款後面', async (w) => {
  const old = await w.order(), gone = await w.paid();
  await w.notify(w.ec.notice(w.ec.decline(old.t)));
  w.ec.trouble(PATH.act, 'down');
  await w.refund(gone);
  w.later(13 * HOUR);
  const fresh = await w.order();
  w.later(11 * MIN);
  const from = w.ec.calls.length;
  await w.sweep();
  assert.deepEqual([...new Set(w.ec.calls.slice(from).filter((c) => !c.path.startsWith('/B2C')).map((c) => (c.path === PATH.query ? c.ref : 'refund')))], ['refund', fresh.t.no, old.t.no]);
});
/** 一個帳號 n 張失敗的，都過了 12 小時、還沒回頭查過；older：再早幾分鐘下單 */
async function lates(w: World, who: World['a'], n: number, older: number) {
  const nos: string[] = [];
  for (let i = 0; i < n; i++) nos.push((await w.root`insert into ow.orders (account_id, email, status, created_at) values (${who.id}, ${who.email}, 'failed', ${new Date(w.now() - 13 * HOUR - (older + i) * MIN)}) returning trade_no`)[0]!.trade_no);
  return nos;
}
/** 領 n 張 late 的工作，看輪到誰 */
async function turns(w: World, n: number, owner: Record<string, string>) {
  let out = '';
  for (let i = 0; i < n; i++) out += owner[(await w.sys((tx) => tx`select trade_no from ow.pay_next(${new Date(w.now() + i)}, 'late')`))[0]?.trade_no] ?? '-';
  return out;
}
const mark = (...all: [string, string[]][]) => Object.fromEntries(all.flatMap(([k, nos]) => nos.map((no) => [no, k])));
check('回頭查失敗的按帳號輪流：一個人再多張、再早，也不會讓別人等；每張都輪得到', async (w) => {
  const b = await w.person(), c = await w.person();
  const owner = mark(['a', await lates(w, w.a, 8, 100)], ['b', await lates(w, b, 2, 10)], ['c', await lates(w, c, 1, 0)]);
  const got = await turns(w, 12, owner);
  assert.deepEqual([...got.slice(0, 3)].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...got.slice(3, 5)].sort(), ['a', 'b']);
  assert.equal(got.slice(5), 'aaaaaa-');
  // 隔一輪：上次最早輪到的帳號先
  w.later(13 * HOUR);
  assert.deepEqual([...(await turns(w, 3, owner))].sort(), ['a', 'b', 'c']);
});
check('已刪除的帳號合起來算一個，輪流時不會占滿', async (w) => {
  const gone = [];
  for (let i = 0; i < 4; i++) { const p = await w.person(); gone.push(...await lates(w, p, 1, 100)); await w.remove(p); }
  const owner = mark(['x', gone], ['a', await lates(w, w.a, 2, 0)]);
  const got = await turns(w, 7, owner);
  assert.deepEqual([[...got.slice(0, 2)].sort(), [...got.slice(2, 4)].sort(), got.slice(4)], [['a', 'x'], ['a', 'x'], 'xx-']);
});
// ── 授權單號（退款時和明細核對）：查詢訂單實測會回，沒回也要能用 ──
check('查詢的回覆有授權單號就存起來', async (w) => {
  const o = await w.order();
  w.ec.pay(o.t);
  w.later(11 * MIN);
  await w.sweep();
  assert.equal((await w.row(o)).auth_no, String(o.t.auth));
  await w.books(1, [[o, 'paid']]);
});
check('查詢的回覆沒有授權單號：晚到的通知要補上，不多加場次；補過就不能再被改掉', async (w) => {
  const o = await w.order();
  w.ec.bare();
  w.ec.pay(o.t);
  w.later(11 * MIN);
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, (await w.row(o)).auth_no], ['paid', null]);
  // 沒有驗證過的不能拿來補
  assert.equal(await w.notify(form({ ...signed(w.ec.news(o.t)), gwsr: '777' })), '0|Error');
  assert.equal((await w.row(o)).auth_no, null);
  assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  assert.equal((await w.row(o)).auth_no, String(o.t.auth));
  assert.equal(await w.notify(w.ec.notice(o.t, { gwsr: '777' })), '1|OK');
  assert.equal((await w.row(o)).auth_no, String(o.t.auth));
  await w.books(1, [[o, 'paid']]);
});

check('查到沒有成立：算失敗，不加場次', async (w) => {
  const o = await w.order();
  w.ec.decline(o.t);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'failed']]);
});
check('查詢的回覆被改過、金額或訂單不符、狀態看不懂：不加場次；之後正常的回覆才加', async (w) => {
  const o = await w.order();
  w.ec.pay(o.t);
  for (const [f, forged] of [[{ TradeAmt: '1' }, true], [{ TradeAmt: '1' }, false], [{ MerchantTradeNo: 'OTHER1' }, false], [{ MerchantID: '9999999' }, false], [{ TradeStatus: '99' }, false], [{ PaymentDate: '' }, false]] as const) {
    w.ec.twist(f as unknown as Fields, forged);
    w.later(HOUR + MIN);
    assert.equal((await w.sweep()).done, true, '一筆對不起來，不能讓所有人都不能買');
    await w.books(0, [[o, 'pending']]);
  }
  w.ec.twist({});
  w.later(HOUR + MIN);
  await w.sweep();
  await w.books(1, [[o, 'paid']]);
});
check('查詢的回覆說已付款、其他都對，但沒有正確簽章：不加場次', async (w) => {
  const o = await w.order(), news = w.ec.news(o.t);
  w.ec.twist({ TradeStatus: '1', PaymentDate: news.PaymentDate!, PaymentType: news.PaymentType! }, true);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'pending']]);
});
check('一筆查不到，不影響另一筆；下次再補上；不跟著轉址走', async (w) => {
  const a = await w.order(), b = await w.order(), c = await w.order();
  for (const o of [a, b, c]) w.ec.pay(o.t);
  w.ec.trouble(`${PATH.query}#${a.t.no}`, 'garbage');
  w.ec.trouble(`${PATH.query}#${b.t.no}`, 'moved');
  w.later(11 * MIN);
  await w.sweep();
  await w.books(1, [[a, 'pending'], [b, 'pending'], [c, 'paid']]);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(3, [[a, 'paid'], [b, 'paid'], [c, 'paid']]);
});
check('等綠界回覆時不佔住資料庫：照樣能開場、照樣收通知，沒有開著的交易', async (w) => {
  const o = await w.order();
  w.ec.pay(o.t);
  w.later(11 * MIN);
  w.ec.trouble(PATH.query, 'hang');
  const sweeping = w.sweep();
  await w.ec.hanging();
  assert.equal((await w.root`select 1 from pg_stat_activity where usename = 'ow_pay' and state like 'idle in transaction%'`).length, 0, '等的時候開著交易');
  await w.open();
  assert.equal(await w.notify(w.ec.notice(o.t)), '1|OK');
  w.ec.release();
  await sweeping;
  await w.books(2, [[o, 'paid']]);
}, { credits: 1 });

// ── 權限 ──
check('網站身分加不了場次、改不了訂單與發票，也不能執行會寫付款結果的函式', async (w) => {
  const o = await w.paid(), { id } = await w.row(o), at = new Date(w.now());
  const no = (what: string, f: Parameters<typeof w.as>[1]) => denied(w.as(w.a, f), what);
  await no('加場次', (tx) => tx`insert into ow.credits (account_id, delta) values (${w.a.id}, 1)`);
  await no('假裝是訂單加的', (tx) => tx`insert into ow.credits (account_id, delta, order_id) values (${w.a.id}, 1, ${id})`);
  await no('改訂單', (tx) => tx`update ow.orders set status = 'paid' where id = ${id}`);
  await no('新增訂單', (tx) => tx`insert into ow.orders (account_id, status) values (${w.a.id}, 'pending')`);
  await no('刪訂單', (tx) => tx`delete from ow.orders where id = ${id}`);
  await no('改發票', (tx) => tx`update ow.pay_invoices set status = 'void' where order_id = ${id}`);
  await no('看結案紀錄', (tx) => tx`select closings from ow.orders`);
  await no('看發票表', (tx) => tx`select * from ow.pay_invoices`);
  await no('看 Email', (tx) => tx`select email from ow.orders`);
  await no('看連結', (tx) => tx`select * from ow.pay_links`);
  await no('看排程狀態', (tx) => tx`select * from ow.pay_state`);
  await no('改排程狀態', (tx) => tx`update ow.pay_state set swept_at = now()`);
  for (const [what, f] of [
    ['pay_paid', (tx) => tx`select ow.pay_paid(${o.t.no}, 129, 'X1', '1', ${at}, ${at})`], ['pay_unpaid', (tx) => tx`select ow.pay_unpaid(${o.t.no}, 'failed', ${at})`],
    ['pay_next', (tx) => tx`select ow.pay_next(${at}, 'pending')`], ['pay_refunded', (tx) => tx`select ow.pay_refunded(${id}, ${at})`], ['pay_refund_failed', (tx) => tx`select ow.pay_refund_failed(${id}, 1)`],
    ['pay_invoice_next', (tx) => tx`select ow.pay_invoice_next(${at})`], ['pay_invoice_done', (tx) => tx`select ow.pay_invoice_done(${id}, 1, 'none', null, null)`],
    ['pay_swept', (tx) => tx`select ow.pay_swept(${at})`], ['pay_pause', (tx) => tx`select ow.pay_pause(${at})`], ['pay_stuck', (tx) => tx`select ow.pay_stuck(${at})`],
    ['pay_close_refund', (tx) => tx`select ow.pay_close_refund(${o.t.no}, true, 'x', ${at})`], ['pay_held', (tx) => tx`select ow.pay_held(${w.a.id}, ${at})`], ['pay_forget', (tx) => tx`select ow.pay_forget(${id})`],
    ['pay_paused', (tx) => tx`select ow.pay_paused(${at})`], ['pay_auth_bad', (tx) => tx`select ow.pay_auth_bad(${id}, 1, ${at})`], ['pay_invoice_to_ecpay', (tx) => tx`select ow.pay_invoice_to_ecpay(${id}, 0, ${at})`], ['pay_note', (tx) => tx`select ow.pay_note(${id}, 'x', 'x', ${at})`],
    ['pay_set_auth', (tx) => tx`select ow.pay_set_auth(${o.t.no}, '1', 'x', ${at})`], ['pay_invoice_ecpay', (tx) => tx`select ow.pay_invoice_ecpay(${o.t.no}, 'x', ${at})`],
    ['pay_invoice_by_hand', (tx) => tx`select ow.pay_invoice_by_hand(${o.t.no}, 'issued', 'AB12345678', ${at}, 'x', ${at})`],
    ['pay_pause_barcode', (tx) => tx`select ow.pay_pause_barcode(${at})`], ['看驗證紀錄', (tx) => tx`select * from ow.pay_barcode_checks`], ['清驗證紀錄', (tx) => tx`delete from ow.pay_barcode_checks`],
  ] as [string, Parameters<typeof w.as>[1]][]) await no(what, f);
  await denied(w.root.begin(async (tx) => { await tx`set local session authorization ow_app`; await tx`set local role ow_pay`; }), '換成收款身分');
});
check('收款身分只能執行函式：沒有任何一張表的權限，下不了單、退不了款、發不了連結', async (w) => {
  const o = await w.paid(), { id } = await w.row(o), at = new Date(w.now());
  await w.order();
  for (const { relname } of await w.root`select relname from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'r'`)
    for (const right of ['select', 'insert', 'update', 'delete']) assert.equal((await w.root`select has_table_privilege('ow_pay', ${`ow.${relname}`}, ${right}) or has_any_column_privilege('ow_pay', ${`ow.${relname}`}, ${right === 'delete' ? 'select' : right}) as yes`)[0]!.yes, false, `${relname} ${right}`);
  for (const [what, f] of [
    ['pay_start', (tx) => tx`select ow.pay_start('ecpay', null, ${at})`], ['pay_refund', (tx) => tx`select ow.pay_refund(${id}, ${at})`], ['pay_link', (tx) => tx`select ow.pay_link('x', ${at})`],
    ['pay_who', (tx) => tx`select ow.pay_who('x', ${at})`], ['delete_account', (tx) => tx`select ow.delete_account()`], ['pay_close_refund', (tx) => tx`select ow.pay_close_refund(${o.t.no}, true, 'x', ${at})`],
    ['pay_set_auth', (tx) => tx`select ow.pay_set_auth(${o.t.no}, '1', 'x', ${at})`], ['pay_invoice_by_hand', (tx) => tx`select ow.pay_invoice_by_hand(${o.t.no}, 'issued', 'AB12345678', ${at}, 'x', ${at})`],
    ['pay_invoice_ecpay', (tx) => tx`select ow.pay_invoice_ecpay(${o.t.no}, 'x', ${at})`], ['pay_check_barcode', (tx) => tx`select ow.pay_check_barcode(${at})`],
  ] as [string, Parameters<typeof w.sys>[0]][]) await denied(w.sys(f), what);
  const next = await w.sys((tx) => tx`select * from ow.pay_next(${new Date(w.now() + DAY)}, 'pending')`);
  assert.equal(next.length, 1);
  for (const r of next) for (const k of ['account_id', 'email', 'barcode']) assert.ok(!(k in r));
});
check('只看得到自己的訂單與發票；退不了別人的', async (w) => {
  const other = await w.person(), o = await w.paid();
  assert.equal((await w.as(other, (tx) => tx`select id from ow.orders`)).length, 0);
  assert.equal((await w.as(null, (tx) => tx`select id from ow.orders`)).length, 0);
  const list = (who: typeof other | null) => w.as(who, (tx) => tx`select trade_no, invoice from ow.pay_orders(${new Date(w.now())})`);
  assert.deepEqual([(await list(other)).length, (await list(null)).length, (await list(w.a)).map((r) => [r.trade_no, r.invoice])], [0, 0, [[o.t.no, 'todo']]]);
  assert.ok(!(await w.visit(other)).html.includes(o.t.no));
  const p = await w.refund(o, other);
  assert.equal(p.status, 404);
  assert.ok(!p.html.includes(o.t.no));
  await w.books(1, [[o, 'paid']]);
});
check('資料庫自己守住：付款紀錄刪不掉、內容改不了；沒付款的訂單、同一張第二次都加不了場次', async (w) => {
  const o = await w.paid(), p = await w.order(), { id } = await w.row(o), { id: open } = await w.row(p), q = w.root;
  const no = (what: string, r: PromiseLike<unknown>, m = /append_only/) => assert.rejects(async () => { await r; }, m, what);
  await no('刪訂單', q`delete from ow.orders where id = ${id}`);
  await no('刪發票', q`delete from ow.pay_invoices where order_id = ${id}`);
  await no('改金額', q`update ow.orders set amount = 1 where id = ${id}`);
  await no('改編號', q`update ow.orders set trade_no = 'X' where id = ${id}`);
  await no('改綠界編號', q`update ow.orders set ecpay_no = 'X' where id = ${id}`);
  await no('換帳號', q`update ow.orders set account_id = ${(await w.person()).id} where id = ${id}`);
  await no('改 Email', q`update ow.orders set email = 'x@example.com' where id = ${id}`);
  await no('沒付款就加', q`insert into ow.credits (account_id, delta, order_id) values (${w.a.id}, 1, ${open})`, /pay_mismatch/);
  await no('加第二次', q`insert into ow.credits (account_id, delta, order_id) values (${w.a.id}, 1, ${id})`, /pay_mismatch/);
  await no('沒在退款就收回', q`insert into ow.credits (account_id, delta, order_id) values (${w.a.id}, -1, ${id})`, /pay_mismatch/);
  await no('加兩場', q`insert into ow.credits (account_id, delta, order_id) values (${w.a.id}, 2, ${id})`, /check constraint|pay_mismatch/);
  await no('加給別人', q`insert into ow.credits (account_id, delta, order_id) values (${(await w.person()).id}, 1, ${id})`, /pay_mismatch/);
});
check('新函式都把 search_path 固定住（pg_temp 在最後），而且沒有開放給所有人', async (w) => {
  const all = await w.root`select p.proname, p.prosecdef, p.proconfig, has_function_privilege('public', p.oid, 'execute') as open from pg_proc p where p.pronamespace = 'ow'::regnamespace`;
  for (const f of all) {
    assert.equal(f.open, false, `${f.proname} 開放給所有人`);
    assert.deepEqual(f.proconfig, ['search_path=pg_catalog, pg_temp'], f.proname);
  }
  assert.ok(all.length > 20);
  for (const { relname, relrowsecurity } of await w.root`select relname, relrowsecurity from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'r'`) assert.ok(relrowsecurity, `${relname} 沒有開 RLS`);
});
check('沒有腳本時，付款頁的說明字也不含內部代碼', async (w) => {
  const { html } = await w.visit();
  assert.doesNotMatch(words(html), /undefined|null|\[object|NaN|pay_|refund_/);
  assert.ok(formTo(html, '/pay/buy').fields.form);
});
