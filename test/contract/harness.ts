// 測試和實作之間的接口。每個模組（替身或真的）提供一個工廠，回傳下面的形狀。
// 替身放在：src/fake/auth.ts（makeAuth）、quota.ts（makeQuota）、relay.ts（makeRelay）、app.ts（makeApp）。
// 真的模組在自己的 test/<名稱>/ 裡寫工廠，呼叫 suites/ 的同一套案例。
import assert from 'node:assert/strict';
import { ApiError, ERRORS, type Account, type AuditEntry, type Auth, type ErrorCode, type Quota, type Relay } from '../../src/contract.ts';

export type Now = () => number;

/** 控制資料庫：error＝每次查詢都失敗；hang＝查詢一直不回，切回 ok 才放行。calls＝到目前為止查了幾次。 */
export type DbControl = { mode(m: 'ok' | 'error' | 'hang'): void; calls(): number };

export type GoogleUser = { sub: string; email: string };

/** 模擬使用者在 Google 按同意：給 /v1/auth/start 回的 302 location，回傳後端最後那個「302 到 127.0.0.1」的回應 */
export type ApproveGoogle = (location: string, user: GoogleUser) => Promise<Response>;

export type AuthHarness = {
  auth: Auth;
  /** 處理 /v1/auth/* 的 HTTP 請求；錯誤也用 Response 回，不丟例外 */
  handle(request: Request): Promise<Response>;
  approveGoogle: ApproveGoogle;
  /** 只做「Google 發授權碼」這一半：回傳後端的假 Google 會認得的 code，測試自己打 /v1/auth/callback */
  googleCode(user: GoogleUser): Promise<string>;
  /** 停用／刪除帳號（管理指令、DELETE /v1/me 走到的那條路） */
  disable(accountId: string): Promise<void>;
  remove(accountId: string): Promise<void>;
  /** 管理指令「只改資料庫」的那一半：不可以動到記憶體狀態，之後要靠 auth.reload 才生效 */
  dbDisable(accountId: string): Promise<void>;
  /** 同上：只在資料庫把這個帳號所有裝置的登入作廢 */
  dbSignOut(accountId: string): Promise<void>;
  /** 目前所有的 audit 紀錄 */
  audit(): Promise<AuditEntry[]>;
  db: DbControl;
  close?(): Promise<void>;
};
export type MakeAuth = (o: { now: Now }) => Promise<AuthHarness>;

/** 兩個上限沒給就用 contract.ts 的預設值。agreed＝這個帳號同意過現行的說明與條款沒有；沒給就不問 */
export type QuotaOptions = { now: Now; perAccountMicros?: number; globalMicros?: number; agreed?: (accountId: string) => boolean };
export type QuotaHarness = {
  quota: Quota;
  /** 建一個新帳號，帳上剛好有 credits 場（預設 0） */
  account(o?: { credits?: number }): Promise<Account>;
  /** 場次帳的加總（開著還沒扣的不扣掉） */
  left(a: Account): Promise<number>;
  /** 已記下的費用（百萬分之一美元） */
  spent(a: Account): Promise<number>;
  /** 資料庫裡全站「今天（台灣，照 now）」的費用：spend＋deleted_spend */
  siteSpent(): Promise<number>;
  /** 全站共用的那個 Durable Object 連不上（true）／恢復（false）。連不上時帳號端的 settle 照樣要返回，先存著，恢復後補送（flush 要送完） */
  siteDown(down: boolean): void;
  /** 全站那個物件重新啟動：記憶體清掉，它自己的儲存（今日累計、在途預扣）還在；不查資料庫。帳號端存著的東西不受影響 */
  siteRestart(): Promise<void>;
  /** 換成儲存是空的全站物件（第一次上線、儲存遺失）：要用 ow.spend_total 算一次，算好前 allow 丟 unavailable。不可以等資料庫回應才返回 */
  siteReset(): Promise<void>;
  disable(accountId: string): Promise<void>;
  /** 刪除帳號（DELETE /v1/me 走到的那條路） */
  remove(accountId: string): Promise<void>;
  audit(): Promise<AuditEntry[]>;
  /** 把等著補做的事做完 */
  flush(): Promise<void>;
  db: DbControl;
  close?(): Promise<void>;
};
export type MakeQuota = (o: QuotaOptions) => Promise<QuotaHarness>;

/** 後端送往 AI 的 fetch，由測試提供 */
export type AiFetch = (request: Request) => Promise<Response>;
export type MakeRelay = (o: { now: Now; quota: Quota; fetch: AiFetch; apiKey: string }) => Promise<Relay>;

/** 說明與條款認得的版本，最後一個是現行的 */
export type Versions = { privacy: readonly string[]; terms: readonly string[] };
/** adminKey：管理通道專用密鑰 */
export type AppOptions = QuotaOptions & { fetch: AiFetch; apiKey: string; adminKey: string; versions: Versions };
export type AppHarness = {
  /** 整個後端的 HTTP 入口 */
  fetch(request: Request): Promise<Response>;
  approveGoogle: ApproveGoogle;
  addCredits(accountId: string, n: number): Promise<void>;
  disable(accountId: string): Promise<void>;
  /** 只改資料庫的停用（見 AuthHarness.dbDisable） */
  dbDisable(accountId: string): Promise<void>;
  spent(accountId: string): Promise<number>;
  audit(): Promise<AuditEntry[]>;
  /** 把後端保存的所有東西（資料表、Durable Object storage、紀錄）倒成一個字串 */
  dump(): Promise<string>;
  /** 把等著補做的事做完，包括照 now 已經到期的鬧鐘（例如清掉過期的登入碼）；不靠另一次登入觸發 */
  flush(): Promise<void>;
  db: DbControl;
  close?(): Promise<void>;
};
export type MakeApp = (o: AppOptions) => Promise<AppHarness>;

// ── 共用小工具 ──

export function clock(start = Date.parse('2027-01-05T02:00:00Z')) {
  let t = start;
  return { now: () => t, set: (v: number) => { t = v; }, advance: (ms: number) => { t += ms; } };
}

export const HOUR = 60 * 60 * 1000;

export function deferred<T = void>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

// 留住真的計時器：有些案例用 t.mock.timers 把 setTimeout 換成假時鐘，等待用的不能跟著停
const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;

export async function within<T>(promise: Promise<T>, what: string, ms = 1000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, no) => { timer = realTimeout(() => no(new Error(`等太久：${what}`)), ms); })]);
  } finally { realClear(timer); }
}

export const sleep = (ms: number) => new Promise<void>((ok) => { realTimeout(ok, ms); });

export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 1000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`等太久：${what}`);
    await sleep(5);
  }
}

/** 一定要丟 ApiError，而且代碼在清單裡、status 和代碼表一致 */
export async function rejectsWith(promise: Promise<unknown>, ...codes: ErrorCode[]): Promise<ApiError> {
  const got = await promise.then(() => null, (e: unknown) => e);
  assert.ok(got instanceof ApiError, `應該丟 ApiError ${codes.join('|')}，實際：${got === null ? '成功' : String(got)}`);
  assert.ok(codes.includes(got.code), `代碼應為 ${codes.join('|')}，實際 ${got.code}`);
  assert.equal(got.status, ERRORS[got.code].status);
  return got;
}

/** 回應一定是約定的錯誤格式；回傳解析後的內容 */
export async function isError(res: Response, ...codes: ErrorCode[]) {
  const text = await res.text();
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/, `${res.status} ${text}`);
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body), ['error'], text);
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message'], text);
  const code = body.error.code as ErrorCode;
  assert.ok(codes.includes(code), `代碼應為 ${codes.join('|')}，實際 ${res.status} ${text}`);
  assert.equal(res.status, ERRORS[code].status, text);
  assert.ok(typeof body.error.message === 'string' && body.error.message.length > 0);
  // 503 不帶任何內部訊息：就是代碼表那一句
  if (code === 'unavailable') assert.equal(body.error.message, ERRORS.unavailable.message);
  if (code === 'too_fast') {
    const after = res.headers.get('retry-after') ?? '';
    assert.match(after, /^[0-9]+$/, 'too_fast 要帶 retry-after（秒）');
    assert.ok(Number(after) >= 1 && Number(after) <= 60, `retry-after ${after}`);
  }
  return { status: res.status, body, text };
}
