// 接線：分路、頻率限制、錯誤與紀錄。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BASE, post, startUrl, pkce } from '../contract/signin.ts';
import { check, isCode, upstream, type World } from './kit.ts';

const start = (ip = '192.0.2.1') => new Request(startUrl({ challenge: pkce().challenge, port: '51234', state: 'x'.repeat(16) }), { redirect: 'manual', headers: { 'cf-connecting-ip': ip } });
const plain = async (w: World, method: string, path: string, headers: Record<string, string> = {}) => {
  const r = await w.send(new Request(BASE + path, { method, redirect: 'manual', headers })), text = await r.text();
  return { status: r.status, text, body: r.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : null };
};

check('每條路都接到對的模組', async (w) => {
  const p = await w.signIn();
  await w.credits(p, 2);
  assert.deepEqual((await w.api('GET', '/v1/me', p.t)).body, { id: p.id, email: p.user.email, interviews_left: 2 });
  const id = randomUUID(), opened = await w.api('PUT', `/v1/interviews/${id}`, p.t, { kind: 'practice' });
  assert.deepEqual([opened.status, opened.body], [200, { id, kind: 'practice', state: 'open', charged: false }]);
  assert.match(await w.answer(p, id), /ANSWER-TEXT/);
  const ended = await w.api('POST', `/v1/interviews/${id}/end`, p.t);
  assert.deepEqual([ended.status, ended.body], [200, { id, state: 'ended', charged: false }]);
  assert.equal((await w.api('GET', '/v1/pay', p.t)).body.price, 129);
  assert.equal((await plain(w, 'GET', '/pay')).status, 401);
  assert.equal((await plain(w, 'POST', '/pay/notify')).text.startsWith('0|'), true);
  assert.equal((await w.send(post(`/v1/admin/accounts/${p.id}/reload`, undefined, String(w.env.ADMIN_KEY)))).status, 204);
});
check('其他路徑與方法都是 404，不說明原因；開頭像的也是', async (w) => {
  const p = await w.signIn(), id = randomUUID();
  for (const [method, path] of [
    ['GET', '/'], ['GET', '/v1'], ['GET', '/v1/authx'], ['GET', '/v1/auth/nope'], ['GET', '/v1/me/x'], ['GET', '/v1/payments'], ['GET', '/payment'], ['GET', '/v2/me'], ['GET', '/v1/interviews'],
    ['GET', `/v1/interviews/${id}`], ['DELETE', `/v1/interviews/${id}`], ['PUT', `/v1/interviews/${id}/end`], ['GET', `/v1/interviews/${id}/messages`], ['POST', `/v1/interviews/${id}/other`],
    ['PUT', '/v1/interviews/not-a-uuid'], ['PUT', `/v1/interviews/${id}/`], ['POST', `/x/v1/interviews/${id}/end`], ['GET', '/v1/admin/accounts'], ['POST', '/v1/admin/accounts/x/remove'], ['GET', '/cdn-cgi/handler/scheduled'],
  ] as const) isCode(await plain(w, method, path, { authorization: `Bearer ${p.t.access}` }), 404, 'not_found');
  // 沒帶密鑰、密鑰不對：看不出有這條路
  isCode(await plain(w, 'POST', `/v1/admin/accounts/${p.id}/reload`), 404, 'not_found');
  isCode(await plain(w, 'POST', `/v1/admin/accounts/${p.id}/reload`, { authorization: 'Bearer wrong' }), 404, 'not_found');
});
check('場次的路：沒登入 401、內容不對 400、不是自己的 404；編號不分大小寫', async (w) => {
  const [a, b] = [await w.signIn(), await w.signIn()], id = await w.open(a, 'practice');
  for (const [method, path] of [['PUT', ''], ['POST', '/end'], ['POST', '/messages']] as const) isCode(await w.api(method, `/v1/interviews/${id}${path}`, null, { kind: 'practice' }), 401, 'signed_out');
  for (const body of [{}, { kind: 'other' }, { kind: ['interview'] }, { kind: 'toString' }, []]) isCode(await w.api('PUT', `/v1/interviews/${randomUUID()}`, a.t, body), 400, 'bad_request');
  isCode(await w.api('POST', `/v1/interviews/${id}/end`, b.t), 404, 'not_found');
  isCode(await w.api('POST', `/v1/interviews/${id}/messages`, b.t, { model: 'claude-sonnet-5-6', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'x' }] }), 404, 'not_found');
  isCode(await w.api('PUT', `/v1/interviews/${randomUUID()}`, a.t, { kind: 'interview' }), 402, 'no_interviews_left');
  isCode(await w.api('PUT', `/v1/interviews/${id}`, a.t, { kind: 'prep' }), 409, 'conflict');
  const upper = await w.api('POST', `/v1/interviews/${id.toUpperCase()}/end`, a.t);
  assert.deepEqual([upper.status, upper.body.id], [200, id]);
});
check('開始登入限制每個 IP：超過回 429、60 秒後再試，不碰登入物件；其他路不受限', async (w) => {
  w.limiter.answer = async (key) => key !== '192.0.2.9';
  const r = await w.send(start('192.0.2.9'));
  assert.deepEqual([r.status, (await r.json() as any).error.code, r.headers.get('retry-after')], [429, 'too_fast', '60']);
  assert.equal(w.objects.rooms().length, 0);
  assert.equal((await w.send(start('192.0.2.1'))).status, 302);
  assert.deepEqual(w.limiter.keys, ['192.0.2.9', '192.0.2.1']);
  w.limiter.answer = async () => false;
  assert.equal((await plain(w, 'GET', '/v1/me')).status, 401);
  assert.equal(w.limiter.keys.length, 2);
});
check('限制器自己壞掉：照常可以登入', async (w) => {
  w.limiter.answer = async () => { throw new Error('limiter down'); };
  await w.signIn();
});
check('沒接住的錯誤回 503，紀錄只有種類，沒有原文', async (w) => {
  const p = await w.signIn();
  const real = w.env.ACCOUNTS;
  w.env.ACCOUNTS = { idFromName: () => { throw new RangeError('LEAK postgres://user:secret@host'); }, get: () => { throw new RangeError('LEAK'); } };
  isCode(await w.api('PUT', `/v1/interviews/${randomUUID()}`, p.t, { kind: 'practice' }), 503, 'unavailable');
  w.env.ACCOUNTS = real;
  assert.doesNotMatch(w.logs(), /LEAK/);
});
for (const [what, how] of [['直接切斷', 'reset'], ['好好道別', 'polite']] as const) check(`登入、付款、轉送全部出錯一輪（資料庫${what}）：紀錄裡沒有網址參數、代碼、cookie、Email、題目`, async (w) => {
  w.db.hangUp(how);
  const p = await w.signIn();
  await w.credits(p, 1);
  const id = await w.open(p);
  await w.answer(p, id);
  const { b } = await w.visit(p);
  w.db.control.mode('error');
  assert.ok((await b.page()).status >= 500);
  await w.api('GET', '/v1/pay', p.t);
  await w.api('PUT', `/v1/interviews/${randomUUID()}`, p.t, { kind: 'interview' });
  await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email });
  await plain(w, 'GET', '/v1/auth/callback?code=SECRETCODE12345&state=SECRETSTATE12345');
  await plain(w, 'GET', '/pay?ticket=SECRETTICKET123456');
  w.db.control.mode('ok');
  await w.db.settled();
  const ai = upstream();
  w.answers.push(ai);
  const r = await w.begin(p, id);
  ai.fail(new Error('QUESTION-TEXT broke'));
  await r.text().catch(() => {});
  // done() 會核對全部的紀錄
});
