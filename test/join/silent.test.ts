// 接線：資料庫連著、收下、永遠不回，或綠界一直不回。使用者按下去的每一條路，收到要求後 8 秒內要有回覆，而且可以再試。寫功能的人不能改 test/join。
// 量的是真的時間，不看設定值；很多條路同時量，一輪只花一次逾時的時間。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sleep } from '../contract/harness.ts';
import { getCode, newUser, post } from '../contract/signin.ts';
import { PATH } from '../pay/ecpay.ts';
import { formTo, words } from '../pay/kit.ts';
import { MIN, check, type World } from './kit.ts';

const MOST = 8000;
type Seen = { status: number; text: string };
async function timed(what: string, work: Promise<Seen>): Promise<Seen> {
  const t = Date.now(), v = await work;
  assert.ok(Date.now() - t < MOST, `${what}等了 ${Date.now() - t} 毫秒`);
  assert.doesNotMatch(words(v.text), /失敗|沒有成功|failed/, `${what}：不知道結果，不能說成失敗`);
  return v;
}
const read = async (r: Response): Promise<Seen> => ({ status: r.status, text: await r.text() });

for (const [how, on, off] of [
  ['連著但不出聲', (w: World) => w.db.silence(/./s), (w: World) => w.db.silence(null)],
  ['接起來就不理', (w: World) => w.db.control.mode('hang'), (w: World) => w.db.control.mode('ok')],
] as const) check(`資料庫${how}：使用者按的每一條路 8 秒內都有回覆，說的是可以再試；恢復後再按就好`, async (w) => {
  const make = async () => { const p = await w.signIn(); return { p, id: await w.open(p, 'practice') }; };
  const [me, open, end, refresh, gone, out, ask, pay, link, page, enter, buy, refund] = [
    await make(), await make(), await make(), await make(), await make(), await make(), await make(), await make(), await make(), await make(), await make(), await make(), await make()];
  await w.scheduled();
  const t = await w.paid(refund.p), code = await getCode(w.send, w.approve, newUser()), fresh = randomUUID();
  const at = { page: (await w.visit(page.p)).b, buy: await w.visit(buy.p), refund: await w.visit(refund.p) };
  const ticket = (await w.api('POST', '/v1/pay/link', enter.p.t, {})).body.url as string;
  const { form, lang } = formTo(at.refund.html, '/pay/buy').fields, order = (await w.order(t)).id;
  const paths: Record<string, [number, () => Promise<Seen>]> = {
    '看剩幾場': [503, () => w.api('GET', '/v1/me', me.p.t)],
    '開場': [503, () => w.api('PUT', `/v1/interviews/${fresh}`, open.p.t, { kind: 'practice' })],
    '結束': [200, () => w.api('POST', `/v1/interviews/${end.id}/end`, end.p.t)], // 記下來就算，之後補寫
    '換碼': [503, async () => read(await w.send(post('/v1/auth/token', { code: code.code, verifier: code.verifier })))],
    '換新憑證': [503, async () => read(await w.send(post('/v1/auth/refresh', { refresh: refresh.p.t.refresh })))],
    '刪除帳號': [503, () => w.api('DELETE', '/v1/me', gone.p.t, { confirm: gone.p.user.email })],
    '登出': [204, () => w.api('POST', '/v1/auth/logout', out.p.t)],
    '問一題': [503, async () => read(await w.ask(ask.p, ask.id))], // 全站今天的費用還沒算過
    'App 看訂單': [503, () => w.api('GET', '/v1/pay', pay.p.t)],
    'App 要付款連結': [503, () => w.api('POST', '/v1/pay/link', link.p.t, {})],
    '打開付款連結': [503, async () => read(await w.send(new Request(ticket)))],
    '付款頁': [503, async () => { const r = await at.page.page(); return { status: r.status, text: r.html }; }],
    '前往付款': [503, async () => { const r = await at.buy.b.submit(formTo(at.buy.html, '/pay/buy')); return { status: r.status, text: r.html }; }],
    '退款': [503, async () => { const r = await at.refund.b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang: lang!, order } }); return { status: r.status, text: r.html }; }],
  };
  const each = async () => Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([what, [, go]]) => [what, await timed(what, go())] as const)));
  on(w);
  const all = await Promise.allSettled(Object.entries(paths).map(async ([what, [status, go]]) => { const r = await timed(what, go()); assert.equal(r.status, status, `${what}：${words(r.text).slice(0, 80)}`); }));
  off(w);
  assert.deepEqual(all.flatMap((r) => (r.status === 'rejected' ? [(r.reason as Error).message.split('\n')[0]] : [])), []);
  assert.deepEqual([(await w.order(t)).status, t.refunded], ['paid', 0]);
  // 同一個再送一次；已經成立的不會變成兩個
  await sleep(1200);
  for (const what of ['結束', '登出', '問一題', '打開付款連結']) delete paths[what];
  const again = await each();
  assert.deepEqual(Object.entries(again).filter(([, r]) => r.status !== 200 && r.status !== 204).map(([what, r]) => `${what} ${r.status}`), []);
  assert.deepEqual([(await w.order(t)).status, t.refunded], ['refunded', 129]);
});

check('只有補寫扣場、記退款、或綠界不出聲：按退款、下單一樣 8 秒內回覆，不重做、不說失敗', async (w) => {
  await w.scheduled();
  const buyer = async () => { const p = await w.signIn(), t = await w.paid(p); return { p, t, ...await w.visit(p) }; };
  const used = await buyer(), slow = await buyer(), code = await buyer(), stuck = await buyer();
  const press = async ({ t, b, html }: Awaited<ReturnType<typeof buyer>>): Promise<Seen> => {
    const { form, lang } = formTo(html, '/pay/buy').fields, r = await b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang: lang!, order: (await w.order(t)).id } });
    return { status: r.status, text: r.html };
  };
  // 用掉一場，扣場還沒寫進資料庫
  const id = await w.open(used.p);
  await w.begin(used.p, await w.open(used.p, 'practice')).then((r) => r.text());
  await w.settled();
  w.db.control.mode('error');
  await w.answer(used.p, id);
  for (const c of w.contexts) await Promise.all(c.jobs);
  await w.api('POST', `/v1/interviews/${id}/end`, used.p.t);
  w.db.control.mode('ok');
  await w.db.settled();
  await sleep(600);
  w.time.advance(11 * MIN);

  w.ec.trouble(PATH.act, 'hang');
  w.ec.trouble(PATH.code, 'hang');
  const free = setTimeout(() => w.ec.release(), 9000); // 太慢的程式也要結束得了
  const jobs = [timed('綠界不回，退款', press(slow)), timed('綠界不回，驗證手機條碼', code.b.submit(formTo(code.html, '/pay/buy'), { carrier: 'mobile', barcode: '/ABC1234' }).then((r) => ({ status: r.status, text: r.html })))];
  await w.until(() => w.ec.count(PATH.act) === 1 && w.ec.count(PATH.code) === 1, '都送到綠界了');
  w.db.silence(new RegExp(`quota:${used.p.id}|pay_refund\\(`));
  jobs.push(timed('補寫不出聲', press(used)), timed('記退款不出聲', press(stuck)));
  const done = await Promise.allSettled(jobs);
  clearTimeout(free);
  w.db.silence(null);
  w.ec.release();
  assert.deepEqual(done.flatMap((r) => (r.status === 'rejected' ? [(r.reason as Error).message.split('\n')[0]] : [])), []);
  const [a, b, c, d] = done.map((r) => (r as PromiseFulfilledResult<Seen>).value);
  assert.equal(a!.status, 200);
  assert.match(words(a!.text), /退款處理中/);
  assert.equal(b!.status, 503);
  assert.match(words(b!.text), /沒有扣款/);
  assert.deepEqual([c!.status, d!.status], [503, 503]);
  // 回覆之後，綠界答了就做完，不用等排程
  await w.settled();
  assert.deepEqual([(await w.order(slow.t)).status, slow.t.refunded, w.ec.acts()], ['refunded', 129, 'N']);
  assert.deepEqual([(await w.order(stuck.t)).status, stuck.t.refunded], ['paid', 0]);
  let r = await press(used);
  for (const end = Date.now() + 5000; r.status === 503 && Date.now() < end; r = await press(used)) await sleep(200);
  assert.equal(r.status, 409, '用過的不退');
  assert.equal((await press(stuck)).status, 200);
  assert.deepEqual([(await w.order(stuck.t)).status, stuck.t.refunded, (await w.order(used.t)).status, used.t.refunded], ['refunded', 129, 'paid', 0]);
});
