// 真的 quota 模組的測試台：真的 Postgres（ow_app 身分、多條連線），加上模擬的 Durable Object 儲存與遠端呼叫。
// 一個帳號一個物件、全站一個物件，都可以隨時當機重開；交易可以停在提交前，讓兩件事真的重疊。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import { ApiError, DAY_UTC_OFFSET_MS, type Account, type AuditEntry, type ErrorCode, type Quota, type Usage } from '../../src/contract.ts';
import { sleep, within, type DbControl, type Now, type QuotaHarness, type QuotaOptions } from '../contract/harness.ts';

// 程式和資料庫連線都故意不在台灣時區：日期只能由 now 加上台灣時差算出來
const ELSEWHERE = 'America/Los_Angeles';
process.env.TZ = ELSEWHERE;

// ── 要做的模組：src/quota/index.ts ──

/** Durable Object 的 ctx.storage 會用到的部分。中間沒有 await 的幾個寫入算一次寫完。 */
export type Store = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(o?: { prefix?: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
};
/**
 * 放在 Durable Object 裡的物件：方法就是遠端呼叫，參數與回傳要能 structuredClone，丟出的錯到對面只剩 message。
 * flush＝鬧鐘響時做的事（補寫資料庫、補送全站、載入）；還有事沒做完時一定要設著鬧鐘。
 * 這裡沒寫的方法由模組自己決定。
 */
export type AccountObject = {
  /** 回 true＝扣場都寫進資料庫了；還有扣場沒寫進去就是 false，這時不能退款 */
  flush(): Promise<boolean>;
  /** 登入模組停用、刪除帳號之後呼叫；重開後也要記得 */
  setState(state: 'active' | 'disabled' | 'deleted'): Promise<void>;
};
export type SiteObject = { flush(): Promise<void> };
/** sql：用 ow_app 登入的連線，只用 sql`…`、sql(…)、sql.begin；app.me 由模組在交易裡設。時間一律用 now。 */
type Common = { store: Store; sql: postgres.Sql; now: Now };
export type QuotaModule = {
  makeSite(o: Common & { globalMicros?: number }): SiteObject;
  /** id：帳號編號；site：全站物件的遠端代理 */
  makeAccount(o: Common & { id: string; site: SiteObject; perAccountMicros?: number }): AccountObject;
  /** Worker 端：at 用帳號編號找到物件的遠端代理。對外是約定的 Quota，丟的是 ApiError；物件中斷時丟 unavailable */
  makeQuota(at: (accountId: string) => AccountObject): Quota;
};
// 路徑放變數：模組還沒寫時是各條檢查失敗，不是整個檔案載入失敗。QUOTA_MODULE 只給試作用
const MODULE: string = process.env.QUOTA_MODULE ?? new URL('../../src/quota/index.ts', import.meta.url).href;
const load = async () => (await import(MODULE)) as QuotaModule;

// ── 小工具 ──

/** 台灣日期 */
export const dayOf = (ms: number) => new Date(ms + DAY_UTC_OFFSET_MS).toISOString().slice(0, 10);
/** 剛好值 micros 的用量（sonnet 快取讀每 10 個 token 是 1 micro） */
export const usage = (micros: number): Usage => ({ model: 'claude-sonnet-5-6', input: 0, output: 0, cacheRead: micros * 10, cacheWrite: 0, micros: 0 });

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
export const outcome = <T>(p: Promise<T>): Promise<Outcome<T>> => p.then((value) => ({ ok: true, value }), (error: unknown) => ({ ok: false, error }));
/** 每一個都要成功 */
export const values = <T>(all: Outcome<T>[]): T[] => all.map((r) => { if (!r.ok) throw r.error; return r.value; });
/** 成功的那些；失敗的一定都是這個代碼 */
export function passed<T>(all: Outcome<T>[], code: ErrorCode): T[] {
  return all.flatMap((r) => {
    if (r.ok) return [r.value];
    assert.ok(r.error instanceof ApiError && r.error.code === code, `應該是 ${code}，實際：${String(r.error)}`);
    return [];
  });
}

/** 一個執行個體的一生：kill 之後，等它的人都收到中斷，它自己什麼也做不了 */
type Life = { dead: boolean; died: Promise<never>; kill(): void };
function newLife(): Life {
  const { promise, reject } = Promise.withResolvers<never>();
  promise.catch(() => {});
  const life: Life = { dead: false, died: promise, kill: () => { life.dead = true; reject(new Error('Durable Object reset')); } };
  return life;
}
const never = () => new Promise<never>(() => {});

/** 到齊 n 個才一起放行；一陣子沒有新的來（被排隊擋在前面），就先放行已到的 */
function gathering(n: number, quiet = 150) {
  const { promise, resolve } = Promise.withResolvers<void>();
  let arrived = 0, timer: NodeJS.Timeout | undefined;
  return () => {
    clearTimeout(timer);
    if (++arrived >= n) resolve(); else timer = setTimeout(resolve, quiet);
    return promise;
  };
}

type Data = { map: Map<string, unknown>; alarm: number | null };
const blank = (): Data => ({ map: new Map(), alarm: null });
function storeOn(data: Data, life: Life): Store {
  const op = async <T>(work: () => T): Promise<T> => (life.dead ? never() : work());
  return {
    get: <T>(key: string) => op(() => structuredClone(data.map.get(key)) as T | undefined),
    put: (key, value) => op(() => { data.map.set(key, structuredClone(value)); }),
    delete: (key) => op(() => data.map.delete(key)),
    list: <T>({ prefix = '' }: { prefix?: string } = {}) => op(() => new Map(
      [...data.map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v) as T]),
    )),
    getAlarm: () => op(() => data.alarm),
    setAlarm: (at) => op(() => { data.alarm = Number(at); }),
    deleteAlarm: () => op(() => { data.alarm = null; }),
  };
}

type Running<T> = { target: T; life: Life };
type Around = (name: string, call: () => Promise<unknown>) => Promise<unknown>;
/** 遠端代理：內容複製一份、錯誤只留 message、對方死掉就失敗 */
function remote<T extends object>(get: () => Running<T>, around: Around = (_, call) => call()): T {
  return new Proxy({} as T, {
    get: (_, name) => (typeof name !== 'string' || name === 'then' ? undefined : async (...args: unknown[]) => {
      const sent = structuredClone(args);
      try {
        return await around(name, async () => {
          const { target, life } = get(), method = (target as Record<string, unknown>)[name];
          if (typeof method !== 'function') throw new TypeError(`沒有這個方法：${name}`);
          return structuredClone(await Promise.race([(async () => method.apply(target, sent) as unknown)(), life.died]));
        });
      } catch (e) { throw new Error(e instanceof Error ? e.message : String(e)); }
    }),
  });
}

const freePort = () => new Promise<number>((ok, no) => {
  const s = createServer().once('error', no).listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); });
});

const REAL_TODAY = "v_today date := (now() at time zone 'Asia/Taipei')::date;";
const TEST_TODAY = "v_today date := (coalesce(nullif(current_setting('test.now', true), '')::timestamptz, now()) at time zone 'Asia/Taipei')::date;";

export type Bench = Awaited<ReturnType<Awaited<ReturnType<typeof openPostgres>>['make']>>;

/** 中途出錯就把已經開的連線和資料庫收掉，不然測試程序永遠不會結束（--test-timeout 管不到）。 */
export async function openPostgres() {
  const undo: (() => Promise<unknown>)[] = [];
  try { return await started(undo); }
  catch (e) {
    for (const stop of undo.reverse()) await stop().catch(() => {});
    throw e;
  }
}
async function started(undo: (() => Promise<unknown>)[]) {
  const dir = await mkdtemp(path.join(tmpdir(), 'openwhy-quota-')), password = randomBytes(12).toString('hex');
  const address = { host: '127.0.0.1', port: await freePort(), password };
  const server = new EmbeddedPostgres({
    databaseDir: path.join(dir, 'data'), port: address.port, user: 'postgres', password, authMethod: 'scram-sha-256', persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', '-c', 'fsync=off', '-c', 'max_connections=60', '-c', 'deadlock_timeout=200ms'],
    onLog: () => {}, onError: () => {},
  });
  const connect = (user: string, database: string, max: number) => {
    const client = postgres({
      ...address, user, database, max, onnotice: () => {}, connection: { TimeZone: ELSEWHERE, lock_timeout: 5000, statement_timeout: 7000 },
    });
    undo.push(() => client.end({ timeout: 0 }));
    return client;
  };
  undo.push(() => server.stop());
  await server.initialise();
  await server.start();
  const first = connect('postgres', 'postgres', 1);
  await first.unsafe(`create role ow_boss login password '${password}' nosuperuser createrole createdb nobypassrls noreplication`);
  await first.unsafe('create database ow owner ow_boss');
  await first.end();
  // 和正式的只差一處：add_deleted_spend 的「今天」跟著測試的時鐘走
  const parts = (await readFile(new URL('../../db/0001_core.sql', import.meta.url), 'utf8')).split(REAL_TODAY);
  assert.equal(parts.length, 2, 'add_deleted_spend 的寫法變了，這裡要跟著改');
  const boss = connect('ow_boss', 'ow', 1);
  await boss.begin((tx) => tx.unsafe(parts.join(TEST_TODAY)));
  await boss.end();
  const root = connect('postgres', 'ow', 4);
  await root.unsafe(`alter role ow_app login password '${password}'`);
  const someoneWaits = async () => (await root`select 1 from pg_stat_activity where datname = 'ow' and wait_event_type = 'Lock'`).length > 0;
  const number = async (q: PromiseLike<readonly postgres.Row[]>) => Number((await q)[0]!.n);

  async function make({ now, perAccountMicros, globalMicros }: QuotaOptions) {
    const { makeAccount, makeQuota, makeSite } = await load();
    await root`truncate ow.accounts, ow.logins, ow.interviews, ow.credits, ow.spend, ow.deleted_spend, ow.orders, ow.audit`;
    const pool = connect('ow_app', 'ow', 16);
    // 模組看到的時間：呼叫進來、交易開始時才跟上測試的時鐘。真的遠端呼叫要幾個 tick 才到，不然緊接著撥鐘會變成「撥了才呼叫」
    let seen = now();
    const tick = () => { seen = now(); }, clock = () => seen;

    // ── 資料庫：模組的每個交易都經過這裡 ──
    let mode: 'ok' | 'error' | 'hang' = 'ok', calls = 0, active = 0;
    let gate = Promise.resolve(), openGate = () => {}, turn: Promise<void> = Promise.resolve();
    let holding: { hit(): void; commit: Promise<boolean | 'silent'> } | undefined, crowd: (() => Promise<void>) | undefined;

    async function inPostgres(life: Life, options: string, body: (tx: postgres.TransactionSql) => unknown): Promise<unknown> {
      if (mode === 'error') throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
      if (life.dead) return never();
      active++;
      try {
        let silent = false;
        const result: unknown = await pool.begin(options, async (tx) => {
          await tx.unsafe(`set local test.now = '${new Date(now()).toISOString()}'`);
          const got = await body(tx), value: unknown = Array.isArray(got) ? await Promise.all(got) : got;
          const wrote = holding && (await tx`select pg_current_xact_id_if_assigned() is not null as yes`)[0]!.yes;
          const held = wrote ? holding : undefined;
          let commit: boolean | 'silent' = !life.dead;
          if (held) { holding = undefined; held.hit(); commit = await held.commit; }
          if (!commit) throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
          silent = commit === 'silent';
          return value;
        });
        if (silent) throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
        return result;
      } finally { active--; }
    }
    async function transact(life: Life, options: string, body: (tx: postgres.TransactionSql) => unknown): Promise<unknown> {
      if (life.dead) return never();
      calls++;
      await crowd?.();
      let value: unknown;
      if (mode === 'hang') { // 放行後照先來後到一個一個做，結果才固定
        const opened = gate, before = turn, done = Promise.withResolvers<void>();
        turn = done.promise;
        await opened;
        await before;
        try { value = await inPostgres(life, options, body); } finally { done.resolve(); }
      } else value = await inPostgres(life, options, body);
      return life.dead ? never() : value; // 提交了，但那個執行個體已經不在，不會知道
    }
    const sqlFor = (life: Life) => new Proxy(pool, {
      apply: (target, _, args: unknown[]) => (Array.isArray(args[0]) && 'raw' in args[0]
        ? transact(life, '', (tx) => { tick(); return Reflect.apply(tx, undefined, args as Parameters<typeof tx>); })
        : Reflect.apply(target, undefined, args as Parameters<typeof target>)),
      get: (target, name) => {
        if (name === 'begin') return (a: unknown, b: unknown) => {
          const body = (typeof a === 'string' ? b : a) as (tx: postgres.TransactionSql) => unknown;
          return transact(life, typeof a === 'string' ? a : '', (tx) => { tick(); return body(tx); });
        };
        assert.ok(!['unsafe', 'file', 'reserve', 'listen', 'notify', 'subscribe', 'end', 'close'].includes(String(name)), `quota 模組不要用 sql.${String(name)}`);
        return Reflect.get(target, name) as unknown;
      },
    });
    const db: DbControl = {
      mode(m) {
        if (m === mode) return;
        if (mode === 'hang') openGate();
        if (m === 'hang') ({ promise: gate, resolve: openGate } = Promise.withResolvers<void>());
        mode = m;
      },
      calls: () => calls,
    };
    /** 下一個有寫東西的交易停在提交前，由測試決定要不要提交 */
    function hold() {
      assert.equal(holding, undefined, '前一個還沒攔到');
      const hit = Promise.withResolvers<void>(), verdict = Promise.withResolvers<boolean | 'silent'>();
      holding = { hit: hit.resolve, commit: verdict.promise };
      return {
        reached: () => within(hit.promise, '交易寫好、準備提交', 3000),
        commit: () => verdict.resolve(true),
        /** 提交了，但對方收到的是斷線 */
        commitSilently: () => verdict.resolve('silent'),
        /** 沒提交就斷線；還沒攔到的話就不攔了 */
        abort: () => { holding = undefined; verdict.resolve(false); },
      };
    }

    /** 有交易停在提交前時，等 p 走到底：做完、卡在鎖上，或一直沒碰資料庫（在物件裡排隊） */
    async function stuck(p: Promise<unknown>) {
      let over = false;
      const mark = () => { over = true; };
      p.then(mark, mark);
      for (let idle = 0, i = 0; !over && idle < 15 && i < 300 && !(await someoneWaits()); i++) {
        idle = active > 1 ? 0 : idle + 1;
        await sleep(10);
      }
    }

    // ── 物件 ──
    let siteDown = false, siteLoses = false, siteCalls = 0, siteCrowd: (() => Promise<void>) | undefined, siteData = blank();
    const bootSite = (): Running<SiteObject> => {
      const life = newLife();
      return { life, target: makeSite({ store: storeOn(siteData, life), sql: sqlFor(life), now: clock, ...(globalMicros === undefined ? {} : { globalMicros }) }) };
    };
    let site = bootSite();
    const siteStub = remote(() => site, async (_, call) => {
      siteCalls++;
      if (siteDown) throw new Error('Network connection lost.');
      await siteCrowd?.();
      const value = await call();
      if (siteLoses) throw new Error('Network connection lost.');
      return value;
    });

    const datas = new Map<string, Data>(), objects = new Map<string, Running<AccountObject>>(), spare: Running<AccountObject>[] = [];
    /** 這幾個帳號物件的時鐘比別人快多少 */
    const ahead = new Map<string, number>();
    function bootAccount(id: string): Running<AccountObject> {
      const data = datas.get(id) ?? blank(), life = newLife();
      datas.set(id, data);
      return { life, target: makeAccount({ id, store: storeOn(data, life), sql: sqlFor(life), now: () => seen + (ahead.get(id) ?? 0), site: siteStub, ...(perAccountMicros === undefined ? {} : { perAccountMicros }) }) };
    }
    const running = (id: string) => objects.get(id) ?? objects.set(id, bootAccount(id)).get(id)!;
    const at = (id: string) => remote(() => { tick(); return running(id); });

    async function flush() {
      tick();
      for (let round = 0; round < 2; round++) { // 第一輪寫好資料庫、載入全站，第二輪才送得完
        for (const r of [...objects.values(), ...spare]) await r.target.flush();
        if (!siteDown) await site.target.flush();
      }
    }
    await site.target.flush(); // 第一次上線的載入

    const spentOn = (day: string) => number(root`select ow.spend_total(${day}) as n`);
    const spent = (a: Account) => number(root`select coalesce(sum(micros), 0) as n from ow.spend where account_id = ${a.id}`);
    const left = (a: Account) => number(root`select coalesce(sum(delta), 0) as n from ow.credits where account_id = ${a.id}`);
    /** 刪除帳號只做資料庫那一半 */
    async function dbRemove(id: string) {
      await transact(newLife(), '', async (tx) => {
        await tx`select set_config('app.me', ${id}, true)`;
        await tx`select ow.delete_account()`;
      });
    }
    async function dbDisable(id: string) {
      await root`update ow.accounts set disabled_at = now() where id = ${id} and disabled_at is null`;
      await root`insert into ow.audit (account_id, action) values (${id}, 'disable')`;
    }

    const harness: QuotaHarness = {
      quota: makeQuota(at),
      async account({ credits = 0 } = {}) {
        const id = randomUUID(), email = `${id}@example.com`;
        await root`insert into ow.accounts (id, email, google_sub) values (${id}, ${email}, ${`sub-${id}`})`;
        if (credits) await root`insert into ow.credits (account_id, delta) values (${id}, ${credits})`;
        return { id, email };
      },
      left, spent, flush, db,
      siteSpent: () => spentOn(dayOf(now())),
      siteDown: (down) => { siteDown = down; },
      siteRestart: async () => { site.life.kill(); site = bootSite(); },
      siteReset: async () => { site.life.kill(); siteData = blank(); site = bootSite(); },
      async disable(id) { await dbDisable(id); await at(id).setState('disabled'); },
      async remove(id) { await dbRemove(id); await at(id).setState('deleted'); },
      audit: async () => (await root`select account_id, action from ow.audit order by id`).map((r) => ({ account: r.account_id, action: r.action }) as AuditEntry),
      async close() {
        holding = crowd = siteCrowd = undefined;
        for (const r of [site, ...objects.values(), ...spare]) r.life.kill();
        await pool.end({ timeout: 1 });
      },
    };

    return {
      ...harness, hold, stuck, dbRemove, dbDisable, spentOn, root,
      /** 帳號物件當機重開：儲存留著、記憶體清掉、做到一半的呼叫都失敗。停在提交前的交易由測試決定結果 */
      restart(a: Account) { running(a.id).life.kill(); objects.set(a.id, bootAccount(a.id)); },
      /** 搬機器時新舊兩個執行個體短暫並存：回傳走另一個的 Quota */
      twin(a: Account): Quota {
        const other = bootAccount(a.id);
        spare.push(other);
        return makeQuota(() => remote(() => { tick(); return other; }));
      },
      /** 帳號物件、全站物件儲存裡的所有東西 */
      stored: (a: Account) => JSON.stringify([[...datas.get(a.id)?.map ?? []], [...siteData.map]]),
      /** 兩個儲存各有幾個鍵 */
      storedKeys: (a: Account) => [datas.get(a.id)?.map.size ?? 0, siteData.map.size],
      siteCalls: () => siteCalls,
      /** 帳號物件的遠端代理。付款退款前會直接叫它 flush() */
      object: at,
      clockAhead: (a: Account, ms: number) => { ahead.set(a.id, ms); },
      /** 鬧鐘響：平台先清掉鬧鐘，再叫物件補做 */
      async ring(a: Account) { tick(); datas.get(a.id)!.alarm = null; await running(a.id).target.flush(); },
      /** 共用同一個物件的登入模組：設鬧鐘、存自己的東西 */
      neighbour: (a: Account): Store => storeOn(datas.get(a.id)!, newLife()),
      alarm: (a: Account) => datas.get(a.id)?.alarm ?? null,
      /** 期間對全站物件的呼叫都做完了，但回覆遺失 */
      async losingSiteReplies<T>(work: () => Promise<T>): Promise<Outcome<T>> {
        siteLoses = true;
        try { return await outcome(work()); } finally { siteLoses = false; }
      },
      /**
       * first 停在提交前，second 這時才開始；等 second 走到底（見 stuck），才讓 first 提交。
       * 對錯只看最後的帳，所以用排隊或用鎖都可以。
       */
      async overlap<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[Outcome<A>, Outcome<B>]> {
        const h = hold(), a = outcome(first());
        try { await h.reached(); } catch (e) {
          h.abort();
          const early = await within(a, '第一個結束');
          throw early.ok ? e : early.error;
        }
        const b = outcome(second());
        try { await stuck(b); } finally { h.commit(); }
        return Promise.all([a, b]);
      },
      /** 一起開始，第一個交易也等到大家都到了資料庫門口才開始 */
      async together<T>(jobs: (() => Promise<T>)[]): Promise<Outcome<T>[]> {
        crowd = gathering(Math.min(jobs.length, 16));
        try { return await Promise.all(jobs.map((job) => outcome(job()))); } finally { crowd = undefined; }
      },
      /** 一起開始，對全站物件的呼叫全部送出後才有第一個得到答案 */
      async slowSite<T>(jobs: (() => Promise<T>)[]): Promise<Outcome<T>[]> {
        siteCrowd = gathering(jobs.length);
        try { return await Promise.all(jobs.map((job) => outcome(job()))); } finally { siteCrowd = undefined; }
      },
      /**
       * 直接看資料表對帳：每一筆 -1 都對得到一場、一個扣場時間、一筆稽核，每一步的餘額都不為負。
       * granted＝一共給過幾場；回傳扣了哪幾場。
       */
      async books(a: Account, granted: number): Promise<string[]> {
        const rows = await root`select interview_id, sum(delta) over (order by id) as running from ow.credits where account_id = ${a.id} order by id`;
        for (const r of rows) assert.ok(Number(r.running) >= 0, `餘額曾經是 ${r.running}`);
        const charged = rows.flatMap((r) => (r.interview_id === null ? [] : [r.interview_id as string])).sort();
        const marked = await root`select id, kind from ow.interviews where account_id = ${a.id} and charged_at is not null`;
        assert.deepEqual(marked.map((r) => r.id as string).sort(), charged, '場次帳和場次的扣場時間對不起來');
        for (const r of marked) assert.equal(r.kind, 'interview', '只有 interview 會扣');
        assert.equal(await number(root`select count(*) as n from ow.audit where account_id = ${a.id} and action = 'charge'`), charged.length, '稽核和扣場的筆數不同');
        assert.equal(await left(a), granted - charged.length, '餘額和逐筆的帳不同');
        return charged;
      },
    };
  }

  return {
    make,
    async close() {
      await root.end({ timeout: 2 });
      await server.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}
