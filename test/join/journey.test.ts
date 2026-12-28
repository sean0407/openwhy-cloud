// 接線：從登入到刪除帳號走一遍，四個模組都是真的。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { sleep } from '../contract/harness.ts';
import { formTo, forms, orderIn } from '../pay/kit.ts';
import { HOUR, MIN, check, finish, isCode, reading, start, textDelta, upstream } from './kit.ts';

check('登入 → 看場次 → 付款 → 開場 → 轉送 → 扣場 → 再買 → 退款 → 刪除帳號', async (w) => {
  const p = await w.signIn();
  assert.equal(await w.left(p), 0);
  isCode(await w.api('PUT', '/v1/interviews/11111111-1111-4111-8111-111111111111', p.t, { kind: 'interview' }), 402, 'no_interviews_left');
  await w.scheduled();
  const first = await w.paid(p);
  assert.equal(await w.left(p), 1);

  // 一題一題送出來，不是收完才給；第一個字就扣場
  const id = await w.open(p);
  await w.begin(p, id).then((r) => r.text());
  const ai = upstream();
  w.answers.push(ai);
  const r = reading(await w.begin(p, id));
  ai.push(start + textDelta('ANSWER-TEXT 第一段'));
  await r.until('第一段');
  ai.push(textDelta('第二段') + finish);
  ai.close();
  assert.match(await r.all(), /第二段/);
  await w.settled();
  assert.equal(await w.left(p), 0);
  assert.ok(await w.spent(p) > 0);
  assert.deepEqual((await w.api('POST', `/v1/interviews/${id}/end`, p.t)).body, { id, state: 'ended', charged: true });

  // 再買一場，沒用就退；用掉的那一場退不了
  const second = await w.paid(p);
  w.time.advance(11 * MIN);
  const { b, html } = await w.visit(p), refund = (no: string) => forms(orderIn(html, no) ?? '').find((f) => f.action === '/pay/refund');
  assert.equal(refund(first.no), undefined, '用過的沒有退款按鈕');
  assert.equal((await b.submit(refund(second.no)!)).status, 200);
  assert.deepEqual([(await w.order(second)).status, second.refunded, (await w.order(first)).status, first.refunded], ['refunded', 129, 'paid', 0]);
  assert.equal(await w.left(p), 0);
  await w.scheduled();
  assert.equal((await w.order(first)).invoice, 'issued');

  assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
  isCode(await w.api('GET', '/v1/me', p.t), 401, 'signed_out');
  const kept = await w.order(first);
  assert.deepEqual([kept.account_id, kept.email, kept.trade_no], [null, null, first.no]);
  assert.equal((await w.root`select 1 from ow.accounts`).length, 0);
});
check('扣場還沒寫進資料庫就按退款：先叫帳號物件補寫，用過的不會退掉', async (w) => {
  const p = await w.signIn();
  await w.scheduled();
  const t = await w.paid(p), { b, html } = await w.visit(p), id = await w.open(p, 'practice');
  await w.answer(p, id);
  const real = await w.open(p);
  await w.settled();
  w.db.control.mode('error');
  await w.answer(p, real);
  for (const c of w.contexts) await Promise.all(c.jobs);
  await w.api('POST', `/v1/interviews/${real}/end`, p.t);
  w.db.control.mode('ok');
  await w.db.settled();
  assert.equal((await w.root`select 1 from ow.credits where delta < 0`).length, 0, '還沒寫進去');
  w.time.advance(11 * MIN);
  const { form, lang } = formTo(html, '/pay/buy').fields;
  // 物件自己的連線最多隔半秒才會再試；還沒寫進去之前是 503、什麼都不動
  const order = (await w.order(t)).id;
  let page = { status: 503 };
  for (const end = Date.now() + 5000; page.status === 503 && Date.now() < end; await sleep(250)) page = await b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang: lang!, order } });
  assert.equal(page.status, 409);
  assert.deepEqual([(await w.order(t)).status, t.refunded, await w.left(p)], ['paid', 0, 0]);
});
check('沒收到付款通知：排程補上，場次能用', async (w) => {
  const p = await w.signIn();
  await w.scheduled();
  const page = await w.buy(p), f = formTo(page.html, /AioCheckOut/), t = w.ec.checkout(f.action, f.fields);
  w.ec.pay(t);
  w.time.advance(11 * MIN);
  await w.scheduled();
  assert.equal(await w.left(p), 1);
  await w.answer(p, await w.open(p));
});
check('App 中途斷線：送往 AI 的馬上停，回應結束後還是扣場、記費用', async (w) => {
  const p = await w.signIn();
  await w.credits(p, 1);
  const id = await w.open(p);
  await w.answer(p, await w.open(p, 'practice'));
  const ai = upstream(), stop = new AbortController();
  w.answers.push(ai);
  const before = await w.spent(p), r = reading(await w.ask(p, id, stop.signal));
  ai.push(start + textDelta('ANSWER-TEXT 第一段'));
  await r.until('第一段');
  stop.abort();
  await ai.aborted();
  await w.settled();
  assert.equal(await w.left(p), 0);
  assert.ok(await w.spent(p) > before);
});
check('一場開 4 小時自動結束，物件重開也一樣', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  w.objects.restart();
  w.time.advance(4 * HOUR + MIN);
  const fresh = { ...p, t: (await w.signIn(p.user)).t };
  isCode(await w.api('POST', `/v1/interviews/${id}/messages`, fresh.t, { model: 'claude-sonnet-5-6', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'x' }] }), 409, 'conflict');
});
