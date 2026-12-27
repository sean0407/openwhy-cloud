// 資料庫連線。Worker 的連線不能跨請求共用，所以 withAccount 每次新開；Durable Object 可以留著用（Db）。
import postgres from 'postgres';
import { ApiError } from '../contract.ts';
import { UUID, limit, type AuthEnv } from './common.ts';

export type Tx = postgres.TransactionSql;
type Work<T> = (tx: Tx) => Promise<T>;

/** 帳號已經不在：外鍵擋下的寫入 */
export const isGone = (e: unknown) => (e as { code?: unknown } | null)?.code === '23503';

export class Db {
  #url: string;
  #options: { max: number; idle_timeout: number };
  #sql: postgres.Sql | undefined;
  /** idle：閒置幾秒就關掉連線 */
  constructor(env: AuthEnv, max: number, idle: number) { this.#url = env.DATABASE_URL; this.#options = { max, idle_timeout: idle }; }

  /** 以這個帳號的身分開一個交易；null＝沒有身分，只能呼叫 security definer 函式 */
  async run<T>(me: string | null, work: Work<T>): Promise<T> {
    if (me !== null && !UUID.test(me)) throw new Error('帳號編號不是 uuid');
    // prepare: false 才能走 Neon 的連線池；逾時在交易裡設，連線池不收連線時帶的設定
    const sql = this.#sql ??= postgres(this.#url, { ...this.#options, prepare: false, fetch_types: false, connect_timeout: 3, onnotice: () => {} });
    try {
      return await limit(sql.begin(async (tx) => {
        await tx`select set_config('app.me', ${me ?? ''}, true), set_config('statement_timeout', '8000', true)`;
        return work(tx);
      }) as Promise<T>);
    } catch (e) {
      // 逾時或斷線（不是資料庫回的錯，也不是 work 自己丟的）：這組連線不再用
      const { code } = e as { code?: unknown };
      if ((e instanceof ApiError && code === 'unavailable') || /^(CONN|ECONN|ETIMEDOUT)/.test(String(code))) this.close();
      throw e;
    }
  }

  close() {
    const old = this.#sql;
    this.#sql = undefined;
    return old?.end({ timeout: 1 }).catch(() => {});
  }
}

/** 開一個交易、把 app.me 設成這個帳號再執行 work；失敗整個退回，錯誤原樣丟出 */
export async function withAccount<T>(env: AuthEnv, accountId: string, work: Work<T>): Promise<T> {
  if (typeof accountId !== 'string') throw new Error('帳號編號不是 uuid');
  const db = new Db(env, 1, 1);
  try { return await db.run(accountId, work); } finally { await db.close(); }
}
