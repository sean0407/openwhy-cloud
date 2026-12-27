// Worker 的入口：分路、三個持久物件、檢查設定、每 10 分鐘的排程與通知。規則都在各模組裡，約定見 CONTRACT.md「接線」。
// @ts-ignore 沒有引入 Cloudflare 的全域型別；這個模組只有 Workers 裡有
import { DurableObject } from 'cloudflare:workers';
import postgres from 'postgres';
import { createAuth, objects, type AuthEnv } from './auth/index.ts';
import { UUID, deadline, json, limit, readObject } from './auth/common.ts';
import { ApiError, CALL_MS, MAX_TOKENS, SPEND_GLOBAL_DAY_MICROS, SPEND_PER_ACCOUNT_DAY_MICROS, type Auth, type ErrorBody, type Kind, type Quota } from './contract.ts';
import { createPay, payConfig, type PayEnv } from './pay/index.ts';
import { makeAccount, makeQuota, makeSite, type AccountObject, type SiteObject, type Store } from './quota/index.ts';
import { makeMessages } from './relay/index.ts';

type Watcher = {
  /** 等到帳號停用或刪除（true）；那一題結算了或放太久就是 false */
  watch(interview: string, call: string): Promise<boolean>;
};
type Namespace<T> = { idFromName(name: string): unknown; get(id: any): T };
type Env = Omit<AuthEnv, 'quota' | 'ACCOUNTS'> & Omit<PayEnv, 'identify' | 'quota'> & {
  ACCOUNTS: Namespace<InstanceType<typeof objects.ACCOUNTS> & AccountObject & Watcher>;
  SITE: Namespace<SiteObject>;
  START_LIMIT: { limit(o: { key: string }): Promise<{ success: boolean }> };
  ANTHROPIC_API_KEY: string;
  SPEND_PER_ACCOUNT_DAY_MICROS?: string;
  SPEND_GLOBAL_DAY_MICROS?: string;
  ALERT_URL?: string;
};
type Context = { waitUntil(work: Promise<unknown>): void };

// ── 設定 ──
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
/** 開發環境可以連這台電腦；其他只收 Neon 的連線池，而且一定要加密 */
function databaseOk(env: Env, value: unknown): boolean {
  const v = text(value), url = URL.canParse(v) ? new URL(v) : null;
  if (!url || !/^postgres(ql)?:$/.test(url.protocol) || url.searchParams.has('host')) return false; // host 參數會蓋過網址上的主機
  return env.ENVIRONMENT === 'development' || (/^[\w-]+-pooler(\.[\w-]+)*\.neon\.tech$/.test(url.hostname) && url.searchParams.getAll('sslmode').join() === 'require');
}
/** 沒寫是預設；寫錯是 null，不能當成沒有上限 */
function micros(value: unknown, usual: number): number | null {
  const v = text(value), n = Number(v);
  return v === '' ? usual : /^[1-9]\d*$/.test(v) && Number.isSafeInteger(n) ? n : null;
}
/** 缺了或寫錯的必要設定，只有名稱 */
function problems(env: Env): string[] {
  const ok: Record<string, boolean> = {
    ENVIRONMENT: ['development', 'staging', 'production'].includes(env.ENVIRONMENT ?? ''),
    DATABASE_URL: databaseOk(env, env.DATABASE_URL),
    SPEND_PER_ACCOUNT_DAY_MICROS: micros(env.SPEND_PER_ACCOUNT_DAY_MICROS, 1) !== null,
    SPEND_GLOBAL_DAY_MICROS: micros(env.SPEND_GLOBAL_DAY_MICROS, 1) !== null,
  };
  for (const name of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ANTHROPIC_API_KEY', 'ADMIN_KEY'] as const) ok[name] = text(env[name]) !== '';
  for (const name of ['ACCOUNTS', 'SIGNINS', 'SITE', 'START_LIMIT'] as const) ok[name] = !!env[name];
  return Object.keys(ok).filter((name) => !ok[name]);
}
const complain = (names: string[]) => { if (names.length) console.error('[config]', names.join(' ')); };

// ── 接起來 ──
/** 代理出過錯就不能再用，所以每次都重拿 */
const accountAt = (env: Env, id: string) => env.ACCOUNTS.get(env.ACCOUNTS.idFromName(id));
const siteAt = (env: Env) => env.SITE.get(env.SITE.idFromName('all'));
const clockOf = (env: Env) => env.deps?.now ?? Date.now;
const fetchOf = (env: Env): typeof fetch => env.deps?.fetch ?? ((...a) => fetch(...a));
const authEnv = (env: Env): AuthEnv => ({ ...env, quota: (id) => accountAt(env, id) });
/** 不合的 PAY_DATABASE_URL 當作沒有：只關付款，名稱由付款模組寫進紀錄 */
const payEnv = (env: Env): PayEnv => ({
  ...env, PAY_DATABASE_URL: databaseOk(env, env.PAY_DATABASE_URL) ? env.PAY_DATABASE_URL : undefined,
  identify: (request) => createAuth(authEnv(env)).auth.identify(request), quota: (id) => accountAt(env, id),
});
/** 物件自己留著用的一條連線，閒置就關。對方不出聲時由 query_timeout 換掉，不然會一直卡著 */
const connect = (env: Env) => postgres(env.DATABASE_URL, {
  max: 1, prepare: false, fetch_types: false, idle_timeout: 1, connect_timeout: 10, query_timeout: 10, cancel_timeout: 2, onnotice: () => {},
});

// ── 持久物件 ──
const AGAIN_MS = 60_000;
/** 同時做完全部，各自接住錯誤；有一個出錯就 60 秒內再響一次。平台只重試幾次就放棄，所以不丟錯 */
async function ring(store: Store, now: () => number, jobs: (() => Promise<unknown>)[]) {
  const done = await Promise.allSettled(jobs.map(async (job) => job()));
  if (done.every((d) => d.status === 'fulfilled')) return;
  try {
    const at = now() + AGAIN_MS, set = await store.getAlarm();
    if (set === null || set > at) await store.setAlarm(at); // 和模組共用，只提早
  } catch { /* 儲存整個壞了；下一次有人用到這個物件時會再排 */ }
}
/** 跨物件只叫得到原型上的方法，所以一個一個接出去 */
function expose(outer: { prototype: any }, part: string, names: string[]) {
  for (const name of names) outer.prototype[name] = function (...args: unknown[]) { return this[part][name](...args); };
}
const methods = (half: { prototype: object }) => Object.getOwnPropertyNames(half.prototype).filter((name) => name !== 'constructor' && name !== 'alarm');

/** 一個帳號：登入那一半（儲存的鍵 a:）和場次那一半（q:），共用儲存與鬧鐘 */
export class Accounts extends DurableObject {
  login: InstanceType<typeof objects.ACCOUNTS>;
  quota: AccountObject;
  store: Store;
  now: () => number;
  /** 正在轉送的題，鍵是題號 */
  watching = new Map<string, (off: boolean) => void>();
  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.store = ctx.storage;
    this.now = clockOf(env);
    this.login = new objects.ACCOUNTS(ctx, authEnv(env));
    const site: SiteObject = { flush: () => siteAt(env).flush(), reserve: (...a) => siteAt(env).reserve(...a), settle: (...a) => siteAt(env).settle(...a) };
    this.quota = makeAccount({
      id: ctx.id.name, store: ctx.storage, sql: connect(env), now: this.now, perAccountMicros: micros(env.SPEND_PER_ACCOUNT_DAY_MICROS, SPEND_PER_ACCOUNT_DAY_MICROS) ?? 0,
      site,
    });
  }

  /** 直接交給場次，不排登入的隊：登入正在自己的隊裡等這一個 */
  async setState(state: Parameters<AccountObject['setState']>[0]) {
    const done = this.quota.setState(state);
    if (state !== 'active') for (const wake of [...this.watching.values()]) wake(true);
    await done;
  }

  async watch(interview: string, call: string): Promise<boolean> {
    const off = new Promise<boolean>((ok) => {
      const wake = (v: boolean) => {
        clearTimeout(timer);
        if (this.watching.get(call) === wake) this.watching.delete(call);
        ok(v);
      };
      const timer = setTimeout(wake, CALL_MS, false); // 結算比這裡早到，或 Worker 中斷了：不能一直留著
      timer.unref?.();
      this.watching.get(call)?.(false);
      this.watching.set(call, wake);
    });
    // 通知可能比這裡早到：先登記再看一次
    const state = await this.quota.grant(interview);
    if (!state.ok && state.code === 'signed_out') this.watching.get(call)?.(true);
    return off;
  }

  async settle(...a: Parameters<AccountObject['settle']>) {
    this.watching.get(a[1])?.(false);
    await this.quota.settle(...a);
  }

  async alarm() { await ring(this.store, this.now, [() => this.login.alarm(), () => this.quota.flush()]); }
}
expose(Accounts, 'login', methods(objects.ACCOUNTS));
expose(Accounts, 'quota', ['flush', 'open', 'grant', 'allow', 'firstText', 'end'] satisfies (keyof AccountObject)[]);

/** 還沒換的登入碼，全站一個 */
export class Signins extends DurableObject {
  login: InstanceType<typeof objects.SIGNINS>;
  store: Store;
  now: () => number;
  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.store = ctx.storage;
    this.now = clockOf(env);
    this.login = new objects.SIGNINS(ctx, authEnv(env));
  }
  async alarm() { await ring(this.store, this.now, [() => this.login.alarm()]); }
}
expose(Signins, 'login', methods(objects.SIGNINS));

/** 全站今天的費用，全站一個 */
export class Site extends DurableObject {
  site: SiteObject;
  store: Store;
  now: () => number;
  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.store = ctx.storage;
    this.now = clockOf(env);
    this.site = makeSite({ store: ctx.storage, sql: connect(env), now: this.now, globalMicros: micros(env.SPEND_GLOBAL_DAY_MICROS, SPEND_GLOBAL_DAY_MICROS) ?? 0 });
  }
  async alarm() { await ring(this.store, this.now, [() => this.site.flush()]); }
}
expose(Site, 'site', ['flush', 'reserve', 'settle'] satisfies (keyof SiteObject)[]);

// ── 分路 ──
function failure(e: unknown): Response {
  if (!(e instanceof ApiError)) console.error('[error]', e instanceof Error ? e.name : typeof e); // 原文可能有連線字串或內容
  const { code, message, retryAfter } = e instanceof ApiError ? e : new ApiError('unavailable'), r = json({ error: { code, message } } satisfies ErrorBody, new ApiError(code).status);
  if (retryAfter !== undefined) r.headers.set('retry-after', String(retryAfter));
  return r;
}

/** 轉送一題。帳號停用或刪除時當作 App 斷線：帳號物件讓這一題等在那裡，被叫醒就中止 */
function messages(env: Env, ctx: Context, auth: Auth, quota: Quota, request: Request, interview: string): Promise<Response> {
  const stop = new AbortController(), leave = () => stop.abort();
  if (request.signal.aborted) leave();
  request.signal.addEventListener('abort', leave, { once: true });
  const mine = new Request(request, { signal: stop.signal });
  // 帶中止訊號的 Request 沒人握著就會被回收，訊號也跟著斷；結算時才放掉
  let held: Request[] = [request, mine], over = false;

  /** 不擋送出，也不丟錯。等待斷了（物件重開）就重等，不中止回答 */
  async function watch(account: string, call: string) {
    while (!over) {
      try {
        if (await accountAt(env, account).watch(interview, call)) leave();
        return;
      } catch { await new Promise((ok) => { setTimeout(ok, 1000); }); }
    }
  }
  return makeMessages({
    auth, now: clockOf(env), apiKey: env.ANTHROPIC_API_KEY, waitUntil: (p) => ctx.waitUntil(p),
    fetch: (r) => { held.push(r); return fetchOf(env)(r); },
    quota: {
      ...quota,
      allow(g, call, reserve) { void watch(g.account, call); return quota.allow(g, call, reserve); },
      settle(g, call, usage, texted) { over = true; held = []; return quota.settle(g, call, usage, texted); },
    },
  })(mine, interview);
}

async function interviews(env: Env, ctx: Context, request: Request, id: string, action: string): Promise<Response> {
  const { auth } = createAuth(authEnv(env)), quota = makeQuota((account) => accountAt(env, account));
  if (action === 'POST /messages') return messages(env, ctx, auth, quota, request, id);
  const me = await auth.identify(request);
  if (!me) throw new ApiError('signed_out');
  if (action === 'POST /end') return json({ id, state: 'ended', ...await quota.end(me, id) });
  const { kind } = await limit(deadline(), readObject(request));
  if (typeof kind !== 'string' || !Object.hasOwn(MAX_TOKENS, kind)) throw new ApiError('bad_request');
  const { charged } = await quota.open(me, id, kind as Kind);
  return json({ id, kind, state: 'open', charged });
}

/** 限制器自己壞掉時照常放行：登入模組還有自己的名額 */
async function tooFast(env: Env, request: Request): Promise<boolean> {
  try { return !(await env.START_LIMIT.limit({ key: request.headers.get('cf-connecting-ip') ?? '' })).success; } catch { return false; }
}

async function route(request: Request, env: Env, ctx: Context): Promise<Response> {
  const bad = problems(env);
  if (bad.length) {
    complain(bad);
    throw new ApiError('unavailable');
  }
  const { pathname } = new URL(request.url), path = `${request.method} ${pathname}`;
  if (/^\/v1\/(auth\/.+|me|admin\/accounts\/[^/]+\/reload)$/.test(pathname)) {
    if (path === 'GET /v1/auth/start' && await tooFast(env, request)) throw new ApiError('too_fast', undefined, 60);
    return createAuth(authEnv(env)).handle(request);
  }
  if (/^(\/v1)?\/pay(\/.*)?$/.test(pathname)) return createPay(payEnv(env)).handle(request);
  const [, given = '', rest = ''] = /^\/v1\/interviews\/([^/]+)(\/end|\/messages)?$/.exec(pathname) ?? [], id = given.toLowerCase();
  const action = `${request.method} ${rest}`;
  if (UUID.test(id) && ['PUT ', 'POST /end', 'POST /messages'].includes(action)) return interviews(env, ctx, request, id, action);
  throw new ApiError('not_found');
}

// ── 排程 ──
/** 一次最多列幾張，免得通知太長送不出去 */
const LISTED = 20;
/** 要通知的事：種類、訂單編號、時間、設定名稱，沒有別的 */
async function troubles(env: Env, bad: string[]): Promise<string[]> {
  if (bad.length) return [`config: ${bad.join(' ')}`];
  const pay = payEnv(env), found: string[] = [];
  try { payConfig(pay); } catch (e) { found.push(`config: ${(e as Error).message}`); } // 訊息只有名稱
  const { done, stuck } = await createPay(pay).sweep();
  if (!done) found.push('payment sweep did not finish');
  found.push(...stuck.slice(0, LISTED).map((s) => `${s.kind} ${s.trade_no} since ${s.since.toISOString()}`));
  if (stuck.length > LISTED) found.push(`and ${stuck.length - LISTED} more`);
  return found;
}
async function tick(env: Env) {
  const bad = problems(env), url = text(env.ALERT_URL), usable = URL.canParse(url) && new URL(url).protocol === 'https:';
  complain(url && !usable ? [...bad, 'ALERT_URL'] : bad);
  const found = await troubles(env, bad).catch((e: unknown) => [`error: ${e instanceof Error ? e.name : typeof e}`]);
  if (!found.length) return;
  console.error('[alert]', found.join('; '));
  if (!usable) return;
  try {
    const r = await fetchOf(env)(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: found.join('\n') }), redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    r.body?.cancel().catch(() => {});
    if (!r.ok) throw new Error();
  } catch { console.error('[alert]', 'not delivered'); } // 錯誤裡可能有網址
}

export default {
  fetch: (request: Request, env: Env, ctx: Context): Promise<Response> => route(request, env, ctx).catch(failure),
  scheduled: (_event: unknown, env: Env): Promise<void> => tick(env),
};
