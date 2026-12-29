// 上線前在真的 Neon 上驗一次隔離與並行：本機的 Postgres 沒有「一個交易換一條連線」的連線池。用法見 STAGING.md：
//   npx neon connection-string … | node scripts/verify-db.ts --throwaway=<主機>
// 只收空的、或自己以前準備過的資料庫（有 MARK 那張表），只放虛構資料。連線字串從標準輸入來，不印、不寫檔。
// 每項一行；全過才印 VERIFY cases=N、結束碼 0。沒過只印是哪一項和代碼，不印資料庫的原文。
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { text } from 'node:stream/consumers';
import postgres from 'postgres';
import { hash, limit } from '../src/auth/common.ts';
import { Db, type Tx } from '../src/auth/db.ts';
import type { Usage } from '../src/contract.ts';
import { prepare, workerUrl } from './staging-db.ts';

// 用 Worker 真正的三個物件，連線的設定才會一樣；cloudflare:workers 只有 Workers 裡有
const STUB = `data:text/javascript,${encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')}`;
registerHooks({ resolve: (name, context, next) => (name === 'cloudflare:workers' ? { url: STUB, format: 'module', shortCircuit: true } : next(name, context)) });
const { Accounts, Signins, Site } = await import('../src/index.ts');

const MARK = 'public.openwhy_verify_only', DENIED = '42501';
const secret = () => randomBytes(32).toString('base64url'), quiet = { onnotice: () => {} }, by = () => Date.now() + 20_000;
/** 這裡丟的錯只帶代碼 */
const need = (ok: unknown, code: string) => { if (!ok) throw { code }; };
/** 只留代碼：原文可能有主機、帳號或內容 */
export const codeOf = (e: unknown): string => { const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown }; return [code, name].find((x): x is string => typeof x === 'string' && /^\w{1,40}$/.test(x)) ?? 'unknown'; };
/** 資料庫照規則擋下的代碼。斷線、逾時不是答案，照原樣丟出去，不能當成「看得到別人的」 */
const refusal = (e: unknown): string => { const code = codeOf(e); if (/^(22|23|42|P0)\w{3}$/.test(code)) return code; throw e; };
/** 跨物件的回答：登入那一半用 error，場次那一半用 ok、code */
const must = (r: any) => { need(!('error' in r) && r.ok !== false, r.error ?? r.code); return r.value; };

/** 只收 Neon 的直連網址、一定加密；這台電腦只給自己的測試用。confirm 要和主機一字不差 */
function target(owner: string, confirm: string): { local: boolean } {
  const url = URL.canParse(owner) ? new URL(owner) : null, host = url?.hostname ?? '', local = host === '127.0.0.1';
  need(url && /^postgres(ql)?:$/.test(url.protocol) && !url.searchParams.has('host') && (local || /^[\w-]+(\.[\w-]+)+\.neon\.tech$/.test(host)), 'not_neon');
  need(!/^[^.]*-pooler\./.test(host), 'pooled');
  need(local || ['require', 'verify-full'].includes(url!.searchParams.getAll('sslmode').join()), 'no_ssl');
  need(confirm === host, 'confirm');
  return { local };
}

/** 確定是拿來丟的才做上記號；不是就丟代碼，什麼都沒改 */
async function claim(boss: postgres.Sql) {
  const [me] = await boss`select r.rolsuper or d.datdba <> r.oid as wrong from pg_roles r, pg_database d where r.rolname = current_user and d.datname = current_database()`;
  need(!me!.wrong, 'not_owner');
  need((await boss`select pg_try_advisory_lock(hashtext('openwhy-verify')) as ok`)[0]!.ok, 'busy'); // 直連，拿到這支結束為止
  // 角色整個專案共用：prepare 會換密碼，別的資料庫在用就不能碰
  need(!(await boss`select 1 from pg_shdepend s join pg_roles r on s.refclassid = 'pg_authid'::regclass and s.refobjid = r.oid
    where starts_with(r.rolname, 'ow_') and r.rolname <> current_user and s.dbid not in (0, (select oid from pg_database where datname = current_database())) limit 1`).length, 'shared');
  const [mark] = await boss`select pg_get_userbyid(relowner) = current_user as mine from pg_class where oid = to_regclass(${MARK})`;
  if (mark) {
    need(mark.mine, 'not_empty');
    if ((await boss`select to_regclass('ow.accounts') is not null as yes`)[0]!.yes) need(!(await boss`select 1 from ow.accounts where google_sub not like 'verify-%' limit 1`).length, 'real_data');
    return;
  }
  need(!(await boss`select 1 from pg_roles where starts_with(rolname, 'ow_') and rolname <> current_user limit 1`).length, 'ow_in_use');
  // 套件自己的不算；結構是平台的（擁有者是超級使用者）也不算，裡面有別的東西照樣算
  const mine = (table: string, schema: string) => `select 1 from ${table} o join pg_namespace n on n.oid = ${schema} where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and not exists (select 1 from pg_depend d where d.classid = '${table}'::regclass and d.objid = o.oid and d.deptype = 'e')`;
  need(!(await boss.unsafe(`${mine('pg_class', 'o.relnamespace')} union all ${mine('pg_proc', 'o.pronamespace')} union all ${mine('pg_type', 'o.typnamespace')}
    union all ${mine('pg_namespace', 'o.oid')} and n.nspname <> 'public' and not (select rolsuper from pg_roles where oid = n.nspowner) limit 1`)).length, 'not_empty');
  await boss.unsafe(`create table ${MARK} (note text not null)`);
}

/** db/*.sql 寫著要給誰什麼，直接從檔案讀，所以加了新的檔案不用改這裡。所有人（public）一律什麼都沒有 */
function meant() {
  const folder = new URL('../db/', import.meta.url), roles: string[] = [], tables: string[] = [], functions = new Set<string>();
  let rights: string[] = [];
  const all = readdirSync(folder).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(new URL(f, folder), 'utf8')).join('\n').replace(/--.*$/gm, '');
  for (const [, verb, rest] of all.matchAll(/^(create role|create table|grant|revoke)\s([^;]+);/gm)) {
    if (verb === 'create role') { roles.push(rest!.split(' ')[0]!); continue; }
    if (verb === 'create table') { tables.push(/^ow\.\w+/.exec(rest!)![0]); continue; }
    const [, what, kind, on, who] = /^(.+?)\son\s+(schema|function|all tables in schema|all functions in schema)?\s*(.+)\s(?:to|from)\s+([\w,\s]+)$/s.exec(rest!) ?? [];
    need(what && on && who, 'sql_syntax');
    if (who!.trim() === 'public') continue;
    const things = kind === 'schema' ? [on!.trim()] : kind === 'all tables in schema' ? tables : on!.match(kind === 'function' ? /ow\.\w+\([^)]*\)/g : /ow\.\w+/g) ?? [];
    if (kind === 'function') for (const f of things) functions.add(f);
    for (const role of who!.split(',').map((r) => r.trim())) for (const thing of things) for (const [, right, columns] of what!.matchAll(/(\w+)\s*(?:\(([^)]*)\))?/g)) {
      const one = `${role} ${right!.toUpperCase()} ${thing}`;
      if (verb === 'grant') rights.push(...(columns ? columns.split(',').map((c) => `${one}.${c.trim()}`) : [one]));
      else rights = rights.filter((r) => r !== one && !(kind === undefined && r.startsWith(`${one}.`)));
    }
  }
  return { roles, rights, functions: [...functions] };
}

/** Durable Object 的儲存，只放記憶體 */
function memory(map: Map<string, unknown>) {
  let alarm: number | null = null;
  const del = (key: string) => map.delete(key);
  return {
    get: async (key: string) => structuredClone(map.get(key)),
    async put(key: string | object, value?: unknown) { for (const [k, v] of typeof key === 'string' ? [[key, value] as const] : Object.entries(key)) map.set(k, structuredClone(v)); },
    delete: async (key: string | string[]) => (typeof key === 'string' ? del(key) : key.filter(del).length),
    list: async ({ prefix = '', startAfter = '', limit: most = Infinity } = {}) => new Map([...map].filter(([k]) => k.startsWith(prefix) && k > startAfter).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, most).map(([k, v]) => [k, structuredClone(v)])),
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
}
/** 三個物件照 Worker 的接法接起來；鬧鐘不會響，要補做就自己叫 flush */
function worker(url: string, local: boolean) {
  const V = 'v'.repeat(43), stores = new Map<string, Map<string, unknown>>(), live = new Map<string, any>();
  const env: any = { DATABASE_URL: url, ENVIRONMENT: local ? 'development' : 'staging', GOOGLE_CLIENT_SECRET: secret(), PRIVACY_VERSIONS: V, TERMS_VERSIONS: V };
  const make = (Class: any, name: string, map: Map<string, unknown>) => new Class({ id: { name }, storage: memory(map), waitUntil: (p: Promise<unknown>) => { p.catch(() => {}); }, blockConcurrencyWhile: (work: () => unknown) => work() }, env);
  const space = (Class: any) => ({
    idFromName: String,
    get(name: string) {
      const key = `${Class.name} ${name}`, store = stores.get(key) ?? new Map();
      stores.set(key, store);
      if (!live.has(key)) live.set(key, make(Class, name, store));
      return live.get(key);
    },
  });
  Object.assign(env, { ACCOUNTS: space(Accounts), SIGNINS: space(Signins), SITE: space(Site) });
  return {
    env, V, account: (id: string) => env.ACCOUNTS.get(id), signins: env.SIGNINS.get('all'), site: env.SITE.get('all'),
    /** 搬機器時新舊兩個物件同時在跑。儲存各一份，所以擋得住的只有資料庫 */
    async twin(id: string) {
      const other = make(Accounts, id, structuredClone(stores.get(`${Accounts.name} ${id}`)!));
      await new Promise((ok) => { setImmediate(ok); }); // 等它把儲存讀進來
      return other;
    },
  };
}

type Column = { name: string; type: string; needed: boolean; adds: boolean; changes: boolean };
type Table = { name: string; owner: string | null; reads: boolean; rls: boolean; columns: Column[] };
/** 必填欄位照型別自動填；只收幾種值的才寫在這裡。mine：網站自己加的那一列要長這樣政策才收 */
const SAMPLE: Record<string, Record<string, string>> = { interviews: { kind: 'interview' }, pay_links: { kind: 'ticket' }, audit: { action: 'login' }, credits: { delta: '1' } };
const mine = (table: string): Record<string, string> => (table === 'credits' ? { delta: '-1', interview_id: randomUUID() } : {});
const FILL: Record<string, () => string> = { uuid: randomUUID, text: secret, date: () => '2027-01-05', 'timestamp with time zone': () => '2027-01-05Z', boolean: () => 'false', integer: () => '1', bigint: () => '1', smallint: () => '1', numeric: () => '1', jsonb: () => '{}' };
function insertion(t: Table, id: string, more: Record<string, string> = {}): [string, string[]] {
  const row: Record<string, string> = {};
  for (const c of t.columns) if (c.needed) { need(FILL[c.type], 'unknown_type'); row[c.name] = FILL[c.type]!(); }
  Object.assign(row, SAMPLE[t.name], more, { [t.owner!]: id });
  const names = Object.keys(row), typeOf = (n: string) => t.columns.find((c) => c.name === n)!.type;
  return [`insert into ow."${t.name}" (${names.map((n) => `"${n}"`).join()}) values (${names.map((n, i) => `$${i + 1}::text::${typeOf(n)}`).join()})`, Object.values(row)];
}

/** 全過才回 true。資料庫不能用就丟代碼 */
export async function verify(owner: string, confirm: string, say: (line: string) => void): Promise<boolean> {
  const { local } = target(owner, confirm), ends: (() => Promise<unknown>)[] = [];
  const open = (url: string, options: object) => { const sql = postgres(url, { ...quiet, ...options }); ends.push(() => sql.end({ timeout: 1 }).catch(() => {})); return sql; };
  try {
    const boss = open(owner, { max: 3 });
    await claim(boss);
    const trips: number[] = [];
    for (let i = 0; i < 5; i++) { const from = performance.now(); await boss`select 1`; trips.push(performance.now() - from); }
    const trip = Math.round(trips.sort((a, b) => a - b)[2]!);
    say(`網路來回 ${trip} 毫秒${trip > 150 ? '：太遠，可能會有 did_not_wait、unavailable；換近一點的網路再跑' : ''}`);
    const { app } = await prepare(owner), w = worker(app, local), db = new Db(w.env, 10, 10), pooled = (max = 1, url = app) => open(url, { max, prepare: false, fetch_types: false });
    ends.push(() => db.close());
    let cases = 0, bad = false;
    const check = async (name: string, work: () => Promise<unknown>) => {
      try { await limit(Date.now() + 180_000, work()); cases++; say(`過：${name}`); } catch (e) { bad = true; say(`沒過：${name}（${codeOf(e)}）`); }
    };

    // ── 工具 ──
    const number = async (q: PromiseLike<readonly postgres.Row[]>) => Number((await q)[0]!.n);
    /** 等到有 n 個交易真的在資料庫裡等鎖；沒有就代表它們沒有排隊 */
    async function waiting(n: number) {
      for (const until = Date.now() + (local ? 1000 : 4000); Date.now() < until; await new Promise((ok) => { setTimeout(ok, 30); })) if (await number(boss`select count(*) as n from pg_locks l join pg_stat_activity a using (pid) where not l.granted and a.datname = current_database()`) >= n) return;
      need(false, 'did_not_wait');
    }
    /** 先占住鎖，讓 jobs 照順序一個一個排進去，都在等了才放開：每次都真的重疊，不靠運氣 */
    async function queued(on: postgres.Sql, lock: (tx: Tx) => PromiseLike<unknown>, ...jobs: (() => Promise<any>)[]): Promise<any[]> {
      const got = Promise.withResolvers<void>(), go = Promise.withResolvers<void>(), started: Promise<any>[] = [];
      const holder = on.begin(async (tx) => { await lock(tx); got.resolve(); await go.promise; });
      holder.catch(got.reject);
      await got.promise;
      try {
        for (const job of jobs) { const p = job(); p.catch(() => {}); started.push(p); await waiting(started.length); }
      } finally { go.resolve(); await holder; await Promise.allSettled(started); }
      return Promise.all(started);
    }
    const quotaLock = (id: string) => (tx: Tx) => tx`select pg_advisory_xact_lock(hashtextextended(${`quota:${id}`}, 0))`;
    const rowLock = (id: string) => (tx: Tx) => tx`select 1 from ow.accounts where id = ${id} for update`;
    async function code(sub: string): Promise<string> { return must(await w.signins.issue({ challenge: 'c', state: 's', port: 1, at: Date.now(), random: secret() }, { sub, email: `${sub}@example.com` })); }
    /** 真的走一次登入，再給幾場、記下同意 */
    async function person(credits = 0) {
      const sub = `verify-${randomUUID()}`, { access, refresh } = must(await w.signins.exchange(await code(sub), 'c', by())) as { access: string; refresh: string }, id = refresh.split('.')[0]!;
      if (credits) await boss`insert into ow.credits (account_id, delta) values (${id}, ${credits})`;
      await db.run(id, by(), (tx) => tx`insert into ow.agreements (account_id, privacy, terms) values (${id}, ${w.V}, ${w.V})`);
      return { id, sub, access, refresh };
    }
    const usage = (micros: number): Usage => ({ model: 'claude-sonnet-5-6', input: 0, output: 0, cacheRead: micros * 10, cacheWrite: 0, micros: 0 });
    /** 直接看帳：餘額每一步都不是負的；每一筆扣場都對得到一場的扣場時間和一筆稽核。回傳扣了哪幾場 */
    async function books(id: string, granted: number): Promise<string[]> {
      const rows = await boss`select interview_id, sum(delta) over (order by id)::int as running from ow.credits where account_id = ${id} order by id`;
      need(rows.every((r) => r.running >= 0), 'negative');
      const charged = rows.flatMap((r) => (r.interview_id ? [r.interview_id as string] : [])), marked = await boss`select id from ow.interviews where account_id = ${id} and charged_at is not null`;
      need(rows.at(-1)!.running === granted - charged.length && marked.map((r) => r.id).sort().join() === [...charged].sort().join()
        && await number(boss`select count(*) as n from ow.audit where account_id = ${id} and action = 'charge'`) === charged.length, 'books');
      return charged;
    }
    const tables = (await boss<Table[]>`select c.relname as name, c.relrowsecurity as rls, has_any_column_privilege('ow_app', c.oid, 'select') as reads,
        case when c.oid = 'ow.accounts'::regclass then 'id' else (select attname from pg_attribute where attrelid = c.oid and attname = 'account_id') end as owner,
        (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, null), 'needed', a.attnotnull and not a.atthasdef and a.attidentity = '',
          'adds', has_column_privilege('ow_app', c.oid, a.attnum, 'insert'), 'changes', has_column_privilege('ow_app', c.oid, a.attnum, 'update')) order by a.attnum)
          from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns
      from pg_class c where c.relnamespace = 'ow'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') order by 1`);

    // ── 身分與權限 ──
    const want = meant(), names = await boss`select f, f::regprocedure::text as name from json_array_elements_text(${JSON.stringify(want.functions)}::text::json) f`;
    const full = (r: string) => { const f = names.find((x) => r.endsWith(` ${x.f}`)); return f ? r.slice(0, -f.f.length) + f.name : r; };
    const given = (await boss`select coalesce(g.rolname, 'public') || ' ' || x.privilege_type || ' ' || o.thing || case when x.is_grantable then ' +' else '' end as r from (
        select oid::regclass::text as thing, relowner as owner, coalesce(relacl, acldefault('r', relowner)) as acl from pg_class where relnamespace = 'ow'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f')
        union all select oid::regclass::text, relowner, coalesce(relacl, acldefault('s', relowner)) from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'S'
        union all select c.oid::regclass::text || '.' || a.attname, c.relowner, a.attacl from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'ow'::regnamespace and not a.attisdropped
        union all select oid::regprocedure::text, proowner, coalesce(proacl, acldefault('f', proowner)) from pg_proc where pronamespace = 'ow'::regnamespace
        union all select nspname, nspowner, coalesce(nspacl, acldefault('n', nspowner)) from pg_namespace where nspname = 'ow'
      ) o cross join lateral aclexplode(o.acl) x left join pg_roles g on g.oid = x.grantee where x.grantee <> o.owner and (x.grantee = 0 or starts_with(g.rolname, 'ow_'))`).map((r) => r.r as string);
    await check('只有 db/*.sql 建的身分，所有人都沒有 ow 的權限，每張表都開了 RLS', async () => {
      need((await boss`select rolname from pg_roles where starts_with(rolname, 'ow_') and rolname <> current_user order by 1`).map((r) => r.rolname).join() === [...want.roles].sort().join(), 'roles');
      need(!given.some((r) => r.startsWith('public ')), 'open_to_all');
      need(tables.every((t) => t.rls), 'rls_off');
    });
    // 能登入的只有 ow_app 和 ow_pay，都是這支工具剛開的
    for (const role of want.roles) await check(`${role}：身分的屬性與每一項權限都和 db/*.sql 寫的一樣`, async () => {
      const [r] = await boss`select rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or exists (select 1 from pg_auth_members where member = r.oid) or exists (select 1 from pg_db_role_setting where setrole = r.oid)
          or (rolcanlogin and rolname not in ('ow_app', 'ow_pay')) as extra,
        has_schema_privilege(oid, 'public', 'create') or has_database_privilege(oid, current_database(), 'create') or has_database_privilege(oid, current_database(), 'temporary') as creates from pg_roles r where rolname = ${role}`;
      need(!r!.extra, 'attributes');
      need(!r!.creates, 'creates');
      const has = given.filter((x) => x.startsWith(`${role} `)), should = want.rights.filter((x) => x.startsWith(`${role} `)).map(full);
      need(has.every((x) => should.includes(x)), 'extra_right');
      need(should.every((x) => has.includes(x)), 'missing_right');
    });
    await check('ow_pay 經過連線池：叫得到收款函式，每張表都碰不到', async () => {
      const pass = secret();
      await boss.unsafe(`alter role ow_pay login password '${pass}'`);
      const pay = pooled(1, workerUrl(owner, 'ow_pay', pass));
      need((await pay`select ow.pay_paused(now()) as v`)[0]!.v === false, 'pay_paused');
      for (const { name } of tables) need(await pay.unsafe(`select 1 from ow."${name}"`).then(() => '', refusal) === DENIED, 'readable');
    });

    // ── 隔離：每張表從資料庫目錄列出來，新的表自動算進去 ──
    const [A, B] = await Promise.all([person(1), person(1)]), bare = pooled(10);
    /** 做了就退回。me 是 undefined＝連 app.me 都沒設過。回傳列，或擋下的代碼 */
    const attempt = async (me: string | null | undefined, [q, values]: [string, string[]?]): Promise<any[] & { count: number } | string> => {
      const work = async (tx: Tx) => { throw { undo: await tx.unsafe(q, values) }; };
      try { return await (me === undefined ? bare.begin(work) : db.run(me, by(), work)) as never; } catch (e) { return (e as { undo?: any }).undo ?? refusal(e); }
    };
    const none = (r: any) => r === DENIED || r.count === 0;
    const isolated = async (t: Table) => {
      const at = `ow."${t.name}"`, o = `"${t.owner}"`;
      if (!t.owner) { // 看不出是誰的，網站就什麼都不能做
        for (const me of [A.id, null, undefined]) for (const q of [`select 1 from ${at}`, `delete from ${at}`, `update ${at} set "${t.columns.at(-1)!.name}" = null`, `insert into ${at} default values`]) need(await attempt(me, [q]) === DENIED, 'no_owner_column');
        return;
      }
      if (t.name !== 'accounts') for (const { id } of [A, B]) await boss.unsafe(...insertion(t, id));
      const all = await attempt(A.id, [`select ${o} as who from ${at}`]);
      if (t.reads) need(typeof all !== 'string' && all.length && all.every((r) => r.who === A.id), typeof all === 'string' ? all : all.length ? 'read_other' : 'cannot_read_own'); else need(all === DENIED, 'read_other');
      for (const me of [null, undefined]) need(none(await attempt(me, [`select ${o} from ${at}`])), 'read_without_identity');
      // 不讀任何欄位的寫法，只有修改、刪除自己的政策在擋：上面的「看不到」幫不上忙
      const own = await number(boss.unsafe(`select count(*) as n from ${at} where ${o} = '${A.id}'`)), blind = async (q: string, values: string[] = []) => {
        const got = await attempt(A.id, [q, values]);
        need(got === DENIED || (typeof got !== 'string' && got.count <= own), typeof got === 'string' ? got : 'changed_other');
        for (const me of [randomUUID(), null, undefined]) need(none(await attempt(me, [q, values])), 'changed_other'); // 第一個是什麼都沒有的帳號
        return got;
      };
      for (const c of t.columns) if (c.changes) { need(FILL[c.type], 'unknown_type'); need(((await blind(`update ${at} set "${c.name}" = $1::text::${c.type}`, [FILL[c.type]!()])) as { count?: number }).count, 'cannot_change_own'); }
      await blind(`delete from ${at}`);
      const changes = t.columns.filter((c) => c.changes).map((c) => c.name), adds = t.columns.some((c) => c.adds);
      for (const me of [A.id, null, undefined]) {
        for (const c of changes) need(none(await attempt(me, [`update ${at} set "${c}" = null where ${o} = $1::text::uuid`, [B.id]])), 'changed_other');
        if (!changes.length) need(await attempt(me, [`update ${at} set ${o} = ${o}`]) === DENIED, 'changed_other');
        need(none(await attempt(me, [`delete from ${at} where ${o} = $1::text::uuid`, [B.id]])), 'deleted_other');
        need(await attempt(me, insertion(t, B.id, mine(t.name))) === DENIED, 'added_for_other');
      }
      if (adds) need(await attempt(A.id, insertion(t, A.id, mine(t.name))) !== DENIED, 'cannot_add_own'); // 對照組：上面被擋下是因為不是自己的
    };
    // 一起做，不然每張表幾十趟來回太久；照順序印
    const doing = tables.map((t) => { const p = isolated(t); p.catch(() => {}); return p; });
    for (const [i, t] of tables.entries()) await check(`隔離 ${t.name}：看不到、改不了、加不進別人的；沒有身分什麼都沒有`, () => doing[i]!);

    // ── 並行：兩個物件同時管同一個帳號，經過連線池 ──
    await w.site.flush();
    await check('最後一場，兩個物件同時開：都排隊等同一把鎖，只開成一場', async () => {
      const p = await person(1), a = w.account(p.id), b = await w.twin(p.id), ids = [randomUUID(), randomUUID()];
      const got = await queued(bare, quotaLock(p.id), () => a.open(ids[0], 'interview', by()), () => b.open(ids[1], 'interview', by()));
      need(got.filter((r) => r.ok).length === 1 && got.some((r) => r.code === 'no_interviews_left'), 'opened');
      need(await number(boss`select count(*) as n from ow.interviews where account_id = ${p.id}`) === 1, 'interviews');
    });
    await check('同一場，兩個物件同時扣、結算重送：只扣一次，費用只記一次，餘額不會是負的', async () => {
      const p = await person(1), a = w.account(p.id), b = await w.twin(p.id), id = randomUUID();
      for (const [o, call] of [[a, 'one'], [b, 'two']]) { must(await o.open(id, 'interview', by())); must(await o.allow(id, 'interview', call, 1000, by())); }
      await queued(bare, quotaLock(p.id), () => a.firstText(id), () => b.firstText(id));
      await Promise.all([a.settle(id, 'one', usage(10), true), a.settle(id, 'one', usage(10), true), b.settle(id, 'two', usage(7), true), b.settle(id, 'two', usage(7), true), b.settle(id, 'one', usage(10), true)]);
      await a.settle(id, 'one', usage(10), true);
      need(await a.flush() && await b.flush(), 'not_written');
      need((await books(p.id, 1)).join() === id, 'charged');
      need(await number(boss`select sum(micros) as n from ow.spend where account_id = ${p.id}`) === 17, 'spend');
      need((await b.open(randomUUID(), 'interview', by())).code === 'no_interviews_left', 'opened');
    });
    await check('拿著鎖的交易做到一半斷線：寫的都退回，鎖放開，下一個接著做', async () => {
      const p = await person(1), half = randomUUID(), id = randomUUID(), cut = pooled(), ready = Promise.withResolvers<void>();
      const broken = cut.begin(async (tx) => {
        await tx`select set_config('app.me', ${p.id}, true)`;
        await quotaLock(p.id)(tx);
        await tx`insert into ow.interviews (id, account_id, kind) values (${half}, ${p.id}, 'interview')`;
        ready.resolve();
        await new Promise(() => {});
      });
      broken.catch(ready.reject);
      await ready.promise;
      const next = w.account(p.id).open(id, 'interview', by());
      next.catch(() => {});
      try { await waiting(1); } finally { await cut.end({ timeout: 0 }); } // Worker 丟掉一條連線也是這樣
      must(await next);
      need((await boss`select id from ow.interviews where account_id = ${p.id}`).map((r) => r.id).join() === id, 'not_rolled_back');
    });
    await check('同一個 refresh 在兩個物件同時換：只有一個換到，舊的再用就整台登出', async () => {
      const p = await person(), both = [w.account(p.id), await w.twin(p.id)], old = hash(p.refresh);
      const got = await queued(boss, rowLock(p.id), ...both.map((o) => () => o.refresh(p.id, old, by()))), won = got.findIndex((r) => 'value' in r);
      need(got.filter((r) => 'value' in r).length === 1 && got[1 - won].error === 'signed_out', 'winners');
      const logins = async () => (await boss`select (revoked_at is null) as live from ow.logins where account_id = ${p.id}`).map((r) => r.live).sort().join();
      need(await logins() === 'false,true', 'logins');
      must(await both[won].refresh(p.id, hash(got[won].value.refresh), by()));
      need((await both[won].refresh(p.id, old, by())).error === 'signed_out' && await logins() === 'false,false,false', 'reuse');
    });

    // ── 刪除帳號 ──
    /** 哪張表都沒有這個人，也不能再用 */
    async function gone(p: { id: string; sub: string; access: string }) {
      for (const t of tables) if (t.owner) need(!(await boss.unsafe(`select 1 from ow."${t.name}" where "${t.owner}" = $1::text::uuid limit 1`, [p.id])).length, 'left_behind');
      need(!(await boss`select 1 from ow.accounts where google_sub = ${p.sub}`).length, 'came_back');
      need(must(await w.account(p.id).identify(hash(p.access))) === null, 'still_signed_in');
    }
    for (const first of ['扣場', '刪除']) await check(`刪除帳號和扣場同時，${first}先到：不留資料，扣場不會卡住`, async () => {
      const p = await person(1), a = w.account(p.id), b = await w.twin(p.id), id = randomUUID();
      must(await b.open(id, 'interview', by()));
      const jobs = [() => b.firstText(id), async () => must(await a.remove(p.id, by()))];
      await queued(boss, rowLock(p.id), ...(first === '扣場' ? jobs : jobs.reverse()));
      need(await b.flush(), 'not_written');
      await gone(p);
    });
    await check('刪除帳號和同一個人登入同時，登入先到：舊的登入碼不算數', async () => {
      const p = await person(), again = await code(p.sub);
      const [login] = await queued(boss, rowLock(p.id), () => w.signins.exchange(again, 'c', by()), async () => must(await w.account(p.id).remove(p.id, by())));
      need(login.error === 'bad_request', 'signed_in');
      await gone(p);
    });
    await check('刪除帳號和同一個人登入同時，刪除先到：不會長出新帳號', async () => {
      const p = await person(), again = await code(p.sub), { signins } = w;
      let login: Promise<any> | undefined;
      // 刪除要作廢登入碼的前一刻才開始換：碼已經讀到了，但要連線，寫到資料庫時帳號剛刪掉
      signins.cut = (sub: string) => { delete signins.cut; login = signins.exchange(again, 'c', by()); return signins.cut(sub); };
      try { must(await w.account(p.id).remove(p.id, by())); } finally { delete signins.cut; }
      need(login, 'not_cut');
      need((await login).error === 'bad_request', 'signed_in');
      await gone(p);
    });

    // 放最後：前面每個模組留在連線上的都看得到
    await check('身分只到交易結束：同一條資料庫連線換人用，不會帶到下一個交易', async () => {
      const clients = Array.from({ length: 10 }, () => pooled()), used = new Map<number, Set<string>>(), shared = new Map<number, Set<postgres.Sql>>();
      const look = (on: postgres.Sql, me: string | null) => on.begin(async (tx) => {
        if (me) await tx`select set_config('app.me', ${me}, true)`;
        const [r] = await tx`select pg_backend_pid() as pid, coalesce(current_setting('app.me', true), '') as me, (select coalesce(string_agg(id::text, ','), '') from ow.accounts) as sees`;
        need(r!.me === (me ?? '') && r!.sees === (me ?? ''), 'leaked');
        used.set(r!.pid, (used.get(r!.pid) ?? new Set()).add(me ?? ''));
        shared.set(r!.pid, (shared.get(r!.pid) ?? new Set()).add(on));
        await tx`select pg_sleep(0.1)`; // 同時占著，才會分到不同的連線
      });
      await Promise.all(clients.map((c) => look(c, null)));
      for (let round = 0; round < 6; round++) await Promise.all(clients.map((c, i) => look(c, [A.id, null, B.id][(round + i) % 3]!)));
      need([...used.values()].some((who) => who.size === 3), 'not_reused'); // 沒有共用到同一條就等於沒測
      for (const [i, c] of clients.entries()) await look(c, [A.id, null, B.id][i % 3]!); // 一個一個來，連線池會給同一條
      need(local || [...shared.values()].some((who) => who.size > 1), 'not_pooled'); // 本機沒有連線池
    });

    if (!bad) say(`VERIFY cases=${cases}`);
    return !bad;
  } finally { await Promise.all(ends.map((end) => end())); }
}

if (import.meta.main) {
  // 沒接住的錯，Node 會印原文，裡面可能有主機
  for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, (e) => { console.error(`沒有做完：${codeOf(e)}`); process.exit(1); });
  setTimeout(() => { console.error('沒有做完：too_slow'); process.exit(1); }, 10 * 60_000);
  const [arg = '', ...more] = process.argv.slice(2);
  let ok = false;
  try {
    need(!process.stdin.isTTY && !more.length && arg.startsWith('--throwaway='), 'usage');
    ok = await verify((await text(process.stdin)).trim(), arg.slice('--throwaway='.length), (line) => console.log(line));
  } catch (e) { console.error(`沒有做：${codeOf(e)}。代碼見 STAGING.md「上線前驗資料庫」`); }
  process.exit(ok ? 0 : 1);
}
