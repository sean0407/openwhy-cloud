// 授權單號填錯：不能把別張的退款看成這一張的；填錯的可以更正。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { PATH } from './ecpay.ts';
import { DAY, HOUR, MIN, overlap, raises, suite, value, type Order, type World } from './kit.ts';

const check = suite();
/** 靠查詢成立、綠界沒給授權單號 */
async function noAuth(w: World) {
  const o = await w.order();
  w.ec.pay(o.t);
  w.later(11 * MIN);
  await w.sweep();
  assert.deepEqual([(await w.row(o)).status, (await w.row(o)).auth_no], ['paid', null]);
  return o;
}
/** 要不到授權單號，停在退款處理中 */
async function waiting(w: World) {
  const o = await noAuth(w);
  w.ec.trouble(PATH.more, 'refuse', 99);
  await w.refund(o);
  assert.equal((await w.row(o)).status, 'refunding');
  return o;
}
const notes = async (w: World, o: Order) => (await w.row(o)).closings.map((x: Record<string, string>) => [x.by, x.result, x.auth_no, x.reason]);
/** 營運與排程看到的清單 */
const listed = async (w: World) => (await w.sys((tx) => tx`select kind, trade_no from ow.pay_stuck(${new Date(w.now())})`)).map((r) => [r.kind, r.trade_no]);
/** 排程跑幾輪都停在處理中，沒送過任何動作 */
async function stays(w: World, o: Order, acts = '') {
  for (let i = 0; i < 2; i++) { w.later(11 * MIN); await w.sweep(); }
  assert.equal(w.ec.acts(), acts);
  await w.books(0, [[o, 'refunding']]);
}

check('填成別張訂單的單號（前面補零也一樣）：不收，不留紀錄；填對了照樣退完', async (w) => {
  const other = await w.paid();
  await w.refund(other);
  const o = await waiting(w);
  for (const no of [String(other.t.auth), `00${other.t.auth}`]) await raises(w.setAuth(o, no), 'auth_taken');
  assert.deepEqual([(await w.row(o)).auth_no, await notes(w, o)], [null, []]);
  await w.setAuth(o, String(o.t.auth));
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[other, 'refunded'], [o, 'refunded']]);
});
check('兩個人同時把同一個單號填進兩張訂單：後到的不收', async (w) => {
  const a = await noAuth(w), b = await noAuth(w), no = String(a.t.auth);
  const [x, y] = await overlap(w.pg, 'orders', () => w.setAuth(a, no), () => w.setAuth(b, no));
  value(x);
  assert.ok(!y.ok && (y.error as Error).message === 'auth_taken', JSON.stringify(y));
  assert.equal((await w.row(b)).auth_no, null);
});
check('填成同一商店幾天後另一筆、已經退掉的付款：不當成退完，馬上在清單上；用同一個函式更正就從清單拿掉、退完，兩次都留紀錄', async (w) => {
  const o = await waiting(w);
  w.later(3 * DAY);
  const x = w.ec.stranger(o.t);
  x.status = '已取消';
  await w.setAuth(o, String(x.auth), '看錯一行');
  assert.deepEqual(await listed(w), [['refund', o.t.no]], '還沒拿去問，不知道是別筆的');
  w.later(11 * MIN);
  const lines = await w.said(async () => { assert.deepEqual((await w.sweep()).stuck.map((s) => [s.kind, s.trade_no]), [['auth', o.t.no]]); });
  assert.ok(lines.some((l) => l.includes('[pay]') && l.includes(o.t.no) && l.includes('detail_auth_time_differs')), lines.join('\n'));
  await stays(w, o);
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
  // 剛拿舊的單號去問：那一次的結果還沒回來，先不能換
  await raises(w.setAuth(o, String(o.t.auth), '更正'), 'refund_busy');
  assert.equal((await notes(w, o)).length, 1);
  w.later(6 * MIN);
  await raises(w.setAuth(o, String(o.t.auth), ' '), 'bad_reason');
  assert.deepEqual(await listed(w), [['auth', o.t.no]], '沒改成的不能從清單拿掉');
  await w.setAuth(o, String(o.t.auth), '更正');
  assert.deepEqual((await listed(w)).filter(([kind]) => kind === 'auth'), [], '更正了就不再算單號有問題');
  assert.deepEqual(await notes(w, o), [['ow_test_ops', 'auth_no', String(x.auth), '看錯一行'], ['ow_test_ops', 'auth_no', String(o.t.auth), '更正']]);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
  await raises(w.setAuth(o, '777'), 'auth_state');
});
check('綠界自己給的單號對到別的時間的付款：通知照收、加場次；退款停在處理中，不當成退完', async (w) => {
  const o = await w.order(), x = w.ec.stranger(o.t);
  w.ec.authTime(x, w.now() - 2 * DAY);
  x.status = '已取消';
  assert.equal(await w.notify(w.ec.notice(w.ec.pay(o.t), { gwsr: String(x.auth) })), '1|OK');
  await w.books(1, [[o, 'paid']]);
  await w.refund(o);
  // 按退款時就發現了，不必等排程再問一次
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
  const [{ since }] = await w.sys((tx) => tx`select since from ow.pay_stuck(${new Date(w.now())})`) as [{ since: Date }];
  await stays(w, o);
  assert.deepEqual((await w.sweep()).stuck.map((s) => [s.kind, s.trade_no, s.since]), [['auth', o.t.no, since]], '時間是第一次發現的時候');
  w.later(25 * HOUR);
  assert.deepEqual((await w.sweep()).stuck.map((s) => s.kind), ['auth'], '一直是 auth，只列一次');
});
check('單號是別筆的，結案說沒退、之後重新按退款：從頭算，還沒再發現之前不在清單上', async (w) => {
  const o = await w.paid();
  w.ec.authTime(o.t, o.t.at + 2 * DAY);
  await w.refund(o);
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
  w.later(6 * MIN);
  await w.close(o, false);
  assert.deepEqual(await listed(w), []);
  w.ec.trouble(PATH.detail, 'down');
  await w.refund(o);
  assert.equal((await w.row(o)).status, 'refunding');
  assert.deepEqual(await listed(w), []);
});
check('記「是別筆的」只收最後一次的、還在退款處理中的；舊的一次晚回來不能蓋掉更正', async (w) => {
  const o = await waiting(w), fine = await w.paid(), { tries } = await w.row(o);
  const mark = async (x: Order, n: number) => { const { id } = await w.row(x); return (await w.sys((tx) => tx`select ow.pay_auth_bad(${id}, ${n}, ${new Date(w.now())}) as yes`))[0]!.yes; };
  assert.equal(await mark(o, tries - 1), false);
  assert.equal(await mark(fine, (await w.row(fine)).tries), false);
  assert.deepEqual(await listed(w), []);
  assert.equal(await mark(o, tries), true);
  assert.equal(await mark(o, tries), false, '已經記過，時間不能往後跳');
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
});
for (const [name, state] of [['已取消', (w: World, t: Order['t']) => { t.status = '已取消'; }], ['已關帳又退刷（負的）', (w: World, t: Order['t']) => { back(w, t, -1); }], ['已關帳又退刷（正的）', (w: World, t: Order['t']) => { back(w, t, 1); }]] as const)
  check(`人補的單號時間對得上，但明細「${name}」：不當成退完，停在處理中、馬上在清單上；人確認後結案`, async (w) => {
    const o = await waiting(w), x = w.ec.stranger(o.t); // 同一天、同金額的另一筆，已經退掉了
    state(w, x);
    await w.setAuth(o, String(x.auth));
    w.later(11 * MIN);
    const lines = await w.said(async () => { assert.deepEqual((await w.sweep()).stuck.map((s) => [s.kind, s.trade_no]), [['auth', o.t.no]]); });
    assert.ok(lines.some((l) => l.includes('[pay]') && l.includes(o.t.no) && l.includes('detail_done_by_hand_auth')), lines.join('\n'));
    await stays(w, o);
    w.later(6 * MIN);
    await w.close(o, true, '後台確認退了');
    assert.deepEqual([(await w.row(o)).status, await listed(w)], ['refunded', []]);
    assert.equal(w.ec.acts(), '');
  });
/** 已關帳、又全額退刷 */
function back(w: World, t: Order['t'], sign: 1 | -1) {
  w.ec.settle(t, '已關帳');
  t.close.push({ ...t.close.at(-1)!, amount: String(sign * t.amount) });
}
check('人補的單號其實填錯、那一筆已經退掉：更正成對的，就從清單拿掉、照樣退完', async (w) => {
  const o = await waiting(w), x = w.ec.stranger(o.t);
  x.status = '已取消';
  await w.setAuth(o, String(x.auth));
  w.later(11 * MIN);
  await w.sweep();
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
  w.later(6 * MIN);
  await w.setAuth(o, String(o.t.auth), '更正');
  assert.deepEqual((await listed(w)).filter(([kind]) => kind === 'auth'), []);
  w.later(11 * MIN);
  await w.sweep();
  await w.books(0, [[o, 'refunded']]);
});
check('人補的單號在付款後、按退款前就補好：明細已經取消，按退款也不當成退完，馬上在清單上', async (w) => {
  const o = await noAuth(w), x = w.ec.stranger(o.t);
  x.status = '已取消';
  await w.setAuth(o, String(x.auth));
  await w.refund(o);
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
  await stays(w, o);
});
check('人補的單號，退款送到了但沒收到回覆：再查已經退了，也要人確認；不會送第二次', async (w) => {
  const o = await waiting(w);
  await w.setAuth(o, String(o.t.auth));
  w.ec.trouble(PATH.act, 'lost');
  w.later(11 * MIN);
  await w.sweep();
  for (let i = 0; i < 2; i++) { w.later(11 * MIN); await w.sweep(); }
  assert.deepEqual([w.ec.acts(), (await w.row(o)).status, await listed(w)], ['N', 'refunding', [['auth', o.t.no]]]);
  w.later(6 * MIN);
  await w.close(o, true);
  await w.books(0, [[o, 'refunded']]);
});
check('綠界自己給的單號，明細已經取消（人在後台退的）：照舊當成退完，不必人確認', async (w) => {
  const o = await w.paid(), p = await noAuth(w);
  o.t.status = '已取消';
  p.t.status = '已取消';
  await w.refund(o);
  await w.refund(p); // 退款時向綠界要到的，也算綠界給的
  assert.deepEqual([(await w.row(o)).status, (await w.row(p)).status, await listed(w), w.ec.acts()], ['refunded', 'refunded', [], '']);
});
for (const time of ['2027/1/5 下午 7:09:17', '2027/1/5 上午 7:09:17', '2027/01/05 7:09:17', '2027/01/05 07:09:17'])
  check(`授權時間的小時一位或兩位數都收：${time}`, async (w) => {
    const o = await w.paid();
    w.ec.authTime(o.t, time);
    await w.refund(o);
    await w.books(0, [[o, 'refunded']]);
  }, { at: '2027-01-05T15:00:00+08:00' });
check('小時一位數也算得準：「下午 7:00」差超過 1 天就停手，當成上午才會差不到', async (w) => {
  const o = await w.paid();
  w.ec.authTime(o.t, '2027/1/6 下午 7:00:00'); // 差 28 小時；看成上午 7 點是 16 小時
  await w.refund(o);
  assert.deepEqual(await listed(w), [['auth', o.t.no]]);
  await stays(w, o);
}, { at: '2027-01-05T15:00:00+08:00' });
check('綠界回的單號和別張重複：付款照樣記得進去，兩張都加場次', async (w) => {
  const a = await w.paid(), b = await w.order();
  assert.equal(await w.notify(w.ec.notice(w.ec.pay(b.t), { gwsr: String(a.t.auth) })), '1|OK');
  await w.books(2, [[a, 'paid'], [b, 'paid']]);
});
check('明細的授權時間和付款時間差 1 天以內照退，超過就停手；早晚都一樣，沒有時間也停', async (w) => {
  for (const off of [DAY - MIN, MIN - DAY]) {
    const o = await w.paid();
    w.ec.authTime(o.t, o.t.at + off);
    await w.refund(o);
    await w.books(0, [[o, 'refunded']]);
  }
  const sent = w.ec.acts();
  for (const time of [DAY + MIN, -DAY - MIN, null]) {
    const o = await w.paid();
    w.ec.authTime(o.t, time === null ? '' : o.t.at + time);
    await w.refund(o);
    assert.deepEqual((await listed(w)).filter(([, no]) => no === o.t.no), time === null ? [] : [['auth', o.t.no]], '差超過 1 天馬上列；沒有時間的先不列');
    await stays(w, o, sent);
  }
  w.later(DAY);
  assert.deepEqual((await w.sweep()).stuck.map((s) => s.kind).sort(), ['auth', 'auth', 'refund']);
});
for (const [state, acts] of [['已授權', 'N'], ['要關帳', 'EN'], ['已關帳', 'R']] as const)
  for (const at of ['2027-01-05T00:20:00+08:00', '2027-01-05T09:00:00+08:00', '2027-01-05T12:20:00+08:00', '2027-01-05T19:09:17+08:00'])
    check(`明細的授權時間寫成「上午／下午」，台灣 ${at.slice(11, 16)} 付款、狀態「${state}」：照樣退完`, async (w) => {
      w.ec.twelve();
      const o = await w.paid();
      w.ec.settle(o.t, state);
      if (state === '要關帳') w.later(31 * HOUR); // 隔天 06:00 之後才能取消關帳
      await w.refund(o);
      assert.equal(w.ec.acts(), acts);
      await w.books(0, [[o, 'refunded']]);
    }, { at });
check('「上午／下午」換算：凌晨 12 點是 0 點、中午 12 點是 12 點；差不到 1 天照退，超過就停手', async (w) => {
  // 都差 23 或 25 小時：算錯 12 小時，答案就會相反
  for (const [paid, authorised, fine] of [
    ['05T13:00', '2027/1/6 下午 12:00:00', true], ['06T11:00', '2027/1/5 下午 12:00:00', true],
    ['07T01:00', '2027/1/8 上午 12:00:00', true], ['07T23:00', '2027/1/7 上午 12:00:00', true],
    ['08T14:00', '2027/1/7 下午 03:00:00', true],
    ['09T11:00', '2027/1/10 下午 12:00:00', false], ['09T13:00', '2027/1/8 下午 12:00:00', false],
    ['10T23:00', '2027/1/12 上午 12:00:00', false], ['11T01:00', '2027/1/10 上午 12:00:00', false],
  ] as const) {
    w.until(`2027-01-${paid}:00+08:00`);
    const o = await w.paid(), sent = w.ec.acts();
    w.ec.authTime(o.t, authorised);
    await w.refund(o);
    assert.equal((await w.row(o)).status, fine ? 'refunded' : 'refunding', `${paid} 付款，明細 ${authorised}`);
    if (fine) await w.books(0, [[o, 'refunded']]); else await stays(w, o, sent);
  }
}, { at: '2027-01-05T08:00:00+08:00' });
check('授權時間看不懂：停手，記錄寫得出原因；不猜', async (w) => {
  for (const time of ['', ' ', '2027/1/5 PM 03:00:00', '2027/01/05 03:00:00 PM', '2027/01/05 15:00:00 PM', '2027/1/5 下午 13:00:00', '2027/1/5 上午 13:00:00', '2027/1/5 下午 00:30:00', '2027/1/5 下午 03:61:00', '2027/1/5 03:00:00 下午', '2027/1/5 下午']) {
    const o = await w.paid();
    w.ec.authTime(o.t, time);
    const lines = await w.said(() => w.refund(o));
    assert.ok(lines.some((l) => l.includes('[pay]') && l.includes(o.t.no) && l.includes('detail_bad_auth_time')), `「${time}」：${lines.join('\n')}`);
    await w.books(0, [[o, 'refunding']]);
  }
  w.later(11 * MIN);
  assert.deepEqual((await w.sweep()).stuck, [], '看不懂不等於是別筆的');
  assert.equal(w.ec.acts(), '');
}, { at: '2027-01-05T15:00:00+08:00' });
check('綠界給的單號人不能改；紀錄裡沒寫的更正，資料庫自己擋', async (w) => {
  const a = await w.paid(), b = await noAuth(w);
  await raises(w.setAuth(a, '777'), 'auth_state');
  await w.setAuth(b, '777');
  await assert.rejects(async () => { await w.root`update ow.orders set auth_no = '778' where trade_no = ${b.t.no}`; }, /append_only/);
  await w.setAuth(b, '779', '更正');
  assert.deepEqual([(await w.row(a)).auth_no, (await w.row(b)).auth_no], [String(a.t.auth), '779']);
});
