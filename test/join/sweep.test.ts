// 接線：每 10 分鐘的排程與通知。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { PATH } from '../pay/ecpay.ts';
import { ALERT_URL, HOUR, MIN, PAY, check, type World } from './kit.ts';
import { alertIn, formTo } from '../pay/kit.ts';

const OFF = Object.fromEntries(Object.keys(PAY).filter((k) => k.startsWith('ECPAY_')).map((k) => [k, undefined]));
const alertLines = (w: World) => w.logs().split('\n').filter((l) => l.startsWith('[alert]'));

check('沒跑成功過不能下單；跑一次就能買；60 分鐘沒跑又不行', async (w) => {
  const p = await w.signIn();
  assert.equal((await w.buy(p)).status, 503);
  await w.scheduled();
  assert.equal((await w.buy(p)).status, 200);
  assert.deepEqual([w.alerts, alertLines(w)], [[], []]);
  w.time.advance(61 * MIN);
  const q = await w.signIn(), page = await w.buy(q);
  assert.equal(page.status, 503);
  assert.ok(alertIn(page.html));
}, { env: { ALERT_URL } });
check('有卡住的：紀錄一行、送一次通知，只有種類、訂單編號與時間', async (w) => {
  const p = await w.signIn();
  await w.scheduled();
  const t = await w.paid(p);
  w.ec.trouble(PATH.issue, 'refuse', 999);
  for (let i = 0; i < 3; i++) { w.time.advance(9 * HOUR); await w.scheduled(); }
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0]!.url, ALERT_URL);
  const sent = JSON.parse(w.alerts[0]!.body);
  assert.deepEqual(Object.keys(sent), ['text']);
  assert.ok(sent.text.includes('invoice') && sent.text.includes(t.no), sent.text);
  assert.ok(!sent.text.includes(p.user.email) && !sent.text.includes(p.id), sent.text);
  const lines = alertLines(w);
  assert.ok(lines.length === 1 && lines[0]!.includes(t.no), lines.join('\n'));
}, { env: { ALERT_URL } });
check('沒跑完（資料庫連不上）：通知；恢復後不再通知', async (w) => {
  w.db.control.mode('error');
  await w.scheduled();
  assert.equal(w.alerts.length, 1);
  w.db.control.mode('ok');
  await w.db.settled();
  await w.scheduled();
  assert.equal(w.alerts.length, 1);
}, { env: { ALERT_URL } });
check('沒有設定通知網址：只寫紀錄，不連出去', async (w) => {
  w.db.control.mode('error');
  await w.scheduled();
  assert.deepEqual([w.alerts.length, alertLines(w).length], [0, 1]);
});
for (const [name, answer] of [['回 500', () => new Response('nope', { status: 500 })], ['連不上', () => { throw new TypeError('fetch failed'); }], ['要轉址', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } })]] as const)
  check(`通知送不到（${name}）：記一行，不丟錯，不寫網址`, async (w) => {
    w.alertAnswers(answer);
    w.db.control.mode('error');
    await w.scheduled();
    assert.ok(alertLines(w).some((l) => l.includes('not delivered')), w.logs());
  }, { env: { ALERT_URL } });
check('通知網址不是 https：不送，紀錄寫名稱', async (w) => {
  w.db.control.mode('error');
  await w.scheduled();
  assert.equal(w.alerts.length, 0);
  assert.match(w.logs(), /\[config\] .*ALERT_URL/);
}, { env: { ALERT_URL: 'http://alerts.example.com/x' } });
check('付款關閉、沒有沒做完的訂單：不通知，也不連綠界', async (w) => {
  await w.scheduled();
  assert.deepEqual([w.alerts, w.ec.calls, alertLines(w)], [[], [], []]);
}, { env: { ALERT_URL, ...OFF } });
check('必要設定缺了：排程通知缺哪個名稱，不丟錯', async (w) => {
  await w.scheduled();
  assert.equal(w.alerts.length, 1);
  assert.match(w.alerts[0]!.body, /ANTHROPIC_API_KEY/);
}, { env: { ALERT_URL, ANTHROPIC_API_KEY: undefined } });

// ── 通知的順序 ──
/** 直接放卡住的訂單進資料庫：n 張，最早的卡最久。bad＝授權單號不符 */
async function pile(w: World, name: string, n: number, days: number, bad = false) {
  await w.root.begin(async (tx) => {
    await tx`set local session_replication_role = replica`; // 只有這裡要跳過觸發器；檢查的是通知，不是訂單怎麼來的
    for (let i = 0; i < n; i++) {
      const at = new Date(w.now() - days * 24 * HOUR + i * MIN), no = `${name}${String(i).padStart(3, '0')}`;
      await tx`insert into ow.orders (trade_no, status, ecpay_no, auth_no, paid_at, refund_at, auth_bad_at, tried_at, created_at)
        values (${no}, 'refunding', ${`E${no}`}, ${bad ? '123456' : '654321'}, ${at}, ${at}, ${bad ? at : null}, ${new Date(w.now())}, ${at})`;
    }
  });
}
const listed = (w: World) => (JSON.parse(w.alerts.at(-1)!.body).text as string).split('\n').filter((l) => /^(auth|refund|invoice) /.test(l));
check('卡住的超過 20 張：最多列 20 張、寫還有幾張；授權單號不符的排最前面，不被較舊的卡單擠掉', async (w) => {
  await pile(w, 'OLD', 23, 9);
  await pile(w, 'BAD', 2, 1, true);
  await w.scheduled();
  const lines = listed(w);
  assert.equal(lines.length, 20);
  assert.deepEqual(lines.slice(0, 2).map((l) => /BAD\d+/.exec(l)?.[0]).sort(), ['BAD000', 'BAD001']);
  assert.deepEqual(lines.slice(2).map((l) => /OLD\d+/.exec(l)?.[0]), Array.from({ length: 18 }, (_, i) => `OLD${String(i).padStart(3, '0')}`), '其他的從卡最久的列起');
  assert.match(w.alerts[0]!.body, /\b5 more/);
  const [line = ''] = alertLines(w);
  assert.ok(line.indexOf('BAD000') < line.indexOf('OLD000') && line.includes('BAD000'), '紀錄也一樣');
}, { env: { ALERT_URL } });
check('授權單號有問題的自己就超過 20 張：最新發現的先列，不被舊的擠掉', async (w) => {
  await pile(w, 'OLD', 22, 9, true);
  await pile(w, 'NEW', 1, 1, true);
  await w.scheduled();
  const lines = listed(w);
  assert.equal(lines.length, 20);
  assert.match(lines[0]!, /NEW000/);
}, { env: { ALERT_URL } });

// ── 和付款無關的設定寫錯 ──
const LIMIT = { SPEND_PER_ACCOUNT_DAY_MICROS: 'three' };
for (const [name, env] of [['SPEND_PER_ACCOUNT_DAY_MICROS', LIMIT], ['SPEND_GLOBAL_DAY_MICROS', { SPEND_GLOBAL_DAY_MICROS: '0' }], ['ANTHROPIC_API_KEY', { ANTHROPIC_API_KEY: undefined }], ['GOOGLE_CLIENT_SECRET', { GOOGLE_CLIENT_SECRET: ' ' }], ['START_LIMIT', { START_LIMIT: undefined }],
  ['PRIVACY_VERSIONS', { PRIVACY_VERSIONS: undefined }], ['TERMS_VERSIONS', { TERMS_VERSIONS: 'x' }]] as const)
  check(`${name} 不對：收款排程照跑，仍要通知是哪個設定；卡住的訂單也照列`, async (w) => {
    const swept = async () => (await w.root`select swept_at from ow.pay_state`)[0]?.swept_at as Date | null | undefined;
    await pile(w, 'OLD', 1, 9);
    await w.scheduled();
    assert.equal((await swept())?.getTime(), w.now(), '排程要跑完');
    assert.equal(w.alerts.length, 1);
    assert.ok(w.alerts[0]!.body.includes(name) && w.alerts[0]!.body.includes('OLD000'), w.alerts[0]!.body);
    assert.equal((await w.api('GET', '/v1/me', null)).status, 503, '網站還是停的');
  }, { env: { ALERT_URL, ...env } });
check('費用上限寫錯時，沒收到通知的付款照樣由排程補上', async (w) => {
  const p = await w.signIn();
  await w.scheduled();
  const page = await w.buy(p), f = formTo(page.html, /AioCheckOut/), t = w.ec.checkout(f.action, f.fields);
  w.ec.pay(t);
  Object.assign(w.env, LIMIT);
  w.time.advance(11 * MIN);
  await w.scheduled();
  assert.equal((await w.order(t)).status, 'paid');
});
for (const [name, value] of [['DATABASE_URL', 'not a url'], ['ENVIRONMENT', undefined]] as const)
  check(`付款也要用的 ${name} 不對：排程不碰訂單、不連綠界，只通知`, async (w) => {
    await w.scheduled();
    assert.deepEqual([w.ec.calls.length, w.alerts.length], [0, 1]);
    assert.ok(w.alerts[0]!.body.includes(name));
    assert.equal((await w.root`select swept_at from ow.pay_state`)[0]?.swept_at ?? null, null);
  }, { env: { ALERT_URL, [name]: value } });
