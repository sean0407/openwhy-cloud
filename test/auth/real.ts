// 把真的登入程式（src/auth/）接上約定測試與本資料夾的檢查。
//
// ── src/auth/index.ts 要提供的東西（CONTRACT.md 沒定，這裡選最小的）──
//
//   export const objects: Record<string, class>;
//     這個模組用到的 Durable Object 類別，鍵是綁定名稱（env.<鍵>）；建構子是 (ctx, env)。要幾個、怎麼分由實作決定。
//   export function createAuth(env: AuthEnv): {
//     auth: Auth;                                       // CONTRACT「內部模組」
//     handle(request: Request): Promise<Response>;      // /v1/auth/*、GET 與 DELETE /v1/me、POST /v1/admin/accounts/<uuid>/reload；不丟例外
//     remove(accountId: string): Promise<void>;         // DELETE /v1/me 確認過之後走的那條路；資料庫連不上丟 ApiError('unavailable')
//   };
//     同一個 env 可以建很多個（每台 Worker 各一個），要記住的東西只能放在 Durable Object 或資料庫。
//   export function withAccount<T>(env: AuthEnv, accountId: string, work: (tx) => Promise<T>): Promise<T>;
//     開一個交易、把 app.me 設成這個帳號再執行 work（tx 是 postgres 套件的交易）；work 失敗就整個退回，錯誤原樣丟出。
//     accountId 不是 uuid 就丟錯，不執行 work。之後每個模組碰資料庫都走這裡。
//
// ── 設定（AuthEnv，見下面的型別）──
//   ENVIRONMENT 沒給或不是 'development' 就當正式：只信任寫死的 Google。
//   TEST_ISSUER 只有在 'development'、而且是本機網址（http://127.0.0.1:<port> 或 http://localhost:<port>）時才算數，
//   這時只信任它、不信任 Google。有給但條件不合，或缺 GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET：
//   登入一律回 503 unavailable，不能悄悄改用另一邊。ADMIN_KEY 沒給或是空的：reload 一律 404。
//   deps 只有測試會給：時鐘與對外連線。正式環境的設定只有文字和綁定，給不了函式。
//
// ── 和扣場模組共用帳號物件 ──
//   env.quota(accountId).setState('active'｜'disabled'｜'deleted')：扣場那一半的遠端代理，由 src/index.ts 接線，
//   Worker 和 Durable Object 裡拿到的 env 都有。沒給就不通知（扣場模組還沒接上時）。
//   reload 看到停用或恢復、remove 刪掉帳號之後呼叫；資料庫提交後才呼叫，送的內容以資料庫當時的狀態為準。
//   呼叫前先存好待補紀錄並排好鬧鐘，成功才清掉；對方失敗時刪除照樣算成功，管理的 reload 回 503；兩種都在 10 分鐘內重試，一直試到成功。
//   共用的物件：綁定名稱固定是 ACCOUNTS，一個帳號一個，用 idFromName(帳號編號)。objects.ACCOUNTS 是登入這一半，
//   外層類別（src/index.ts）把兩半接在同一個 ctx 上，外層的 alarm() 依序呼叫登入的 alarm() 和扣場的 flush()，一方出錯不擋另一方，
//   所以登入這一半沒做完要自己排下一次鬧鐘，不能靠丟錯重試。
//   - 登入的儲存鍵一律 a: 開頭，扣場的是 q:。不可用 deleteAll()；刪帳號時只清 a: 的鍵，再 setState('deleted')。
//   - 鬧鐘只能提早：已經有更早的就不動，也不刪除、不延後（分不出另一方是不是正靠著它；空響沒有害處）。
//   - 代理出過錯就不能再用：每次呼叫、每次重試都重拿 stub 和 env.quota(accountId)。
//   待補紀錄只能有帳號編號和狀態。送過 deleted 之後，同一個帳號編號不能再送別的狀態。
//
// ── 沒寫在約定裡、由檢查決定的行為 ──
//   id_token 不合格、Google 說授權碼不對：callback 回 400 bad_request，不轉址。Google 連不上、回 5xx、公開金鑰拿不到：503 unavailable。
//   email_verified 不是 true 就拒絕；azp 有值就要是自己；aud 只收單一字串。
//   公開金鑰清單照 cache-control 的 max-age 快取；遇到不認得的 kid 重抓一次，還是沒有就拒絕。
//   換碼、refresh 的回應，以及帶登入碼的轉址，都帶 cache-control: no-store。
//   登出不等資料庫：立即失效並回 204，寫資料庫的工作交給 ctx.waitUntil，寫不成由鬧鐘補；補寫之前 refresh 也不能用。
//   刪除帳號時資料庫連不上：503，帳號和登入都維持原狀，可以重試。提交的回應遺失：立刻再查一次，真的刪掉了就 204 並立即失效。
//
// ── 上限與時限（數字見 CONTRACT.md「上限與時限」）──
//   DATABASE_URL：不是 development 時，主機要是 Neon 的連線池（第一段以 -pooler 結尾、網域 .neon.tech），或這台電腦（127.0.0.1、localhost）。
//   不合就和其他設定錯一樣：登入一律 503，withAccount 丟錯，一條連線都不開。
//   SIGNINS：全站一個，只放 Google 驗證成功之後的東西：還沒換的登入碼、用過的 state（只留雜湊）、剛刪除或停用的帳號（加鹽雜湊）。
//   鬧鐘、list 都要分批。
//
// ── 開始登入不留任何東西 ──
//   GET /v1/auth/start 不呼叫任何 Durable Object、不碰資料庫。要記得的都在給 Google 的 state 裡：
//   App 的 challenge、App 的 state、port、開始時間、隨機值，加密而且防改（AEAD）。
//   金鑰沿用 GOOGLE_CLIENT_SECRET：用 HKDF 推導，state、nonce、PKCE verifier 各用各的一把，不直接拿密鑰當金鑰。
//   nonce 和給 Google 的 PKCE verifier 由隨機值推導，callback 時重算，所以每台 Worker、重新部署後都認得。
//   換掉 GOOGLE_CLIENT_SECRET 時，進行到一半的登入會失效，重新登入就好。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Auth, AuditEntry } from '../../src/contract.ts';
import { clock, sleep, type AuthHarness, type GoogleUser } from '../contract/harness.ts';
import { BASE, getCode, newUser, post, signIn, tokens, type Tokens } from '../contract/signin.ts';
import { captureLogs } from '../contract/sse.ts';
import { SHARED, durable } from './durable.ts';
import { CLIENT_ID, CLIENT_SECRET, REAL, fakeGoogle, testUrls, type FakeGoogle } from './google.ts';
import { makeDatabase, outside, type Database, type Sql } from './pg.ts';

export type AuthEnv = {
  /** ow_app 的連線字串 */
  DATABASE_URL: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ADMIN_KEY?: string;
  ENVIRONMENT?: string;
  TEST_ISSUER?: string;
  quota?: (accountId: string) => { setState(state: State): Promise<void> };
  deps?: { now?: () => number; fetch?: typeof fetch };
  [binding: string]: unknown;
};
export type State = 'active' | 'disabled' | 'deleted';
/** 假的扣場模組：記下每次通知，以及被通知的當下資料庫裡是什麼狀態 */
export type FakeQuota = {
  /** 收到的每一次；ok＝對方有成功回應 */
  calls: { account: string; state: State; database: State; ok: boolean }[];
  /** 換成丟錯或一直不回，模擬對方失敗 */
  answer(account: string, state: State): Promise<void>;
  /** 這個帳號成功收到的最後一個狀態 */
  last(account: string): State | undefined;
};
type Worker = { auth: Auth; handle(request: Request): Promise<Response>; remove(accountId: string): Promise<void> };
type Module = {
  objects: Record<string, new (ctx: any, env: any) => any>;
  createAuth(env: AuthEnv): Worker;
  withAccount<T>(env: AuthEnv, accountId: string, work: (tx: any) => Promise<T>): Promise<T>;
};

export const ADMIN_KEY = 'test-admin-key-not-real-13579';

export type RealHarness = AuthHarness & {
  google: FakeGoogle;
  quota: FakeQuota;
  env: AuthEnv;
  /** 三台 Worker，共用同一批 Durable Object 與資料庫。h.handle 會輪流用 */
  workers: Worker[];
  withAccount: Module['withAccount'];
  /** 超級使用者的連線，只用來備料和檢查 */
  root: Sql;
  admin: Sql;
  /** 資料庫與 Durable Object 的每次往返都隨機慢 0 到 ms 毫秒（可以分開給），打亂同時發生的事的先後 */
  jitter(ms: number, objects?: number): void;
  /** 資料庫連線的各種毛病，見 pg.ts */
  line: Pick<Database, 'refuse' | 'refusing' | 'stallNext' | 'loseCommit' | 'land' | 'count'>;
  objects: { hang(on: boolean): void; late(on: boolean): void; delivered(): number; rings: { binding: string; at: number }[]; largest(): number; traffic(): { calls: Record<string, number>; writes: Record<string, number> } };
  /** 設定不同、其他都一樣的另一台 Worker */
  worker(settings: Settings): Worker;
  /** 下一次呼叫 Durable Object 時失敗一次 */
  crashOnce(): void;
  /** 共用物件裡扣場那一半排的工作 */
  other: { plan(account: string, at: number): void; due(account: string): number | null };
  /** 記憶體全部清掉，像重新部署；Durable Object 的 storage 還在 */
  restart(): void;
  /** 做完照時鐘已經到期的鬧鐘 */
  flush(): Promise<void>;
  /** 正在等別人的鎖的連線有幾條 */
  blocked(): Promise<number>;
  /** 資料庫每一張表（從目錄列出）的每一列；ow 以外的寫成 schema.表 */
  rows(): Promise<Record<string, string[]>>;
  /** 資料庫＋Durable Object storage 的所有內容 */
  dump(): Promise<string>;
  /** 只有 Durable Object storage；沒東西就是空字串 */
  storage(): string;
  logs(): string;
};
export type Settings = Partial<Pick<AuthEnv, 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET' | 'ADMIN_KEY' | 'ENVIRONMENT' | 'TEST_ISSUER' | 'DATABASE_URL'>>;

const load = async (): Promise<Module> => {
  const where = '../../src/auth/index.ts'; // 用變數，檔案還不存在時型別檢查才會過
  return import(where) as Promise<Module>;
};

export async function makeReal({ now, settings = {} }: { now: () => number; settings?: Settings }): Promise<RealHarness> {
  const { createAuth, objects, withAccount } = await load();
  outside.length = 0;
  const db: Database = await makeDatabase(), logs = captureLogs();
  const google = fakeGoogle(now, settings.ENVIRONMENT === 'development' && settings.TEST_ISSUER ? testUrls(settings.TEST_ISSUER) : REAL);
  const quota: FakeQuota = {
    calls: [], answer: async () => {},
    last: (account) => quota.calls.findLast((c) => c.account === account && c.ok)?.state,
  };
  async function tell(account: string, state: State) {
    const [row] = await db.root`select disabled_at from ow.accounts where id = ${account}`;
    const call = { account, state, database: (!row ? 'deleted' : row.disabled_at ? 'disabled' : 'active') as State, ok: false };
    quota.calls.push(call);
    await quota.answer(account, state);
    call.ok = true;
  }
  /** 每次給新的代理；失敗過的就不能再用 */
  const proxy = (account: string) => {
    let broken = false;
    return {
      async setState(state: State) {
        if (broken) throw new Error('這個代理已經出過錯，要重拿');
        try { await tell(account, state); } catch (e) { broken = true; throw e; }
      },
    };
  };
  const env: AuthEnv = {
    quota: proxy,
    DATABASE_URL: db.url, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, ADMIN_KEY, ENVIRONMENT: 'production',
    ...settings, deps: { now, fetch: google.fetch as typeof fetch },
  };
  assert.ok(objects[SHARED], `objects 要有 ${SHARED}`);
  const rooms = durable(objects, env, now);
  const secrets = new Set([CLIENT_SECRET, ADMIN_KEY, db.appPassword]);
  const leaks = (text: string) => [...secrets, ...google.secrets].filter((s) => text.includes(s));

  let workers: Worker[] = [], turn = 0;
  const restart = () => { rooms.evict(); workers = [createAuth(env), createAuth(env), createAuth(env)]; };
  try { restart(); } catch (e) { logs.restore(); await db.close(); throw e; }

  /** 送進後端，同時記下看得到的秘密，並確認錯誤回應裡沒有秘密 */
  async function through(worker: Worker, request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/v1/auth/callback') google.bind(url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '');
    const sent = request.method === 'POST' ? await request.clone().json().catch(() => null) as Record<string, unknown> | null : null;
    for (const k of ['verifier', 'refresh', 'code']) if (typeof sent?.[k] === 'string' && (sent[k] as string).length > 20) secrets.add(sent[k] as string);
    await db.settled();
    const res = await worker.handle(request), location = res.headers.get('location');
    if (location) {
      google.begin(location);
      const code = new URL(location).searchParams.get('code');
      if (code) secrets.add(code);
    }
    // 登出不等資料庫；資料庫正常時，這裡替測試等它寫完，之後查紀錄才有準
    if (url.pathname === '/v1/auth/logout' && db.ok()) await rooms.idle();
    const text = await res.clone().text();
    if (res.status === 200) {
      const body = JSON.parse(text) as Partial<Tokens>;
      for (const s of [body.access, body.refresh]) if (s) secrets.add(s);
    }
    if (res.status >= 400) assert.deepEqual(leaks(text), [], `錯誤回應帶了秘密：${res.status}`);
    return res;
  }

  const rows = async () => {
    const out: Record<string, string[]> = {};
    for (const { name, relation } of await db.root`
      select case n.nspname when 'ow' then c.relname else n.nspname || '.' || c.relname end as name, c.oid::regclass::text as relation
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and n.nspname <> 'information_schema' and not starts_with(n.nspname, 'pg_') order by 1`) {
      out[name] = (await db.root.unsafe(`select x::text as r from ${relation} x order by 1`)).map((r) => r.r as string);
    }
    return out;
  };

  const h: RealHarness = {
    google, quota, env, root: db.root, admin: db.admin, jitter: (ms, objects = ms) => { db.jitter(ms); rooms.jitter(objects); }, crashOnce: rooms.crashOnce, line: db, objects: rooms, other: rooms.other, db: db.control, withAccount, rows, restart,
    worker: (other) => { const w = createAuth({ ...env, ...other }); return { ...w, handle: (r: Request) => through(w, r) }; },
    get workers() { return workers.map((w) => ({ ...w, handle: (r: Request) => through(w, r) })); },
    get auth() { return workers[turn % workers.length]!.auth; },
    handle: (request) => through(workers[turn++ % workers.length]!, request),
    googleCode: async (user) => { secrets.add(user.sub).add(user.email); return google.issue(user); },
    async approveGoogle(location, user) {
      const u = new URL(location), q = u.searchParams;
      assert.equal(u.origin + u.pathname, google.urls.authorize);
      const back = new URL(q.get('redirect_uri')!);
      back.search = new URLSearchParams({ code: await h.googleCode(user), state: q.get('state')! }).toString();
      return h.handle(new Request(back, { redirect: 'manual' }));
    },
    // 管理指令是另一個模組的事；這裡照約定用 ow_admin 改資料庫，再叫 reload
    async dbDisable(id) {
      await db.admin.begin(async (tx) => {
        await tx`update ow.accounts set disabled_at = ${new Date(now())} where id = ${id} and disabled_at is null`;
        await tx`update ow.logins set revoked_at = ${new Date(now())} where account_id = ${id} and revoked_at is null`;
        await tx`insert into ow.audit (account_id, action) values (${id}, 'disable')`;
      });
    },
    async dbSignOut(id) {
      await db.admin.begin(async (tx) => {
        await tx`update ow.logins set revoked_at = ${new Date(now())} where account_id = ${id} and revoked_at is null`;
        await tx`insert into ow.audit (account_id, action) values (${id}, 'admin')`;
      });
    },
    async disable(id) { await h.dbDisable(id); await h.auth.reload(id); },
    remove: (id) => workers[turn++ % workers.length]!.remove(id), // 不等 settled：約定測試靠呼叫的先後
    audit: async () => (await db.root`select account_id, action from ow.audit order by id`).map((r) => ({ account: r.account_id, action: r.action }) as AuditEntry),
    async flush() { await db.settled(); await rooms.runAlarms(); },
    blocked: async () => (await db.root`select count(*)::int as n from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`)[0]!.n as number,
    storage: rooms.dump,
    dump: async () => JSON.stringify(await rows()) + rooms.dump(),
    logs: logs.text,
    async close() {
      db.control.mode('ok');
      logs.restore();
      await db.close();
      assert.deepEqual(leaks(logs.text()), [], '紀錄（console）裡有秘密或個資');
      assert.deepEqual(google.strays, [], '連到清單以外的地方');
      assert.deepEqual(outside, [], '資料庫連到這台電腦以外的地方');
      assert.deepEqual(rooms.trespasses, [], '動到扣場模組的儲存或鬧鐘');
      for (const [i, c] of quota.calls.entries()) {
        if (c.ok && c.state === 'deleted') assert.ok(quota.calls.slice(i).every((d) => d.account !== c.account || d.state === 'deleted'), '送過 deleted 之後又送了別的狀態');
      }
    },
  };
  return h;
}

// ── 檢查共用的小工具 ──

export type Time = ReturnType<typeof clock>;

/** 一條檢查：全新的資料庫、假的 Google、三台 Worker。結束時一律檢查紀錄裡沒有秘密、沒有連到別處 */
export function check(name: string, body: (h: RealHarness, time: Time) => Promise<void>, settings?: Settings, timeout = 30_000) {
  test(`C1｜${name}`, { timeout }, async () => {
    const time = clock(), h = await makeReal({ now: time.now, ...(settings ? { settings } : {}) });
    let failed: { e: unknown } | undefined;
    try { await body(h, time); } catch (e) { failed = { e }; }
    try { await h.close!(); } catch (e) { failed ??= { e }; }
    if (failed) throw failed.e;
  });
}

export const login = (h: RealHarness, user: GoogleUser = newUser()) => signIn(h.handle, h.approveGoogle, user);
export const code = (h: RealHarness, user: GoogleUser = newUser()) => getCode(h.handle, h.approveGoogle, user);
export const exchange = (h: { handle(r: Request): Promise<Response> }, c: { code: string; verifier: string }) =>
  h.handle(post('/v1/auth/token', { code: c.code, verifier: c.verifier }));
export const refresh = (h: { handle(r: Request): Promise<Response> }, token: string) => h.handle(post('/v1/auth/refresh', { refresh: token }));
export const logout = (h: { handle(r: Request): Promise<Response> }, access: string) => h.handle(post('/v1/auth/logout', undefined, access));
/** 剛恢復時驅動程式可能還會失敗一兩次；回 503 就再試，其他回應原樣交回 */
export async function retry(send: () => Promise<Response>): Promise<Response> {
  for (let i = 0; ; i++) {
    const res = await send();
    if (res.status !== 503 || i === 20) return res;
    await sleep(50);
  }
}
export const bearer = (access: string, method = 'GET', path = '/v1/me', body?: unknown) => new Request(BASE + path, {
  method, headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
/** 每一台 Worker 都要給同樣的答案 */
export async function who(h: RealHarness, access: string) {
  const all = await Promise.all(h.workers.map((w) => w.auth.identify(bearer(access))));
  for (const one of all) assert.deepEqual(one, all[0], '各台 Worker 的答案不一樣');
  return all[0]!;
}
export { newUser, tokens };
export type { GoogleUser, Tokens };
