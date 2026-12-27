// 一場只扣一次、餘額不為負、費用不超過上限。真的 Postgres、多條連線，帳直接看資料表，不靠被測的程式。
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CALL_MS, INTERVIEW_MS, MODELS, PRACTICE_PER_DAY, type Account, type Checked, type Grant, type Kind } from '../../src/contract.ts';
import { makeRelay } from '../../src/fake/relay.ts';
import { clock, HOUR, rejectsWith, sleep, until, within, type QuotaOptions } from '../contract/harness.ts';
import { done, reading, start, textDelta, upstream } from '../contract/sse.ts';
import { dayOf, openPostgres, outcome, passed, usage, values, type Bench } from './quota-kit.ts';

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => { pg = await openPostgres(); }, { timeout: 60_000 });
after(() => pg?.close());

type Time = ReturnType<typeof clock>;
const run = (name: string, body: (h: Bench, time: Time, t: TestContext) => Promise<void>, o: Partial<QuotaOptions> = {}) =>
  test(name, { timeout: 20_000 }, async (t) => {
    const time = clock(), h = await pg.make({ now: time.now, ...o });
    try { await body(h, time, t); } finally { h.db.mode('ok'); await h.close!(); }
  });

const open = (h: Bench, a: Account, kind: Kind = 'interview', id: string = randomUUID(), on = h.quota) => on.open(a, id, kind);
const ask = async (h: Bench, g: Grant, reserve = 1) => { const call = randomUUID(); await h.quota.allow(g, call, reserve); return call; };
const times = <T>(n: number, job: () => Promise<T>) => Array.from({ length: n }, () => job);

// ── 一場只扣一次 ──

run('重複按：開場、第一個字、結算各重送 20 次，而且同時進資料庫，扣 1 場', async (h) => {
  const a = await h.account({ credits: 3 }), id = randomUUID();
  const all = values(await h.together(times(20, () => open(h, a, 'interview', id))));
  for (const r of all) assert.deepEqual(r, all[0]);
  const { grant } = all[0]!, call = await ask(h, grant);
  values(await h.together([...times(20, () => h.quota.firstText(grant)), ...times(20, () => h.quota.settle(grant, call, usage(7), true))]));
  await h.flush();
  assert.deepEqual(await h.books(a, 3), [id]);
  assert.equal(await h.spent(a), 7);
  assert.deepEqual(await h.quota.end(a, id), { charged: true });
});

run('重複按：前一個還沒提交，後一個就到：結果相同，扣 1 場', async (h) => {
  const a = await h.account({ credits: 2 }), id = randomUUID();
  const [one, two] = values(await h.overlap(() => open(h, a, 'interview', id), () => open(h, a, 'interview', id)));
  assert.deepEqual(one, two);
  const { grant } = one!, call = await ask(h, grant);
  values<void>(await h.overlap(() => h.quota.firstText(grant), () => h.quota.settle(grant, call, null, true)));
  await h.flush();
  assert.deepEqual(await h.books(a, 2), [id]);
});

// 兩台裝置平常都連到同一個物件；搬機器時可能短暫有新舊兩個，這時只剩資料庫能擋
for (const where of ['同一個物件', '新舊兩個物件並存'] as const) {
  const second = (h: Bench, a: Account) => (where === '同一個物件' ? h.quota : h.twin(a));

  run(`只剩 1 場，兩台同時各開一場（${where}）：只開得了一場，餘額 0`, async (h) => {
    const a = await h.account({ credits: 1 }), other = second(h, a);
    const won = passed(await h.overlap(() => open(h, a), () => open(h, a, 'interview', randomUUID(), other)), 'no_interviews_left');
    assert.equal(won.length, 1);
    await h.quota.firstText(won[0]!.grant);
    await h.flush();
    assert.deepEqual(await h.books(a, 1), [won[0]!.grant.interview]);
  });

  run(`兩台同時開同一場、同時出第一個字（${where}）：都成功，扣 1 場`, async (h) => {
    const a = await h.account({ credits: 1 }), id = randomUUID(), other = second(h, a);
    const [one, two] = values(await h.overlap(() => open(h, a, 'interview', id), () => open(h, a, 'interview', id, other)));
    assert.deepEqual(one, two);
    values(await h.overlap(() => h.quota.firstText(one!.grant), () => other.firstText(two!.grant)));
    await h.flush();
    assert.deepEqual(await h.books(a, 1), [id]);
  });

  run(`場次還很多，兩台同時開第 2、第 3 場（${where}）：同時最多 2 場`, async (h) => {
    const a = await h.account({ credits: 9 }), other = second(h, a);
    await open(h, a);
    assert.equal(passed(await h.overlap(() => open(h, a), () => open(h, a, 'practice', randomUUID(), other)), 'conflict').length, 1);
  });

  run(`練習今天只剩 1 次，兩台同時開（${where}）：只成功一次，不扣場`, async (h) => {
    const a = await h.account({ credits: 1 }), other = second(h, a);
    for (let i = 1; i < PRACTICE_PER_DAY; i++) await h.quota.end(a, (await open(h, a, 'practice')).grant.interview);
    const won = passed(await h.overlap(() => open(h, a, 'practice'), () => open(h, a, 'practice', randomUUID(), other)), 'no_interviews_left');
    assert.equal(won.length, 1);
    await h.quota.firstText(won[0]!.grant);
    await h.flush();
    assert.deepEqual(await h.books(a, 1), []);
  });

  // 剩 1 場。A 的一題 10 分鐘沒結算，占用放掉；A 的「出過字」這時才到，同時有人要開 B
  for (const how of ['firstText', 'settle'] as const) {
    for (const lateFirst of [true, false]) {
      run(`晚到的扣場（${how}）和開新場同時，${lateFirst ? '扣場' : '開場'}先（${where}）：只有一邊成立，餘額 0`, async (h, time) => {
        const a = await h.account({ credits: 1 }), { grant } = await open(h, a), call = await ask(h, grant);
        await h.quota.end(a, grant.interview);
        time.advance(CALL_MS + 1000);
        const other = second(h, a), next = randomUUID();
        const late = () => (how === 'firstText' ? h.quota.firstText(grant) : h.quota.settle(grant, call, usage(5), true));
        const opening = () => open(h, a, 'interview', next, other);
        const [charging, opened] = lateFirst ? await h.overlap(late, opening) : (await h.overlap(opening, late)).reverse() as Awaited<ReturnType<typeof h.overlap<void, Awaited<ReturnType<typeof open>>>>>;
        values([charging]);
        const got = passed([opened], 'no_interviews_left');
        for (const { grant: g } of got) await other.firstText(g);
        await h.flush();
        assert.deepEqual(await h.books(a, 1), [got.length ? next : grant.interview]);
        const spent = await h.spent(a), least = how === 'settle' ? 5 : 1;
        // 新舊兩個物件可能都把到期的那題照預扣（1）記一次：寧可多算，不可少記
        assert.ok(spent === least || (where !== '同一個物件' && spent === least + 1), `不扣場，費用也照記；記了 ${spent}`);
      });
    }
  }
}

run('兩場都是占用放掉之後才扣，只剩 1 場：同時到也只扣得到一場', async (h, time) => {
  const a = await h.account({ credits: 2 }), one = (await open(h, a)).grant, two = (await open(h, a)).grant;
  for (const g of [one, two]) { await ask(h, g); await h.quota.end(a, g.interview); }
  time.advance(CALL_MS + 1000);
  const used = (await open(h, a)).grant;
  await h.quota.firstText(used);
  await h.flush();
  values(await h.overlap(() => h.quota.firstText(one), () => h.quota.firstText(two)));
  await h.flush();
  const charged = await h.books(a, 2);
  assert.equal(charged.length, 2);
  assert.ok(charged.includes(used.interview));
});

// ── 沒有回答就不扣 ──

run('一句回答都沒出現：被拒、只有思考、中途斷線、當機、到期、結束，都不扣；練習和準備出了字也不扣', async (h, time) => {
  const a = await h.account({ credits: 2 }), one = (await open(h, a)).grant, two = (await open(h, a)).grant;
  await h.quota.settle(one, await ask(h, one), null, false);
  await h.quota.settle(one, await ask(h, one), usage(30), false);
  const cut = await ask(h, two);
  h.restart(a);
  await h.quota.settle(two, cut, usage(12), false);
  assert.deepEqual(await h.quota.end(a, one.interview), { charged: false });
  time.advance(INTERVIEW_MS + 1000);
  for (const kind of ['practice', 'prep'] as const) {
    const g = (await open(h, a, kind)).grant, call = await ask(h, g);
    await h.quota.firstText(g);
    await h.quota.settle(g, call, usage(1), true);
  }
  await h.flush();
  assert.deepEqual(await h.books(a, 2), []);
  assert.equal(await h.spent(a), 44, '不扣場，費用照記');
});

// ── 當機重開 ──

run('出第一個字時資料庫壞掉，接著當機：鬧鐘設著，重開後補扣，只扣 1 場', async (h) => {
  const a = await h.account({ credits: 2 }), { grant } = await open(h, a), call = await ask(h, grant);
  h.db.mode('error');
  await within(h.quota.firstText(grant), '不擋住文字');
  assert.ok(Number(h.alarm(a)) > 0, '還有事沒做完，沒設鬧鐘就沒有人會來補');
  h.restart(a);
  h.db.mode('ok');
  await h.flush();
  assert.deepEqual(await h.books(a, 2), [grant.interview]);
  await h.quota.firstText(grant);
  await h.quota.settle(grant, call, null, true);
  await h.flush();
  assert.deepEqual(await h.books(a, 2), [grant.interview]);
});

for (const saved of [true, false]) {
  const how = saved ? '資料庫其實存好了' : '資料庫也沒存到';

  run(`扣場做到一半當機（${how}）：重開後補做，扣 1 場`, async (h) => {
    const a = await h.account({ credits: 2 }), { grant } = await open(h, a), held = h.hold();
    const sent = outcome(h.quota.firstText(grant));
    await held.reached();
    h.restart(a);
    const again = h.flush(); // 舊的交易還掛著，新的就開始補
    await h.stuck(again);
    if (saved) held.commit(); else held.abort();
    await sent;
    await within(again, '補做', 8000);
    await h.flush();
    assert.deepEqual(await h.books(a, 2), [grant.interview]);
    assert.equal((await open(h, a, 'interview', grant.interview)).charged, true);
    await h.quota.firstText(grant);
    await h.flush();
    assert.deepEqual(await h.books(a, 2), [grant.interview]);
  });

  run(`開場做到一半當機（${how}）：App 收到 503，用同一個 id 重送就好，不多占也不多扣`, async (h, time) => {
    const a = await h.account({ credits: 1 }), id = randomUUID(), at = time.now(), held = h.hold();
    const lost = outcome(open(h, a, 'interview', id));
    await held.reached();
    h.restart(a);
    if (saved) held.commit(); else held.abort();
    passed([await lost], 'unavailable');
    time.advance(HOUR);
    const { grant, charged } = await open(h, a, 'interview', id);
    assert.equal(charged, false);
    assert.equal(grant.expiresAt, (saved ? at : time.now()) + INTERVIEW_MS, '4 小時從真的開場那一刻算');
    await ask(h, grant);
    await h.quota.firstText(grant);
    await h.flush();
    assert.deepEqual(await h.books(a, 1), [id]);
    await rejectsWith(open(h, a), 'no_interviews_left');
  });

  run(`結算做到一半當機（${how}）：重開後補記，費用不漏，扣 1 場；重送不再多算`, async (h) => {
    const a = await h.account({ credits: 2 }), { grant } = await open(h, a), call = await ask(h, grant, 500), held = h.hold();
    const sent = outcome(h.quota.settle(grant, call, usage(70), true));
    await held.reached();
    h.restart(a);
    if (saved) held.commit(); else held.abort();
    await sent;
    await h.flush();
    assert.deepEqual(await h.books(a, 2), [grant.interview]);
    const spent = await h.spent(a);
    // 分不清存了沒有時寧可多算，但最多多一次
    assert.ok(saved ? spent === 70 || spent === 140 : spent === 70, `記了 ${spent}`);
    await h.quota.settle(grant, call, usage(70), true);
    await h.flush();
    assert.equal(await h.spent(a), spent);
  });
}

run('結束時資料庫壞掉，接著當機：重開後仍是結束，結束時間補寫進資料庫', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  h.db.mode('error');
  assert.deepEqual(await h.quota.end(a, grant.interview), { charged: false });
  h.restart(a);
  await rejectsWith(h.quota.grant(a, grant.interview), 'conflict');
  h.db.mode('ok');
  await h.flush();
  assert.equal((await h.root`select 1 from ow.interviews where id = ${grant.interview} and ended_at is not null`).length, 1);
  await open(h, a);
});

run('重開後不查資料庫就接得上：場次、今天的費用、在途的預扣都還在', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  await h.quota.settle(grant, await ask(h, grant), usage(400), false);
  await h.flush();
  const running = await ask(h, grant, 300);
  h.db.mode('error');
  h.restart(a);
  assert.deepEqual(await h.quota.grant(a, grant.interview), grant);
  await rejectsWith(ask(h, grant, 301), 'spend_limit');
  h.db.mode('ok');
  await h.quota.settle(grant, running, usage(100), false); // 400 ＋ 100
  await rejectsWith(ask(h, grant, 501), 'spend_limit');
  await ask(h, grant, 500);
}, { perAccountMicros: 1000 });

run('重開後，已結束但還有一題在途的場次仍占用；那一題出過字就扣它', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a), call = await ask(h, grant);
  await h.quota.end(a, grant.interview);
  h.restart(a);
  await rejectsWith(open(h, a), 'no_interviews_left');
  await h.quota.settle(grant, call, usage(1), true);
  await h.flush();
  assert.deepEqual(await h.books(a, 1), [grant.interview]);
});

// ── 竄改 ──

run('改過用途的核准：interview 說成 practice 不放行，扣場照真的用途', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a), fake: Grant = { ...grant, kind: 'practice' };
  await rejectsWith(ask(h, fake), 'conflict', 'not_found');
  const call = await ask(h, grant);
  await h.quota.firstText(fake);
  await h.quota.settle(fake, call, null, true);
  await h.flush();
  assert.deepEqual(await h.books(a, 1), [grant.interview]);
});

run('別人的場次、不存在的場次：不放行、不扣任何人', async (h) => {
  const a = await h.account({ credits: 2 }), b = await h.account({ credits: 2 }), { grant } = await open(h, a);
  for (const g of [{ ...grant, account: b.id }, { ...grant, interview: randomUUID() }, { ...grant, interview: randomUUID(), account: b.id }]) {
    await rejectsWith(ask(h, g), 'not_found', 'conflict');
    await outcome(h.quota.firstText(g));
    await outcome(h.quota.settle(g, randomUUID(), null, true));
  }
  await rejectsWith(h.quota.end(b, grant.interview), 'not_found');
  await h.flush();
  assert.deepEqual([await h.books(a, 2), await h.books(b, 2)], [[], []]);
  await ask(h, grant);
});

run('奇怪的金額不能把額度變大：預扣是負數、NaN、無限大都不放行；用量是負數不能把費用往下減', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  for (const bad of [-1000, NaN, Infinity, -Infinity]) assert.equal((await outcome(ask(h, grant, bad))).ok, false, `預扣 ${bad}`);
  await h.quota.settle(grant, await ask(h, grant), usage(600), false);
  await outcome(h.quota.settle(grant, await ask(h, grant), usage(-500), false));
  await h.flush();
  assert.ok(await h.spent(a) >= 600);
  await rejectsWith(ask(h, grant, 401), 'spend_limit');
}, { perAccountMicros: 1000 });

// ── 帳號刪除時還有進行中的場次 ──

for (const removeFirst of [true, false]) {
  run(`刪除帳號和最後一題的結算同時，${removeFirst ? '刪除' : '結算'}先：資料清光，費用留在全站總數，不會一直重試`, async (h) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 1 }), { grant } = await open(h, a), call = await ask(h, grant, 900);
    const other = (await open(h, b)).grant;
    const remove = () => h.dbRemove(a.id), settle = () => h.quota.settle(grant, call, usage(400), true);
    values<void>(removeFirst ? await h.overlap(remove, settle) : await h.overlap(settle, remove));
    await h.remove(a.id); // 再刪一次不算錯，這次也通知物件
    await h.flush();
    for (const table of ['interviews', 'credits', 'spend', 'audit']) {
      assert.equal((await h.root`select 1 from ow.${h.root(table)} where account_id = ${a.id}`).length, 0, table);
    }
    assert.deepEqual((await h.audit()).filter((e) => e.account !== b.id), [{ account: null, action: 'delete' }]);
    assert.equal(await h.siteSpent(), 400);
    await rejectsWith(ask(h, other, 601), 'spend_limit');
    await ask(h, other, 600);
    const calls = h.db.calls();
    await h.flush();
    assert.equal(h.db.calls(), calls, '做完了就不該再碰資料庫');
    await h.ring(a);
    assert.equal(h.alarm(a), null, '沒有事要補，響過就不該再設');
  }, { globalMicros: 1000 });
}

run('刪除或停用只做到資料庫、物件還沒收到通知：開不了新場，回 401', async (h) => {
  const a = await h.account({ credits: 2 }), b = await h.account({ credits: 2 });
  for (const x of [a, b]) await open(h, x);
  await h.dbRemove(a.id);
  await h.dbDisable(b.id);
  for (const x of [a, b]) await rejectsWith(open(h, x), 'signed_out');
  assert.equal((await h.root`select 1 from ow.accounts where id = ${a.id}`).length, 0);
});

run('刪除、停用之後當機重開：仍然不放行；刪除後物件裡不留帳號編號和 Email', async (h) => {
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant, call = await ask(h, ga);
  await h.disable(b.id);
  h.restart(b);
  await h.remove(a.id);
  h.restart(a);
  await h.quota.settle(ga, call, usage(9), true);
  await h.flush();
  await rejectsWith(ask(h, ga), 'signed_out', 'not_found');
  await rejectsWith(ask(h, gb), 'signed_out');
  await rejectsWith(open(h, a), 'signed_out');
  for (const secret of [a.id, a.email]) assert.ok(!h.stored(a).includes(secret), '刪除後還留著帳號資料');
});

// ── 費用上限 ──

run('同一帳號同時 10 題，全站那邊回得慢：先占住再問，只放行 3 題', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  assert.equal(passed(await h.slowSite(times(10, () => ask(h, grant, 300))), 'spend_limit').length, 3);
}, { perAccountMicros: 1000 });

run('10 個帳號同時問，全站剩的只夠 3 題：只放行 3 題；沒放行的結算後不占額度', async (h) => {
  const grants: Grant[] = [];
  for (let i = 0; i < 10; i++) grants.push((await open(h, await h.account({ credits: 1 }))).grant);
  const all = grants.map((g) => ({ g, call: randomUUID() }));
  const won = passed(await h.slowSite(all.map((x) => async () => { await h.quota.allow(x.g, x.call, 300); return x; })), 'spend_limit');
  assert.equal(won.length, 3);
  for (const x of all) await h.quota.settle(x.g, x.call, won.includes(x) ? usage(100) : null, false);
  await h.flush();
  assert.equal(await h.siteSpent(), 300);
  await rejectsWith(ask(h, grants[0]!, 701), 'spend_limit');
  await ask(h, grants[0]!, 700);
}, { globalMicros: 1000 });

run('全站做完了但回覆遺失：預扣回 503，結算後放掉；費用補送也只算一次', async (h) => {
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant, lost = randomUUID();
  passed([await h.losingSiteReplies(() => h.quota.allow(ga, lost, 900))], 'unavailable');
  await h.quota.settle(ga, lost, null, false);
  await h.flush();
  const call = await ask(h, ga, 1000);
  values([await h.losingSiteReplies(() => h.quota.settle(ga, call, usage(400), false))]);
  await h.flush();
  assert.equal(await h.siteSpent(), 400);
  await rejectsWith(ask(h, gb, 601), 'spend_limit');
  await ask(h, gb, 600);
}, { globalMicros: 1000 });

run('全站連不上時結算，接著當機：鬧鐘設著，重開後補送，不漏也不重複', async (h) => {
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant, call = await ask(h, ga, 900);
  h.siteDown(true);
  await within(h.quota.settle(ga, call, usage(400), false), '連不上也要返回');
  assert.ok(Number(h.alarm(a)) > 0, '還沒送到，要設著鬧鐘');
  h.restart(a);
  h.siteDown(false);
  await h.flush();
  await rejectsWith(ask(h, gb, 601), 'spend_limit');
  await ask(h, gb, 600);
}, { globalMicros: 1000 });

const body: Checked = { model: MODELS[0]!, max_tokens: 256, stream: true, messages: [{ role: 'user', content: '題目' }] };
for (const whose of ['個人', '全站'] as const) {
  run(`到${whose}上限就停 AI：不再送出任何一題；場次照樣找得到、開得了、結束得了，不多扣；隔天恢復`, async (h, time) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 1 });
    const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
    let ai = upstream(), sent = 0;
    const relay = await makeRelay({ now: time.now, quota: h.quota, apiKey: 'test-key-not-real', fetch: (r) => { sent++; return ai.fetch(r); } });
    const send = (g: Grant) => relay.send(g, structuredClone(body), new AbortController().signal);
    const answer = async (g: Grant) => {
      ai = upstream();
      const sending = send(g);
      await within(Promise.race([ai.called, sending]), '送往 AI');
      ai.push(start + textDelta('回答') + done);
      ai.close();
      return reading(await sending).all();
    };
    assert.match(await answer(ga), /回答/); // 花 5517，剩不到一題的預扣
    await until(async () => { await h.flush(); return await h.spent(a) === 5517; }, '費用記好');

    for (let i = 0; i < 3; i++) await rejectsWith(send(ga), 'spend_limit');
    if (whose === '全站') await rejectsWith(send(gb), 'spend_limit'); else assert.match(await answer(gb), /回答/);
    assert.equal(sent, whose === '全站' ? 1 : 2, '到上限之後還有題目送給 AI');

    assert.deepEqual(await h.quota.grant(a, ga.interview), ga);
    assert.equal((await open(h, a, 'interview', ga.interview)).charged, true);
    const more = (await open(h, a)).grant;
    await rejectsWith(send(more), 'spend_limit');
    assert.deepEqual(await h.quota.end(a, more.interview), { charged: false });
    assert.deepEqual(await h.quota.end(a, ga.interview), { charged: true });
    await h.flush();
    assert.deepEqual(await h.books(a, 2), [ga.interview]);
    assert.equal(await h.spent(a), 5517);

    time.advance(24 * HOUR);
    assert.match(await answer((await open(h, a)).grant), /回答/);
  }, whose === '個人' ? { perAccountMicros: 6000 } : { globalMicros: 6000 });
}

// ── 換日、換月、換年（台灣時間） ──

for (const [name, last] of [['換日', '2027-01-05'], ['換月', '2027-01-31'], ['閏年二月底', '2028-02-29'], ['換年', '2027-12-31']] as const) {
  run(`${name}：台灣 ${last} 最後一秒和下一秒的費用記在不同天，上限和練習次數一起歸零`, async (h, time) => {
    const midnight = Date.parse(`${last}T16:00:00Z`), next = dayOf(midnight);
    assert.notEqual(next, last);
    time.set(midnight - 1000);
    const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
    for (let i = 0; i < PRACTICE_PER_DAY; i++) await h.quota.end(a, (await open(h, a, 'practice')).grant.interview);
    await rejectsWith(open(h, a, 'practice'), 'no_interviews_left');
    await h.quota.settle(grant, await ask(h, grant), usage(800), false);
    await rejectsWith(ask(h, grant, 201), 'spend_limit');
    time.set(midnight);
    await h.quota.settle(grant, await ask(h, grant, 1000), usage(700), false);
    await rejectsWith(ask(h, grant, 301), 'spend_limit');
    await open(h, a, 'practice');
    await h.flush();
    const rows = await h.root`select day::text as day, micros::int as micros from ow.spend where account_id = ${a.id} order by day`;
    assert.deepEqual(rows.map((r) => [r.day, r.micros]), [[last, 800], [next, 700]]);
  }, { perAccountMicros: 1000, globalMicros: 1000 });
}

run('跨午夜：在途的預扣照樣占新的一天；結算記在結算那天；壞掉的資料庫隔天才好，仍記回原本那天', async (h, time) => {
  const midnight = Date.parse('2027-01-31T16:00:00Z');
  time.set(midnight - 1000);
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  const before = await ask(h, grant, 100), across = await ask(h, grant, 900);
  h.db.mode('error');
  await h.quota.settle(grant, before, usage(50), false);
  time.set(midnight + 1000);
  await rejectsWith(ask(h, grant, 101), 'spend_limit');
  h.db.mode('ok');
  await h.quota.settle(grant, across, usage(600), false);
  await h.flush();
  assert.deepEqual([await h.spentOn('2027-01-31'), await h.spentOn('2027-02-01')], [50, 600]);
  await rejectsWith(ask(h, grant, 401), 'spend_limit');
  await ask(h, grant, 400);
}, { perAccountMicros: 1000 });

// ── 提交結果不明：物件沒有當機，只是資料庫連線斷了，不知道存了沒有 ──

for (const saved of [true, false]) {
  for (const what of ['扣場', '費用'] as const) {
    run(`${what}提交時斷線（${saved ? '其實存好了' : '沒存到'}）：補做後剛好一次`, async (h) => {
      const a = await h.account({ credits: 2 }), { grant } = await open(h, a), call = await ask(h, grant, 100), held = h.hold();
      const sent = outcome(what === '扣場' ? h.quota.firstText(grant) : h.quota.settle(grant, call, usage(70), false));
      await held.reached();
      if (saved) held.commitSilently(); else held.abort();
      await sent;
      assert.ok(Number(h.alarm(a)) > 0, '還不確定，要設著鬧鐘');
      await h.flush();
      const calls = h.db.calls();
      await h.flush();
      assert.equal(h.db.calls(), calls, '做完了就不該再碰資料庫');
      assert.deepEqual(await h.books(a, 2), what === '扣場' ? [grant.interview] : []);
      assert.equal(await h.spent(a), what === '費用' ? 70 : 0);
    });
  }
}

run('資料庫卡死：不用資料庫的照常，開場 30 秒內回 503；卡住的寫入後來也做完了，仍只扣一次、只開一場', async (h, _, t) => {
  const a = await h.account({ credits: 2 }), { grant } = await open(h, a), call = await ask(h, grant), next = randomUUID();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** 撥快模組的計時器，最多到 ms */
  const wait = async <T>(p: Promise<T>, ms: number) => {
    let over = false;
    const r = outcome(p).finally(() => { over = true; });
    for (let gone = 0; !over && gone < ms; gone += 1000) { t.mock.timers.tick(1000); await sleep(2); }
    assert.ok(over, `${ms / 1000} 秒還沒回來`);
    return r;
  };
  h.db.mode('hang');
  const texted = outcome(h.quota.firstText(grant));
  passed([await wait(open(h, a, 'interview', next), 30_000)], 'unavailable');
  await wait(ask(h, grant).then((c) => h.quota.settle(grant, c, null, false)), 60_000);
  assert.deepEqual(await within(h.quota.grant(a, grant.interview), 'grant'), grant);
  h.db.mode('ok');
  await wait(texted, 60_000);
  t.mock.timers.reset();
  await h.quota.settle(grant, call, usage(7), true);
  await h.flush();
  assert.equal((await open(h, a, 'interview', next)).grant.interview, next);
  assert.deepEqual(await h.books(a, 2), [grant.interview]);
  assert.equal(await h.spent(a), 7);
  assert.equal((await h.root`select 1 from ow.interviews where account_id = ${a.id}`).length, 2);
});

run('管理員把場數扣回 0，開著的那一場才出字：不扣，餘額不為負，費用照記，也開不了新場', async (h) => {
  const a = await h.account({ credits: 2 }), { grant } = await open(h, a), call = await ask(h, grant);
  await h.root`insert into ow.credits (account_id, delta) values (${a.id}, -2)`;
  await h.quota.firstText(grant);
  await h.quota.settle(grant, call, usage(9), true);
  await h.flush();
  assert.deepEqual(await h.books(a, 0), []);
  assert.equal(await h.spent(a), 9);
  await h.quota.end(a, grant.interview);
  await rejectsWith(open(h, a), 'no_interviews_left');
});

run('場次編號大小寫混用是同一場：只有一列、扣 1 場', async (h) => {
  const a = await h.account({ credits: 3 }), id = 'abcdef00-1111-4222-8333-abcdefabcdef', loud = id.toUpperCase();
  const { grant } = await open(h, a, 'interview', loud);
  assert.deepEqual(await open(h, a, 'interview', id), { grant, charged: false });
  assert.equal(grant.interview, id);
  await h.quota.firstText({ ...grant, interview: loud });
  await h.quota.settle(grant, await ask(h, { ...grant, interview: loud }), null, true);
  await h.flush();
  assert.deepEqual(await h.quota.grant(a, loud), grant);
  assert.deepEqual(await h.quota.end(a, loud), { charged: true });
  assert.deepEqual(await h.books(a, 3), [id]);
});

// ── 開場的回覆遺失，物件裡沒有那一場 ──

run('物件裡沒有的場次也結束得了：查資料庫，是自己的就結束並放回名額；別人的、沒有的 404；停用 401；資料庫壞掉 503', async (h) => {
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 }), id = randomUUID(), held = h.hold();
  const lost = outcome(open(h, a, 'interview', id));
  await held.reached();
  h.restart(a);
  held.commit();
  passed([await lost], 'unavailable');
  await rejectsWith(h.quota.end(b, id), 'not_found');
  await rejectsWith(h.quota.end(a, randomUUID()), 'not_found');
  h.db.mode('error');
  await rejectsWith(h.quota.end(a, id), 'unavailable');
  h.db.mode('ok');
  for (let i = 0; i < 2; i++) assert.deepEqual(await h.quota.end(a, id), { charged: false });
  await h.flush();
  assert.equal((await h.root`select 1 from ow.interviews where id = ${id} and ended_at is not null`).length, 1);
  await rejectsWith(open(h, a, 'interview', id), 'conflict');
  await open(h, a); // 只有 1 場，名額有放回來才開得了
  await h.disable(a.id);
  await rejectsWith(h.quota.end(a, id), 'signed_out');
});

run('物件裡沒有的場次，兩台同時按結束：結果相同，結束時間只寫一次', async (h) => {
  const a = await h.account({ credits: 1 }), id = randomUUID(), held = h.hold();
  const lost = outcome(open(h, a, 'interview', id));
  await held.reached();
  h.restart(a);
  held.commit();
  await lost;
  const other = h.twin(a);
  assert.deepEqual(values(await h.overlap(() => h.quota.end(a, id), () => other.end(a, id))), [{ charged: false }, { charged: false }]);
});

// ── 儲存不隨請求數變多 ──

run('被拒的題結算後不留任何紀錄：太快、個人上限、全站上限、已結束、全站連不上、嘗試太多', async (h, time) => {
  const a = await h.account({ credits: 3 }), b = await h.account({ credits: 1 });
  const g = (await open(h, a)).grant, gone = (await open(h, a)).grant, other = (await open(h, b)).grant;
  await h.quota.end(a, gone.interview);
  await h.quota.settle(other, await ask(h, other), usage(1000), false);
  const refused: string[] = [];
  const refuse = async (on: Grant, reserve: number, code: Parameters<typeof rejectsWith>[1]) => {
    const call = randomUUID();
    await rejectsWith(h.quota.allow(on, call, reserve), code);
    await h.quota.settle(on, call, null, false);
    refused.push(call);
  };
  const round = async () => {
    time.advance(61_000);
    const asked: string[] = [];
    for (let i = 0; i < 30; i++) asked.push(await ask(h, g, 0));
    for (let i = 0; i < 10; i++) await refuse(g, 1, 'too_fast');
    for (const call of asked) await h.quota.settle(g, call, null, false);
    time.advance(61_000);
    for (let i = 0; i < 10; i++) { await refuse(g, 2001, 'spend_limit'); await refuse(g, 1001, 'spend_limit'); await refuse(gone, 1, 'conflict'); }
    h.siteDown(true);
    for (let i = 0; i < 5; i++) await refuse(g, 1, 'unavailable');
    h.siteDown(false);
    for (let i = 0; i < 100; i++) await outcome(ask(h, g, 2001));
    for (let i = 0; i < 10; i++) await refuse(g, 1, 'too_fast');
    await h.flush();
  };
  await round();
  const stored = h.stored(a);
  for (const call of refused) assert.ok(!stored.includes(call), '留著被拒的題號');
  // 放行過的題要留著擋重送；扣掉那 30 題，第二輪不該多出任何鍵
  const [before, siteBefore] = h.storedKeys(a);
  await round();
  const [later, siteAfter] = h.storedKeys(a);
  assert.ok(later! - before! <= 30, `帳號儲存多了 ${later! - before!} 個鍵`);
  assert.equal(siteAfter, siteBefore);
}, { perAccountMicros: 2000, globalMicros: 2000 });

run('超過 120 次嘗試就不再呼叫全站物件', async (h) => {
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
  await h.quota.settle(gb, await ask(h, gb), usage(1000), false);
  await h.flush();
  const before = h.siteCalls();
  for (let i = 0; i < 120; i++) await rejectsWith(ask(h, ga), 'spend_limit');
  assert.ok(h.siteCalls() - before <= 120);
  const full = h.siteCalls();
  for (let i = 0; i < 50; i++) await rejectsWith(ask(h, ga), 'too_fast');
  assert.equal(h.siteCalls(), full);
}, { globalMicros: 1000 });

run('到期超過 7 天的場次從物件儲存清掉，資料庫留著；編號仍不能重用，試了也不會又存回來', async (h, time) => {
  const a = await h.account({ credits: 5 }), ended = (await open(h, a)).grant, expired = (await open(h, a)).grant;
  await h.quota.firstText(ended);
  await h.quota.end(a, ended.interview);
  time.advance(INTERVIEW_MS + 6 * 24 * HOUR);
  await open(h, a, 'prep');
  await h.flush();
  await rejectsWith(h.quota.grant(a, expired.interview), 'conflict');
  time.advance(24 * HOUR + 1000);
  const now = (await open(h, a)).grant;
  await h.flush();
  for (const g of [ended, expired]) {
    assert.ok(!h.stored(a).includes(g.interview), '沒有清掉');
    await rejectsWith(open(h, a, 'interview', g.interview), 'conflict');
    await rejectsWith(h.quota.grant(a, g.interview), 'not_found');
    await h.flush();
    assert.ok(!h.stored(a).includes(g.interview), '又存回來了');
  }
  assert.equal((await h.root`select 1 from ow.interviews where account_id = ${a.id} and kind = 'interview'`).length, 3);
  assert.deepEqual(await h.books(a, 5), [ended.interview]);
  assert.deepEqual(await h.quota.grant(a, now.interview), now);
});

run('正式面試今天只剩 1 次，新舊兩個物件同時開：只成功一次', async (h) => {
  const a = await h.account({ credits: 50 }), other = h.twin(a);
  for (let i = 0; i < 19; i++) await h.quota.end(a, (await open(h, a)).grant.interview);
  assert.equal(passed(await h.overlap(() => open(h, a), () => open(h, a, 'interview', randomUUID(), other)), 'no_interviews_left').length, 1);
});

// ── 一直沒結算 ──

run('放行後一直沒結算：鬧鐘在到期前就設好；當機重開後照預扣記，算在到期那天，不占隔天的額度', async (h, time) => {
  const midnight = Date.parse('2027-01-31T16:00:00Z');
  time.set(midnight - 15 * 60_000);
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a), due = time.now() + CALL_MS;
  await ask(h, grant, 900);
  const armed = () => { const at = h.alarm(a); assert.ok(at !== null && at <= due + 1000, `鬧鐘是 ${at}，要等下一個請求才會記`); };
  armed();
  await h.ring(a); // 為別的事提早響了一次
  armed();
  h.restart(a);
  time.set(midnight + 30 * 60_000);
  await h.flush();
  assert.deepEqual([await h.spentOn('2027-01-31'), await h.spentOn('2027-02-01')], [900, 0]);
  assert.deepEqual(await h.books(a, 1), []);
  await ask(h, grant, 1000);
}, { perAccountMicros: 1000, globalMicros: 1000 });

run('跨午夜才到期：費用算在新的一天，個人和全站都是', async (h, time) => {
  const midnight = Date.parse('2027-01-31T16:00:00Z');
  time.set(midnight - 5 * 60_000);
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 }), { grant } = await open(h, a), other = (await open(h, b)).grant;
  await ask(h, grant, 900);
  time.set(midnight + 6 * 60_000);
  await rejectsWith(ask(h, other, 101), 'spend_limit');
  await h.flush();
  assert.deepEqual([await h.spentOn('2027-01-31'), await h.spentOn('2027-02-01')], [0, 900]);
  await rejectsWith(ask(h, grant, 101), 'spend_limit');
  await ask(h, grant, 100);
}, { perAccountMicros: 1000, globalMicros: 1000 });

run('到期時帳號物件還沒醒：全站自己先記，額度沒有空檔；帳號端補送後同一題只算一次', async (h, time) => {
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant, call = await ask(h, ga, 900);
  time.advance(CALL_MS + 1000);
  await rejectsWith(ask(h, gb, 101), 'spend_limit');
  await h.siteRestart();
  await rejectsWith(ask(h, gb, 101), 'spend_limit');
  await h.flush();
  await h.quota.settle(ga, call, usage(200), false);
  await h.flush();
  assert.equal(await h.siteSpent(), 900);
  await rejectsWith(ask(h, gb, 101), 'spend_limit');
  await ask(h, gb, 100);
}, { globalMicros: 1000 });

run('到期記帳和晚到的結算同時：只記一次', async (h, time) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a), call = await ask(h, grant, 300);
  time.advance(CALL_MS + 1000);
  values<void>(await h.overlap(() => h.flush(), () => h.quota.settle(grant, call, usage(200), false)));
  await h.flush();
  assert.equal(await h.spent(a), 300);
});

run('時鐘倒退後才放行、又一直沒結算：費用算在較晚那天，個人和全站都占額度，而且只算一次', async (h, time) => {
  const midnight = Date.parse('2027-01-31T16:00:00Z');
  time.set(midnight + 1000);
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
  await h.quota.settle(ga, await ask(h, ga), usage(100), false); // 兩邊都到過 2/1
  time.set(midnight - 30 * 60_000);
  const lost = await ask(h, ga, 600);
  time.advance(CALL_MS + 1000); // 到期時仍是 1/31
  await rejectsWith(ask(h, gb, 301), 'spend_limit'); // 全站自己先記
  await rejectsWith(ask(h, ga, 301), 'spend_limit');
  await h.flush();
  await h.quota.settle(ga, lost, usage(600), false);
  await h.flush();
  const days = async () => [await h.spentOn('2027-01-31'), await h.spentOn('2027-02-01')];
  assert.deepEqual(await days(), [0, 700]);
  for (const at of [time.now(), midnight + 60_000]) { // 時鐘追回來之後也一樣
    time.set(at);
    for (const g of [ga, gb]) {
      await rejectsWith(ask(h, g, 301), 'spend_limit');
      await h.quota.settle(g, await ask(h, g, 300), null, false);
    }
  }
  await h.flush();
  assert.deepEqual(await days(), [0, 700]);
}, { perAccountMicros: 1000, globalMicros: 1000 });

// 預扣 600。全站恢復後先照預扣記，帳號端存著的帳才送到
for (const when of ['到期前', '到期後'] as const) {
  for (const actual of [900, 200]) {
    run(`全站連不上超過 10 分鐘，實際 ${actual} 在${when}結算、恢復後才送到：全站${actual > 600 ? '只補到實際金額' : '已照預扣記的不退'}，重送也不再算`, async (h, time) => {
      const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
      const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant, call = await ask(h, ga, 600);
      const settle = () => h.quota.settle(ga, call, usage(actual), false);
      /** 全站今天剛好記了 n */
      const site = async (n: number) => {
        await rejectsWith(ask(h, gb, 1001 - n), 'spend_limit');
        await h.quota.settle(gb, await ask(h, gb, 1000 - n), null, false);
      };
      h.siteDown(true);
      if (when === '到期前') await settle();
      time.advance(CALL_MS + 1000);
      if (when === '到期後') { await h.flush(); await settle(); }
      h.siteDown(false);
      await site(600);
      await h.siteRestart(); // 記過哪幾題要存得住
      await h.flush();
      await site(Math.max(600, actual));
      await settle();
      await h.flush();
      await site(Math.max(600, actual));
      // 帳號端及時結算的就是實際金額；到期後才結算的，自己也照預扣記過
      const own = when === '到期前' ? actual : Math.max(600, actual);
      assert.equal(await h.spent(a), own);
      await rejectsWith(ask(h, ga, 951 - own), 'spend_limit');
    }, { perAccountMicros: 950, globalMicros: 1000 });
  }
}

// ── 鬧鐘和登入模組共用 ──

run('登入模組有待補、看到已有更早的鬧鐘就沒另設：場次模組做完後鬧鐘仍在，也不延後；別人存的東西不動', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  await h.neighbour(a).put('a:pending', '還沒補');
  h.db.mode('error');
  await h.quota.firstText(grant);
  const ours = h.alarm(a);
  assert.ok(ours !== null);
  h.db.mode('ok');
  await h.flush();
  await h.flush();
  assert.deepEqual(await h.books(a, 1), [grant.interview]);
  const left = h.alarm(a);
  assert.ok(left !== null && left <= ours, `鬧鐘從 ${ours} 變成 ${left}`);
  await h.remove(a.id);
  await h.flush();
  assert.ok(h.alarm(a) !== null, '刪除帳號後登入模組也可能還有事');
  assert.equal(await h.neighbour(a).get('a:pending'), '還沒補');
});

for (const [when, ms] of [['更早', 1], ['更晚', 60 * 60_000]] as const) {
  run(`登入模組的鬧鐘比場次模組要的${when}：做完後仍在，只會更早`, async (h, time) => {
    const a = await h.account({ credits: 1 }), { grant } = await open(h, a), theirs = time.now() + ms;
    await h.neighbour(a).setAlarm(theirs);
    h.db.mode('error');
    await h.quota.firstText(grant);
    const both = h.alarm(a);
    assert.ok(both !== null && (when === '更早' ? both === theirs : both < theirs), `鬧鐘是 ${both}`);
    h.db.mode('ok');
    await h.flush();
    const left = h.alarm(a);
    assert.ok(left !== null && left <= both, `鬧鐘從 ${both} 變成 ${left}`);
  });
}

run('鬧鐘空響：沒事可做時不出錯、不碰資料庫和全站、不再設新的；還沒補完就再設一個', async (h) => {
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  await h.ring(a);
  const calls = h.db.calls(), site = h.siteCalls();
  await h.ring(a);
  assert.deepEqual([h.db.calls(), h.siteCalls(), h.alarm(a)], [calls, site, null]);
  h.db.mode('error');
  await h.quota.firstText(grant);
  await h.ring(a);
  assert.ok(h.alarm(a) !== null, '還沒補完，響過之後要再設');
  h.db.mode('ok');
  await h.ring(a);
  assert.deepEqual(await h.books(a, 1), [grant.interview]);
  await h.ring(a);
  assert.equal(h.alarm(a), null);
});

// ── 時鐘不一致 ──

run('帳號端時鐘快 4 分鐘，午夜前就送來隔天的費用：全站不提早歸零，那筆算進今天', async (h, time) => {
  const midnight = Date.parse('2027-01-31T16:00:00Z');
  time.set(midnight - 2 * 60_000);
  const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
  h.clockAhead(a, 4 * 60_000);
  const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
  await h.quota.settle(gb, await ask(h, gb), usage(600), false);
  await h.quota.settle(ga, await ask(h, ga), usage(100), false);
  await h.flush();
  await rejectsWith(ask(h, gb, 301), 'spend_limit');
  await h.quota.settle(gb, await ask(h, gb, 300), null, false);
  time.set(midnight + 1000);
  await ask(h, gb, 900); // 真的換日才歸零
}, { globalMicros: 1000 });

run('時鐘倒退跨過午夜又重開：資料庫的費用記在較晚那天，仍不歸零', async (h, time) => {
  const midnight = Date.parse('2027-01-31T16:00:00Z');
  time.set(midnight + 1000);
  const a = await h.account({ credits: 1 }), { grant } = await open(h, a);
  await h.quota.settle(grant, await ask(h, grant), usage(600), false);
  await h.flush();
  time.set(midnight - 1000);
  h.restart(a);
  await h.siteRestart();
  await rejectsWith(ask(h, grant, 401), 'spend_limit');
  await h.quota.settle(grant, await ask(h, grant, 400), usage(300), false);
  await h.flush();
  assert.deepEqual([await h.spentOn('2027-01-31'), await h.spentOn('2027-02-01')], [0, 900]);
}, { perAccountMicros: 1000, globalMicros: 1000 });

// ── 對帳 ──

run('兩個帳號亂序、重複、同時做很多件事：每一筆都對得回餘額，出過字的每場剛好扣一次，費用加總相同', async (h, time) => {
  const granted = 5, owners = [await h.account({ credits: granted }), await h.account({ credits: granted })];
  let seed = 20270105;
  const dice = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const texted = new Map(owners.map((a) => [a.id, new Set<string>()])), cost = new Map(owners.map((a) => [a.id, 0]));
  for (let round = 0; round < 4; round++) {
    const jobs: (() => Promise<unknown>)[] = [], opened: { a: Account; g: Grant }[] = [];
    for (const a of owners) for (let i = 0; i < 2; i++) {
      const r = await outcome(open(h, a));
      for (const { grant: g } of passed([r], 'no_interviews_left')) opened.push({ a, g });
    }
    for (const { a, g } of opened) {
      const speaks = dice(3) > 0;
      if (speaks) texted.get(a.id)!.add(g.interview);
      for (let i = 0; i < 4; i++) {
        const call = await ask(h, g), micros = dice(500), said = speaks && (i === 0 || dice(2) > 0);
        cost.set(a.id, cost.get(a.id)! + micros);
        for (let again = 0; again <= dice(3); again++) jobs.push(() => h.quota.settle(g, call, usage(micros), said));
        if (said) jobs.push(() => h.quota.firstText(g));
      }
      jobs.push(() => h.quota.end(a, g.interview));
    }
    jobs.sort(() => dice(3) - 1);
    values(await h.together(jobs));
    await h.flush();
    time.advance(61_000); // 不碰到每分鐘 30 題
  }
  for (const a of owners) {
    assert.deepEqual(await h.books(a, granted), [...texted.get(a.id)!].sort());
    assert.equal(await h.spent(a), cost.get(a.id));
  }
  assert.equal(await h.siteSpent(), [...cost.values()].reduce((x, y) => x + y));
});
