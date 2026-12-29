// Worker 的入口：分路、三個持久物件、檢查設定、每 10 分鐘的排程與通知。規則都在各模組裡，約定見 CONTRACT.md「接線」。
// @ts-ignore 沒有引入 Cloudflare 的全域型別；這個模組只有 Workers 裡有
import { DurableObject } from 'cloudflare:workers';
import postgres from 'postgres';
import { createAuth, objects, session, type AuthEnv } from './auth/index.ts';
import { BACKGROUND_MS, UUID, bearer, deadline, empty, json, limit, readObject, same, type Ctx } from './auth/common.ts';
import { Db, isGone } from './auth/db.ts';
import { ApiError, CALL_MS, MAX_TOKENS, SPEND_GLOBAL_DAY_MICROS, SPEND_PER_ACCOUNT_DAY_MICROS, type Auth, type ErrorBody, type Grant, type Kind, type Quota } from './contract.ts';
import { createPay, payConfig, type PayEnv, type Swept } from './pay/index.ts';
import { no, transact, type Reply } from './quota/common.ts';
import { makeAccount, makeQuota, makeSite, type AccountObject, type SiteObject, type Store } from './quota/index.ts';
import { makeMessages } from './relay/index.ts';

/** 入口自己加在帳號物件上的 */
type Extra = {
  /** 認人和找場次一趟做完 */
  admit(hashed: string, interview: string): Promise<Reply<Grant>>;
  /** 等到帳號停用或刪除（true）；那一題結算了或放太久就是 false */
  watch(interview: string, call: string): Promise<boolean>;
};
type Namespace<T> = { idFromName(name: string): unknown; get(id: any, options?: { locationHint: string }): T };
type Env = Omit<AuthEnv, 'quota' | 'ACCOUNTS'> & Omit<PayEnv, 'identify' | 'quota'> & {
  ACCOUNTS: Namespace<InstanceType<typeof objects.ACCOUNTS> & AccountObject & Extra>;
  SITE: Namespace<SiteObject>;
  START_LIMIT: { limit(o: { key: string }): Promise<{ success: boolean }> };
  ANTHROPIC_API_KEY: string;
  PRIVACY_VERSIONS?: string;
  TERMS_VERSIONS?: string;
  SPEND_PER_ACCOUNT_DAY_MICROS?: string;
  SPEND_GLOBAL_DAY_MICROS?: string;
  ALERT_URL?: string;
};
type Context = { waitUntil(work: Promise<unknown>): void };

// ── 設定 ──
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
/** null＝可以用；不然是寫在名稱後面的原因，沒有固定原因的是空字串。開發環境可以連這台電腦；其他只收 Neon 的連線池，而且一定要加密 */
function flaw(env: Env, value: unknown): '' | ' (channel_binding)' | null {
  const v = text(value), url = URL.canParse(v) ? new URL(v) : null;
  if (!url || !/^postgres(ql)?:$/.test(url.protocol) || url.searchParams.has('host')) return ''; // host 參數會蓋過網址上的主機
  if (env.ENVIRONMENT !== 'development' && !(/^[\w-]+-pooler(\.[\w-]+)*\.neon\.tech$/.test(url.hostname) && url.searchParams.getAll('sslmode').join() === 'require')) return '';
  // Workers 裡拿不到伺服器憑證，require 一定連不上。Neon 後台複製的網址就帶著它
  const binding = url.searchParams.getAll('channel_binding');
  return binding.length === 0 || (binding.length === 1 && ['prefer', 'disable'].includes(binding[0]!)) ? null : ' (channel_binding)';
}
/** 沒寫是預設；寫錯是 null，不能當成沒有上限 */
function micros(value: unknown, usual: number): number | null {
  const v = text(value), n = Number(v);
  return v === '' ? usual : /^[1-9]\d*$/.test(v) && Number.isSafeInteger(n) ? n : null;
}
/** 說明或條款認得的版本，最後一個是現行的。寫錯是空的；不修掉空白，也不挑出能用的 */
function versions(value: unknown): string[] {
  const all = typeof value === 'string' ? value.split(',') : [];
  return all.every((v) => /^[\w-]{43}$/.test(v)) && new Set(all).size === all.length ? all : [];
}
/** 缺了或寫錯的必要設定：只有名稱與固定的原因。paying：付款也要用的都對，排程可以跑 */
function problems(env: Env): { bad: string[]; paying: boolean } {
  const database = flaw(env, env.DATABASE_URL), ok: Record<string, boolean> = {
    ENVIRONMENT: ['development', 'staging', 'production'].includes(env.ENVIRONMENT ?? ''),
    DATABASE_URL: database === null,
    SPEND_PER_ACCOUNT_DAY_MICROS: micros(env.SPEND_PER_ACCOUNT_DAY_MICROS, 1) !== null,
    SPEND_GLOBAL_DAY_MICROS: micros(env.SPEND_GLOBAL_DAY_MICROS, 1) !== null,
    PRIVACY_VERSIONS: versions(env.PRIVACY_VERSIONS).length > 0,
    TERMS_VERSIONS: versions(env.TERMS_VERSIONS).length > 0,
  };
  for (const name of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ANTHROPIC_API_KEY', 'ADMIN_KEY'] as const) ok[name] = text(env[name]) !== '';
  for (const name of ['ACCOUNTS', 'SIGNINS', 'SITE', 'START_LIMIT'] as const) ok[name] = !!env[name];
  const bad = Object.keys(ok).filter((name) => !ok[name]).map((name) => (name === 'DATABASE_URL' ? name + database : name));
  return { bad, paying: ok.ENVIRONMENT! && ok.DATABASE_URL! };
}
/** 付款的設定哪裡不對；沒開放付款不算 */
function payProblems(env: Env): string[] {
  try { payConfig(payEnv(env)); } catch (e) {
    const { message } = e as Error; // 只有名稱，沒有值
    return [message.startsWith('PAY_DATABASE_URL') ? message + (flaw(env, env.PAY_DATABASE_URL) ?? '') : message];
  }
  return [];
}
const complain = (bad: string[]) => { if (bad.length) console.error('[config]', bad.join(', ')); };

// ── 接起來 ──
/** 代理出過錯就不能再用，所以每次都重拿 */
const accountAt = (env: Env, id: string) => env.ACCOUNTS.get(env.ACCOUNTS.idFromName(id));
/** 位置只有第一次建立時有用，但不知道哪一次是，所以每次都帶 */
const siteAt = (env: Env) => env.SITE.get(env.SITE.idFromName('all'), { locationHint: 'apac' });
const clockOf = (env: Env) => env.deps?.now ?? Date.now;
const fetchOf = (env: Env): typeof fetch => env.deps?.fetch ?? ((...a) => fetch(...a));
const authEnv = (env: Env): AuthEnv => ({ ...env, quota: (id) => accountAt(env, id) });
/** 不合的 PAY_DATABASE_URL 當作沒有：只關付款，名稱由付款模組寫進紀錄 */
const payEnv = (env: Env): PayEnv => ({
  ...env, PAY_DATABASE_URL: flaw(env, env.PAY_DATABASE_URL) === null ? env.PAY_DATABASE_URL : undefined,
  identify: (request, by) => createAuth(authEnv(env)).identify(request, by), quota: (id) => accountAt(env, id),
});
/** 物件自己留著用的一條連線，閒置就關。連不上約 3 秒放棄；backoff 固定，恢復後才馬上能用。連上了不出聲由 query_timeout 換掉，不然會一直卡著：
 * 有人在等的（帳號物件）加起來要比 8 秒短 */
const connect = (env: Env, query_timeout: number, cancel_timeout: number) => postgres(env.DATABASE_URL, {
  max: 1, prepare: false, fetch_types: false, idle_timeout: 1, connect_timeout: 3, backoff: 0.5, query_timeout, cancel_timeout, onnotice: () => {},
});

// ── 持久物件 ──
const AGAIN_MS = 60_000;
/** 物件的儲存，鬧鐘只能提早。鬧鐘的時間在建構時讀進記憶體，之後同一步比完就設：不會插進另一邊，和待辦的寫入中間也沒有空隙。
 * 一個物件只能有這一份，不可以繞過它直接設鬧鐘 */
function sharing(ctx: any): Store & Ctx['storage'] & { rang(): void } {
  const { storage } = ctx;
  let set: number | null = null;
  void ctx.blockConcurrencyWhile(async () => { set = await storage.getAlarm(); });
  return {
    /** 響了，平台已經清掉 */
    rang() { set = null; },
    get: (key: string) => storage.get(key), put: (...a: unknown[]) => storage.put(...a), delete: (keys: any) => storage.delete(keys), list: (o: unknown) => storage.list(o),
    getAlarm: async () => set,
    async setAlarm(at: number) {
      if (set !== null && set <= at) return;
      set = at;
      try { await storage.setAlarm(at); } catch (e) {
        if (set === at) set = null; // 沒設成，下一次才會再設
        throw e;
      }
    },
    deleteAlarm: async () => {}, // 可能是另一邊的，不刪
  };
}
const half = (ctx: any, storage: Ctx['storage']): Ctx => ({ storage, waitUntil: (p) => ctx.waitUntil(p), blockConcurrencyWhile: (work) => ctx.blockConcurrencyWhile(work) });
/** 鬧鐘響了：同時做完全部，各自接住錯誤；有一個出錯就 60 秒內再響一次。平台只重試幾次就放棄，所以不丟錯 */
async function ring(store: ReturnType<typeof sharing>, now: () => number, jobs: (() => Promise<unknown>)[]) {
  store.rang();
  const done = await Promise.allSettled(jobs.map(async (job) => job()));
  if (done.every((d) => d.status === 'fulfilled')) return;
  try { await store.setAlarm(now() + AGAIN_MS); } catch { /* 儲存整個壞了；下一次有人用到這個物件時會再排 */ }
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
  store: ReturnType<typeof sharing>;
  now: () => number;
  /** 正在轉送的題，鍵是題號 */
  watching = new Map<string, (off: boolean) => void>();
  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.store = sharing(ctx);
    this.now = clockOf(env);
    this.login = new objects.ACCOUNTS(half(ctx, this.store), authEnv(env));
    const site: Pick<SiteObject, 'reserve' | 'settle'> = { reserve: (...a) => siteAt(env).reserve(...a), settle: (...a) => siteAt(env).settle(...a) };
    this.quota = makeAccount({
      id: ctx.id.name, store: this.store, sql: connect(env, 5, 1), now: this.now, perAccountMicros: micros(env.SPEND_PER_ACCOUNT_DAY_MICROS, SPEND_PER_ACCOUNT_DAY_MICROS) ?? 0,
      site,
      // 設定不對時整站都是 503，這裡也不能變成不問：空的版本誰都沒同意過
      inForce: { privacy: versions(env.PRIVACY_VERSIONS).at(-1) ?? '', terms: versions(env.TERMS_VERSIONS).at(-1) ?? '' },
    });
  }

  /** 直接交給場次，不排登入的隊：登入正在自己的隊裡等這一個 */
  async setState(state: Parameters<AccountObject['setState']>[0]) {
    const done = this.quota.setState(state);
    if (state !== 'active') for (const wake of [...this.watching.values()]) wake(true);
    await done;
  }

  /** 只查記憶體。登入那一半沒過就不看場次 */
  async admit(hashed: string, interview: string): Promise<Reply<Grant>> {
    const who = await this.login.identify(hashed);
    if ('error' in who) return no(who.error);
    return who.value ? this.quota.grant(interview) : no('signed_out');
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
  store: ReturnType<typeof sharing>;
  now: () => number;
  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.store = sharing(ctx);
    this.now = clockOf(env);
    this.login = new objects.SIGNINS(half(ctx, this.store), authEnv(env));
  }
  async alarm() { await ring(this.store, this.now, [() => this.login.alarm()]); }
}
expose(Signins, 'login', methods(objects.SIGNINS));

/** 全站今天的費用與 AI 的停止開關，全站一個 */
export class Site extends DurableObject {
  site: SiteObject;
  store: ReturnType<typeof sharing>;
  now: () => number;
  constructor(ctx: any, env: Env) {
    super(ctx, env);
    this.store = sharing(ctx);
    this.now = clockOf(env);
    const sql = connect(env, 10, 2);
    this.site = makeSite({
      store: this.store, sql, now: this.now, globalMicros: micros(env.SPEND_GLOBAL_DAY_MICROS, SPEND_GLOBAL_DAY_MICROS) ?? 0,
      aiOn: () => transact(sql, '', async (tx) => (await tx`select ow.switch_on('ai') as yes`)[0]!.yes === true),
    });
  }
  async alarm() { await ring(this.store, this.now, [() => this.site.flush()]); }
}
expose(Site, 'site', ['flush', 'reserve', 'settle', 'reload'] satisfies (keyof SiteObject)[]);

// ── 分路 ──
function failure(e: unknown): Response {
  if (!(e instanceof ApiError)) console.error('[error]', e instanceof Error ? e.name : typeof e); // 原文可能有連線字串或內容
  const { code, message, retryAfter } = e instanceof ApiError ? e : new ApiError('unavailable'), r = json({ error: { code, message } } satisfies ErrorBody, new ApiError(code).status);
  if (retryAfter !== undefined) r.headers.set('retry-after', String(retryAfter));
  return r;
}

/** 轉送一題。帳號停用或刪除時當作 App 斷線：帳號物件讓這一題等在那裡，被叫醒就中止 */
function messages(env: Env, ctx: Context, auth: Auth, quota: Quota, request: Request, interview: string, by: number): Promise<Response> {
  const stop = new AbortController(), leave = () => stop.abort();
  if (request.signal.aborted) leave();
  request.signal.addEventListener('abort', leave, { once: true });
  const mine = new Request(request, { signal: stop.signal });
  // 帶中止訊號的 Request 沒人握著就會被回收，訊號也跟著斷；結算時才放掉
  let held: Request[] = [request, mine], over = false, admitted = Date.now();

  /** 不擋送出，也不丟錯。等待斷了（物件重開）就重等，不中止回答 */
  async function watch(account: string, call: string) {
    while (!over) {
      try {
        if (await accountAt(env, account).watch(interview, call)) leave();
        return;
      } catch { await new Promise((ok) => { setTimeout(ok, 1000); }); }
    }
  }
  /** 借場次的遠端呼叫（重試、錯誤代碼都一樣），只是叫的是連認人一起做的那一個 */
  async function admit(r: Request): Promise<Grant> {
    const { id, hashed } = session(r);
    const quota = makeQuota((account) => ({ grant: (i: string) => accountAt(env, account).admit(hashed, i) }) as AccountObject, by);
    const grant = await quota.grant({ id, email: '' }, interview);
    admitted = Date.now();
    return grant;
  }
  return makeMessages({
    auth, admit, now: clockOf(env), apiKey: env.ANTHROPIC_API_KEY, waitUntil: (p) => ctx.waitUntil(p),
    fetch: (r) => { held.push(r); return fetchOf(env)(r); },
    quota: {
      ...quota,
      allow(g, call, reserve) {
        void watch(g.account, call);
        // 認人之後都在等 App 上傳：那段不算進 8 秒，由讀內容自己的時限管
        return makeQuota((account) => accountAt(env, account), by + Date.now() - admitted).allow(g, call, reserve);
      },
      settle(g, call, usage, texted) { over = true; held = []; return quota.settle(g, call, usage, texted); },
    },
  })(mine, interview);
}

async function interviews(env: Env, ctx: Context, request: Request, id: string, action: string, by: number): Promise<Response> {
  const { auth, identify } = createAuth(authEnv(env)), quota = makeQuota((account) => accountAt(env, account), by);
  if (action === 'POST /messages') return messages(env, ctx, auth, quota, request, id, by);
  const me = await identify(request, by);
  if (!me) throw new ApiError('signed_out');
  if (action === 'POST /end') return json({ id, state: 'ended', ...await quota.end(me, id) });
  const { kind } = await limit(by, readObject(request));
  if (typeof kind !== 'string' || !Object.hasOwn(MAX_TOKENS, kind)) throw new ApiError('bad_request');
  const { charged } = await quota.open(me, id, kind as Kind);
  return json({ id, kind, state: 'open', charged });
}

/** 記下同意了哪兩個版本。認得就記，不是現行的也記：那是他看到的；開場時才看是不是現行的 */
async function agree(env: Env, request: Request, by: number): Promise<Response> {
  const me = await createAuth(authEnv(env)).identify(request, by);
  if (!me) throw new ApiError('signed_out');
  const body = await limit(by, readObject(request)), { privacy, terms } = body;
  const known = (value: unknown, all: string[]): value is string => typeof value === 'string' && all.includes(value);
  if (Object.keys(body).length !== 2 || !known(privacy, versions(env.PRIVACY_VERSIONS)) || !known(terms, versions(env.TERMS_VERSIONS))) throw new ApiError('bad_request');
  const db = new Db(authEnv(env), 1, 1);
  try {
    await db.run(me.id, by, (tx) => tx`insert into ow.agreements (account_id, privacy, terms) values (${me.id}, ${privacy}, ${terms}) on conflict do nothing`);
  } catch (e) { throw isGone(e) ? new ApiError('signed_out') : e; } finally { await db.close(); }
  return empty();
}

/** 營運工具用的三條：重讀 AI 的停止開關、補寫一個帳號的扣場、這個資料庫裡有沒有這一次營運動作。不對的一律 404，不透露有這條路 */
const ADMIN = /^\/v1\/admin\/(?:site\/reload|accounts\/([^/]+)\/flush|runs\/([^/]+)\/check)$/;
async function manage(env: Env, request: Request, [, account, run]: RegExpExecArray, by: number): Promise<Response> {
  const id = (account ?? run)?.toLowerCase();
  if (request.method !== 'POST' || !same(bearer(request), env.ADMIN_KEY!) || (id !== undefined && !UUID.test(id))) throw new ApiError('not_found');
  if (id === undefined) {
    if (!(await limit(by, siteAt(env).reload())).ok) throw new ApiError('unavailable');
  } else if (account) {
    if (await limit(by + 500, accountAt(env, id).flush(by)) !== true) throw new ApiError('unavailable');
  } else if (!await runOpen(env, id, by)) throw new ApiError('conflict');
  return empty();
}
async function runOpen(env: Env, run: string, by: number): Promise<boolean> {
  const db = new Db(authEnv(env), 1, 1);
  try { return await db.run(null, by, async (tx) => (await tx`select ow.run_open(${run}) as yes`)[0]!.yes === true); } finally { await db.close(); }
}

/** 限制器自己壞掉時照常放行：登入模組還有自己的名額 */
async function tooFast(env: Env, request: Request, by: number): Promise<boolean> {
  try { return !(await limit(by, env.START_LIMIT.limit({ key: request.headers.get('cf-connecting-ip') ?? '' }))).success; } catch { return false; }
}

async function route(request: Request, env: Env, ctx: Context): Promise<Response> {
  const by = deadline(); // 收到要求就定下來，之後每一步都用它
  const { bad } = problems(env);
  if (bad.length) {
    complain(bad);
    throw new ApiError('unavailable');
  }
  const { pathname } = new URL(request.url), path = `${request.method} ${pathname}`;
  if (/^\/v1\/(auth\/.+|me|admin\/accounts\/[^/]+\/reload)$/.test(pathname)) {
    if (path === 'GET /v1/auth/start' && await tooFast(env, request, by)) throw new ApiError('too_fast', undefined, 60);
    return createAuth(authEnv(env)).handle(request, by);
  }
  if (/^(\/v1)?\/pay(\/.*)?$/.test(pathname)) {
    complain(payProblems(env));
    return createPay({ ...payEnv(env), waitUntil: (p) => ctx.waitUntil(p) }).handle(request, by);
  }
  if (path === 'POST /v1/agreements') return agree(env, request, by);
  const admin = ADMIN.exec(pathname);
  if (admin) return manage(env, request, admin, by);
  const [, given = '', rest = ''] = /^\/v1\/interviews\/([^/]+)(\/end|\/messages)?$/.exec(pathname) ?? [], id = given.toLowerCase();
  const action = `${request.method} ${rest}`;
  if (UUID.test(id) && ['PUT ', 'POST /end', 'POST /messages'].includes(action)) return interviews(env, ctx, request, id, action, by);
  throw new ApiError('not_found');
}

// ── 排程 ──
/** 一次最多列幾張，免得通知太長送不出去 */
const LISTED = 20;
/** 授權單號有問題的要人動手，排最前面、最近發現的先；其他的從卡最久的起 */
const urgent = (a: Swept['stuck'][number], b: Swept['stuck'][number]) =>
  Number(b.kind === 'auth') - Number(a.kind === 'auth') || (a.kind === 'auth' ? b.since.getTime() - a.since.getTime() : a.since.getTime() - b.since.getTime());
/** 收款排程，回傳要通知的事：種類、訂單編號、時間，沒有別的 */
async function sweep(env: Env): Promise<string[]> {
  const { done, stuck } = await createPay(payEnv(env)).sweep(), found = done ? [] : ['payment sweep did not finish'];
  stuck.sort(urgent);
  found.push(...stuck.slice(0, LISTED).map((s) => `${s.kind} ${s.trade_no} since ${s.since.toISOString()}`));
  if (stuck.length > LISTED) found.push(`and ${stuck.length - LISTED} more`);
  return found;
}
/** 有人改了開關卻沒叫到 reload 時，最晚這時生效。讀不到就照上次的，不另外通知 */
async function rereadSwitch(env: Env) {
  if (problems(env).bad.length) return;
  try { await limit(deadline(BACKGROUND_MS), siteAt(env).reload()); } catch { /* 下一次再讀 */ }
}
async function tick(env: Env) {
  const { bad, paying } = problems(env), url = text(env.ALERT_URL), usable = URL.canParse(url) && new URL(url).protocol === 'https:';
  if (paying) bad.push(...payProblems(env));
  complain(url && !usable ? [...bad, 'ALERT_URL'] : bad);
  const found = bad.length ? [`config: ${bad.join(', ')}`] : [];
  // 和付款無關的設定不對時，已經付的錢還是要有人補
  if (paying) found.push(...await sweep(env).catch((e: unknown) => [`error: ${e instanceof Error ? e.name : typeof e}`]));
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
  async scheduled(_event: unknown, env: Env): Promise<void> {
    const reread = rereadSwitch(env);
    try { await tick(env); } finally { await reread; }
  },
};
