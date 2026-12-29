// 同意說明與條款：App 看得到的規則。寫功能的人不能改 test/agreements。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IN_FORCE, BASE, VERSIONS, post } from '../contract/signin.ts';
import { MIN, isCode, rounds, upstream, start, finish, type Person, type World } from '../join/kit.ts';
import { KINDS, OLD, agree, agrees, check, deploy, kept, mustAgree, pairs, put, traces } from './kit.ts';

const NEW = { privacy: 'P'.repeat(42) + 'A', terms: 'T'.repeat(42) + 'A' };
/** 原文照送，不經過 JSON.stringify */
async function text(w: World, p: Person, body: string) {
  const r = await w.send(new Request(`${BASE}/v1/agreements`, { method: 'POST', headers: { authorization: `Bearer ${p.t.access}`, 'content-type': 'application/json' }, body })), text = await r.text();
  return { status: r.status, text, body: text ? JSON.parse(text) : null };
}

// ── POST /v1/agreements ──
check('同意現行的：204、沒有內容；記下帳號、兩個版本、資料庫自己的時間；馬上開得了場', async (w) => {
  const p = await w.signIn(undefined, false);
  mustAgree(await put(w, p));
  await agrees(w, p);
  const [row, ...more] = await kept(w, p);
  assert.deepEqual([row, more], [{ account_id: p.id, ...IN_FORCE, at: row!.at, just: true }, []]);
  assert.equal((await put(w, p)).status, 200);
});
check('內容不是剛好這兩欄、型別或長度不對、不認得的版本：400，什麼都不記，也開不了場', async (w) => {
  const p = await w.signIn(undefined, false), { privacy, terms } = IN_FORCE;
  const bodies: [string, unknown][] = [
    ['空的', {}], ['少 terms', { privacy }], ['少 privacy', { terms }], ['多一欄', { ...IN_FORCE, email: 'x' }], ['多一欄空值', { ...IN_FORCE, at: null }], ['陣列', [privacy, terms]], ['包在陣列裡', [IN_FORCE]], ['字串', privacy], ['數字', 1],
    ['兩個對調', { privacy: terms, terms: privacy }], ['拿另一份的版本', { privacy, terms: privacy }], ['不認得的', NEW], ['只有一個認得', { privacy, terms: NEW.terms }], ['大寫的欄位', { Privacy: privacy, Terms: terms }],
    ...([['null', null], ['數字', 43], ['是', true], ['陣列', [privacy]], ['物件', { value: privacy }], ['空字串', ''], ['42 字', privacy.slice(1)], ['44 字', `${privacy}A`], ['最後換行', `${privacy}\n`], ['前面空白', ` ${privacy}`], ['最後補等號', `${privacy}=`], ['不能用的字', `${privacy.slice(0, 42)}+`],
      ['全形字', '版'.repeat(43)], ['整串設定', VERSIONS.privacy.join(',')], ['原型上的名稱', 'constructor']] as const).map(([what, v]): [string, unknown] => [`privacy 是${what}`, { privacy: v, terms }]),
    ['terms 是 null', { privacy, terms: null }], ['terms 是 42 字', { privacy, terms: terms.slice(1) }], ['terms 是陣列', { privacy, terms: [terms] }],
  ];
  for (const [what, body] of bodies) {
    const r = await agree(w, p, body);
    assert.deepEqual([what, r.status, r.body?.error?.code], [what, 400, 'bad_request']);
    assert.ok(!r.text.includes(privacy) && !r.text.includes(terms), `${what}：回應不抄送來的內容`);
  }
  for (const body of ['', '{', 'null', `${JSON.stringify(IN_FORCE)}x`, `${JSON.stringify(IN_FORCE).slice(0, -1)},"__proto__":{}}`]) isCode(await text(w, p, body), 400, 'bad_request');
  assert.deepEqual(await kept(w), []);
  mustAgree(await put(w, p));
});
check('沒登入、登出、過期、停用、刪除的：不管內容對不對都是 401，什麼都不記', async (w) => {
  const make = () => w.signIn(undefined, false);
  const [out, late, off, gone, fine] = [await make(), await make(), await make(), await make(), await make()];
  await w.api('POST', '/v1/auth/logout', out.t);
  assert.equal(await w.disable(off), 204);
  assert.equal((await w.api('DELETE', '/v1/me', gone.t, { confirm: gone.user.email })).status, 204);
  const tokens: [string, string | undefined][] = [
    ['沒帶憑證', undefined], ['看不懂', 'nope'], ['編造的', `${fine.id}.${'x'.repeat(43)}`], ['換了編號', `${fine.id}.${late.t.access.split('.')[1]}`], ['refresh 當憑證', fine.t.refresh],
    ['登出的', out.t.access], ['停用的', off.t.access], ['刪除的', gone.t.access],
  ];
  const all = async (list: typeof tokens) => {
    for (const [what, access] of list) for (const body of [IN_FORCE, { privacy: 'x' }]) {
      const r = await w.send(post('/v1/agreements', body, access)), code = (await r.json() as any).error.code;
      assert.deepEqual([what, r.status, code], [what, 401, 'signed_out']);
    }
  };
  await all(tokens);
  w.time.advance(16 * MIN);
  await all([['過期的', late.t.access]]);
  assert.deepEqual(await kept(w), []);
});
check('這條路只有 POST，而且要一字不差：其他方法、多一層、結尾多斜線都是 404', async (w) => {
  const p = await w.signIn();
  for (const [method, path] of [['GET', '/v1/agreements'], ['PUT', '/v1/agreements'], ['DELETE', '/v1/agreements'], ['PATCH', '/v1/agreements'], ['POST', '/v1/agreements/'], ['POST', '/v1/agreements/x'], ['POST', '/v1/agreement'], ['POST', '/agreements'], ['POST', '/v1/me/agreements']] as const)
    isCode(await w.api(method, path, p.t, method === 'GET' ? undefined : IN_FORCE), 404, 'not_found');
});
check('認得但不是現行的：204、照樣記下，但開不了場；兩份各一個現行的、分在兩筆也不算', async (w) => {
  const p = await w.signIn(undefined, false);
  await agrees(w, p, OLD);
  assert.deepEqual(await pairs(w, p), [OLD]);
  for (const kind of KINDS) mustAgree(await put(w, p, kind));
  const mixed = [{ privacy: IN_FORCE.privacy, terms: OLD.terms }, { privacy: OLD.privacy, terms: IN_FORCE.terms }];
  for (const one of mixed) {
    await agrees(w, p, one);
    for (const kind of KINDS) mustAgree(await put(w, p, kind));
  }
  assert.deepEqual(await pairs(w, p), [OLD, ...mixed]);
  await agrees(w, p);
  assert.equal((await put(w, p)).status, 200);
});
check('同一組再送：每次 204，不多記，留著第一次的時間；之後送舊的也不影響開場', async (w) => {
  const p = await w.signIn(undefined, false);
  await agrees(w, p);
  const first = await kept(w, p);
  assert.equal(first.length, 1);
  w.time.advance(5 * MIN);
  for (let i = 0; i < 4; i++) await agrees(w, p);
  assert.deepEqual(await kept(w, p), first);
  await agrees(w, p, OLD);
  assert.equal((await put(w, p)).status, 200);
});
check('一個人同意不算另一個人的；同一個人的每台裝置都算', async (w) => {
  const a = await w.signIn(undefined, false), again = await w.signIn(a.user, false), b = await w.signIn(undefined, false);
  await agrees(w, a);
  assert.equal((await put(w, again)).status, 200);
  mustAgree(await put(w, b));
  assert.deepEqual([(await kept(w, a)).length, (await kept(w, b)).length], [1, 0]);
});

// ── 開新的一場 ──
check('沒同意就開場（三種都是）：403；不扣場、不留場次、不記在帳號物件裡；同意後同一個 id 就開得了', async (w) => {
  const p = await w.signIn(undefined, false);
  await w.credits(p, 2);
  const before = await traces(w, p);
  for (const kind of KINDS) {
    const id = randomUUID();
    mustAgree(await put(w, p, kind, id));
    mustAgree(await put(w, p, kind, id));
    isCode(await w.api('POST', `/v1/interviews/${id}/end`, p.t), 404, 'not_found');
    isCode(await w.api('POST', `/v1/interviews/${id}/messages`, p.t, { model: 'claude-sonnet-5-6', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'x' }] }), 404, 'not_found');
  }
  assert.deepEqual([await traces(w, p), await w.left(p), w.asked.length], [before, 2, 0]);
  const id = randomUUID();
  mustAgree(await put(w, p, 'interview', id));
  await agrees(w, p);
  const r = await put(w, p, 'interview', id);
  assert.deepEqual([r.status, r.body], [200, { id, kind: 'interview', state: 'open', charged: false }]);
});
check('被擋下的不算今天的次數：擋了 6 次，同意後今天的 3 場練習都還在', async (w) => {
  const p = await w.signIn(undefined, false);
  for (let i = 0; i < 6; i++) mustAgree(await put(w, p));
  await agrees(w, p);
  for (let i = 0; i < 3; i++) await w.api('POST', `/v1/interviews/${await w.open(p, 'practice')}/end`, p.t);
  isCode(await put(w, p), 429, 'daily_limit');
});
check('先後：401、400、已經有的場次照舊，再來才是 403；403 在 402、429、開太多場之前', async (w) => {
  const p = await w.signIn(undefined, false);
  isCode(await w.api('PUT', `/v1/interviews/${randomUUID()}`, null, { kind: 'practice' }), 401, 'signed_out');
  isCode(await put(w, p, 'exam'), 400, 'bad_request');
  mustAgree(await put(w, p, 'interview')); // 沒有場次，但不是 402
  await agrees(w, p);
  isCode(await put(w, p, 'interview'), 402, 'no_interviews_left');
  const ended = await w.open(p, 'practice'), open = await w.open(p, 'practice');
  await w.api('POST', `/v1/interviews/${ended}/end`, p.t);
  await w.api('POST', `/v1/interviews/${await w.open(p, 'practice')}/end`, p.t);
  isCode(await put(w, p), 429, 'daily_limit');
  deploy(w, { privacy: [IN_FORCE.privacy, NEW.privacy], terms: [IN_FORCE.terms, NEW.terms] });
  mustAgree(await put(w, p));
  isCode(await put(w, p, 'practice', ended), 409, 'conflict');
  isCode(await put(w, p, 'prep', open), 409, 'conflict');
  assert.equal((await put(w, p, 'practice', open)).status, 200);
});
check('同時開太多場的人換了版本：先說要同意（403），同意後才說開太多（409）', async (w) => {
  const p = await w.signIn();
  await w.credits(p, 20);
  let r = await put(w, p, 'interview');
  for (let i = 0; r.status === 200 && i < 20; i++) r = await put(w, p, 'interview');
  isCode(r, 409, 'conflict');
  deploy(w, { privacy: [...VERSIONS.privacy, NEW.privacy], terms: VERSIONS.terms });
  mustAgree(await put(w, p, 'interview'));
  await agrees(w, p, { privacy: NEW.privacy, terms: IN_FORCE.terms });
  isCode(await put(w, p, 'interview'), 409, 'conflict');
});

// ── 換了現行版本 ──
check('部署新版本後：開著的那一場照樣重送、問、結束；新的一場要重新同意；拿舊的那組來同意不算', async (w) => {
  const p = await w.signIn();
  await w.credits(p, 3);
  const id = await w.open(p);
  deploy(w, { privacy: [...VERSIONS.privacy, NEW.privacy], terms: [...VERSIONS.terms, NEW.terms] });
  for (const kind of KINDS) mustAgree(await put(w, p, kind));
  assert.deepEqual((await put(w, p, 'interview', id)).body, { id, kind: 'interview', state: 'open', charged: false });
  assert.match(await w.answer(p, id), /ANSWER-TEXT/);
  await w.settled();
  assert.equal(await w.left(p), 2, '照樣扣場');
  assert.deepEqual((await w.api('POST', `/v1/interviews/${id}/end`, p.t)).body, { id, state: 'ended', charged: true });
  await agrees(w, p);
  mustAgree(await put(w, p));
  await agrees(w, p, { privacy: NEW.privacy, terms: IN_FORCE.terms });
  mustAgree(await put(w, p));
  await agrees(w, p, NEW);
  for (const kind of KINDS) assert.equal((await put(w, p, kind)).status, 200, kind);
  assert.equal((await kept(w, p)).length, 3, '以前同意過的都留著');
});
for (const only of ['privacy', 'terms'] as const)
  check(`只換一份（${only}）也要重新同意；設定改回去，以前同意過的那一組就算數`, async (w) => {
    const p = await w.signIn(), next = { ...VERSIONS, [only]: [...VERSIONS[only], NEW[only]] };
    deploy(w, next);
    mustAgree(await put(w, p));
    deploy(w, VERSIONS);
    assert.equal((await put(w, p)).status, 200);
    deploy(w, next);
    await agrees(w, p, { ...IN_FORCE, [only]: NEW[only] });
    assert.equal((await put(w, p)).status, 200);
  });
check('從設定拿掉的版本不再認得：400；以前記下的還在', async (w) => {
  const p = await w.signIn(undefined, false);
  await agrees(w, p, OLD);
  deploy(w, { privacy: [IN_FORCE.privacy], terms: [IN_FORCE.terms] });
  isCode(await agree(w, p, OLD), 400, 'bad_request');
  assert.deepEqual(await pairs(w, p), [OLD]);
  await agrees(w, p);
  assert.equal((await put(w, p)).status, 200);
});

// ── 其他的路都不問 ──
check('沒同意過的人：看剩幾場、換新、下單、看訂單、登出、刪除帳號都照常', async (w) => {
  const p = await w.signIn(undefined, false), q = await w.signIn(undefined, false);
  await w.scheduled();
  const t = await w.paid(p);
  assert.equal((await w.order(t)).status, 'paid');
  assert.equal(await w.left(p), 1);
  assert.equal((await w.api('GET', '/v1/pay', p.t)).status, 200);
  assert.equal((await w.send(post('/v1/auth/refresh', { refresh: q.t.refresh }))).status, 200);
  assert.equal((await w.api('POST', '/v1/auth/logout', p.t)).status, 204);
  assert.equal((await w.api('DELETE', '/v1/me', (await w.signIn(p.user, false)).t, { confirm: p.user.email })).status, 204);
  assert.deepEqual(await kept(w), []);
});
check('換了版本之後問一題：和以前一樣只等帳號物件 2 趟、不查資料庫', async (w) => {
  const p = await w.signIn(), id = await w.open(p, 'practice');
  deploy(w, { privacy: [...VERSIONS.privacy, NEW.privacy], terms: VERSIONS.terms });
  mustAgree(await put(w, p));
  await w.answer(p, id);
  await w.settled();
  const from = w.objects.mark(), queries = w.db.control.calls(), ai = upstream();
  w.answers.push(ai);
  const r = await w.ask(p, id), sent = w.sent.at(-1)!;
  assert.equal(r.status, 200);
  assert.equal(w.db.control.calls(), queries, '不查資料庫');
  assert.equal(rounds(w.objects.calls.filter((c) => c.from === 'worker' && c.start > from && c.end < sent)), 2);
  ai.push(start + finish);
  ai.close();
  await r.text();
});

// ── 刪除帳號 ──
check('刪除帳號：同意的紀錄一起刪，別人的還在；用同一個 Google 再登入是新帳號，要再同意', async (w) => {
  const p = await w.signIn(), other = await w.signIn();
  await agrees(w, p, OLD);
  const theirs = await kept(w, other);
  assert.deepEqual([(await kept(w, p)).length, theirs.length], [2, 1]);
  assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
  assert.deepEqual(await kept(w), theirs);
  const again = await w.signIn(p.user, false);
  assert.notEqual(again.id, p.id);
  mustAgree(await put(w, again));
  await agrees(w, again);
  assert.equal((await put(w, again)).status, 200);
});
