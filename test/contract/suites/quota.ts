// 約定「扣場規則」、內部模組 Quota、429、audit 的扣場
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ApiError, ERRORS, INTERVIEW_MS,type Account, type Grant, type Kind, type Usage } from '../../../src/contract.ts';
import { clock, HOUR, rejectsWith, within, type MakeQuota, type QuotaHarness, type QuotaOptions } from '../harness.ts';

// 剛好值 micros 的用量（sonnet 快取讀每 10 個 token 是 1 micro）。micros 欄位故意給 0：金額要由 quota 自己算
const usage = (micros: number): Usage => ({ model: 'claude-sonnet-5-6', input: 0, output: 0, cacheRead: micros * 10, cacheWrite: 0, micros: 0 });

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
  const ask = async (h: QuotaHarness, g: Grant, n: number) => { for (let i = 0; i < n; i++) await h.quota.allow(g); };

  run('open：回核准，4 小時到期，不先扣', async (h, time) => {
    const a = await h.account({ credits: 2 }), id = randomUUID();
    const r = await open(h, a, 'interview', id);
    assert.deepEqual(r.grant, { interview: id, account: a.id, kind: 'interview', expiresAt: time.now() + INTERVIEW_MS });
    assert.equal(r.charged, false);
    assert.equal(await h.left(a), 2);
    await h.quota.allow(r.grant);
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
    await h.quota.allow(p.grant);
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

  run('practice 每天 3 次，第 4 次 402；重送不算次數；別的帳號不受影響', async (h) => {
    const a = await h.account(), b = await h.account();
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      await open(h, a, 'practice', id);
      await open(h, a, 'practice', id);
      await h.quota.end(a, id);
    }
    await rejectsWith(open(h, a, 'practice'), 'no_interviews_left');
    await open(h, b, 'practice');
  });

  run('practice 的「每天」是台灣時間：台北 00:00 才歸零，UTC 00:00 不歸零', async (h, time) => {
    const a = await h.account();
    const three = async () => {
      for (let i = 0; i < 3; i++) await h.quota.end(a, (await open(h, a, 'practice')).grant.interview);
      await rejectsWith(open(h, a, 'practice'), 'no_interviews_left');
    };
    time.set(Date.parse('2027-01-05T15:59:00Z')); // 台北 1/5 23:59
    await three();
    time.set(Date.parse('2027-01-05T16:00:01Z')); // 台北 1/6 00:00
    await three();
    time.set(Date.parse('2027-01-06T00:00:01Z')); // UTC 換日，台北還是 1/6
    await rejectsWith(open(h, a, 'practice'), 'no_interviews_left');
    time.set(Date.parse('2027-01-06T15:59:59Z'));
    await rejectsWith(open(h, a, 'practice'), 'no_interviews_left');
  });

  run('prep：不扣場、沒有場次也能開、不占 interview 的場次', async (h) => {
    const none = await h.account(), one = await h.account({ credits: 1 });
    const p = await open(h, none, 'prep');
    assert.equal(p.grant.kind, 'prep');
    assert.equal(p.charged, false);
    await h.quota.allow(p.grant);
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

  run('prep 每天 10 次，第 11 次 402；重送不算；和 practice 分開算；台北 00:00 歸零', async (h, time) => {
    const a = await h.account();
    time.set(Date.parse('2027-01-05T15:59:00Z'));
    await use(h, a, 'prep', 9);
    const tenth = await open(h, a, 'prep');
    await open(h, a, 'prep', tenth.grant.interview);
    await h.quota.end(a, tenth.grant.interview);
    await rejectsWith(open(h, a, 'prep'), 'no_interviews_left');
    await use(h, a, 'practice', 3);
    await rejectsWith(open(h, a, 'practice'), 'no_interviews_left');
    time.set(Date.parse('2027-01-05T16:00:01Z'));
    await use(h, a, 'prep', 10);
    await rejectsWith(open(h, a, 'prep'), 'no_interviews_left');
    time.set(Date.parse('2027-01-06T00:00:01Z'));
    await rejectsWith(open(h, a, 'prep'), 'no_interviews_left');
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
    await ask(h, one, 15);
    await ask(h, two, 15);
    const e = await rejectsWith(h.quota.allow(one), 'too_fast');
    assert.ok(Number.isInteger(e.retryAfter) && e.retryAfter! >= 1 && e.retryAfter! <= 60, `retryAfter ${e.retryAfter}`);
    await h.quota.allow(other);
    time.advance(59_000);
    await rejectsWith(h.quota.allow(two), 'too_fast');
    time.advance((await rejectsWith(h.quota.allow(one), 'too_fast')).retryAfter! * 1000 + 1);
    await h.quota.allow(one);
  });

  run('429 too_fast：任意 60 秒都算，不是整分鐘歸零', async (h, time) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    time.advance(59_000);
    await ask(h, g, 30);
    time.advance(2_000);
    await rejectsWith(h.quota.allow(g), 'too_fast');
    time.advance(59_000);
    await h.quota.allow(g);
  });

  run('audit：扣場記一筆 charge，重複與並行也只有一筆；沒扣就沒有', async (h) => {
    const a = await h.account({ credits: 3 });
    const charges = async () => (await h.audit()).filter((e) => e.action === 'charge' && e.account === a.id).length;
    const g = (await open(h, a)).grant;
    await h.quota.firstText((await open(h, a, 'practice')).grant);
    await h.flush();
    assert.equal(await charges(), 0);
    await Promise.all(Array.from({ length: 10 }, () => h.quota.firstText(g)));
    await h.flush();
    assert.equal(await charges(), 1);
  });

  run('4 小時自動結束：之前可用，之後 409，占用的名額和場次放出來', async (h, time) => {
    const a = await h.account({ credits: 3 }), one = await open(h, a), two = await open(h, a);
    time.advance(INTERVIEW_MS - 1000);
    await h.quota.allow(one.grant);
    await rejectsWith(open(h, a), 'conflict');
    time.advance(2000);
    await rejectsWith(h.quota.allow(one.grant), 'conflict');
    await rejectsWith(h.quota.allow(two.grant), 'conflict');
    await rejectsWith(open(h, a, 'interview', one.grant.interview), 'conflict');
    await open(h, a);
    await open(h, a);
    assert.equal(await h.left(a), 3);
  });

  run('end：回 charged，重送相同；結束後不能再用；沒出現文字不扣', async (h) => {
    const a = await h.account({ credits: 2 }), one = await open(h, a), id = one.grant.interview;
    await h.quota.settle(one.grant, usage(10));
    assert.deepEqual(await h.quota.end(a, id), { charged: false });
    assert.deepEqual(await h.quota.end(a, id), { charged: false });
    await h.flush();
    assert.equal(await h.left(a), 2);
    await rejectsWith(h.quota.allow(one.grant), 'conflict');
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
    await rejectsWith(h.quota.allow({ ...mine.grant, account: b.id }), 'not_found', 'conflict');
    await h.quota.allow(mine.grant);
    // id＋帳號才是主鍵：B 用同一個 id 開的是 B 自己的場次
    const bs = await open(h, b, 'practice', mine.grant.interview);
    assert.equal(bs.grant.account, b.id);
    await h.quota.allow(mine.grant);
  });

  run('allow：自己捏造或改過到期時間的核准沒有用', async (h, time) => {
    const a = await h.account({ credits: 1 });
    await rejectsWith(h.quota.allow({ interview: randomUUID(), account: a.id, kind: 'interview', expiresAt: time.now() + HOUR }), 'not_found', 'conflict');
    const g = (await open(h, a)).grant;
    time.advance(INTERVIEW_MS + 1000);
    await rejectsWith(h.quota.allow({ ...g, expiresAt: time.now() + HOUR } satisfies Grant), 'conflict', 'not_found');
  });

  run('allow 不查資料庫：資料庫壞掉或卡住照樣核准', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant, before = h.db.calls();
    for (const m of ['ok', 'error', 'hang'] as const) {
      h.db.mode(m);
      await within(h.quota.allow(g), `allow（資料庫 ${m}）`);
    }
    assert.equal(h.db.calls(), before);
  });

  run('停用後下一次 allow 就是 401，也開不了場', async (h) => {
    const a = await h.account({ credits: 2 }), g = (await open(h, a)).grant;
    await h.quota.allow(g);
    await h.disable(a.id);
    await rejectsWith(h.quota.allow(g), 'signed_out');
    await rejectsWith(open(h, a), 'signed_out');
  });

  run('firstText：30 個並行只扣 1 場', async (h) => {
    const a = await h.account({ credits: 3 }), g = (await open(h, a)).grant;
    await Promise.all(Array.from({ length: 30 }, () => h.quota.firstText(g)));
    await h.flush();
    assert.equal(await h.left(a), 2);
  });

  run('firstText：資料庫壞掉時不丟錯，之後補做，只扣一次', async (h) => {
    const a = await h.account({ credits: 3 }), g = (await open(h, a)).grant;
    h.db.mode('error');
    await within(h.quota.firstText(g), 'firstText 不擋文字', 500);
    await within(h.quota.firstText(g), 'firstText 不擋文字', 500);
    await within(h.quota.allow(g), 'allow');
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
    assert.deepEqual(await h.quota.end(a, g.interview), { charged: false });
    await h.quota.firstText(g);
    await h.quota.firstText(g);
    await h.flush();
    assert.equal(await h.left(a), 2);
    assert.deepEqual(await h.quota.end(a, g.interview), { charged: true });
    const late = (await open(h, a)).grant;
    time.advance(INTERVIEW_MS + 1000);
    await h.quota.firstText(late);
    await h.flush();
    assert.equal(await h.left(a), 1);
  });

  for (const how of ['結束', '到期'] as const) {
    run(`402：已${how}但還有請求在途（allow 過、還沒 settle）且沒扣的仍占用；全部 settle 才放回`, async (h, time) => {
      const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
      await ask(h, g, 2);
      if (how === '結束') await h.quota.end(a, g.interview);
      else time.advance(INTERVIEW_MS + 1000);
      await rejectsWith(open(h, a), 'no_interviews_left');
      await h.quota.settle(g, usage(1));
      await rejectsWith(open(h, a), 'no_interviews_left');
      await h.quota.settle(g, usage(1));
      await open(h, a);
      assert.equal(await h.left(a), 1);
    });
  }

  run('402：被 allow 拒絕的那次 settle，不能把還在途的那次放掉', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    for (let i = 0; i < 29; i++) { await h.quota.allow(g); await h.quota.settle(g, usage(1)); }
    await h.quota.allow(g); // 第 30 題，在途
    await rejectsWith(h.quota.allow(g), 'too_fast');
    await h.quota.settle(g, usage(1)); // 被拒那次的費用
    await h.quota.end(a, g.interview);
    await rejectsWith(open(h, a), 'no_interviews_left');
    await h.quota.settle(g, usage(1));
    await open(h, a);
  });

  // firstText 一定在同一個回應的 settle 之前（文字出現在回應途中，settle 在回應結束後）
  for (const order of [
    ['end', 'firstText', 'settle'], ['firstText', 'end', 'settle'], ['firstText', 'settle', 'end'],
    ['end', 'settle'], ['settle', 'end'],
  ] as const) {
    run(`剩 1 場，順序 ${order.join(' → ')}，中途一直想再開一場：餘額不會是負數`, async (h) => {
      const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
      await h.quota.allow(g);
      const extra: Grant[] = [];
      const tryOpen = async () => {
        try { extra.push((await open(h, a)).grant); }
        catch (e) { assert.ok(e instanceof ApiError && e.code === 'no_interviews_left', String(e)); }
      };
      for (const step of order) {
        if (step === 'end') await h.quota.end(a, g.interview);
        else if (step === 'firstText') await h.quota.firstText(g);
        else await h.quota.settle(g, usage(1));
        await tryOpen();
      }
      for (const x of extra) await h.quota.firstText(x);
      await h.flush();
      assert.equal(await h.left(a), 0);
      // 第一場沒出現文字的話，放回的那一場要開得出來
      assert.equal(extra.length, order.includes('firstText' as never) ? 0 : 1);
    });
  }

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

  run('費用一律用 PRICES 計算，不理呼叫端給的 micros', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    const tokens = { input: 111, output: 444, cacheRead: 222, cacheWrite: 333 };
    await h.quota.settle(g, { model: 'claude-sonnet-5-6', ...tokens, micros: 999_999_999 });
    await h.flush();
    assert.equal(await h.spent(a), 5517);
    await h.quota.settle(g, { model: 'claude-haiku-5-5', ...tokens, micros: 0 });
    await h.flush();
    assert.equal(await h.spent(a), 5517 + 277);
    await h.quota.allow(g);
  });

  run('場次結束、帳號停用後的費用照記（中止的那一題也要算）', async (h) => {
    const a = await h.account({ credits: 2 }), one = (await open(h, a)).grant, two = (await open(h, a)).grant;
    await h.quota.end(a, one.interview);
    await h.quota.settle(one, usage(100));
    await h.disable(a.id);
    await h.quota.settle(two, usage(200));
    await h.flush();
    assert.equal(await h.spent(a), 300);
  });

  run('429 spend_limit：個人到上限後 allow 拒絕，別人不受影響；沒出現文字也記費用；上限可設定', async (h) => {
    const a = await h.account({ credits: 2 }), b = await h.account({ credits: 2 });
    const ga = (await open(h, a)).grant, gb = (await open(h, b)).grant;
    await h.quota.settle(ga, usage(600));
    await h.quota.allow(ga);
    await h.quota.settle(ga, usage(500));
    await h.flush();
    assert.equal(await h.spent(a), 1100);
    await rejectsWith(h.quota.allow(ga), 'spend_limit');
    await h.quota.allow(gb);
    assert.equal(await h.left(a), 2);
    assert.deepEqual(await h.quota.end(a, ga.interview), { charged: false }, 'AI 停了，結束場次照常');
  }, { perAccountMicros: 1000 });

  run('429 spend_limit：沒設定時每帳號每天 3 美元；資料庫壞掉照樣擋', async (h) => {
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await h.quota.settle(g, usage(2_999_999));
    await h.quota.allow(g);
    await h.quota.settle(g, usage(1));
    await h.flush();
    h.db.mode('error');
    await rejectsWith(h.quota.allow(g), 'spend_limit');
  });

  run('429 spend_limit：沒設定時全站每天 20 美元', async (h) => {
    const spend = async (n: number) => {
      for (let i = 0; i < n; i++) await h.quota.settle((await open(h, await h.account({ credits: 1 }))).grant, usage(2_900_000));
      await h.flush();
    };
    const probe = async () => h.quota.allow((await open(h, await h.account({ credits: 1 }))).grant);
    await spend(6); // 17.4 美元
    await probe();
    await spend(1); // 20.3 美元
    await rejectsWith(probe(), 'spend_limit');
  });

  run('429 spend_limit：全站到上限後，沒花過錢的帳號也不能用 AI；隔天（台灣）歸零', async (h, time) => {
    time.set(Date.parse('2027-01-05T15:00:00Z'));
    const a = await h.account({ credits: 1 }), b = await h.account({ credits: 1 }), c = await h.account({ credits: 2 });
    await h.quota.settle((await open(h, a)).grant, usage(800));
    await h.quota.settle((await open(h, b)).grant, usage(800));
    await h.flush();
    await rejectsWith(open(h, c).then((r) => h.quota.allow(r.grant)), 'spend_limit');
    time.set(Date.parse('2027-01-05T16:00:01Z'));
    await h.quota.allow((await open(h, c)).grant);
  }, { perAccountMicros: 1000, globalMicros: 1500 });

  run('費用上限以台灣日期計：台北 00:00 歸零，UTC 00:00 不歸零', async (h, time) => {
    time.set(Date.parse('2027-01-05T15:59:00Z'));
    const a = await h.account({ credits: 1 }), g = (await open(h, a)).grant;
    await h.quota.settle(g, usage(1000));
    await h.flush();
    time.set(Date.parse('2027-01-05T15:59:59Z'));
    await rejectsWith(h.quota.allow(g), 'spend_limit');
    time.set(Date.parse('2027-01-05T16:00:01Z'));
    await h.quota.allow(g);
    await h.quota.settle(g, usage(1000));
    await h.flush();
    assert.equal(await h.spent(a), 2000);
    time.set(Date.parse('2027-01-05T23:00:00Z'));
    const later = (await open(h, a, 'practice')).grant;
    await rejectsWith(h.quota.allow(later), 'spend_limit');
    time.set(Date.parse('2027-01-06T00:30:00Z'));
    await rejectsWith(h.quota.allow(later), 'spend_limit');
  }, { perAccountMicros: 1000 });
}
