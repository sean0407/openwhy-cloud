// 同一個 Google 帳號最多 5 個還沒換的登入碼：一個人占不滿全站的名額
import assert from 'node:assert/strict';
import { isError, until } from '../contract/harness.ts';
import { check, code, exchange, login, newUser, tokens, who, type RealHarness } from './real.ts';

const MAX_MINE = 5, MAX_CODES = 5000;
const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
type Code = Awaited<ReturnType<typeof code>>;
/** 逐一換，回傳哪幾個換到了 */
async function works(h: RealHarness, all: Code[]): Promise<boolean[]> {
  const out: boolean[] = [];
  for (const c of all) {
    const res = await exchange(h, c);
    if (res.status === 200) await tokens(res); else await isError(res, 'bad_request');
    out.push(res.status === 200);
  }
  return out;
}

check('登入碼：同一個人拿第 6、7 個時，最舊的兩個作廢、換不到憑證；別人更早拿的不受影響；重新啟動後照樣算', async (h, time) => {
  const other = await code(h), user = newUser(), mine: Code[] = [];
  for (let i = 0; i < 7; i++) {
    time.advance(1000);
    if (i === 4) h.restart();
    mine.push(await code(h, user));
  }
  assert.deepEqual(await works(h, mine), [false, false, true, true, true, true, true]);
  assert.deepEqual(await works(h, [other]), [true]);
  assert.equal((await h.rows()).logins!.length, 6);
});

// 防止退步：a0c6e61 上就會過（還沒有上限）
check('登入碼：換掉的、過期的不算在 5 個裡', async (h, time) => {
  const user = newUser(), old: Code[] = [];
  for (let i = 0; i < 4; i++) old.push(await code(h, user));
  time.advance(61_000);
  assert.deepEqual(await works(h, [await code(h, user)]), [true]);
  const mine: Code[] = [];
  for (let i = 0; i < MAX_MINE; i++) { time.advance(1000); mine.push(await code(h, user)); }
  assert.deepEqual(await works(h, mine), mine.map(() => true));
  assert.deepEqual(await works(h, old), old.map(() => false));
  // 先換掉比較新的兩個，再拿兩個：比較舊的三個還在，一共還是 5 個
  const next: Code[] = [];
  const more = async (n: number) => { for (let i = 0; i < n; i++) { time.advance(1000); next.push(await code(h, user)); } };
  await more(MAX_MINE);
  assert.deepEqual(await works(h, next.splice(3)), [true, true]);
  await more(2);
  assert.deepEqual(await works(h, next), next.map(() => true));
});

check('登入碼：同一個人同時拿 20 個，最後剛好 5 個能用', async (h) => {
  const user = newUser();
  h.jitter(0, 10);
  const all = await Promise.all(many(20, () => code(h, user)));
  h.jitter(0);
  assert.equal((await works(h, all)).filter(Boolean).length, MAX_MINE);
});

// 防止退步：a0c6e61 上就會過
check('登入碼：同一個人的別的裝置正在換，這時又拿了 5 個：正在換的照樣換得到，後面 5 個也能用', async (h, time) => {
  const user = newUser(), first = await code(h, user), later: Code[] = [];
  await login(h); // 先有一條連線，查詢才會停在路上
  h.db.mode('hang');
  const before = h.db.calls(), swap = exchange(h, first);
  await until(() => h.db.calls() > before, '換碼走到資料庫', 10_000);
  for (let i = 0; i < MAX_MINE; i++) { time.advance(1000); later.push(await code(h, user)); }
  h.db.mode('ok');
  assert.ok(await who(h, (await tokens(await swap)).access));
  assert.deepEqual(await works(h, later), later.map(() => true));
});

check('登入碼：一個人連拿 5100 個，自己每次都拿得到，別人照常登入；storage 裡他的只剩 5 個', async (h) => {
  const user = newUser();
  for (let i = 0; i < 51; i++) await Promise.all(many(100, () => code(h, user))); // 被擋的話 code() 會失敗
  assert.equal(h.storage().split(user.sub).length - 1, MAX_MINE);
  await login(h);
}, undefined, 90_000);

check('登入碼：全站滿了的時候，已經有 5 個的人再拿會換掉自己最舊的；別人的一個都沒少，沒有的人還是 503', async (h, time) => {
  const user = newUser(), mine: Code[] = [], others: Code[] = [];
  for (let i = 0; i < MAX_MINE; i++) { mine.push(await code(h, user)); time.advance(1000); }
  for (let left = MAX_CODES - MAX_MINE; left > 0; left -= 100) others.push(...await Promise.all(many(Math.min(left, 100), () => code(h))));
  await assert.rejects(code(h), /503|302/, '對照組：真的滿了');
  mine.push(await code(h, user));
  await assert.rejects(code(h), /503|302/, '換掉自己的，名額不該變多');
  assert.deepEqual(await works(h, mine), [false, true, true, true, true, true]);
  assert.deepEqual(await works(h, [others[0]!, others.at(-1)!]), [true, true]);
}, undefined, 90_000);
