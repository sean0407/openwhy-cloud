// 資料庫連線。Worker 的連線不能跨請求共用，所以 withAccount 每次新開；Durable Object 可以留著用（Db）。
import postgres from 'postgres';
import { ApiError } from '../contract.ts';
import { UUID, deadline, limit, type AuthEnv } from './common.ts';

export type Tx = postgres.TransactionSql;
type Work<T> = (tx: Tx) => Promise<T>;

/** 帳號已經不在：外鍵擋下的寫入 */
export const isGone = (e: unknown) => (e as { code?: unknown } | null)?.code === '23503';

const LOCAL = /^(127\.0\.0\.1|localhost)$/, POOLER = /^[\w-]+-pooler(\.[\w-]+)*\.neon\.tech$/;
/** 不是開發環境時只收 Neon 的連線池或這台電腦；直連網址的連線數很少，一忙就用完 */
export function databaseOk(env: AuthEnv): boolean {
  let url: URL;
  try { url = new URL(env.DATABASE_URL); } catch { return false; }
  if (!/^postgres(ql)?:$/.test(url.protocol) || url.searchParams.has('host')) return false; // host 參數會蓋過網址上的主機
  return env.ENVIRONMENT === 'development' || LOCAL.test(url.hostname) || POOLER.test(url.hostname);
}

/** 最多同時 max 個交易，各用自己的一條連線：一筆卡死只關它那一條 */
export class Db {
  #env: AuthEnv;
  #free: number;
  #idleSeconds: number;
  #idle: postgres.Sql[] = [];
  #waiting: (() => void)[] = [];
  constructor(env: AuthEnv, max: number, idleSeconds: number) { this.#env = env; this.#free = max; this.#idleSeconds = idleSeconds; }

  /** 以這個帳號的身分開一個交易；null＝沒有身分，只能呼叫 security definer 函式。by 到了就放棄 */
  async run<T>(me: string | null, by: number, work: Work<T>): Promise<T> {
    if (me !== null && !UUID.test(me)) throw new Error('帳號編號不是 uuid');
    if (!databaseOk(this.#env)) throw new ApiError('unavailable');
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((ok) => { this.#waiting.push(ok); });
    try {
      if (Date.now() >= by) throw new ApiError('unavailable');
      // prepare: false 才能走 Neon 的連線池；連不上或連線不足時，驅動程式會在 connect_timeout 秒內自己再試
      const sql = this.#idle.pop() ?? postgres(this.#env.DATABASE_URL, { max: 1, idle_timeout: this.#idleSeconds, prepare: false, fetch_types: false, connect_timeout: 3, backoff: 0.5, onnotice: () => {} });
      let intact = false; // 只有交易好好結束（提交或退回）的連線才留著用
      try {
        return await limit(by, sql.begin(async (tx) => {
          await tx`select set_config('app.me', ${me ?? ''}, true), set_config('statement_timeout', '8000', true)`;
          return work(tx);
        }).then((v) => { intact = true; return v as T; }, (e) => { intact = !broken(e); throw e; }));
      } finally {
        if (intact) this.#idle.push(sql);
        else void sql.end({ timeout: 0 }).catch(() => {});
      }
    } finally {
      const next = this.#waiting.shift();
      if (next) next(); else this.#free++;
    }
  }

  async close() { await Promise.all(this.#idle.splice(0).map((sql) => sql.end({ timeout: 1 }).catch(() => {}))); }
}

/** 連線本身出事，不是這筆交易的內容有錯 */
const broken = (e: unknown) => /^(CONN|E[A-Z]+$|08|53|57P)/.test(String((e as { code?: unknown } | null)?.code));

/** 開一個交易、把 app.me 設成這個帳號再執行 work；失敗整個退回，錯誤原樣丟出 */
export async function withAccount<T>(env: AuthEnv, accountId: string, work: Work<T>): Promise<T> {
  if (typeof accountId !== 'string') throw new Error('帳號編號不是 uuid');
  const db = new Db(env, 1, 1);
  try { return await db.run(accountId, deadline(), work); } finally { await db.close(); }
}
