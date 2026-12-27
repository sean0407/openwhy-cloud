// 大量登入、連線不夠、卡住、回應遺失：有上限、有時限，不連累別人，也不讓人白白重來。數字見 CONTRACT.md「上限與時限」
import assert from 'node:assert/strict';
import { AUTH_STATE_MS, CODE_MS } from '../../src/contract.ts';
import { isError, sleep } from '../contract/harness.ts';
import { pkce, startUrl } from '../contract/signin.ts';
import { newKey } from './google.ts';
import { ADMIN_KEY, bearer, check, code, exchange, login, logout, newUser, refresh, tokens, who, type GoogleUser, type RealHarness, type Tokens } from './real.ts';

const MAX_CODES = 5000, SWEEP_GAP_MS = 30_000, MAX_LIST = 1000;
/** 約定是 15 秒；電腦忙的時候計時器會晚一點 */
const LIMIT_MS = 15_000, SLACK_MS = 2000;

const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
const { challenge } = pkce();
const start = (h: RealHarness) => h.handle(new Request(startUrl({ challenge, port: '50123', state: 'app-state-0123456789' }), { redirect: 'manual' }));
const person = async (h: RealHarness, user: GoogleUser = newUser()) => { const t = await login(h, user); return { user, t, id: (await who(h, t.access))!.id }; };
const erase = (h: RealHarness, p: { user: GoogleUser; t: Tokens }) => h.handle(bearer(p.t.access, 'DELETE', '/v1/me', { confirm: p.user.email }));
const reload = (h: RealHarness, id: string) => h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${id}/reload`));
const count = (all: Response[], status: number) => all.filter((r) => r.status === status).length;
/** 每次換一個人，走到 Google 驗證成功為止；回傳 callback 的回應 */
const verified = async (h: RealHarness) => h.approveGoogle((await start(h)).headers.get('location')!, newUser());
/** 發出 n 個沒人來換的登入碼，每個都要成功 */
async function fill(h: RealHarness, n: number) {
  for (let left = n; left > 0; left -= 100) {
    const all = await Promise.all(many(Math.min(left, 100), () => verified(h)));
    assert.equal(count(all, 302), all.length, '還沒滿就被擋');
  }
}
const full = async (res: Response) => {
  assert.equal(res.headers.get('location'), null, '不能轉址');
  await isError(res, 'unavailable');
};

// ── 1. 大量登入碼（開始登入不占名額，見 start.test.ts） ──
check('登入碼：同時最多 5000 個，同時搶也不會超過；滿了 callback 回 503 不轉址，重新啟動後還是滿的；過期後自己空出來', async (h, time) => {
  await fill(h, MAX_CODES - 10);
  const race = await Promise.all(many(60, () => verified(h)));
  assert.equal(count(race, 302), 10);
  for (const r of race) if (r.status !== 302) await full(r);
  h.restart();
  await full(await verified(h));
  time.advance(CODE_MS + 1000);
  await h.flush();
  time.advance(SWEEP_GAP_MS);
  await h.flush();
  assert.equal((await verified(h)).status, 302, '過期的還占著名額');
  time.advance(AUTH_STATE_MS + 1000);
  await h.flush();
  time.advance(SWEEP_GAP_MS);
  await h.flush();
  assert.equal(h.storage(), '');
  assert.ok(h.objects.largest() <= MAX_LIST, `一次讀出 ${h.objects.largest()} 筆`);
}, undefined, 90_000);

check('登入碼滿了：開始登入、已經拿到登入碼的、登入中的人、登出、停用、刪除都不受影響；換掉一個就空出一個', async (h) => {
  const a = await person(h), b = await person(h), c = await person(h), d = await person(h), waiting = await code(h);
  await fill(h, MAX_CODES - 1);
  const began = pkce(), user = newUser();
  const first = await h.handle(new Request(startUrl({ challenge: began.challenge, port: '50123', state: 'app-state-0123456789' }), { redirect: 'manual' }));
  assert.equal(first.status, 302, '開始登入也被擋');
  await full(await h.approveGoogle(first.headers.get('location')!, user));

  assert.equal((await h.handle(bearer(a.t.access))).status, 200);
  a.t = await tokens(await refresh(h, a.t.refresh));
  assert.equal((await logout(h, b.t.access)).status, 204);
  await h.dbDisable(c.id);
  assert.equal((await reload(h, c.id)).status, 204);
  assert.equal(h.quota.last(c.id), 'disabled');
  assert.equal((await erase(h, d)).status, 204);
  assert.deepEqual(await Promise.all([a, b, c, d].map(async (p) => await who(h, p.t.access) !== null)), [true, false, false, false]);

  await tokens(await exchange(h, waiting));
  // 被擋下的那一次什麼都沒存：同一個 state 沒過期，回 Google 再按一次同意就走得完
  const back = await h.approveGoogle(first.headers.get('location')!, user);
  assert.equal(back.status, 302, '換掉的沒有空出名額，或被擋下的那次把 state 用掉了');
  await full(await verified(h));
  await tokens(await exchange(h, { code: new URL(back.headers.get('location')!).searchParams.get('code')!, verifier: began.verifier }));
}, undefined, 90_000);

const swept = (h: RealHarness) => h.objects.rings.filter((r) => r.binding === 'SIGNINS').map((r) => r.at);
check('清理：不管多少登入碼陸續過期，鬧鐘兩次至少隔 30 秒；最後清乾淨，之後不再響', async (h, time) => {
  for (let i = 0; i < 90; i++) {
    if (i % 3 === 0) await code(h);
    time.advance(1000);
    await h.flush();
  }
  for (let t = 0; t < AUTH_STATE_MS + 2 * SWEEP_GAP_MS; t += 1000) { time.advance(1000); await h.flush(); }
  const at = swept(h);
  assert.ok(at.length > 0);
  for (let i = 1; i < at.length; i++) assert.ok(at[i]! - at[i - 1]! >= SWEEP_GAP_MS, `隔 ${at[i]! - at[i - 1]!} 毫秒就又響了`);
  assert.equal(h.storage(), '');
  for (let t = 0; t < 60; t++) { time.advance(60_000); await h.flush(); }
  assert.equal(swept(h).length, at.length, '沒有東西要清還在響');
});

check('清理：登入碼都換掉之後，鬧鐘不空轉——到 state 過期為止最多再響兩次', async (h, time) => {
  await login(h);
  for (let t = 0; t < AUTH_STATE_MS + SWEEP_GAP_MS; t += 1000) { time.advance(1000); await h.flush(); }
  assert.ok(swept(h).length <= 2, `響了 ${swept(h).length} 次`);
  assert.ok(!h.storage().includes('SIGNINS'));
});

// ── 2. 連線不夠 ──
check('連線：一個帳號不管同時做多少事，資料庫連線最多 1 條', async (h) => {
  const user = newUser(), devices: Tokens[] = [];
  for (let i = 0; i < 6; i++) devices.push(await login(h, user));
  h.restart();
  await sleep(100);
  const idle = h.line.count(true).open;
  const all = await Promise.all([
    ...many(20, (i) => h.handle(bearer(devices[i % 3]!.access))), ...devices.slice(0, 3).map((t) => refresh(h, t.refresh)), ...devices.slice(3, 5).map((t) => logout(h, t.access)),
  ]);
  assert.ok(all.every((r) => r.status < 300));
  assert.ok(h.line.count().peak - idle <= 1, `多開了 ${h.line.count().peak - idle} 條`);
});

for (const skip of [0, 1]) {
  check(`連線不足（換碼的第 ${skip + 1} 條連線被拒一次）：等一下自己再試，一次就登入`, async (h) => {
    const c = await code(h);
    h.restart();
    h.line.refuse(1, skip);
    await tokens(await exchange(h, c));
    assert.equal(h.line.refusing(), 0, '對照組：真的有一條被拒');
  });
}

check('連線不足被拒一次：refresh、GET /v1/me、reload、刪除也都自己再試，不會失敗', async (h) => {
  const a = await person(h);
  const once = async (what: string, send: () => Promise<Response>) => {
    h.restart();
    h.line.refuse(1);
    const res = await send();
    assert.ok(res.status < 300, `${what}：${res.status}`);
    assert.equal(h.line.refusing(), 0, `對照組：${what}真的有一條被拒`);
    return res;
  };
  a.t = await tokens(await once('refresh', () => refresh(h, a.t.refresh)));
  await once('me', () => h.handle(bearer(a.t.access)));
  await once('reload', () => reload(h, a.id));
  await once('刪除', () => erase(h, a));
});

for (const [name, spoil] of Object.entries<(h: RealHarness) => void>({
  '一切正常（對照）': () => {},
  '連線一直不足': (h) => h.line.refuse(1000),
  '只有帳號物件連不上': (h) => h.line.refuse(1000, 1),
  '資料庫斷線': (h) => h.db.mode('error'),
  '找到帳號的那筆提交後回應遺失': (h) => h.line.loseCommit(),
  '寫登入的那筆提交後回應遺失': (h) => h.line.loseCommit(1),
})) {
  check(`換碼時${name}：不管回 200 還是 503，都沒有白白作廢；恢復後同一個登入碼能登入，但成功過就不能再用`, async (h) => {
    const c = await code(h);
    h.restart();
    spoil(h);
    let res = await exchange(h, c);
    if (res.status !== 200) {
      await isError(res, 'unavailable');
      h.line.refuse(0);
      h.db.mode('ok');
      // 驅動程式連不上之後會隔一下才肯再連，等它幾秒
      for (let i = 0; i < 10; i++) {
        res = await exchange(h, c);
        if (res.status !== 503) break;
        await sleep(500);
      }
    }
    const t = await tokens(res);
    assert.ok(await who(h, t.access));
    await isError(await exchange(h, c), 'bad_request');
    h.restart(); // 作廢要存下來，不能只記在記憶體
    await isError(await exchange(h, c), 'bad_request');
  });
}

check('換碼時資料庫斷線回 503：那個登入碼過期後不能用；verifier 不對的還是立刻作廢', async (h, time) => {
  const late = await code(h), wrong = await code(h);
  h.db.mode('error');
  await isError(await exchange(h, late), 'unavailable');
  await isError(await exchange(h, { ...wrong, verifier: pkce().verifier }), 'bad_request');
  h.db.mode('ok');
  await isError(await exchange(h, wrong), 'bad_request');
  time.advance(61_000);
  await isError(await exchange(h, late), 'bad_request');
  assert.deepEqual((await h.rows()).logins, []);
});

check('300 個新帳號同時換碼（資料庫只有 100 條連線）：沒有登入碼被白白作廢，503 的再送同一個就成功', async (h) => {
  const left = [];
  for (let i = 0; i < 300; i += 30) left.push(...await Promise.all(many(30, () => code(h))));
  const end = Date.now() + 45_000;
  for (let todo = left; todo.length;) {
    assert.ok(Date.now() < end, `還有 ${todo.length} 個登不進去`);
    const all = await Promise.all(todo.map((c) => exchange(h, c)));
    for (const r of all) if (r.status !== 200) await isError(r, 'unavailable');
    todo = todo.filter((_, i) => all[i]!.status !== 200);
    if (todo.length) await sleep(1000);
  }
  assert.equal((await h.rows()).accounts!.length, 300);
}, undefined, 90_000);

// ── 3. 一筆卡死，不連累別人 ──
check('一個換碼的連線卡死直到逾時：同時換碼的其他人全部成功', async (h) => {
  // 每筆找帳號都要 2 秒，逾時的那一刻一定有別人正在做
  await h.root.unsafe(`create function ow.nap() returns trigger language plpgsql as $$ begin perform pg_sleep(2); return new; end $$;
    create trigger nap before insert on ow.accounts for each row execute function ow.nap()`);
  const codes = await Promise.all(many(16, () => code(h))), stuck = codes.pop()!;
  h.line.stallNext();
  let done = false;
  const first = exchange(h, stuck).finally(() => { done = true; });
  await sleep(200);
  const others: Promise<Response>[] = [];
  for (const c of codes) {
    if (done) break;
    others.push(exchange(h, c));
    await sleep(1000);
  }
  await isError(await first, 'unavailable');
  const all = await Promise.all(others);
  assert.deepEqual(all.map((r) => r.status), all.map(() => 200));
}, undefined, 60_000);

// ── 4. 每個請求的總時限 ──
/** 每個請求都要在時限內回 503 */
async function inTime(all: Record<string, Promise<Response>>) {
  const from = Date.now();
  const late = await Promise.all(Object.entries(all).map(async ([what, one]) => {
    const got = await Promise.race([one, sleep(LIMIT_MS + SLACK_MS).then(() => null)]);
    return got ? got.status === 503 ? [] : [`${what} 回 ${got.status}`] : [`${what} 超過 ${Date.now() - from} 毫秒沒有回應`];
  }));
  assert.deepEqual(late.flat(), []);
}

check('總時限：資料庫整個卡住，排在後面的也在 15 秒內回 503；放開後，回過 503 的不會偷偷生效', async (h) => {
  const user = newUser(), devices: Tokens[] = [];
  for (let i = 0; i < 5; i++) devices.push(await login(h, user));
  const id = (await who(h, devices[0]!.access))!.id, other = await person(h), c = await code(h);
  h.db.mode('hang');
  await inTime({
    ...Object.fromEntries(devices.map((t, i) => [`refresh ${i}`, refresh(h, t.refresh)])),
    me: h.handle(bearer(devices[0]!.access)), reload: reload(h, id), 刪除: erase(h, { user, t: devices[0]! }), 換碼: exchange(h, c), 別人的刪除: erase(h, other),
  });
  h.db.mode('ok');
  h.line.count(true);
  await sleep(1500);
  assert.deepEqual((await h.rows()).accounts!.length, 2, '回了 503 的刪除後來還是做了');
  for (const [i, t] of devices.entries()) {
    const next = await refresh(h, t.refresh);
    assert.equal(next.status, 200, `第 ${i} 台：回了 503 的 refresh 後來還是做了，等於把人登出`);
  }
}, undefined, 60_000);

check('總時限：跨物件呼叫一直沒回應、Google 一步比一步慢，也都在 15 秒內回 503', async (h) => {
  const a = await person(h), b = await person(h), c = await code(h);
  const s = pkce(), began = await h.handle(new Request(startUrl({ challenge: s.challenge, port: '50123', state: 'app-state-0123456789' }), { redirect: 'manual' }));
  const slow = async (r: Request, ms: number) => {
    await Promise.race([sleep(ms), new Promise((_, no) => { r.signal.addEventListener('abort', () => no(r.signal.reason)); })]);
    return undefined;
  };
  // 新的 kid 逼它去抓金鑰：兩步各自都不到 10 秒，加起來超過時限
  h.google.key = newKey();
  h.google.published = [h.google.key];
  h.google.override = (r) => slow(r, 9000);
  const callback = h.approveGoogle(began.headers.get('location')!, newUser());
  await sleep(300);
  h.objects.hang(true);
  await inTime({
    callback, 換碼: exchange(h, c), refresh: refresh(h, a.t.refresh), me: h.handle(bearer(a.t.access)),
    登出: logout(h, b.t.access), reload: reload(h, a.id), 刪除: erase(h, a),
  });
}, undefined, 60_000);

check('登出不等資料庫：資料庫卡住、前面還有工作在排隊，一秒內回 204 並失效；恢復後自己補寫', async (h, time) => {
  const user = newUser(), one = await login(h, user), two = await login(h, user);
  h.db.mode('hang');
  const queued = refresh(h, one.refresh).catch(() => null);
  await sleep(50);
  const from = Date.now(), res = await Promise.race([logout(h, two.access), sleep(1000).then(() => null)]);
  assert.ok(res, `登出等了 ${Date.now() - from} 毫秒還沒回`);
  assert.equal(res.status, 204);
  assert.equal(await who(h, two.access), null);
  h.db.mode('error');
  await queued;
  h.db.mode('ok');
  time.advance(10 * 60_000);
  await h.flush();
  assert.equal((await h.audit()).filter((e) => e.action === 'logout').length, 1);
  await isError(await refresh(h, two.refresh), 'signed_out');
});

// ── 5. 刪除的回應遺失 ──
check('刪除：資料庫已經提交但回應遺失，立刻再查一次：回 204、馬上失效、通知扣場，不等鬧鐘', async (h) => {
  const user = newUser(), a = await person(h, user), other = await login(h, user), waiting = await code(h, user);
  h.line.loseCommit();
  assert.equal((await erase(h, a)).status, 204);
  assert.deepEqual((await h.rows()).accounts, []);
  assert.equal(await who(h, a.t.access), null);
  assert.equal(await who(h, other.access), null);
  assert.equal(h.quota.last(a.id), 'deleted');
  await isError(await exchange(h, waiting), 'bad_request');
  assert.deepEqual(await h.audit(), [{ account: null, action: 'delete' }]);
  assert.ok(!(await h.dump()).includes(a.id));
});

check('刪除：已經提交，但回應一直不來：留了時間再查一次，15 秒內回 204、馬上失效、通知扣場', async (h) => {
  const a = await person(h), other = await login(h, a.user), from = Date.now();
  h.line.loseCommit(0, 'silent');
  const res = await erase(h, a), took = Date.now() - from;
  assert.deepEqual((await h.rows()).accounts, [], '對照組：真的刪掉了');
  assert.equal(res.status, 204);
  assert.ok(took <= LIMIT_MS + SLACK_MS, `${took} 毫秒`);
  assert.equal(await who(h, a.t.access), null);
  assert.equal(await who(h, other.access), null);
  assert.equal(h.quota.last(a.id), 'deleted');
});

for (const how of ['cut', 'silent'] as const) {
  check(`刪除：提交後${how === 'cut' ? '回應遺失' : '回應一直不來'}、再查也連不上：回 503，舊憑證馬上就不能用，重新啟動也一樣；恢復後鬧鐘自己收尾`, async (h, time) => {
    const a = await person(h);
    h.line.loseCommit(0, how);
    h.line.refuse(1000);
    await isError(await erase(h, a), 'unavailable');
    assert.deepEqual((await h.rows()).accounts, [], '對照組：真的刪掉了');
    assert.equal(await who(h, a.t.access), null, '資料已經刪了，舊憑證還能用');
    h.restart();
    assert.equal(await who(h, a.t.access), null, '重新啟動後舊憑證又能用');
    h.line.refuse(0);
    time.advance(10 * 60_000);
    await h.flush();
    assert.equal(await who(h, a.t.access), null);
    assert.equal(h.quota.last(a.id), 'deleted');
    assert.ok(!h.storage().includes(a.id));
  });
}

check('刪除：其實沒有提交、當下又查不到：回 503；恢復後查清楚沒刪，refresh 照樣能用，不會把人登出', async (h, time) => {
  const a = await person(h), b = await person(h);
  for (const p of [a, b]) {
    h.restart(); // 不留舊連線，再查那一次才真的連不上
    h.line.loseCommit(0, 'never');
    // 刪除自己用掉一條連線之後，後面的都拒絕
    h.line.refuse(1000, 1);
    await isError(await erase(h, p), 'unavailable');
    h.line.refuse(0);
  }
  assert.equal((await h.rows()).accounts!.length, 2, '對照組：沒有刪掉');
  a.t = await tokens(await refresh(h, a.t.refresh)); // 不等鬧鐘
  assert.ok(await who(h, a.t.access));
  time.advance(5 * 60_000);
  await h.flush();
  assert.ok(await who(h, b.t.access), '鬧鐘查清楚後沒有恢復');
  assert.ok(!h.quota.calls.some((c) => c.state === 'deleted'));
  assert.equal((await erase(h, a)).status, 204);
});
