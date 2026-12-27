// 還沒走完的登入：開始登入（s:）、等著換的登入碼（c:）、剛刪除或停用的 Google 帳號（x:）。
// 全站一個物件，才排得出先後：turn 比 cut 小的登入都不算。過期的由鬧鐘清掉，全空時連鹽也不留。
import { ApiError, AUTH_STATE_MS, CODE_MS } from '../contract.ts';
import { answer, clockOf, hash, same, secret, type AuthEnv, type Ctx } from './common.ts';
import { Db } from './db.ts';

export type Start = { challenge: string; port: number; state: string; nonce: string; turn: number; until: number };
export type GoogleUser = { sub: string; email: string };
type Code = GoogleUser & { challenge: string; turn: number; until: number };
type Cut = { turn: number; until: number };
/** 換碼進行中：之後要再確認一次有沒有被刪除或停用 */
export type Ticket = { id: string; sub: string; turn: number };

export class Signins {
  #ctx: Ctx;
  #now: () => number;
  #db: Db;
  /** 用序號不用時間，同一毫秒也分得出先後；不小於時間，全部清空後重新起算也不會變小 */
  #meta = { turn: 0, salt: secret() };

  constructor(ctx: Ctx, env: AuthEnv) {
    this.#ctx = ctx;
    this.#now = clockOf(env);
    this.#db = new Db(env, 5, 10);
    void ctx.blockConcurrencyWhile(async () => { this.#meta = await ctx.storage.get('meta') ?? this.#meta; });
  }

  start(id: string, from: Omit<Start, 'turn' | 'until'>) {
    return answer(() => this.#keep<Start>(`s:${hash(id)}`, { ...from, turn: this.#next(), until: this.#now() + AUTH_STATE_MS }));
  }

  /** 取出就不能再用 */
  begun(id: string) { return answer(() => this.#take<Start>(`s:${hash(id)}`)); }

  /** Google 確認過身分，發登入碼。等 Google 的時候可能已經過期或被作廢，要再查 */
  issue(from: Start, user: GoogleUser) {
    return answer(async () => {
      if (from.until <= this.#now()) throw new ApiError('bad_request');
      await this.#check(user.sub, from.turn);
      const code = secret();
      await this.#keep<Code>(`c:${hash(code)}`, { ...user, challenge: from.challenge, turn: from.turn, until: this.#now() + CODE_MS });
      return code;
    });
  }

  /** 用登入碼找到或建立帳號。先取出再比對：猜錯一次就作廢 */
  exchange(code: string, challenge: string) {
    return answer(async (): Promise<Ticket> => {
      const { sub, email, turn, challenge: expected } = await this.#take<Code>(`c:${hash(code)}`);
      if (!same(challenge, expected)) throw new ApiError('bad_request');
      return this.#db.run(null, async (tx) => {
        const [found] = await tx`select id from ow.sign_in(${sub}, ${email})`;
        await this.#check(sub, turn); // 在交易裡查：剛被刪除的話整個退回，不會留下新帳號
        return { id: found!.id as string, sub, turn };
      });
    });
  }

  current({ sub, turn }: Ticket) { return answer(() => this.#check(sub, turn)); }

  /** 刪除或停用：在這之前開始的登入都不算，還沒用的登入碼連個資一起清掉 */
  cut(sub: string) {
    return answer(async () => {
      await this.#keep<Cut>(this.#cutKey(sub), { turn: this.#next(), until: this.#now() + AUTH_STATE_MS });
      for (const [key, code] of await this.#ctx.storage.list<Code>({ prefix: 'c:' })) if (code.sub === sub) await this.#ctx.storage.delete(key);
    });
  }

  async alarm() {
    const all = await this.#ctx.storage.list<{ until?: number }>({});
    let next = Infinity;
    for (const [key, { until }] of all) {
      if (until === undefined) continue;
      if (until > this.#now()) next = Math.min(next, until);
      else await this.#ctx.storage.delete(key);
    }
    if (next < Infinity) await this.#arm(next);
    else await this.#ctx.storage.delete('meta');
  }

  #next() { return this.#meta.turn = Math.max(this.#meta.turn + 1, this.#now()); }
  #cutKey(sub: string) { return `x:${hash(this.#meta.salt + sub)}`; }

  async #check(sub: string, turn: number) {
    const cut = await this.#ctx.storage.get<Cut>(this.#cutKey(sub));
    if (cut && turn < cut.turn) throw new ApiError('bad_request');
  }

  async #take<T extends { until: number }>(key: string): Promise<T> {
    const found = await this.#ctx.storage.get<T>(key);
    // 同時來的只有一個刪得到
    if (!await this.#ctx.storage.delete(key) || !found || found.until <= this.#now()) throw new ApiError('bad_request');
    return found;
  }

  async #keep<T extends { until: number }>(key: string, value: T) {
    await this.#ctx.storage.put({ [key]: value, meta: this.#meta });
    await this.#arm(value.until);
  }

  async #arm(at: number) {
    const set = await this.#ctx.storage.getAlarm();
    if (set === null || set > at) await this.#ctx.storage.setAlarm(at);
  }
}
