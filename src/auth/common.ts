// 登入模組共用：設定與物件的型別、雜湊、跨物件呼叫、HTTP 小工具
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError, type ErrorBody, type ErrorCode } from '../contract.ts';
import type { AccountHalf } from './account.ts';
import type { Signins } from './signins.ts';

type Namespace<T> = { idFromName(name: string): unknown; get(id: any): T };
export type AccountState = 'active' | 'disabled' | 'deleted';
export type AuthEnv = {
  /** ow_app 的連線字串 */
  DATABASE_URL: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ADMIN_KEY?: string;
  ENVIRONMENT?: string;
  /** 只有 ENVIRONMENT 是 development、而且是本機網址才算數 */
  TEST_ISSUER?: string;
  ACCOUNTS: Namespace<AccountHalf>;
  SIGNINS: Namespace<Signins>;
  /** 扣場那一半的遠端代理 */
  quota?: (accountId: string) => { setState(state: AccountState): Promise<void> };
  /** 只有測試會給 */
  deps?: { now?: () => number; fetch?: typeof fetch };
};

/** Durable Object 的 ctx 裡用到的部分；不引入 Cloudflare 的全域型別 */
export type Ctx = {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(entries: Record<string, unknown>): Promise<void>;
    delete(key: string): Promise<boolean>;
    delete(keys: string[]): Promise<number>;
    list<T>(options: { prefix: string; startAfter: string; limit: number }): Promise<Map<string, T>>;
    getAlarm(): Promise<number | null>;
    setAlarm(at: number): Promise<void>;
  };
  waitUntil(work: Promise<unknown>): void;
  blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T>;
};

export const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;
export const clockOf = (env: AuthEnv) => env.deps?.now ?? Date.now;

export const secret = () => randomBytes(32).toString('base64url');
export const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
/** 比對的時間和差在第幾個字無關；先雜湊是為了長度不同也能比 */
export const same = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

/** 約定是收到要求後 8 秒內要有回應；留一點給回程。每一步都拿同一個時限，到了就不再開始新的工作。用真的時間，不用測試的時鐘 */
export const deadline = (ms = 6800) => Date.now() + ms;
/** 鬧鐘在背景補做的，沒有人在等 */
export const BACKGROUND_MS = 13_000;
/** 最多等到 by，超過就當作對方不行（work 可能還在跑） */
export async function limit<T>(by: number, work: Promise<T>): Promise<T> {
  if (by === Infinity) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new ApiError('unavailable')), by - Date.now()); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

// ── 跨物件呼叫 ──
// 丟出的錯誤跨過去只剩 message，所以改用回傳值帶錯誤代碼。
export type Answer<T> = { value: T } | { error: ErrorCode };
export const answer = <T>(work: () => Promise<T>): Promise<Answer<T>> =>
  work().then((value) => ({ value }), (e: unknown) => ({ error: e instanceof ApiError ? e.code : 'unavailable' }));

/** 對方到 by 就收手，這裡多等一下才放棄：不然可能先回了 503，對方卻剛好寫成 */
const GRACE_MS = 500;
/** 每次都重拿代理：出過錯的不能再用 */
async function ask<T, R>(objects: Namespace<T>, name: string, by: number, call: (stub: T) => Promise<Answer<R>>): Promise<R> {
  if (Date.now() >= by) throw new ApiError('unavailable');
  const got = await limit(by + GRACE_MS, call(objects.get(objects.idFromName(name)))).catch((): Answer<R> => ({ error: 'unavailable' }));
  if ('error' in got) throw new ApiError(got.error);
  return got.value;
}
/** 全站只有一個 Signins */
export const signins = <R>(env: AuthEnv, by: number, call: (s: Signins) => Promise<Answer<R>>) => ask(env.SIGNINS, 'all', by, call);
export const account = <R>(env: AuthEnv, id: string, by: number, call: (a: AccountHalf) => Promise<Answer<R>>) => ask(env.ACCOUNTS, id, by, call);

// ── HTTP ──
const headers = { 'cache-control': 'no-store' };
export const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
export const redirect = (location: URL) => new Response(null, { status: 302, headers: { ...headers, location: location.href } });
export const empty = () => new Response(null, { status: 204, headers });
export function failure(e: unknown): Response {
  const { code, message, status } = e instanceof ApiError ? e : new ApiError('unavailable');
  return json({ error: { code, message } } satisfies ErrorBody, status);
}

/** Authorization: Bearer 後面那一段，沒有就是空字串 */
export const bearer = (request: Request) => /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';

const MAX_BODY = 16 * 1024; // 這裡收的都是幾百個字；邊讀邊數，不先整個收下來
export async function readObject(request: Request): Promise<Record<string, unknown>> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for (const reader = request.body?.getReader(); reader;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.byteLength) > MAX_BODY) throw new ApiError('too_large');
    parts.push(value);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(parts).toString()); } catch { throw new ApiError('bad_request'); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ApiError('bad_request');
  return body as Record<string, unknown>;
}
