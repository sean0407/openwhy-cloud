// 帳號物件與全站物件共用的型別與小工具。
import type postgres from 'postgres';
import { DAY_UTC_OFFSET_MS, type ErrorCode, type Grant, type Kind, type Usage } from '../contract.ts';

/** Durable Object 的 ctx.storage 用到的部分。中間沒有 await 的幾個寫入，官方保證一次寫完或都沒寫 */
export type Store = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(o?: { prefix?: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
};
export type Common = { store: Store; sql: postgres.Sql; now: () => number };

/** 遠端呼叫的結果。預期中的拒絕用回傳的，不用丟的：錯誤的自訂欄位過不過得去，要看相容性設定 */
export type Reply<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; retryAfter?: number };
export const ok = <T>(value: T): Reply<T> => ({ ok: true, value });
export const no = (code: ErrorCode, retryAfter?: number): Reply<never> => ({ ok: false, code, ...(retryAfter === undefined ? {} : { retryAfter }) });

/** 一題的結算。key 不含帳號編號；day＝結算那天（台灣日期） */
export type Bill = { key: string; micros: number; day: string };

/** 全站物件的遠端呼叫 */
export type SiteObject = {
  flush(): Promise<void>;
  reserve(key: string, micros: number): Promise<Reply<null>>;
  /** 同一個 key 重送不重複算；micros 是 0 就只放掉預扣 */
  settle(bills: Bill[]): Promise<Reply<null>>;
};

/** 帳號物件的遠端呼叫 */
export type AccountObject = {
  flush(): Promise<void>;
  setState(state: State): Promise<void>;
  open(interview: string, kind: Kind): Promise<Reply<{ grant: Grant; charged: boolean }>>;
  grant(interview: string): Promise<Reply<Grant>>;
  allow(interview: string, kind: Kind, call: string, reserve: number): Promise<Reply<null>>;
  firstText(interview: string): Promise<void>;
  settle(interview: string, call: string, usage: Usage | null, texted: boolean): Promise<void>;
  end(interview: string): Promise<Reply<{ charged: boolean }>>;
};
export type State = 'active' | 'disabled' | 'deleted';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** 台灣日期 */
export const dayOf = (ms: number) => new Date(ms + DAY_UTC_OFFSET_MS).toISOString().slice(0, 10);
/** 台灣那一天從哪個時刻開始 */
export const dayStart = (ms: number) => Date.parse(dayOf(ms)) - DAY_UTC_OFFSET_MS;

/** 資料庫一次最多等多久；要比交易自己的逾時長 */
export const DB_WAIT_MS = 15_000;
export const SITE_WAIT_MS = 10_000;
/** 沒做完的事多久後由鬧鐘補做；一直失敗就加倍，最久 5 分鐘 */
export const RETRY_MS = 10_000;
export const RETRY_MAX_MS = 5 * 60 * 1000;

/** 等太久就當作失敗，免得一條斷掉的連線卡住整個物件。原本那件事可能還在跑，重做的人要自己擋 */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('timed out')), ms); })]);
  } finally { clearTimeout(timer); }
}

/** 一次做一件，照順序 */
export function makeLane() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const result = tail.then(job);
    tail = result.catch(() => {});
    return result;
  };
}

/** 交易：固定 read committed，拿到鎖之後的查詢才看得到前一個人剛提交的東西；卡住的交易自己會斷 */
export async function transact<T>(sql: postgres.Sql, me: string, body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return await sql.begin('isolation level read committed', async (tx) => {
    await tx`select set_config('app.me', ${me}, true), set_config('lock_timeout', '5s', true),
      set_config('statement_timeout', '8s', true), set_config('idle_in_transaction_session_timeout', '10s', true)`;
    return body(tx);
  }) as T;
}
