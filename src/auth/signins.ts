// Google 驗證成功之後的登入：等著換的登入碼（c:）、用過的 state（u:）、剛刪除或停用的 Google 帳號（x:）。後兩種只有雜湊。
// 全站一個物件，才數得出名額、擋得住重放。過期的由鬧鐘分批清掉。
import { ApiError, AUTH_STATE_MS, CODE_MS } from '../contract.ts';
import type { Tokens } from './account.ts';
import { account, answer, clockOf, hash, same, secret, type AuthEnv, type Ctx } from './common.ts';
import { Db } from './db.ts';
import { derive, type Start } from './state.ts';

/** 還沒換的登入碼最多幾個 */
const MAX_CODES = 5000;
const SWEEP_GAP_MS = 30 * 1000;
/** 一次讀幾筆；刪除一次最多 128 個鍵 */
const PAGE = 128;

export type GoogleUser = { sub: string; email: string };
type Code = GoogleUser & { challenge: string; until: number };
/** 在 at 之前開始的登入都不算 */
type Cut = { at: number; until: number };
/** 換碼進行中；key：那個登入碼，刪除或停用時會消失 */
export type Ticket = { id: string; key: string };

export class Signins {
  #ctx: Ctx;
  #env: AuthEnv;
  #now: () => number;
  #db: Db;
  #codes = 0;
  /** 正在處理的 state 與登入碼：同時來的第二個一律回 400 */
  #busy = new Set<string>();

  constructor(ctx: Ctx, env: AuthEnv) {
    this.#ctx = ctx;
    this.#env = env;
    this.#now = clockOf(env);
    this.#db = new Db(env, 5, 10);
    void ctx.blockConcurrencyWhile(async () => { for await (const page of this.#pages('c:')) this.#codes += page.size; });
  }

  /** Google 確認過身分，發登入碼。等 Google 的時候可能已經過期或被作廢，要再查 */
  issue({ challenge, at, random }: Start, user: GoogleUser) {
    const used = `u:${hash(random)}`, until = at + AUTH_STATE_MS;
    return answer(() => this.#alone(used, async () => {
      if (until <= this.#now() || await this.#ctx.storage.get(used)) throw new ApiError('bad_request');
      const cut = await this.#ctx.storage.get<Cut>(this.#cutKey(user.sub));
      if (cut && at < cut.at) throw new ApiError('bad_request'); // 同一毫秒算之後
      if (this.#codes >= MAX_CODES) throw new ApiError('unavailable');
      this.#codes++;
      const code = secret(), entry: Code = { ...user, challenge, until: this.#now() + CODE_MS };
      await this.#ctx.storage.put({ [`c:${hash(code)}`]: entry, [used]: { until } });
      await this.#arm(Math.min(entry.until, until));
      return code;
    }));
  }

  /** 用登入碼換憑證。後端自己暫時不行（unavailable）時登入碼留著，其他結果都作廢 */
  exchange(code: string, challenge: string, by: number) {
    const key = `c:${hash(code)}`;
    return answer(() => this.#alone(key, async (): Promise<Tokens> => {
      const found = await this.#ctx.storage.get<Code>(key);
      if (!found || found.until <= this.#now()) throw new ApiError('bad_request');
      const { sub, email } = found;
      try {
        if (!same(challenge, found.challenge)) throw new ApiError('bad_request');
        const id = await this.#db.run(null, by, async (tx) => {
          const [row] = await tx`select id from ow.sign_in(${sub}, ${email})`;
          await this.#check(key); // 在交易裡查：剛被刪除的話整個退回，不會留下新帳號
          return row!.id as string;
        });
        const tokens = await account(this.#env, id, by, (a) => a.enter({ id, key }, by));
        if (!await this.#drop(key)) throw new ApiError('bad_request'); // 先作廢，才把憑證交出去
        return tokens;
      } catch (e) {
        if (e instanceof ApiError && e.code !== 'unavailable') await this.#drop(key);
        throw e;
      }
    }));
  }

  current({ key }: Ticket) { return answer(() => this.#check(key)); }

  /** 刪除或停用：在這之前開始的登入都不算；還沒用和正在換的登入碼連個資一起清掉 */
  cut(sub: string) {
    return answer(async () => {
      const at = this.#now(), cut: Cut = { at, until: at + AUTH_STATE_MS };
      await this.#ctx.storage.put({ [this.#cutKey(sub)]: cut });
      await this.#arm(cut.until);
      for await (const page of this.#pages<Code>('c:')) for (const [key, code] of page) if (code.sub === sub) await this.#drop(key);
    });
  }

  /** 自己接住錯誤，沒清完的下一次再清 */
  async alarm() {
    await this.#arm(await this.#sweep().catch(() => 0)).catch(() => {});
  }

  /** 清掉過期的，回傳最早什麼時候還有要清的 */
  async #sweep(): Promise<number> {
    let next = Infinity;
    for (const prefix of ['c:', 'u:', 'x:']) {
      for await (const page of this.#pages<{ until: number }>(prefix)) {
        const old: string[] = [];
        for (const [key, { until }] of page) if (until <= this.#now() && !this.#busy.has(key)) old.push(key); else next = Math.min(next, until);
        const gone = old.length ? await this.#ctx.storage.delete(old) : 0;
        if (prefix === 'c:') this.#codes -= gone;
      }
    }
    return next;
  }

  /** 用密鑰算的雜湊：密鑰不在儲存裡，只拿到儲存猜不出是誰 */
  #cutKey(sub: string) { return `x:${derive(this.#env, 'account', sub)}`; }

  async #check(key: string) { if (!await this.#ctx.storage.get(key)) throw new ApiError('bad_request'); }

  async #alone<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.#busy.has(key)) throw new ApiError('bad_request');
    this.#busy.add(key);
    try { return await work(); } finally { this.#busy.delete(key); }
  }

  async #drop(key: string) {
    const had = await this.#ctx.storage.delete(key);
    if (had) this.#codes--;
    return had;
  }

  async *#pages<T>(prefix: string) {
    for (let last = prefix, more = true; more;) {
      const page = await this.#ctx.storage.list<T>({ prefix, startAfter: last, limit: PAGE });
      more = page.size === PAGE;
      last = [...page.keys()].at(-1) ?? last;
      yield page;
    }
  }

  /** 一定隔 30 秒以上才響，兩次之間也就至少隔這麼久 */
  async #arm(until: number) {
    if (until === Infinity) return;
    const at = Math.max(until, this.#now() + SWEEP_GAP_MS), set = await this.#ctx.storage.getAlarm();
    if (set === null || set > at) await this.#ctx.storage.setAlarm(at);
  }
}
