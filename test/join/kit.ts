// 接線的檢查共用：真的 src/index.ts、真的四個模組、真的 Postgres；Google、AI、綠界是替身，時鐘可以往後撥。
// Durable Object 用下面的替身（儲存、鬧鐘、跨物件呼叫）；真的 workerd 在 workerd.test.ts。只看外面看得到的結果，規則見 CONTRACT.md「接線」。
import '../auth/durable.ts'; // 讓 cloudflare:workers 在 Node 裡找得到
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { clock, sleep, until } from '../contract/harness.ts';
import { agree, BASE, getCode, newUser, post, tokens, VERSION_ENV, VERSIONS, type Tokens } from '../contract/signin.ts';
import { captureLogs, done, reading, start, textDelta, upstream } from '../contract/sse.ts';
import { CLIENT_ID, CLIENT_SECRET, REAL, fakeGoogle } from '../auth/google.ts';
import { makeDatabase, outside, type Database } from '../auth/pg.ts';
import { BILL, SHOP, ecpay, type Trade } from '../pay/ecpay.ts';
import { browser, formTo } from '../pay/kit.ts';

export const MIN = 60_000, HOUR = 60 * MIN;
export type Env = Record<string, unknown>;
type Ctx = { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void };
export type Entry = {
  default: { fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>; scheduled(event: unknown, env: Env, ctx: Ctx): Promise<void> };
} & Record<'Accounts' | 'Signins' | 'Site', new (ctx: unknown, env: Env) => any>;
/** JOIN_MODULE：換成故意改壞的副本，看檢查抓不抓得到 */
export const ENTRY = process.env.JOIN_MODULE ?? new URL('../../src/index.ts', import.meta.url).pathname;
// 路徑放變數：檔案還沒有時是各條檢查失敗，不是整個檔案載入失敗
const load = async () => await import(ENTRY) as Entry;

export const AI_KEY = 'test-ai-key-not-real-97531', ADMIN_KEY = 'test-admin-key-not-real-13579', ALERT_URL = 'https://alerts.example.com/hook/not-a-real-path';
/** 付款全部的設定，都是編的 */
export const PAY = {
  PUBLIC_BASE_URL: 'https://pay.example.com', ECPAY_MODE: 'test', ECPAY_MERCHANT_ID: SHOP.merchant, ECPAY_HASH_KEY: SHOP.key, ECPAY_HASH_IV: SHOP.iv,
  ECPAY_INVOICE_MERCHANT_ID: BILL.merchant, ECPAY_INVOICE_HASH_KEY: BILL.key, ECPAY_INVOICE_HASH_IV: BILL.iv,
};
/** 收款身分的連線字串：同一台，換帳號 */
export async function payUrl(db: Database) {
  const pass = randomBytes(12).toString('hex');
  await db.root.unsafe(`alter role ow_pay login password '${pass}'`);
  const url = new URL(db.url);
  url.username = 'ow_pay';
  url.password = pass;
  return url.href;
}

// ── Durable Object 的替身 ──
type Room = { binding: string; name: string; data: Map<string, unknown>; alarm: number | null; live?: { object: any; ready: Promise<unknown>; over: boolean } };
const CLASSES = { ACCOUNTS: 'Accounts', SIGNINS: 'Signins', SITE: 'Site' } as const;
export type Binding = keyof typeof CLASSES;
/** 一次跨物件呼叫。start、end 是事件的先後編號，不是時間；還沒回來的 end 是 Infinity */
export type Call = { from: 'worker' | 'object'; binding: string; method: string; start: number; end: number };
/** 先後要等幾趟：同時在路上的只算一趟 */
export function rounds(calls: Call[]) {
  let n = 0, last = -1;
  for (const c of [...calls].sort((a, b) => a.end - b.end)) if (c.start > last) { n++; last = c.end; }
  return n;
}

function durable(entry: Entry, env: Env, now: () => number) {
  const rooms = new Map<string, Room>(), background = new Set<Promise<unknown>>(), problems: string[] = [];
  /** 每次碰儲存之前先問；丟錯就是儲存壞了，給 promise 就等它 */
  const hook: {
    storage: (room: Room, key: string) => unknown;
    /** 讀到鬧鐘之後、交出去之前等它：讀到的是舊的，別人這時可能已經設了新的 */
    alarm: (room: Room) => unknown;
  } = { storage: () => {}, alarm: () => {} };
  const calls: Call[] = [], placed: { binding: string; options: unknown }[] = [];
  let events = 0;
  function storage(room: Room, live: { over: boolean }) {
    const shared = room.binding === 'ACCOUNTS';
    const touch = async (key: string, write: boolean) => {
      if (shared && write && !/^[aq]:/.test(key)) problems.push(`帳號物件的儲存鍵要是 a: 或 q: 開頭：${key}`);
      const wait = hook.storage(room, key);
      if (wait) await wait;
    };
    const keys = (k: string | string[]) => [k].flat();
    const all = {
      async get(k: string | string[]) {
        for (const x of keys(k)) await touch(x, false);
        return Array.isArray(k) ? new Map(k.filter((x) => room.data.has(x)).map((x) => [x, structuredClone(room.data.get(x))])) : structuredClone(room.data.get(k));
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        const all = structuredClone(typeof k === 'string' ? [[k, v] as const] : Object.entries(k));
        for (const [key] of all) await touch(key, true);
        for (const [key, value] of all) room.data.set(key, value);
      },
      async delete(k: string | string[]) {
        for (const x of keys(k)) await touch(x, true);
        const n = keys(k).filter((x) => room.data.delete(x)).length;
        return Array.isArray(k) ? n : n > 0;
      },
      async list(o: { prefix?: string; startAfter?: string; limit?: number } = {}) {
        await touch(o.prefix ?? '', false);
        const found = [...room.data.keys()].filter((k) => k.startsWith(o.prefix ?? '') && (o.startAfter === undefined || k > o.startAfter)).sort().slice(0, o.limit);
        return new Map(found.map((k) => [k, structuredClone(room.data.get(k))]));
      },
      async deleteAll() { problems.push(`${room.binding} 用了 deleteAll()`); room.data.clear(); },
      async getAlarm() { const at = room.alarm; await hook.alarm(room); return at; },
      async setAlarm(at: number | Date) {
        if (shared && room.alarm !== null && Number(at) > room.alarm) problems.push('把帳號物件的鬧鐘延後');
        room.alarm = Number(at);
      },
      async deleteAlarm() { if (shared && room.alarm !== null) problems.push('刪掉帳號物件的鬧鐘'); room.alarm = null; },
    };
    // 物件當掉之後：之前送出的寫入算數，之後的不算；等它們的人都不會再往下做
    const never = new Promise<never>(() => {});
    return Object.fromEntries(Object.entries(all).map(([name, op]) => [name, (...a: unknown[]) => (live.over ? never : (op as (...a: unknown[]) => Promise<unknown>)(...a).then((v) => (live.over ? never : v)))])) as unknown as typeof all;
  }
  function wake(room: Room) {
    if (room.live) return room.live;
    const live: NonNullable<Room['live']> = { object: undefined, ready: Promise.resolve(), over: false };
    room.live = live;
    let building = true;
    const ctx = {
      id: { name: room.name, toString: () => createHash('sha256').update(`${room.binding}:${room.name}`).digest('hex') }, storage: storage(room, live),
      waitUntil(p: Promise<unknown>) { const job: Promise<unknown> = Promise.resolve(p).catch(() => {}).finally(() => background.delete(job)); background.add(job); },
      blockConcurrencyWhile<T>(work: () => Promise<T>) {
        if (!building) problems.push('建構之後還用 blockConcurrencyWhile：會擋住停用與刪除的通知');
        const p = work();
        live.ready = Promise.all([live.ready, p]);
        live.ready.catch(() => {});
        return p;
      },
    };
    live.object = new entry[CLASSES[room.binding as Binding]](ctx, { ...env, ...bindings('object') });
    building = false;
    return live;
  }
  const at = (binding: Binding, name: string) => {
    const key = `${binding}/${name}`;
    return rooms.get(key) ?? rooms.set(key, { binding, name, data: new Map(), alarm: null }).get(key)!;
  };
  /** 遠端代理：內容複製一份、錯誤只剩 message、只叫得到原型上的方法、壞過一次就不能再用 */
  const waiting = new Map<Room, Set<(e: Error) => void>>();
  const stub = (room: Room, from: Call['from'] = 'worker') => {
    let broken = false;
    return new Proxy({}, {
      get: (_, method) => (typeof method !== 'string' || method === 'then' ? undefined : async (...args: unknown[]) => {
        if (broken) throw new Error('這個代理已經出過錯，要重拿');
        const sent = structuredClone(args), log: Call = { from, binding: room.binding, method, start: ++events, end: Infinity };
        calls.push(log);
        await new Promise((ok) => { setImmediate(ok); });
        try {
          const { object, ready } = wake(room);
          await ready;
          if (!(method in Object.getPrototypeOf(object)) || Object.hasOwn(object, method)) throw new Error(`${room.binding} 的原型上沒有方法 ${method}`);
          const cut = Promise.withResolvers<never>(), all = waiting.get(room) ?? waiting.set(room, new Set()).get(room)!;
          all.add(cut.reject);
          try { return structuredClone(await Promise.race([object[method](...sent), cut.promise])); } finally { all.delete(cut.reject); }
        } catch (e) { broken = true; throw new Error(e instanceof Error ? e.message : String(e)); } finally { log.end = ++events; }
      }),
    }) as Record<string, (...args: any[]) => Promise<any>>;
  };
  const bindings = (from: Call['from']) => Object.fromEntries((Object.keys(CLASSES) as Binding[]).filter((b) => from === 'worker' || env[b]).map((binding) => {
    const get = (name: string, options: unknown) => { placed.push({ binding, options }); return stub(at(binding, name), from); };
    return [binding, { idFromName: (name: string) => ({ name }), get: ({ name }: { name: string }, options?: unknown) => get(name, options), getByName: get }];
  }));
  Object.assign(env, bindings('worker'));
  return {
    problems, hook, at, calls, placed,
    /** 現在是第幾個事件 */
    mark: () => ++events,
    /** 寫下這種鍵的那一步一做完，物件就當掉：同一步送出的都算數，再晚的都沒有。回傳等到當掉 */
    crashAfter(room: Room, key: RegExp) {
      const { promise, resolve } = Promise.withResolvers<void>(), before = hook.storage;
      hook.storage = (r, k) => {
        if (r === room && key.test(k)) { hook.storage = before; queueMicrotask(() => { this.breakCalls(room); resolve(); }); }
        return before(r, k);
      };
      return promise;
    },
    call: (binding: Binding, name: string) => stub(at(binding, name)),
    rooms: () => [...rooms.values()],
    /** 所有物件的記憶體都沒了，儲存與鬧鐘還在 */
    restart() { for (const r of rooms.values()) delete r.live; },
    /** 只把物件建起來，什麼都不叫 */
    wake: async (room: Room) => { await wake(room).ready; },
    /** 平台叫醒這個物件的鬧鐘：先清掉再叫。丟錯照實丟出來 */
    async ring(room: Room) {
      room.alarm = null;
      const { object, ready } = wake(room);
      await ready;
      await object.alarm({ isRetry: false, retryCount: 0 });
    },
    /** 物件突然重開：記憶體沒了，還在等它回覆的呼叫全部出錯 */
    breakCalls(room: Room) {
      if (room.live) room.live.over = true;
      delete room.live;
      for (const no of waiting.get(room) ?? []) no(new Error('Durable Object reset'));
    },
    async idle() { while (background.size) await Promise.all(background); },
  };
}

// ── 一條檢查的世界 ──
export type Person = { id: string; user: { sub: string; email: string }; t: Tokens };
/** env 裡的 undefined＝沒有這個設定 */
export type Setup = { env?: Env; at?: string };
export const QUESTION = { model: 'claude-sonnet-5-6', max_tokens: 1000, stream: true, messages: [{ role: 'user', content: 'QUESTION-TEXT 自我介紹' }] };

export async function world(db: Database, { env: more = {}, at }: Setup = {}) {
  const logs = captureLogs();
  const entry = await load().catch((e: unknown) => { logs.restore(); throw e; });
  const time = clock(at ? Date.parse(at) : undefined), { now } = time;
  const google = fakeGoogle(now, REAL), ec = ecpay({ now });
  const alerts: { url: string; body: string }[] = [], strays: string[] = [];
  /** AI 的替身：每一題依序拿一個；沒有預備就自己答一句 */
  const answers: ReturnType<typeof upstream>[] = [], asked: Request[] = [], sent: number[] = [];
  let alertAnswer: () => Response = () => new Response(null, { status: 200 });
  const fetcher = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === 'https://api.anthropic.com') {
      const r = new Request(input, init);
      asked.push(r.clone());
      sent.push(objects.mark());
      if (r.redirect !== 'manual') strays.push('送往 AI 時會跟著轉址');
      const ready = answers.shift();
      if (ready) return ready.fetch(r);
      const auto = upstream();
      auto.push(start + textDelta('ANSWER-TEXT 你好') + done);
      auto.close();
      return auto.fetch(r);
    }
    if (url.origin === new URL(ALERT_URL).origin) {
      const r = new Request(input, init);
      if (r.redirect === 'follow' || !init?.signal) strays.push('通知要設逾時、不跟轉址');
      alerts.push({ url: url.href, body: await r.text() });
      return alertAnswer();
    }
    if (Object.values(ec.hosts).includes(url.origin)) return ec.fetch(input, init);
    return google.fetch(input, init);
  }) as typeof fetch;
  const limiter = { keys: [] as string[], answer: async (_key: string) => true };
  const env: Env = {
    ENVIRONMENT: 'development', DATABASE_URL: db.url, PAY_DATABASE_URL: await payUrl(db), GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, ANTHROPIC_API_KEY: AI_KEY, ADMIN_KEY, ...VERSION_ENV, ...PAY,
    START_LIMIT: { limit: async ({ key }: { key: string }) => { limiter.keys.push(key); return { success: await limiter.answer(key) }; } },
    deps: { now, fetch: fetcher },
  };
  const objects = durable(entry, env, now);
  for (const [k, v] of Object.entries(more)) if (v === undefined) delete env[k]; else env[k] = v;
  /** 每個請求各自的 ctx：沒有綁著 this 的呼叫，和真的平台一樣丟錯 */
  class Context implements Ctx {
    jobs: Promise<unknown>[] = [];
    waitUntil(p: Promise<unknown>) {
      if (!(this instanceof Context)) throw new TypeError('Illegal invocation');
      this.jobs.push(p);
      p.catch(() => objects.problems.push('waitUntil 收到會失敗的 promise'));
    }
    passThroughOnException() { objects.problems.push('不可以用 passThroughOnException'); }
  }
  const contexts: Context[] = [], secrets = new Set<string>([CLIENT_SECRET, ADMIN_KEY, AI_KEY, SHOP.key, SHOP.iv, BILL.key, BILL.iv, ALERT_URL, new URL(db.url).password, new URL(String(env.PAY_DATABASE_URL ?? db.url)).password, ...VERSIONS.privacy, ...VERSIONS.terms]);
  /** 網址、cookie 和回應裡看得到的秘密都記下來，最後檢查紀錄裡沒有 */
  const spot = (v: string | null | undefined) => { if (v && v.length >= 12) secrets.add(v).add(encodeURIComponent(v)); };
  async function send(request: Request): Promise<Response> {
    const q = new URL(request.url).searchParams, ctx = new Context();
    for (const k of ['code', 'state', 'challenge', 'ticket']) spot(q.get(k));
    if (new URL(request.url).pathname === '/v1/auth/callback') google.bind(q.get('code') ?? '', q.get('state') ?? '');
    contexts.push(ctx);
    const r = await entry.default.fetch(request, env, ctx), location = r.headers.get('location');
    spot(r.headers.get('set-cookie')?.split(';')[0]!.split('=')[1]);
    if (location && URL.canParse(location)) {
      if (location.startsWith(REAL.authorize)) google.begin(location);
      for (const k of ['code', 'state', 'nonce', 'ticket']) spot(new URL(location).searchParams.get(k));
    }
    return r;
  }
  const w = {
    entry, db, env, time, now, google, ec, objects, answers, asked, sent, alerts, strays, limiter, secrets, contexts, send, root: db.root,
    alertAnswers: (f: () => Response) => { alertAnswer = f; },
    logs: () => logs.text(),
    /** agrees＝順便同意現行的說明與條款；沒有的話開不了場 */
    async signIn(user = newUser(), agrees = true): Promise<Person> {
      const c = await getCode(send, w.approve, user), t = await tokens(await send(post('/v1/auth/token', { code: c.code, verifier: c.verifier })));
      for (const s of [c.verifier, t.access, t.refresh, user.sub, user.email]) secrets.add(s);
      const me = await w.api('GET', '/v1/me', t);
      assert.equal(me.status, 200, me.text);
      if (agrees) await agree(send, t.access);
      return { id: me.body.id, user, t };
    },
    async approve(location: string, user: { sub: string; email: string }) {
      const u = new URL(location);
      assert.equal(u.origin + u.pathname, REAL.authorize);
      const back = new URL(u.searchParams.get('redirect_uri')!);
      back.search = new URLSearchParams({ code: google.issue(user), state: u.searchParams.get('state')! }).toString();
      return send(new Request(back, { redirect: 'manual' }));
    },
    raw: (method: string, path: string, t: Tokens | null, body?: unknown, signal?: AbortSignal) => send(new Request(BASE + path, {
      method, ...(signal && { signal }), headers: { ...(t && { authorization: `Bearer ${t.access}` }), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })),
    async api(method: string, path: string, t: Tokens | null, body?: unknown) {
      const r = await w.raw(method, path, t, body), text = await r.text();
      return { status: r.status, headers: r.headers, text, body: (/^application\/json/.test(r.headers.get('content-type') ?? '') ? JSON.parse(text) : null) as any };
    },
    credits: (p: Person, n: number) => db.root`insert into ow.credits (account_id, delta) values (${p.id}, ${n})`,
    left: async (p: Person) => (await w.api('GET', '/v1/me', p.t)).body.interviews_left as number,
    async open(p: Person, kind = 'interview', id: string = randomUUID()) {
      const r = await w.api('PUT', `/v1/interviews/${id}`, p.t, { kind });
      assert.equal(r.status, 200, r.text);
      return id;
    },
    ask: (p: Person, id: string, signal?: AbortSignal) => w.raw('POST', `/v1/interviews/${id}/messages`, p.t, QUESTION, signal),
    /** 問一題，等到送得出去。全站物件第一次要先算今天的費用，會回 503，等一下再問 */
    async begin(p: Person, id: string): Promise<Response> {
      for (let i = 0; ; i++) {
        const r = await w.ask(p, id);
        if (r.status === 200) return r;
        const text = await r.text();
        assert.ok(r.status === 503 && i < 40, `${r.status} ${text}`);
        await sleep(50);
        time.advance(3000);
      }
    },
    /** 問一題、收完 */
    async answer(p: Person, id: string) { return (await w.begin(p, id)).text(); },
    /** 每個請求登記的事、物件背後的事都做完 */
    async settled() { for (const c of contexts) await Promise.all(c.jobs); await objects.idle(); await db.settled(); },
    scheduled: async () => { const c = new Context(); contexts.push(c); await entry.default.scheduled({ cron: '*/10 * * * *', scheduledTime: now() }, env, c); await Promise.all(c.jobs); },
    async disable(p: Person) {
      await db.admin.begin(async (tx) => {
        await tx`update ow.accounts set disabled_at = ${new Date(now())} where id = ${p.id}`;
        await tx`insert into ow.audit (account_id, action) values (${p.id}, 'disable')`;
      });
      return (await send(post(`/v1/admin/accounts/${p.id}/reload`, undefined, ADMIN_KEY))).status;
    },
    /** 付款頁：一個記得 cookie 的瀏覽器 */
    async visit(p: Person) {
      const link = await w.api('POST', '/v1/pay/link', p.t, {});
      assert.equal(link.status, 200, link.text);
      const b = browser({ handle: send, sweep: async () => ({ done: true, stuck: [] }) }), page = await b.go(link.body.url);
      assert.equal(page.status, 200);
      return { b, html: page.html };
    },
    async buy(p: Person) { const { b, html } = await w.visit(p); return b.submit(formTo(html, '/pay/buy')); },
    async paid(p: Person): Promise<Trade> {
      const page = await w.buy(p);
      assert.equal(page.status, 200, '不能下單');
      const f = formTo(page.html, /AioCheckOut/), t = ec.checkout(f.action, f.fields);
      const r = await send(new Request('https://pay.example.com/pay/notify', { method: 'POST', body: ec.notice(ec.pay(t)), headers: { 'content-type': 'application/x-www-form-urlencoded' } }));
      assert.equal(await r.text(), '1|OK');
      return t;
    },
    order: async (t: Trade) => (await db.root`select o.*, i.status as invoice from ow.orders o left join ow.pay_invoices i on i.order_id = o.id where o.trade_no = ${t.no}`)[0]!,
    spent: async (p: Person) => Number((await db.root`select coalesce(sum(micros), 0) as n from ow.spend where account_id = ${p.id}`)[0]!.n),
    until: (f: () => boolean | Promise<boolean>, what: string, ms = 3000) => until(f, what, ms),
    /** 每一條檢查結束都要過 */
    async done() {
      db.control.mode('ok');
      await w.settled();
      assert.deepEqual([ec.problems, google.strays, strays, objects.problems, outside], [[], [], [], [], []]);
      const text = logs.text();
      for (const s of [...secrets, ...google.secrets]) assert.ok(!text.includes(s), `紀錄裡有秘密、代碼或個資：${s.slice(0, 60)}`);
      for (const s of ['QUESTION-TEXT', 'ANSWER-TEXT', '?code=', '?ticket=', 'state=', '__Host-']) assert.ok(!text.includes(s), `紀錄裡有 ${s}：\n${text}`);
    },
  };
  return { w, restore: logs.restore };
}
export type World = Awaited<ReturnType<typeof world>>['w'];
export { reading, upstream, start, textDelta, done as finish };

/** 一條檢查一個全新的資料庫 */
export function check(name: string, f: (w: World) => Promise<void>, setup: Setup | ((db: Database) => Setup) = {}) {
  test(`接線｜${name}`, { timeout: 60_000 }, async () => {
    const db = await makeDatabase();
    let restore = () => {}, failed: { e: unknown } | undefined;
    try {
      const made = await world(db, typeof setup === 'function' ? setup(db) : setup);
      restore = made.restore;
      await f(made.w);
      await made.w.done();
    } catch (e) { failed = { e }; }
    restore();
    outside.length = 0;
    await db.close();
    if (failed) throw failed.e;
  });
}
/** 約定的錯誤 */
export const isCode = (r: { status: number; body: any; text: string }, status: number, code: string) => assert.deepEqual([r.status, r.body?.error?.code], [status, code], r.text);
