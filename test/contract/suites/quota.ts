// 約定「扣場規則」、內部模組 Quota、429、audit 的扣場
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ApiError, CALL_MS, ERRORS, INTERVIEW_MS, type Account, type Grant, type Kind, type Usage } from '../../../src/contract.ts';
import { clock, HOUR, rejectsWith, sleep, until, within, type MakeQuota, type QuotaHarness, type QuotaOptions } from '../harness.ts';

// 剛好值 micros 的用量（sonnet 快取讀每 10 個 token 是 1 micro）。micros 欄位故意給 0：金額要由 quota 自己算
const usage = (micros: number): Usage => ({ model: 'claude-sonnet-5-6', input: 0, output: 0, cacheRead: micros * 10, cacheWrite: 0, micros: 0 });
const TAIPEI_MIDNIGHT = Date.parse('2027-01-05T16:00:00Z');

export function quotaContract(make: MakeQuota) {
  const run = (name: string, body: (h: QuotaHarness, time: ReturnType<typeof clock>) => Promise<void>, o: Partial<QuotaOptions> = {}) =>
    test(`quota｜${name}`, { timeout: 10_000 }, async () => {
      const time = clock(), h = await make({ now: time.now, ...o });
      try { await body(h, time); } finally { h.db.mode('ok'); await h.flush(); await h.close?.(); }
    });
  const open = (h: QuotaHarness, a: Account, kind: Kind = 'interview', id: string = randomUUID()) => h.quota.open(a, id, kind);
  /** 開一場、結束，重複 n 次（用掉每日次數但不占名額） */
  const use = async (h: QuotaHarness, a: Account, kind: Kind, n: number) => {
    for (let i = 0; i < n; i++) await h.quota.end(a, (await open(h, a, kind)).grant.interview);
  };
  /** 放行一題，回傳它的編號（還沒 settle）。預扣預設 1 micro，不干擾其他規則 */
  const ask = async (h: QuotaHarness, g: Grant, reserve = 1) => { const call = randomUUID(); await h.quota.allow(g, call, reserve); return call; };
  const askMany = async (h: QuotaHarness, g: Grant, n: number) => { for (let i = 0; i < n; i++) await ask(h, g); };
  /** 問一題、花 micros */
  const charge = async (h: QuotaHarness, g: Grant, micros: number) => h.quota.settle(g, await ask(h, g), usage(micros), false);

  run('open：回核准，4 小時到期，不先扣', async (h, time) => {
    const a = await h.account({ credits: 2 }), id = randomUUID();
    const r = await open(h, a, 'interview', id);
    assert.deepEqual(r.grant, { interview: id, account: a.id, kind: 'interview', expiresAt: time.now() + INTERVIEW_MS });
    assert.equal(r.charged, false);
    assert.equal(await h.left(a), 2);
    await ask(h, r.grant);
  });

  run('扣場：同一個 id 重送結果相同、不延長、不多扣', async (h, time) => {
    const a = await h.account({ credits: 1 }), id = randomUUID();
    const first = await open(h, a, 'interview', id);
    time.advance(HOUR);
    assert.deepEqual(await open(h, a, 'interview', id), first, '帳上只剩開著的這一場，重送仍成功');
    await h.quota.firstText(first.grant);
    const again = await open(h, a, 'interview', id);
    assert.deepEqual(again, { grant: first.grant, charged: true });
    await h.quota.firstText(again.grant);
    assert.equal(await h.left(a), 0);
  });

  run('open：同一個 id 同時送很多次只開一場', async (h) => {
    const a = await h.account({ credits: 5 }), id = randomUUID();
    const all = await Promise.all(Array.from({ length: 10 }, () => open(h, a, 'interview', id)));
    for (const r of all) assert.deepEqual(r, all[0]);
    await open(h, a);
  });

  run('409：同一個 id 換 kind', async (h) => {
    const a = await h.account({ credits: 2 }), id = randomUUID(), pid = randomUUID();
    await open(h, a, 'interview', id);
    await rejectsWith(open(h, a, 'practice', id), 'conflict');
    await h.quota.end(a, id);
    await open(h, a, 'practice', pid);
    await rejectsWith(open(h, a, 'interview', pid), 'conflict');
    await rejectsWith(open(h, a, 'prep', pid), 'conflict');
  });

  run('402：沒有場次開不了 interview，practice 可以且不扣', async (h) => {
    const a = await h.account();
    await rejectsWith(open(h, a), 'no_interviews_left');
    const p = await open(h, a, 'practice');
    await h.quota.firstText(p.grant);
    await ask(h, p.grant);
    assert.equal(await h.left(a), 0);
    assert.equal((await open(h, a, 'practice', p.grant.interview)).charged, false);
  });

  run('402：開著還沒扣的 interview 占用場次，結束沒扣就放回；practice 不占', async (h) => {
    const a = await h.account({ credits: 1 });
    const p = await open(h, a, 'practice');
    const first = await open(h, a);
    await h.quota.end(a, p.grant.interview);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await h.quota.end(a, first.grant.interview);
    const second = await open(h, a);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await h.quota.firstText(second.grant);
    await rejectsWith(open(h, a), 'no_interviews_left');
  });

  run('402：已扣的開著場次不再重複占用', async (h) => {
    const a = await h.account({ credits: 2 });
    await h.quota.firstText((await open(h, a)).grant);
    await open(h, a);
    assert.equal(await h.left(a), 1);
  });

  run('402：同時開很多場，只剩 1 場就只開得了 1 場', async (h) => {
    const a = await h.account({ credits: 1 });
    const all = await Promise.allSettled(Array.from({ length: 8 }, () => open(h, a)));
    assert.equal(all.filter((r) => r.status === 'fulfilled').length, 1);
  });

  run('同一帳號同時最多 2 場開著；結束一場才能再開；各帳號分開算', async (h) => {
    const a = await h.account({ credits: 10 }), b = await h.account({ credits: 1 });
    const one = await open(h, a);
    await open(h, a, 'practice');
    for (const kind of ['interview', 'practice'] as const) {
      await rejectsWith(open(h, a, kind), 'conflict');
    }
    await open(h, b);
    await h.quota.end(a, one.grant.interview);
    await open(h, a);
  });

  run('同一帳號同時最多 2 場：並行開 10 場只成功 2 場', async (h) => {
    const a = await h.account({ credits: 20 });
    const all = await Promise.allSettled(Array.from({ length: 10 }, () => open(h, a)));
    assert.equal(all.filter((r) => r.status === 'fulfilled').length, 2);
    for (const r of all) if (r.status === 'rejected') { assert.ok(r.reason instanceof ApiError, String(r.reason)); assert.equal(r.reason.code, 'conflict'); }
  });

  run('429 daily_limit：practice 每天 3 次，第 4 次拒絕，沒有場次的帳號也一樣；重送不算次數；別的帳號不受影響', async (h) => {
    const a = await h.account(), b = await h.account();
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      await open(h, a, 'practice', id);
      await open(h, a, 'practice', id);
      await h.quota.end(a, id);
    }
    await rejectsWith(open(h, a, 'practice'), 'daily_limit');
    await open(h, b, 'practice');
  });

  run('429 daily_limit：practice 的「每天」是台灣時間：台北 00:00 才歸零，UTC 00:00 不歸零', async (h, time) => {
    const a = await h.account();
    const three = async () => {
      for (let i = 0; i < 3; i++) await h.quota.end(a, (await open(h, a, 'practice')).grant.interview);
      await rejectsWith(open(h, a, 'practice'), 'daily_limit');
    };
    time.set(Date.parse('2027-01-05T15:59:00Z')); // 台北 1/5 23:59
    await three();
    time.set(Date.parse('2027-01-05T16:00:01Z')); // 台北 1/6 00:00
    await three();
    time.set(Date.parse('2027-01-06T00:00:01Z')); // UTC 換日，台北還是 1/6
    await rejectsWith(open(h, a, 'practice'), 'daily_limit');
    time.set(Date.parse('2027-01-06T15:59:59Z'));
    await rejectsWith(open(h, a, 'practice'), 'daily_limit');
  });

  run('prep：不扣場、沒有場次也能開、不占 interview 的場次', async (h) => {
    const none = await h.account(), one = await h.account({ credits: 1 });
    const p = await open(h, none, 'prep');
    assert.equal(p.grant.kind, 'prep');
    assert.equal(p.charged, false);
    await ask(h, p.grant);
    await h.quota.firstText(p.grant);
    await h.flush();
    assert.equal(await h.left(none), 0);
    assert.equal((await open(h, none, 'prep', p.grant.interview)).charged, false);
    await open(h, one, 'prep');
    await open(h, one);
  });

  run('prep 另計名額，最多 2 個，第 3 個 409；和 interview、practice 互不占用', async (h) => {
    const a = await h.account({ credits: 10 });
    await open(h, a);
    await open(h, a, 'practice');
    const first = await open(h, a, 'prep');
    await open(h, a, 'prep');
    await rejectsWith(open(h, a, 'prep'), 'conflict');
    await rejectsWith(open(h, a), 'conflict');
    await h.quota.end(a, first.grant.interview);
    await open(h, a, 'prep');
    await rejectsWith(open(h, a), 'conflict');
    const b = await h.account();
    const all = await Promise.allSettled(Array.from({ length: 10 }, () => open(h, b, 'prep')));
    assert.equal(all.filter((r) => r.status === 'fulfilled').length, 2);
  });

  run('429 daily_limit：prep 每天 10 次，第 11 次拒絕；重送不算；和 practice 分開算；台北 00:00 歸零', async (h, time) => {
    const a = await h.account();
    time.set(Date.parse('2027-01-05T15:59:00Z'));
    await use(h, a, 'prep', 9);
    const tenth = await open(h, a, 'prep');
    await open(h, a, 'prep', tenth.grant.interview);
    await h.quota.end(a, tenth.grant.interview);
    await rejectsWith(open(h, a, 'prep'), 'daily_limit');
    await use(h, a, 'practice', 3);
    await rejectsWith(open(h, a, 'practice'), 'daily_limit');
    time.set(Date.parse('2027-01-05T16:00:01Z'));
    await use(h, a, 'prep', 10);
    await rejectsWith(open(h, a, 'prep'), 'daily_limit');
    time.set(Date.parse('2027-01-06T00:00:01Z'));
    await rejectsWith(open(h, a, 'prep'), 'daily_limit');
  });

  run('429 daily_limit：interview 每天最多開 20 場，還有餘額、沒扣場也算，第 21 場拒絕；重送不算；別種和別人不受影響；台北 00:00 歸零', async (h, time) => {
    time.set(TAIPEI_MIDNIGHT - 60_000);
    const a = await h.account({ credits: 50 }), b = await h.account({ credits: 1 });
    await use(h, a, 'interview', 19);
    const last = await open(h, a);
    assert.deepEqual(await open(h, a, 'interview', last.grant.interview), last);
    await rejectsWith(open(h, a), 'daily_limit');
    assert.deepEqual(await open(h, a, 'interview', last.grant.interview), last, '到上限後，已經開的仍接得回來');
    await open(h, a, 'practice');
    await open(h, b);
    time.set(TAIPEI_MIDNIGHT + 1000);
    await h.quota.end(a, last.grant.interview);
    await open(h, a);
    assert.equal(await h.left(a), 50);
  });

  run('滿 20 場又沒有餘額：先回 402 no_interviews_left，等到明天也沒用；隔天仍是 402', async (h, time) => {
    time.set(TAIPEI_MIDNIGHT - 60_000);
    const a = await h.account({ credits: 1 });
    await use(h, a, 'interview', 19);
    const last = (await open(h, a)).grant;
    await h.quota.end(a, last.interview);
    await rejectsWith(open(h, a), 'daily_limit'); // 還有 1 場
    await h.quota.firstText(last);
    await h.flush();
    assert.equal(await h.left(a), 0);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await use(h, a, 'practice', 3);
    await rejectsWith(open(h, a, 'practice'), 'daily_limit'); // 練習不看餘額
    time.set(TAIPEI_MIDNIGHT + 1000);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await open(h, a, 'practice');
  });

  run('很久以前的場次編號仍不能重用', async (h, time) => {
    const a = await h.account({ credits: 3 }), ended = (await open(h, a)).grant, expired = (await open(h, a)).grant;
    await h.quota.end(a, ended.interview);
    time.advance(INTERVIEW_MS + 8 * 24 * HOUR);
    await h.flush();
    await open(h, a);
    for (const g of [ended, expired]) for (const kind of ['interview', 'practice'] as const) await rejectsWith(open(h, a, kind, g.interview), 'conflict');
  });

  run('兩個帳號用同一個 id 開場，各扣各的', async (h) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 2 }), id = randomUUID();
    const ga = (await open(h, a, 'interview', id)).grant, gb = (await open(h, b, 'interview', id)).grant;
    await h.quota.firstText(ga);
    await h.quota.firstText(gb);
    await h.flush();
    assert.deepEqual([await h.left(a), await h.left(b)], [1, 1]);
  });

  run('429 too_fast：60 秒內第 31 題拒絕，跨場次合計，別人不受影響；等 retry-after 秒就可以', async (h, time) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 1 });
    const one = (await open(h, a)).grant, two = (await open(h, a)).grant, other = (await open(h, b)).grant;
    await askMany(h, one, 15);
    await askMany(h, two, 15);
    const e = await rejectsWith(ask(h, one), 'too_fast');
    assert.ok(Number.isInteger(e.retryAfter) && e.retryAfter! >= 1 && e.retryAfter! <= 60, `retryAfter ${e.retryAfter}`);
    await ask(h, other);
    time.advance(59_000);
    await rejectsWith(ask(h, two), 'too_fast');
    time.advance((await rejectsWith(ask(h, one), 'too_fast')).retryAfter! * 1000 + 1);
    await ask(h, one);
  });

  run('429 too_fast：任意 60 秒都算，不是整分鐘歸零', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    time.advance(59_000);
    await askMany(h, g, 30);
    time.advance(2_000);
    await rejectsWith(ask(h, g), 'too_fast');
    time.advance(59_000);
    await ask(h, g);
  });

  run('audit：扣場記一筆 charge，重複與並行也只有一筆；沒扣就沒有', async (h) => {
    const a = await h.account({ credits: 3 });
    const charges = async () => (await h.audit()).filter((e) => e.action === 'charge' && e.account === a.id).length;
    const g = (await open(h, a)).grant;
    await h.quota.firstText((await open(h, a, 'practice')).grant);
    await h.flush();
    assert.equal(await charges(), 0);
    await Promise.all(Array.from({ length: 30 }, () => h.quota.firstText(g)));
    await h.flush();
    assert.equal(await charges(), 1);
    assert.equal(await h.left(a), 2);
  });

  run('4 小時自動結束：之前可用，之後 409，占用的名額和場次放出來', async (h, time) => {
    const a = await h.account({ credits: 3 }), one = await open(h, a), two = await open(h, a);
    time.advance(INTERVIEW_MS - 1000);
    await ask(h, one.grant);
    await rejectsWith(open(h, a), 'conflict');
    time.advance(2000);
    await rejectsWith(ask(h, one.grant), 'conflict');
    await rejectsWith(ask(h, two.grant), 'conflict');
    await rejectsWith(open(h, a, 'interview', one.grant.interview), 'conflict');
    await open(h, a);
    await open(h, a);
    assert.equal(await h.left(a), 3);
  });

  run('end：回 charged，重送相同；結束後不能再用；沒出現文字不扣', async (h) => {
    const a = await h.account({ credits: 2 }), one = await open(h, a), id = one.grant.interview;
    await charge(h, one.grant, 10);
    assert.deepEqual(await h.quota.end(a, id), { charged: false });
    assert.deepEqual(await h.quota.end(a, id), { charged: false });
    await h.flush();
    assert.equal(await h.left(a), 2);
    await rejectsWith(ask(h, one.grant), 'conflict');
    await rejectsWith(open(h, a, 'interview', id), 'conflict');
    const two = await open(h, a);
    await h.quota.firstText(two.grant);
    assert.deepEqual(await h.quota.end(a, two.grant.interview), { charged: true });
    assert.deepEqual(await h.quota.end(a, two.grant.interview), { charged: true });
    assert.equal(await h.left(a), 1);
  });

  run('404：別人的場次和不存在的場次，回應完全相同，對方不受影響', async (h) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 2 }), mine = await open(h, a);
    const theirs = await rejectsWith(h.quota.end(b, mine.grant.interview), 'not_found');
    const nothing = await rejectsWith(h.quota.end(b, randomUUID()), 'not_found');
    assert.equal(theirs.message, nothing.message);
    await rejectsWith(ask(h, { ...mine.grant, account: b.id }), 'not_found', 'conflict');
    await ask(h, mine.grant);
    // id＋帳號才是主鍵：B 用同一個 id 開的是 B 自己的場次
    const bs = await open(h, b, 'practice', mine.grant.interview);
    assert.equal(bs.grant.account, b.id);
    await ask(h, mine.grant);
  });

  run('allow：自己捏造或改過到期時間的核准沒有用', async (h, time) => {
    const a = await h.account({ credits: 1 });
    await rejectsWith(ask(h, { interview: randomUUID(), account: a.id, kind: 'interview', expiresAt: time.now() + HOUR }), 'not_found', 'conflict');
    const g = (await open(h, a)).grant;
    time.advance(INTERVIEW_MS + 1000);
    await rejectsWith(ask(h, { ...g, expiresAt: time.now() + HOUR } satisfies Grant), 'conflict', 'not_found');
  });

  run('allow 不查資料庫：資料庫壞掉或卡住照樣核准', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant, before = h.db.calls();
    for (const m of ['ok', 'error', 'hang'] as const) {
      h.db.mode(m);
      await within(ask(h, g), `allow（資料庫 ${m}）`);
    }
    assert.equal(h.db.calls(), before);
  });

  run('停用後下一次 allow 就是 401，也開不了場', async (h) => {
    const a = await h.account({ credits: 2 }), g = (await open(h, a)).grant;
    await ask(h, g);
    await h.disable(a.id);
    await rejectsWith(ask(h, g), 'signed_out');
    await rejectsWith(open(h, a), 'signed_out');
  });

  run('firstText：資料庫壞掉時不丟錯，之後補做，只扣一次', async (h) => {
    const a = await h.account({ credits: 3 }), g = (await open(h, a)).grant;
    h.db.mode('error');
    await within(h.quota.firstText(g), 'firstText 不擋文字', 500);
    await within(h.quota.firstText(g), 'firstText 不擋文字', 500);
    await within(ask(h, g), 'allow');
    h.db.mode('ok');
    await h.flush();
    assert.equal(await h.left(a), 2);
    await h.quota.firstText(g);
    await h.flush();
    assert.equal(await h.left(a), 2);
    assert.deepEqual(await h.quota.end(a, g.interview), { charged: true });
  });

  run('grant：找回開著的場次，內容和開場時相同；不查資料庫', async (h, time) => {
    const a = await h.account({ credits: 2 });
    const all = [await open(h, a), await open(h, a, 'practice'), await open(h, a, 'prep')];
    time.advance(HOUR);
    const before = h.db.calls();
    for (const m of ['ok', 'error', 'hang'] as const) {
      h.db.mode(m);
      for (const { grant } of all) assert.deepEqual(await within(h.quota.grant(a, grant.interview), `grant（資料庫 ${m}）`), grant);
    }
    assert.equal(h.db.calls(), before);
  });

  run('grant：沒有或不是自己的 404（回應相同），已結束或到期 409，停用 401', async (h, time) => {
    const a = await h.account({ credits: 3 }), b = await h.account({ credits: 1 });
    const one = (await open(h, a)).grant, two = (await open(h, a)).grant;
    const theirs = await rejectsWith(h.quota.grant(b, one.interview), 'not_found');
    const nothing = await rejectsWith(h.quota.grant(b, randomUUID()), 'not_found');
    assert.equal(theirs.message, nothing.message);
    await h.quota.end(a, one.interview);
    await rejectsWith(h.quota.grant(a, one.interview), 'conflict');
    time.advance(INTERVIEW_MS + 1000);
    await rejectsWith(h.quota.grant(a, two.interview), 'conflict');
    const three = (await open(h, a)).grant;
    await h.disable(a.id);
    await rejectsWith(h.quota.grant(a, three.interview), 'signed_out');
  });

  run('場次結束後才出現第一個字仍扣一次，end 的 charged 變 true', async (h, time) => {
    const a = await h.account({ credits: 3 }), g = (await open(h, a)).grant;
    await ask(h, g);
    assert.deepEqual(await h.quota.end(a, g.interview), { charged: false });
    await h.quota.firstText(g);
    await h.quota.firstText(g);
    await h.flush();
    assert.equal(await h.left(a), 2);
    assert.deepEqual(await h.quota.end(a, g.interview), { charged: true });
    const late = (await open(h, a)).grant;
    await ask(h, late);
    time.advance(INTERVIEW_MS + 1000);
    await h.quota.firstText(late);
    await h.flush();
    assert.equal(await h.left(a), 1);
  });

  for (const how of ['結束', '到期'] as const) {
    run(`402：已${how}但還有請求在途（allow 過、還沒 settle）且沒扣的仍占用；每一題都 settle 才放回`, async (h, time) => {
      const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
      if (how === '到期') time.advance(INTERVIEW_MS - 1000);
      const one = await ask(h, g), two = await ask(h, g);
      if (how === '結束') await h.quota.end(a, g.interview);
      else time.advance(2000);
      await rejectsWith(open(h, a), 'no_interviews_left');
      await h.quota.settle(g, one, usage(1), false);
      await h.quota.settle(g, one, usage(1), false); // 重送同一題，不能算成另一題結束
      await rejectsWith(open(h, a), 'no_interviews_left');
      await h.quota.settle(g, two, null, false);
      await open(h, a);
      assert.equal(await h.left(a), 1);
    });
  }

  run('402：被 allow 拒絕的那一題 settle 幾次，都不影響還在途的題', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    for (let i = 0; i < 29; i++) await charge(h, g, 1);
    const running = await ask(h, g), refused = randomUUID();
    await rejectsWith(h.quota.allow(g, refused, 1), 'too_fast');
    await h.quota.settle(g, refused, usage(1), false);
    await h.quota.settle(g, refused, usage(1), false);
    await h.quota.end(a, g.interview);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await h.quota.settle(g, running, usage(1), false);
    await open(h, a);
    await h.flush();
    assert.equal(await h.spent(a), 30, '被拒的不記');
  });

  run('allow 後 10 分鐘沒 settle 就放回場次；之後才到的 settle 補記多出來的費用，也不影響別題', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    const lost = await ask(h, g);
    await h.quota.end(a, g.interview);
    time.advance(CALL_MS - 1000);
    await rejectsWith(open(h, a), 'no_interviews_left');
    time.advance(2000);
    const next = (await open(h, a)).grant, running = await ask(h, next);
    await h.quota.end(a, next.interview);
    await h.quota.settle(g, lost, usage(70), false);
    await h.flush();
    assert.equal(await h.spent(a), 70);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await h.quota.settle(next, running, null, false);
    await open(h, a);
  });

  run('10 分鐘從每一題自己的 allow 起算', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await ask(h, g);
    time.advance(CALL_MS - 1000);
    await ask(h, g);
    await h.quota.end(a, g.interview);
    time.advance(2000);
    await rejectsWith(open(h, a), 'no_interviews_left');
    time.advance(CALL_MS);
    await open(h, a);
  });

  // settle(T)＝這一題送出過文字（texted）。firstText 可能沒到、晚到，所以 settle(T) 自己就要扣
  for (const order of [
    ['end', 'firstText', 'settle(T)'], ['firstText', 'end', 'settle(T)'], ['firstText', 'settle(T)', 'end'],
    ['end', 'settle'], ['settle', 'end'],
    ['end', 'settle(T)'], ['settle(T)', 'end'], ['end', 'settle(T)', 'firstText'], ['settle(T)', 'firstText', 'end'], ['settle(T)', 'end', 'firstText'],
  ] as const) {
    run(`剩 1 場，順序 ${order.join(' → ')}，中途一直想再開一場：餘額不會是負數`, async (h) => {
      const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
      const call = await ask(h, g);
      const extra: Grant[] = [];
      const tryOpen = async () => {
        try { extra.push((await open(h, a)).grant); }
        catch (e) { assert.ok(e instanceof ApiError && e.code === 'no_interviews_left', String(e)); }
      };
      for (const step of order) {
        if (step === 'end') await h.quota.end(a, g.interview);
        else if (step === 'firstText') await h.quota.firstText(g);
        else await h.quota.settle(g, call, usage(1), step === 'settle(T)');
        await tryOpen();
      }
      for (const x of extra) await h.quota.firstText(x);
      await h.flush();
      assert.equal(await h.left(a), 0);
      // 第一場沒出現文字的話，放回的那一場要開得出來
      assert.equal(extra.length, order.includes('settle' as never) ? 1 : 0);
    });
  }

  const charges = async (h: QuotaHarness, a: Account) => (await h.audit()).filter((e) => e.account === a.id && e.action === 'charge').length;

  run('扣場：firstText 和帶 texted 的 settle 同時、重複到，也只扣一次', async (h) => {
    const a = await h.account({ credits: 2 }), g = (await open(h, a)).grant;
    const call = await ask(h, g), next = await ask(h, g);
    await Promise.all([
      h.quota.firstText(g), h.quota.settle(g, call, usage(1), true), h.quota.settle(g, call, usage(1), true),
      h.quota.firstText(g), h.quota.settle(g, next, usage(1), true),
    ]);
    await h.flush();
    assert.equal(await h.left(a), 1);
    assert.equal(await charges(h, a), 1);
    assert.equal((await open(h, a, 'interview', g.interview)).charged, true);
  });

  run('扣場：settle 帶 texted 但沒有用量也要扣；沒帶 texted 有用量不扣', async (h) => {
    const a = await h.account({ credits: 2 }), one = (await open(h, a)).grant, two = (await open(h, a)).grant;
    await h.quota.settle(one, await ask(h, one), null, true);
    await h.quota.settle(two, await ask(h, two), usage(5), false);
    await h.flush();
    assert.equal(await h.left(a), 1);
    assert.equal(await charges(h, a), 1);
  });

  run('扣場：practice、prep 帶 texted 也不扣', async (h) => {
    const a = await h.account({ credits: 1 });
    for (const kind of ['practice', 'prep'] as const) {
      const g = (await open(h, a, kind)).grant;
      await h.quota.settle(g, await ask(h, g), usage(1), true);
    }
    await h.flush();
    assert.equal(await h.left(a), 1);
    assert.equal(await charges(h, a), 0);
  });

  run('扣場：到期後才到的 settle(texted) 照扣；資料庫暫時壞掉之後補上', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    time.advance(INTERVIEW_MS - 1000);
    const call = await ask(h, g);
    time.advance(2000);
    h.db.mode('error');
    await h.quota.settle(g, call, usage(1), true);
    h.db.mode('ok');
    await h.flush();
    assert.equal(await h.left(a), 0);
    await rejectsWith(open(h, a), 'no_interviews_left');
  });

  // A 有一題一直沒 settle：10 分鐘後占用放掉，B 才開得出來；之後 A 的「出過字」才到
  for (const how of ['settle(texted)', 'firstText'] as const) {
    const released = async (h: QuotaHarness, time: ReturnType<typeof clock>, credits: number) => {
      const a = await h.account({ credits }), first = (await open(h, a)).grant;
      const call = await ask(h, first);
      await h.quota.end(a, first.interview);
      time.advance(CALL_MS + 1000);
      const late = () => how === 'firstText' ? h.quota.firstText(first) : h.quota.settle(first, call, usage(1), true);
      return { a, first, late };
    };

    for (const when of ['B 出字之前', 'B 出字之後'] as const) {
      run(`剩 1 場，A 占用逾時放掉又開了 B，A 的 ${how} 在${when}才到：不扣 A，餘額 0 不是 -1`, async (h, time) => {
        const { a, first, late } = await released(h, time, 1);
        const second = (await open(h, a)).grant;
        if (when === 'B 出字之前') { await late(); await late(); }
        await h.quota.firstText(second);
        if (when === 'B 出字之後') { await late(); await late(); }
        await h.flush();
        assert.equal(await h.left(a), 0);
        assert.equal(await charges(h, a), 1);
        assert.equal(await h.spent(a), 1, '不扣場，費用照記（到期時已經照預扣記了 1）');
        assert.equal((await open(h, a, 'interview', second.interview)).charged, true, '扣的是 B');
        assert.equal((await h.quota.end(a, first.interview)).charged, false);
      });
    }

    run(`剩 2 場，A 占用逾時放掉又開了 B，A 的 ${how} 才到：照扣，兩場都扣到`, async (h, time) => {
      const { a, late } = await released(h, time, 2);
      const second = (await open(h, a)).grant;
      await late();
      await h.quota.firstText(second);
      await h.flush();
      assert.equal(await h.left(a), 0);
      assert.equal(await charges(h, a), 2);
    });

    run(`剩 1 場，A 占用逾時放掉、沒開別場，A 的 ${how} 才到：照扣`, async (h, time) => {
      const { a, late } = await released(h, time, 1);
      await late();
      await h.flush();
      assert.equal(await h.left(a), 0);
      await rejectsWith(open(h, a), 'no_interviews_left');
    });
  }

  run('跨午夜才寫進資料庫、帳號已刪除：費用記在 settle 那一天', async (h, time) => {
    time.set(TAIPEI_MIDNIGHT - 60_000);
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    const call = await ask(h, g);
    h.db.mode('hang');
    const removed = h.remove(a.id), settled = h.quota.settle(g, call, usage(400), false);
    time.set(TAIPEI_MIDNIGHT + 60_000);
    h.db.mode('ok');
    await Promise.all([removed, settled]);
    await h.flush();
    assert.equal(await h.siteSpent(), 0, '隔天不算');
    time.set(TAIPEI_MIDNIGHT - 60_000);
    assert.equal(await h.siteSpent(), 400, '算在 settle 那天');
  });

  run('已刪除帳號的費用晚了兩天才能寫：資料庫不收（只收今天與昨天），不卡住', async (h, time) => {
    const start = time.now();
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    const call = await ask(h, g);
    h.db.mode('hang');
    const before = h.db.calls(), removed = h.remove(a.id), settled = h.quota.settle(g, call, usage(400), false);
    // 兩件都停在資料庫前面、刪除在前，才放行；太早放行的話先後不一定，先記費用再刪除就會照記
    await until(() => h.db.calls() >= before + 2, '刪除和費用都在等資料庫');
    time.advance(48 * HOUR);
    h.db.mode('ok');
    await within(Promise.all([removed, settled]), 'settle');
    await within(h.flush(), 'flush');
    assert.equal(await h.siteSpent(), 0);
    time.set(start);
    assert.equal(await h.siteSpent(), 0);
  });

  run('503：開場時資料庫連不上回 unavailable，不占名額也不算次數', async (h) => {
    const a = await h.account({ credits: 1 }), id = randomUUID();
    h.db.mode('error');
    for (let i = 0; i < 4; i++) {
      for (const kind of ['interview', 'practice', 'prep'] as const) {
        const e = await rejectsWith(open(h, a, kind, kind === 'interview' ? id : randomUUID()), 'unavailable');
        assert.equal(e.message, ERRORS.unavailable.message);
      }
    }
    h.db.mode('ok');
    await open(h, a, 'interview', id);
    await open(h, a, 'practice');
    await open(h, a, 'prep');
  });

  run('費用一律用 PRICES 計算，不理呼叫端給的 micros；同一題重送不重複記；null 不記', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    const tokens = { input: 111, output: 444, cacheRead: 222, cacheWrite: 333 };
    const sonnet = await ask(h, g);
    const bill: Usage = { model: 'claude-sonnet-5-6', ...tokens, micros: 999_999_999 };
    await Promise.all([h.quota.settle(g, sonnet, bill, false), h.quota.settle(g, sonnet, bill, false)]);
    await h.quota.settle(g, sonnet, bill, false);
    await h.flush();
    assert.equal(await h.spent(a), 5517);
    await h.quota.settle(g, await ask(h, g), { model: 'claude-haiku-5-5', ...tokens, micros: 0 }, false);
    await h.quota.settle(g, await ask(h, g), null, false);
    await h.flush();
    assert.equal(await h.spent(a), 5517 + 277);
    assert.equal(await h.siteSpent(), 5517 + 277);
  });

  run('場次結束、帳號停用後的費用照記（中止的那一題也要算）', async (h) => {
    const a = await h.account({ credits: 2 }), one = (await open(h, a)).grant, two = (await open(h, a)).grant;
    const first = await ask(h, one), second = await ask(h, two);
    await h.quota.end(a, one.interview);
    await h.quota.settle(one, first, usage(100), false);
    await h.disable(a.id);
    await h.quota.settle(two, second, usage(200), false);
    await h.flush();
    assert.equal(await h.spent(a), 300);
  });

  run('刪除帳號後才到的費用仍算進全站總數，全站上限照樣擋', async (h) => {
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
    const g = (await open(h, a)).grant;
    await charge(h, g, 400);
    const late = await ask(h, g);
    await h.flush();
    await h.remove(a.id);
    assert.equal(await h.siteSpent(), 400, '刪除帳號不會讓全站總數變少');
    await h.quota.settle(g, late, usage(700), false);
    await h.quota.settle(g, late, usage(700), false);
    await h.flush();
    assert.equal(await h.siteSpent(), 1100);
    await rejectsWith(ask(h, (await open(h, b)).grant), 'spend_limit');
  }, { globalMicros: 1000 });

  run('扣場時帳號已刪除就停止，不重試', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await ask(h, g);
    await h.remove(a.id);
    await within(h.quota.firstText(g), 'firstText');
    await h.flush();
    const calls = h.db.calls();
    await h.flush();
    assert.equal(h.db.calls(), calls, '不能一直重試');
    assert.equal((await h.audit()).filter((e) => e.action === 'charge').length, 0);
  });

  run('429 spend_limit：個人到上限後 allow 拒絕，別人不受影響；沒出現文字也記費用；上限可設定', async (h) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 2 });
    const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
    await charge(h, ga, 600);
    await charge(h, ga, 500);
    await h.flush();
    assert.equal(await h.spent(a), 1100);
    await rejectsWith(ask(h, ga), 'spend_limit');
    await ask(h, gb);
    assert.equal(await h.left(a), 2);
    assert.deepEqual(await h.quota.end(a, ga.interview), { charged: false }, 'AI 停了，結束場次照常');
  }, { perAccountMicros: 1000 });

  run('429 spend_limit：沒設定時每帳號每天 3 美元；資料庫壞掉照樣擋', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await charge(h, g, 2_999_999);
    await charge(h, g, 1);
    await h.flush();
    h.db.mode('error');
    await rejectsWith(ask(h, g), 'spend_limit');
  });

  run('429 spend_limit：沒設定時全站每天 20 美元', async (h) => {
    const spend = async (n: number) => {
      for (let i = 0; i < n; i++) await charge(h, (await open(h, await h.account({ credits: 1 }))).grant, 2_900_000);
      await h.flush();
    };
    const probe = async () => ask(h, (await open(h, await h.account({ credits: 1 }))).grant);
    await spend(6); // 17.4 美元
    await probe();
    await spend(1); // 20.3 美元
    await rejectsWith(probe(), 'spend_limit');
  });

  run('429 spend_limit：全站到上限後，沒花過錢的帳號也不能用 AI；隔天（台灣）歸零', async (h, time) => {
    time.set(Date.parse('2027-01-05T15:00:00Z'));
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 }), c = await h.account({ credits: 2 });
    await charge(h, (await open(h, a)).grant, 800);
    await charge(h, (await open(h, b)).grant, 800);
    await h.flush();
    await rejectsWith(open(h, c).then((r) => ask(h, r.grant)), 'spend_limit');
    time.set(Date.parse('2027-01-05T16:00:01Z'));
    await ask(h, (await open(h, c)).grant);
  }, { perAccountMicros: 1000, globalMicros: 1500 });

  run('預扣：同一帳號同時很多題也不超過個人上限；settle 後換成實際金額', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    const all = await Promise.allSettled(Array.from({ length: 10 }, () => ask(h, g, 300)));
    const passed = all.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    assert.equal(passed.length, 3);
    for (const r of all) if (r.status === 'rejected') assert.equal((r.reason as ApiError).code, 'spend_limit', String(r.reason));
    await h.quota.settle(g, passed[0]!, usage(50), false); // 已記 50，在途 600
    await ask(h, g, 300); // 950
    await rejectsWith(ask(h, g, 100), 'spend_limit');
    await h.quota.settle(g, passed[1]!, null, false); // 預扣整個放掉
    await ask(h, g, 300);
  }, { perAccountMicros: 1000 });

  run('預扣：這一題的預扣超過剩下的額度就拒絕，剛好用完可以', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await rejectsWith(ask(h, g, 1001), 'spend_limit');
    await ask(h, g, 1000);
  }, { perAccountMicros: 1000 });

  run('預扣：很多帳號同時問也不超過全站上限', async (h) => {
    const grants: Grant[] = [];
    for (let i = 0; i < 10; i++) grants.push((await open(h, await h.account({ credits: 1 }))).grant);
    const all = await Promise.allSettled(grants.map((g) => ask(h, g, 300)));
    assert.equal(all.filter((r) => r.status === 'fulfilled').length, 3);
    for (const r of all) if (r.status === 'rejected') assert.equal((r.reason as ApiError).code, 'spend_limit', String(r.reason));
  }, { globalMicros: 1000 });

  run('預扣：10 分鐘沒 settle 就照預扣記成費用（個人與全站），額度不會還回來', async (h, time) => {
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
    const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
    await ask(h, ga, 900);
    time.advance(CALL_MS + 1000);
    await rejectsWith(ask(h, ga, 101), 'spend_limit'); // 個人
    await rejectsWith(ask(h, gb, 601), 'spend_limit'); // 全站
    await h.flush();
    assert.deepEqual([await h.spent(a), await h.siteSpent()], [900, 900]);
    await rejectsWith(ask(h, ga, 101), 'spend_limit');
    await rejectsWith(ask(h, gb, 601), 'spend_limit');
    await ask(h, ga, 100);
    await ask(h, gb, 500);
  }, { perAccountMicros: 1000, globalMicros: 1500 });

  for (const [what, late, total] of [['比預扣少', usage(100), 300], ['null', null, 300], ['比預扣多', usage(450), 450]] as const) {
    run(`到期照預扣記過之後，settle 才到（${what}）：只補多出來的，不退，重送也不再算`, async (h, time) => {
      const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
      const g = (await open(h, a)).grant, other = (await open(h, b)).grant, call = await ask(h, g, 300);
      time.advance(CALL_MS + 1000);
      await h.flush();
      assert.equal(await h.spent(a), 300);
      for (let i = 0; i < 3; i++) await h.quota.settle(g, call, late, false);
      await h.flush();
      assert.deepEqual([await h.spent(a), await h.siteSpent()], [total, total]);
      await rejectsWith(ask(h, g, 1001 - total), 'spend_limit');
      await rejectsWith(ask(h, other, 1201 - total), 'spend_limit');
      await ask(h, other, 1200 - total);
    }, { perAccountMicros: 1000, globalMicros: 1200 });
  }

  run('刪除帳號時還有一題在途、之後一直沒 settle：到期照預扣算進全站總數', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant, call = await ask(h, g, 300);
    await h.remove(a.id);
    time.advance(CALL_MS + 1000);
    await h.flush();
    assert.equal(await h.siteSpent(), 300);
    await h.quota.settle(g, call, usage(300), false);
    await h.flush();
    assert.equal(await h.siteSpent(), 300);
  });

  run('settle 沒放行過的題（被拒的、捏造的）：不記費用、不扣場', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant, refused = randomUUID();
    await rejectsWith(h.quota.allow(g, refused, 1001), 'spend_limit');
    for (const call of [refused, randomUUID()]) await h.quota.settle(g, call, usage(500), true);
    await h.flush();
    assert.deepEqual([await h.spent(a), await h.siteSpent(), await h.left(a)], [0, 0, 1]);
    await ask(h, g, 1000);
  }, { perAccountMicros: 1000 });

  run('看不懂的用量照預扣記，不會變成免費，也不會往下減', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant, good = usage(5);
    const odd = [{ ...good, model: 'no-such-model' }, { ...good, input: NaN }, { ...good, output: Infinity }, { ...good, cacheRead: -50 }, { ...good, cacheWrite: undefined }];
    for (const [i, u] of odd.entries()) {
      await h.quota.settle(g, await ask(h, g, 100), u as Usage, false);
      await h.flush();
      assert.equal(await h.spent(a), 100 * (i + 1), JSON.stringify(u));
    }
  });

  run('時鐘倒退跨過台灣午夜：費用算在較晚那天，個人和全站都不歸零', async (h, time) => {
    time.set(TAIPEI_MIDNIGHT + 30_000);
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
    const g = (await open(h, a)).grant, other = (await open(h, b)).grant;
    await charge(h, g, 600);
    time.set(TAIPEI_MIDNIGHT - 1000);
    await rejectsWith(ask(h, g, 401), 'spend_limit');
    await rejectsWith(ask(h, other, 601), 'spend_limit');
    await charge(h, g, 100);
    await h.flush();
    time.set(TAIPEI_MIDNIGHT + 60_000);
    await rejectsWith(ask(h, g, 301), 'spend_limit');
    await rejectsWith(ask(h, other, 501), 'spend_limit');
    await ask(h, g, 300);
    assert.equal(await h.siteSpent(), 700);
  }, { perAccountMicros: 1000, globalMicros: 1200 });

  // 下面兩案故意不替被拒的題呼叫 settle：要驗的是 allow 自己有沒有把占住的額度收回
  run('全站那個物件連不上：allow 回 503、不放行；恢復後照常，被拒的那題不占額度', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    h.siteDown(true);
    await rejectsWith(ask(h, g, 900), 'unavailable');
    h.siteDown(false);
    await ask(h, g, 900);
  }, { perAccountMicros: 1000 });

  run('被全站上限拒絕的題，不占個人額度', async (h) => {
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 });
    const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
    const first = await ask(h, ga, 600);
    await rejectsWith(ask(h, gb, 600), 'spend_limit'); // 全站
    await h.quota.settle(ga, first, null, false);
    await ask(h, gb, 900);
  }, { perAccountMicros: 1000, globalMicros: 1000 });

  /** 全站物件載入中會回 503：等到它好了、放行一題為止 */
  const askWhenReady = async (h: QuotaHarness, g: Grant, reserve: number) => {
    for (let i = 0; ; i++) {
      try { return await ask(h, g, reserve); } catch (e) {
        if (!(e instanceof ApiError && e.code === 'unavailable') || i >= 20) throw e;
        await sleep(20);
      }
    }
  };
  const opened = async (h: QuotaHarness) => (await open(h, await h.account({ credits: 1 }))).grant;

  run('全站物件重新啟動：在途的預扣和今日累計都還在，而且不查資料庫', async (h) => {
    const a = await opened(h), b = await opened(h);
    await charge(h, a, 300);
    await h.flush();
    const inFlight = await ask(h, a, 500);
    h.db.mode('error');
    await h.siteRestart();
    await rejectsWith(ask(h, b, 201), 'spend_limit');
    await ask(h, b, 200); // 300 ＋ 500 ＋ 200
    h.db.mode('ok');
    await h.quota.settle(a, inFlight, usage(100), false); // 重啟前的預扣照樣換成實際金額
    await rejectsWith(ask(h, b, 401), 'spend_limit');
    await ask(h, b, 400);
  }, { globalMicros: 1000 });

  run('全站物件的儲存是空的：用 spend_total 算（含已刪除帳號的費用），算好前回 503', async (h) => {
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 }), c = await h.account({ credits: 1 });
    await charge(h, (await open(h, a)).grant, 400);
    await charge(h, (await open(h, b)).grant, 500);
    await h.flush();
    await h.remove(a.id);
    const g = (await open(h, c)).grant;
    h.db.mode('hang');
    await within(h.siteReset(), 'siteReset');
    await rejectsWith(within(h.quota.allow(g, randomUUID(), 1), '算好前要馬上回 503，不是卡住'), 'unavailable');
    h.db.mode('ok');
    await askWhenReady(h, g, 100);
    await rejectsWith(ask(h, g, 1), 'spend_limit');
  }, { globalMicros: 1000 });

  run('全站物件的儲存是空的而資料庫壞掉：回 503，資料庫好了之後會再算', async (h) => {
    const g = await opened(h);
    await charge(h, g, 900);
    await h.flush();
    h.db.mode('error');
    await h.siteReset();
    await rejectsWith(ask(h, g, 1), 'unavailable');
    await sleep(30);
    await rejectsWith(ask(h, g, 1), 'unavailable');
    h.db.mode('ok');
    await askWhenReady(h, g, 100);
    await rejectsWith(ask(h, g, 1), 'spend_limit');
  }, { globalMicros: 1000 });

  run('全站物件載入中收到的 settle 不漏、不重複', async (h) => {
    const a = await opened(h), b = await opened(h);
    const inFlight = await ask(h, a, 900);
    h.db.mode('hang');
    await h.siteReset();
    await rejectsWith(within(h.quota.allow(b, randomUUID(), 1), '算好前要回 503'), 'unavailable');
    const settling = h.quota.settle(a, inFlight, usage(400), false); // 寫資料庫的那一半可能要等
    await sleep(30);
    h.db.mode('ok');
    await within(settling, 'settle');
    await h.flush();
    await askWhenReady(h, b, 600);
    await rejectsWith(ask(h, b, 1), 'spend_limit');
  }, { globalMicros: 1000 });

  for (const restart of [false, true]) {
    run(`全站物件連不上時的 settle：恢復後補送、同一題不重複算${restart ? '（中間它重新啟動過）' : ''}`, async (h) => {
      const a = await opened(h), b = await opened(h);
      const call = await ask(h, a, 900);
      h.siteDown(true);
      await within(h.quota.settle(a, call, usage(400), false), '連不上時 settle 也要返回');
      await within(h.quota.settle(a, call, usage(400), false), '重送');
      if (restart) await h.siteRestart();
      h.siteDown(false);
      await h.flush();
      await h.quota.settle(a, call, usage(400), false); // 恢復後再重送一次也不能多算
      await h.flush();
      await rejectsWith(ask(h, b, 601), 'spend_limit'); // 沒補上或預扣沒放掉都會讓下面兩行其中一行失敗
      await ask(h, b, 600); // 重複算的話這裡會被拒
      await rejectsWith(ask(h, b, 1), 'spend_limit');
    }, { globalMicros: 1000 });
  }

  run('隔天才補到的 settle 屬於原本那天，不占今天的額度', async (h, time) => {
    time.set(TAIPEI_MIDNIGHT - 60_000);
    const a = await opened(h), b = await opened(h);
    const call = await ask(h, a, 900);
    h.siteDown(true);
    await within(h.quota.settle(a, call, usage(1000), false), '連不上時 settle 也要返回');
    time.set(TAIPEI_MIDNIGHT + 60_000);
    h.siteDown(false);
    await h.flush();
    await askWhenReady(h, b, 1000);
    assert.equal(await h.siteSpent(), 0);
    time.set(TAIPEI_MIDNIGHT - 60_000);
    assert.equal(await h.siteSpent(), 1000);
  }, { globalMicros: 1000 });

  run('429 too_fast：60 秒內最多嘗試 120 題，被拒的也算；超過後被拒的不再算，等 retry-after 就好；別人不受影響', async (h, time) => {
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    for (let i = 0; i < 120; i++) await rejectsWith(ask(h, g, 1001), 'spend_limit');
    time.advance(30_000);
    for (let i = 0; i < 125; i++) await rejectsWith(ask(h, g), 'too_fast');
    await ask(h, (await open(h, b)).grant);
    const { retryAfter } = await rejectsWith(ask(h, g), 'too_fast');
    assert.ok(retryAfter! >= 1 && retryAfter! <= 31, `retryAfter ${retryAfter}`);
    time.advance(retryAfter! * 1000 + 1);
    await ask(h, g);
  }, { perAccountMicros: 1000 });

  run('429 too_fast：被拒的題不算進 30 題', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await askMany(h, g, 30);
    time.advance(30_000);
    for (let i = 0; i < 40; i++) await rejectsWith(ask(h, g), 'too_fast');
    time.advance(31_000);
    await askMany(h, g, 30);
    await rejectsWith(ask(h, g), 'too_fast');
  });

  run('費用上限以台灣日期計：台北 00:00 歸零，UTC 00:00 不歸零', async (h, time) => {
    time.set(Date.parse('2027-01-05T15:59:00Z'));
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await charge(h, g, 1000);
    await h.flush();
    time.set(Date.parse('2027-01-05T15:59:59Z'));
    await rejectsWith(ask(h, g), 'spend_limit');
    time.set(Date.parse('2027-01-05T16:00:01Z'));
    await charge(h, g, 1000);
    await h.flush();
    assert.equal(await h.spent(a), 2000);
    time.set(Date.parse('2027-01-05T23:00:00Z'));
    const later = (await open(h, a, 'practice')).grant;
    await rejectsWith(ask(h, later), 'spend_limit');
    time.set(Date.parse('2027-01-06T00:30:00Z'));
    await rejectsWith(ask(h, later), 'spend_limit');
  }, { perAccountMicros: 1000 });
}
