// 帳號物件與全站物件共用的型別與小工具。
import type postgres from 'postgres';
import { CALL_MS, DAY_UTC_OFFSET_MS, type ErrorCode, type Grant, type Kind, type Usage } from '../contract.ts';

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

/** 一題的結算。key 不含帳號編號；day＝費用屬於哪一天（台灣日期） */
export type Bill = { key: string; micros: number; day: string };

/** 全站物件的遠端呼叫 */
export type SiteObject = {
  flush(): Promise<void>;
  reserve(key: string, micros: number): Promise<Reply<null>>;
  /** 同一個 key 只算一次，金額不同時取大的；micros 是 0 就只放掉預扣 */
  settle(bills: Bill[]): Promise<Reply<null>>;
  /** 重新讀 AI 的停止開關；讀不到就照上次的，回 unavailable */
  reload(): Promise<Reply<null>>;
};

/** 帳號物件的遠端呼叫 */
export type AccountObject = {
  /** 補做待辦。true＝扣場都寫進資料庫了；false 時不能退款。
   * 這裡和下面的 by：最晚什麼時候要回答（真的時間）。到了就回，沒做完的由鬧鐘接；flush 沒給就做完一輪才回 */
  flush(by?: number): Promise<boolean>;
  setState(state: State): Promise<void>;
  open(interview: string, kind: Kind, by?: number): Promise<Reply<{ grant: Grant; charged: boolean }>>;
  grant(interview: string): Promise<Reply<Grant>>;
  allow(interview: string, kind: Kind, call: string, reserve: number, by?: number): Promise<Reply<null>>;
  firstText(interview: string): Promise<void>;
  settle(interview: string, call: string, usage: Usage | null, texted: boolean): Promise<void>;
  end(interview: string, by?: number): Promise<Reply<{ charged: boolean }>>;
};
export type State = 'active' | 'disabled' | 'deleted';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** 每個帳號每天（台灣時間）最多開幾場 interview，沒扣場也算 */
export const INTERVIEWS_PER_DAY = 20;
/** 同一帳號任意 60 秒內最多嘗試幾題，被拒的也算；再多就不呼叫全站物件 */
export const ATTEMPTS_PER_WINDOW = 120;
/** 場次到期後在物件裡留多久 */
export const KEEP_INTERVIEW_MS = 7 * DAY_MS;
/** 台灣日期 */
export const dayOf = (ms: number) => new Date(ms + DAY_UTC_OFFSET_MS).toISOString().slice(0, 10);
/** 一直沒結算的題算在到期那天；放行時的那天更晚（時鐘倒退過）就算那天 */
export const dueDay = (at: number, day: string) => { const due = dayOf(at + CALL_MS); return due > day ? due : day; };
/** 台灣那一天從哪個時刻開始 */
export const dayStart = (ms: number) => Date.parse(dayOf(ms)) - DAY_UTC_OFFSET_MS;

/** 資料庫一次最多等多久；要比交易自己的逾時長 */
export const DB_WAIT_MS = 15_000;
export const SITE_WAIT_MS = 10_000;
/** 剛部署、還沒讀到過 AI 的停止開關時，一題最多等它多久 */
export const SWITCH_WAIT_MS = 3000;
/** 有人在等、又沒說等到什麼時候的，最多等這麼久 */
export const USER_WAIT_MS = 6500;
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

/** 最多等到 by，到了就先往下走；work 會自己做完。work 的錯照樣丟 */
export async function upTo(by: number, work: Promise<void>): Promise<void> {
  if (by === Infinity) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([work, new Promise<void>((late) => { timer = setTimeout(late, by - Date.now()); })]); } finally { clearTimeout(timer); }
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
