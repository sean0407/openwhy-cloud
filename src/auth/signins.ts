// 還沒走完的登入：開始登入（s:）、等著換的登入碼（c:）、剛刪除或停用的 Google 帳號（x:）。
// 全站一個物件，才排得出先後：turn 比 cut 小的登入都不算。過期的由鬧鐘分批清掉，全空時連鹽也不留。
import { ApiError, AUTH_STATE_MS, CODE_MS } from '../contract.ts';
import type { Tokens } from './account.ts';
import { account, answer, clockOf, hash, same, secret, type AuthEnv, type Ctx } from './common.ts';
import { Db } from './db.ts';

/** 還沒走完的登入最多幾筆：s: 加 c: */
const MAX_OPEN = 5000;
const SWEEP_GAP_MS = 30 * 1000;
/** 一次讀幾筆；刪除一次最多 128 個鍵 */
const PAGE = 128;

export type Start = { challenge: string; port: number; state: string; nonce: string; turn: number; until: number };
export type GoogleUser = { sub: string; email: string };
type Code = GoogleUser & { challenge: string; turn: number; until: number };
type Cut = { turn: number; until: number };
/** 換碼進行中：之後要再確認一次有沒有被刪除或停用 */
export type Ticket = { id: string; sub: string; turn: number };

export class Signins {
  #ctx: Ctx;
  #env: AuthEnv;
  #now: () => number;
  #db: Db;
  /** 用序號不用時間，同一毫秒也分得出先後；不小於時間，全部清空後重新起算也不會變小 */
  #meta = { turn: 0, salt: secret() };
  #open = 0;
  /** 正在處理的 state 與登入碼：同時來的第二個一律回 400 */
  #busy = new Set<string>();

  constructor(ctx: Ctx, env: AuthEnv) {
    this.#ctx = ctx;
    this.#env = env;
    this.#now = clockOf(env);
    this.#db = new Db(env, 5, 10);
    void ctx.blockConcurrencyWhile(async () => {
      this.#meta = await ctx.storage.get('meta') ?? this.#meta;
      for (const prefix of ['s:', 'c:']) for await (const page of this.#pages(prefix)) this.#open += page.size;
    });
  }

  start(id: string, from: Omit<Start, 'turn' | 'until'>) {
    return answer(async () => {
      if (this.#open >= MAX_OPEN) throw new ApiError('unavailable');
      this.#open++;
      await this.#keep<Start>(`s:${hash(id)}`, { ...from, turn: this.#next(), until: this.#now() + AUTH_STATE_MS });
    });
  }

  /** 取出就不能再用；位子留著，給之後的登入碼 */
  begun(id: string) {
    const key = `s:${hash(id)}`;
    return answer(() => this.#alone(key, async () => {
      const from = await this.#ctx.storage.get<Start | { until: number }>(key);
      if (!from || !('state' in from) || from.until <= this.#now()) throw new ApiError('bad_request');
      await this.#ctx.storage.put({ [key]: { until: from.until } });
      return from;
    }));
  }

  /** Google 確認過身分，發登入碼。等 Google 的時候可能已經過期或被作廢，要再查 */
  issue(id: string, from: Start, user: GoogleUser) {
    return answer(async () => {
      if (from.until <= this.#now()) throw new ApiError('bad_request');
      await this.#check(user.sub, from.turn);
      if (!await this.#drop(`s:${hash(id)}`)) throw new ApiError('bad_request');
      const code = secret();
      this.#open++;
      await this.#keep<Code>(`c:${hash(code)}`, { ...user, challenge: from.challenge, turn: from.turn, until: this.#now() + CODE_MS });
      return code;
    });
  }

  /** 用登入碼換憑證。後端自己暫時不行（unavailable）時登入碼留著，其他結果都作廢 */
  exchange(code: string, challenge: string, by: number) {
    const key = `c:${hash(code)}`;
    return answer(() => this.#alone(key, async (): Promise<Tokens> => {
      const found = await this.#ctx.storage.get<Code>(key);
      if (!found || found.until <= this.#now()) throw new ApiError('bad_request');
      const { sub, email, turn } = found;
      try {
        if (!same(challenge, found.challenge)) throw new ApiError('bad_request');
        const id = await this.#db.run(null, by, async (tx) => {
          const [row] = await tx`select id from ow.sign_in(${sub}, ${email})`;
          await this.#check(sub, turn); // 在交易裡查：剛被刪除的話整個退回，不會留下新帳號
          return row!.id as string;
        });
        const tokens = await account(this.#env, id, by, (a) => a.enter({ id, sub, turn }, by));
        if (!await this.#drop(key)) throw new ApiError('bad_request'); // 先作廢，才把憑證交出去
        return tokens;
      } catch (e) {
        if (e instanceof ApiError && e.code !== 'unavailable') await this.#drop(key);
        throw e;
      }
    }));
  }

  current({ sub, turn }: Ticket) { return answer(() => this.#check(sub, turn)); }

  /** 刪除或停用：在這之前開始的登入都不算，還沒用的登入碼連個資一起清掉 */
  cut(sub: string) {
    return answer(async () => {
      await this.#keep<Cut>(this.#cutKey(sub), { turn: this.#next(), until: this.#now() + AUTH_STATE_MS });
      for await (const page of this.#pages<Code>('c:')) for (const [key, code] of page) if (code.sub === sub) await this.#drop(key);
    });
  }

  async alarm() {
    const { turn } = this.#meta;
    let next = Infinity;
    for (const prefix of ['s:', 'c:', 'x:']) {
      for await (const page of this.#pages<{ until: number }>(prefix)) {
        const old: string[] = [];
        for (const [key, { until }] of page) if (until <= this.#now()) old.push(key); else next = Math.min(next, until);
        const gone = old.length ? await this.#ctx.storage.delete(old) : 0;
        if (prefix !== 'x:') this.#open -= gone;
      }
    }
    if (next < Infinity) await this.#arm(Math.max(next, this.#now() + SWEEP_GAP_MS));
    else if (turn === this.#meta.turn) await this.#ctx.storage.delete('meta'); // 清理途中沒有新的
  }

  #next() { return this.#meta.turn = Math.max(this.#meta.turn + 1, this.#now()); }
  #cutKey(sub: string) { return `x:${hash(this.#meta.salt + sub)}`; }

  async #check(sub: string, turn: number) {
    const cut = await this.#ctx.storage.get<Cut>(this.#cutKey(sub));
    if (cut && turn < cut.turn) throw new ApiError('bad_request');
  }

  async #alone<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.#busy.has(key)) throw new ApiError('bad_request');
    this.#busy.add(key);
    try { return await work(); } finally { this.#busy.delete(key); }
  }

  async #drop(key: string) {
    const had = await this.#ctx.storage.delete(key);
    if (had) this.#open--;
    return had;
  }

  async #keep<T extends { until: number }>(key: string, value: T) {
    await this.#ctx.storage.put({ [key]: value, meta: this.#meta });
    await this.#arm(value.until);
  }

  async *#pages<T>(prefix: string) {
    for (let last = prefix, more = true; more;) {
      const page = await this.#ctx.storage.list<T>({ prefix, startAfter: last, limit: PAGE });
      more = page.size === PAGE;
      last = [...page.keys()].at(-1) ?? last;
      yield page;
    }
  }

  async #arm(at: number) {
    const set = await this.#ctx.storage.getAlarm();
    if (set === null || set > at) await this.#ctx.storage.setAlarm(at);
  }
}
