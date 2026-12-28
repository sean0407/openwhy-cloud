// 接線：每題送往 AI 之前要等幾趟。App 感覺得到的等待幾乎都在這裡，多加一趟就會失敗；規則一條都不能少。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deferred, sleep } from '../contract/harness.ts';
import { BASE } from '../contract/signin.ts';
import { HOUR, MIN, QUESTION, check, finish, isCode, rounds, start, upstream, type Person, type World } from './kit.ts';

/** 一題，內容分 20 段、要等 gate 才開始送；reads＝拿走幾段。入口另外包一層 Request 時 Node 會先拿一兩段，不算讀 */
const AHEAD = 3;
function slowly(w: World, p: Person | null, id: string, gate: Promise<unknown> = Promise.resolve(), token = p?.t.access) {
  const seen = { reads: 0 };
  const bytes = new TextEncoder().encode(JSON.stringify(QUESTION)), size = Math.ceil(bytes.length / 20);
  const body = new ReadableStream<Uint8Array>({ async pull(c) { const at = seen.reads++ * size; await gate; c.enqueue(bytes.slice(at, at + size)); if (at + size >= bytes.length) c.close(); } }, { highWaterMark: 0 });
  const request = new Request(`${BASE}/v1/interviews/${id}/messages`, { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) } } as RequestInit);
  const answer = w.send(request).then(async (r) => { const text = await r.text(); return { status: r.status, text, body: r.status === 200 ? null : JSON.parse(text) }; });
  return { seen, answer };
}

for (const kind of ['practice', 'interview'] as const)
  check(`送往 AI 之前（${kind}）：Worker 先後只等帳號物件 2 趟，帳號只等全站 1 趟，不查資料庫`, async (w) => {
    const p = await w.signIn();
    await w.credits(p, 2);
    const id = await w.open(p, kind);
    await w.answer(p, id);
    await w.settled();
    const from = w.objects.mark(), queries = w.db.control.calls(), ai = upstream();
    w.answers.push(ai);
    const r = await w.ask(p, id), sent = w.sent.at(-1)!;
    assert.equal(w.db.control.calls(), queries, '不查資料庫');
    const before = w.objects.calls.filter((c) => c.start > from && c.start < sent), show = before.map((c) => `${c.from}→${c.binding}.${c.method}`).join('、');
    const waited = (who: string) => before.filter((c) => c.from === who && c.end < sent);
    assert.equal(rounds(waited('worker')), 2, `先後等了 ${rounds(waited('worker'))} 趟：${show}`);
    assert.ok(before.filter((c) => c.from === 'worker').length <= 3, `除了這 2 趟，最多再加一個同時的（等停用通知）：${show}`);
    assert.deepEqual(before.filter((c) => c.from === 'object').map((c) => [c.binding, c.method, c.end < sent]), [['SITE', 'reserve', true]], show);
    ai.push(start + finish);
    ai.close();
    await r.text();
  });
check('全站物件每次都指定放在亞太（建立的那一次才算數，不知道哪一次是）', async (w) => {
  const p = await w.signIn();
  await w.answer(p, await w.open(p, 'practice'));
  await w.settled();
  const site = w.objects.placed.filter((x) => x.binding === 'SITE');
  assert.ok(site.length >= 2);
  for (const { options } of site) assert.deepEqual(options, { locationHint: 'apac' });
});
check('併成一趟，擋的一樣多：沒登入、登出、過期、別人的、結束的，都不讀內容、不占費用', async (w) => {
  const p = await w.signIn(), out = await w.signIn(p.user), other = await w.signIn();
  const id = await w.open(p, 'practice'), over = await w.open(p, 'practice'), theirs = await w.open(other, 'practice');
  await w.answer(p, id);
  await w.api('POST', `/v1/interviews/${over}/end`, p.t);
  await w.api('POST', '/v1/auth/logout', out.t);
  await w.settled();
  const n = w.asked.length, from = w.objects.calls.length;
  const swapped = `${other.id}.${p.t.access.split('.')[1]}`; // 編號是別人的，後半是自己的
  for (const [what, token, room, status, code] of [
    ['沒帶憑證', undefined, id, 401, 'signed_out'], ['看不懂', 'nope', id, 401, 'signed_out'], ['編造的', `${p.id}.${'x'.repeat(43)}`, id, 401, 'signed_out'], ['換了編號', swapped, theirs, 401, 'signed_out'],
    ['登出的', out.t.access, id, 401, 'signed_out'], ['登出的，場次也不對', out.t.access, theirs, 401, 'signed_out'], ['refresh 當憑證', p.t.refresh, id, 401, 'signed_out'],
    ['別人的場次', p.t.access, theirs, 404, 'not_found'], ['沒有的場次', p.t.access, randomUUID(), 404, 'not_found'], ['結束的', p.t.access, over, 409, 'conflict'],
  ] as const) {
    const { seen, answer } = slowly(w, null, room, undefined, token), r = await answer;
    assert.deepEqual([what, r.status, r.body?.error.code], [what, status, code]);
    assert.ok(seen.reads <= AHEAD, `${what}：讀了 ${seen.reads} 段`);
  }
  w.time.advance(16 * MIN);
  isCode(await slowly(w, p, id).answer, 401, 'signed_out');
  assert.equal(w.asked.length, n);
  assert.equal(w.objects.calls.slice(from).filter((c) => c.binding === 'SITE').length, 0, '沒過的不碰全站物件');
});
check('4 小時到期的場次：409，不讀內容', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  w.time.advance(4 * HOUR + MIN);
  const { seen, answer } = slowly(w, await w.signIn(p.user), id);
  isCode(await answer, 409, 'conflict');
  assert.ok(seen.reads <= AHEAD, `讀了 ${seen.reads} 段`);
});
for (const how of ['停用', '刪除', '結束這一場'] as const)
  check(`認過人之後、內容還沒收完時${how}：不送往 AI`, async (w) => {
    const p = await w.signIn(), id = await w.open(p, 'practice');
    await w.answer(p, id);
    await w.settled();
    const from = w.objects.calls.length, gate = deferred(), { answer } = slowly(w, p, id, gate.promise), n = w.asked.length;
    await w.until(() => { const now = w.objects.calls.slice(from); return now.length > 0 && now.every((c) => c.end < Infinity); }, '認過人');
    await sleep(100);
    if (how === '停用') assert.equal(await w.disable(p), 204);
    else if (how === '刪除') assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
    else assert.equal((await w.api('POST', `/v1/interviews/${id}/end`, p.t)).status, 200);
    gate.resolve();
    const r = await answer;
    if (how === '結束這一場') isCode(r, 409, 'conflict'); else isCode(r, 401, 'signed_out');
    assert.equal(w.asked.length, n);
  }, { at: new Date().toISOString() });
check('全站的費用還沒占好就不送；占不到就不送、不記費用', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  await w.answer(p, id);
  await w.settled();
  const gate = deferred(), n = w.asked.length, spent = await w.spent(p);
  w.objects.hook.storage = (room, key) => (room.binding === 'SITE' && key.startsWith('r:') ? gate.promise : undefined);
  const asking = w.ask(p, id);
  await w.until(() => w.objects.calls.some((c) => c.method === 'reserve' && c.end === Infinity), '正在占');
  await sleep(100);
  assert.equal(w.asked.length, n, '還沒占好就送出了');
  gate.resolve();
  const r = await asking;
  assert.equal(r.status, 200);
  await r.text();
  w.objects.hook.storage = (room, key) => { if (room.binding === 'SITE' && key.startsWith('r:')) throw new Error('storage down'); };
  await w.settled();
  const now = await w.spent(p);
  assert.ok(now > spent);
  isCode(await w.api('POST', `/v1/interviews/${id}/messages`, p.t, QUESTION), 503, 'unavailable');
  assert.equal(w.asked.length, n + 1);
  w.objects.hook.storage = () => {};
  await w.settled();
  assert.equal(await w.spent(p), now);
});
