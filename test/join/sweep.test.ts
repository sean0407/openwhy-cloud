// 接線：每 10 分鐘的排程與通知。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { PATH } from '../pay/ecpay.ts';
import { ALERT_URL, HOUR, MIN, PAY, check, type World } from './kit.ts';
import { alertIn } from '../pay/kit.ts';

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
