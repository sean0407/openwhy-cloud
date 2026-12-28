// Google 驗證成功之後的登入：等著換的登入碼（c:）、用過的 state（u:）、剛刪除或停用的 Google 帳號（x:）。後兩種只有雜湊。
// 全站一個物件，才數得出名額、擋得住重放。過期的由鬧鐘分批清掉。
import { ApiError, AUTH_STATE_MS, CODE_MS } from '../contract.ts';
import type { Tokens } from './account.ts';
import { account, answer, clockOf, hash, same, secret, type AuthEnv, type Ctx } from './common.ts';
import { Db } from './db.ts';
import { derive, type Start } from './state.ts';

/** 還沒換的登入碼最多幾個 */
const MAX_CODES = 5000;
/** 其中同一個 Google 帳號最多幾個 */
const MAX_MINE = 5;
const SWEEP_GAP_MS = 30 * 1000;
/** 一次讀幾筆；刪除一次最多 128 個鍵 */
const PAGE = 128;

/** 營運停止註冊，而這個人還沒有帳號：資料庫丟的固定代碼 */
const signupStopped = (e: unknown) => { const { code, message } = e as { code?: unknown; message?: unknown }; return code === 'P0001' && message === 'signup_stopped'; };

export type GoogleUser = { sub: string; email: string };
/** n：發出的順序，重新啟動後照它排 */
type Code = GoogleUser & { challenge: string; until: number; n: number };
/** 在 at 之前開始的登入都不算 */
type Cut = { at: number; until: number };
/** 換碼進行中；key：那個登入碼，刪除或停用時會消失 */
export type Ticket = { id: string; key: string };

export class Signins {
  #ctx: Ctx;
  #env: AuthEnv;
  #now: () => number;
  #db: Db;
  /** 每個 Google 帳號還沒換的登入碼（儲存的鍵），照發出的順序；和儲存一致，不必每次掃 */
  #mine = new Map<string, Set<string>>();
  #codes = 0;
  #n = 0;
  /** 正在處理的 state 與登入碼：同時來的第二個一律回 400 */
  #busy = new Set<string>();

  constructor(ctx: Ctx, env: AuthEnv) {
    this.#ctx = ctx;
    this.#env = env;
    this.#now = clockOf(env);
    this.#db = new Db(env, 5, 10);
    void ctx.blockConcurrencyWhile(async () => {
      const all: { key: string; sub: string; n: number }[] = [];
      for await (const page of this.#pages<Code>('c:')) for (const [key, { sub, n }] of page) all.push({ key, sub, n });
      for (const { key, sub, n } of all.sort((a, b) => a.n - b.n)) { this.#add(sub, key); this.#n = n + 1; }
    });
  }

  /** Google 確認過身分，發登入碼。等 Google 的時候可能已經過期或被作廢，要再查 */
  issue({ challenge, at, random }: Start, user: GoogleUser) {
    const used = `u:${hash(random)}`, until = at + AUTH_STATE_MS;
    return answer(() => this.#alone(used, async () => {
      if (until <= this.#now() || await this.#ctx.storage.get(used)) throw new ApiError('bad_request');
      const cut = await this.#ctx.storage.get<Cut>(this.#cutKey(user.sub));
      if (cut && at < cut.at) throw new ApiError('bad_request'); // 同一毫秒算之後
      const set = await this.#ctx.storage.getAlarm();
      // 從這裡到寫入中間不等待，同時來的才數得準。正在換的不作廢也不算
      const old = [...this.#mine.get(user.sub) ?? []].filter((key) => !this.#busy.has(key)).slice(0, 1 - MAX_MINE);
      if (this.#codes - old.length >= MAX_CODES) throw new ApiError('unavailable');
      const code = secret(), key = `c:${hash(code)}`, entry: Code = { ...user, challenge, until: this.#now() + CODE_MS, n: this.#n++ };
      const dropped = old.map((k) => this.#drop(user.sub, k));
      this.#add(user.sub, key);
      await Promise.all([...dropped, this.#ctx.storage.put({ [key]: entry, [used]: { until } }), this.#arm(Math.min(entry.until, until), set)]);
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
          const [row] = await tx`select id from ow.sign_in(${sub}, ${email})`.catch((e) => { throw signupStopped(e) ? new ApiError('signup_stopped') : e; });
          await this.#check(key); // 在交易裡查：剛被刪除的話整個退回，不會留下新帳號
          return row!.id as string;
        });
        const tokens = await account(this.#env, id, by, (a) => a.enter({ id, key }, by));
        if (!await this.#drop(sub, key)) throw new ApiError('bad_request'); // 先作廢，才把憑證交出去
        return tokens;
      } catch (e) {
        if (e instanceof ApiError && e.code !== 'unavailable') await this.#drop(sub, key);
        throw e;
      }
    }));
  }

  current({ key }: Ticket) { return answer(() => this.#check(key)); }

  /** 刪除或停用：在這之前開始的登入都不算；還沒用和正在換的登入碼連個資一起清掉 */
  cut(sub: string) {
    return answer(async () => {
      const set = await this.#ctx.storage.getAlarm(), at = this.#now(), cut: Cut = { at, until: at + AUTH_STATE_MS };
      await Promise.all([this.#ctx.storage.put({ [this.#cutKey(sub)]: cut }), this.#arm(cut.until, set)]);
      await Promise.all([...this.#mine.get(sub) ?? []].map((key) => this.#drop(sub, key)));
    });
  }

  /** 自己接住錯誤，沒清完的下一次再清 */
  async alarm() {
    const until = await this.#sweep().catch(() => 0);
    await this.#arm(until, await this.#ctx.storage.getAlarm()).catch(() => {});
  }

  /** 清掉過期的，回傳最早什麼時候還有要清的 */
  async #sweep(): Promise<number> {
    let next = Infinity;
    for (const prefix of ['c:', 'u:', 'x:']) {
      for await (const page of this.#pages<{ until: number; sub?: string }>(prefix)) {
        const old: string[] = [];
        for (const [key, { until, sub }] of page) {
          if (until > this.#now() || this.#busy.has(key)) { next = Math.min(next, until); continue; }
          old.push(key);
          if (sub) this.#forget(sub, key);
        }
        if (old.length) await this.#ctx.storage.delete(old);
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

  #add(sub: string, key: string) {
    this.#mine.set(sub, (this.#mine.get(sub) ?? new Set()).add(key));
    this.#codes++;
  }

  #forget(sub: string, key: string) {
    const mine = this.#mine.get(sub);
    if (!mine?.delete(key)) return;
    this.#codes--;
    if (!mine.size) this.#mine.delete(sub);
  }

  /** 作廢；回傳原本還在不在 */
  #drop(sub: string, key: string) {
    this.#forget(sub, key);
    return this.#ctx.storage.delete(key);
  }

  async *#pages<T>(prefix: string) {
    for (let last = prefix, more = true; more;) {
      const page = await this.#ctx.storage.list<T>({ prefix, startAfter: last, limit: PAGE });
      more = page.size === PAGE;
      last = [...page.keys()].at(-1) ?? last;
      yield page;
    }
  }

  /** 一定隔 30 秒以上才響，兩次之間也就至少隔這麼久。set＝先讀好的鬧鐘：要和寫入同一步送出，這裡不能等待 */
  async #arm(until: number, set: number | null) {
    if (until === Infinity) return;
    const at = Math.max(until, this.#now() + SWEEP_GAP_MS);
    if (set === null || set > at) await this.#ctx.storage.setAlarm(at);
  }
}
