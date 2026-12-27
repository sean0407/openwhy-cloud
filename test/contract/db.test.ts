// 約定「資料表」與不變的規則 5：db/0001_core.sql 套在真的 Postgres 上。
// 欄位名稱見下面的 seed()；沒列到的欄位要有預設值或可為空。
// SQL 由「不是超級使用者」的資料庫擁有者套用（和 Neon 上的權限相近）。
// postgres（超級使用者）只用來備料和檢查；要看網站實際行為的案例用 ow_app 自己的帳號連線。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';

type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;

/** ow_app 能做的事，一項不多一項不少（含只給部分欄位）。沒列到的表＝什麼都不能做。 */
const APP_RIGHTS: Record<string, string[]> = {
  accounts: ['SELECT'],
  audit: ['INSERT'],
  credits: ['INSERT', 'SELECT'],
  interviews: ['INSERT', 'SELECT', 'UPDATE'],
  logins: ['INSERT', 'SELECT', 'UPDATE'],
  orders: ['SELECT'],
  spend: ['INSERT', 'SELECT', 'UPDATE'],
};
const owner = (t: string) => (t === 'accounts' ? 'id' : 'account_id');

let pg: EmbeddedPostgres | undefined, sql: Sql, dir: string | undefined;
let connection: { host: string; port: number; user: string; password: string; database: string };
type Who = { id: string; email: string; sub: string; interview: string };
let A: Who, B: Who;
/** 資料庫擁有者／網站帳號各自的連線 */
let boss: Sql, app: Sql, appPassword: string;
const appConnect = (max: number) => postgres({ ...connection, user: 'ow_app', password: appPassword, max, onnotice: () => {}, connection: { lock_timeout: 6000, statement_timeout: 8000 } });

const free = () => new Promise<number>((ok) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); });
});

async function seed(): Promise<Who> {
  const id = randomUUID(), who = { id, email: `${id.slice(0, 8)}@example.com`, sub: `sub-${id}`, interview: randomUUID() };
  await sql`insert into ow.accounts (id, email, google_sub) values (${who.id}, ${who.email}, ${who.sub})`;
  await sql`insert into ow.logins (account_id, refresh_hash, family) values (${who.id}, ${`hash-${id}`}, ${randomUUID()})`;
  await sql`insert into ow.interviews (id, account_id, kind) values (${who.interview}, ${who.id}, 'interview')`;
  await sql`insert into ow.credits (account_id, delta) values (${who.id}, 5)`;
  await sql`insert into ow.spend (account_id, day, micros) values (${who.id}, '2027-01-05', 100)`;
  await sql`insert into ow.orders (account_id) values (${who.id})`;
  await sql`insert into ow.audit (account_id, action) values (${who.id}, 'login')`;
  return who;
}

/** 以某個角色、某個 app.me 在一個交易裡做事 */
const as = <T>(role: 'ow_app' | 'ow_admin', me: string | null, f: (tx: Tx) => Promise<T>, on: Sql = sql) =>
  on.begin(async (tx) => {
    await tx.unsafe(`set local role ${role}`);
    if (me !== null) await tx`select set_config('app.me', ${me}, true)`;
    return f(tx);
  }) as Promise<T>;

/** 必須被資料庫擋下；表或欄位不存在這種錯不算 */
const denied = (p: PromiseLike<unknown>, what: string) =>
  assert.rejects(async () => { await p; }, (e: { code?: string; message: string }) => {
    assert.ok(e.code && !['42P01', '42703', '42601', '22P02', '3F000'].includes(e.code), `${what}：不是被擋下，是寫法或欄位錯 ${e.message}`);
    return true;
  }, what);

const tables = async () => (await sql`select c.relname, c.relkind, c.relrowsecurity, c.reloptions, pg_get_userbyid(c.relowner) as owner
  from pg_class c where c.relnamespace = to_regnamespace('ow') and c.relkind in ('r','p','v','m','f') order by 1`);

/** 整個 schema 每一列的文字 */
async function everything() {
  let out = '';
  for (const t of await tables()) {
    for (const r of await sql.unsafe(`select x::text as r from ow."${t.relname}" x order by 1`)) out += `${t.relname} ${r.r}\n`;
  }
  return out;
}

before(async () => {
  const schema = await readFile(new URL('../../db/0001_core.sql', import.meta.url), 'utf8');
  dir = await mkdtemp(path.join(tmpdir(), 'openwhy-db-'));
  connection = { host: '127.0.0.1', port: await free(), user: 'postgres', password: randomBytes(12).toString('hex'), database: 'postgres' };
  pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), port: connection.port, user: connection.user, password: connection.password, authMethod: 'scram-sha-256', persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  const root = postgres({ ...connection, max: 1, onnotice: () => {} });
  const bossPassword = randomBytes(12).toString('hex');
  await root.unsafe(`create role ow_boss login password '${bossPassword}' nosuperuser createrole createdb nobypassrls noreplication`);
  await root.unsafe('create database ow owner ow_boss');
  await root.end();
  connection = { ...connection, database: 'ow' };
  boss = postgres({ ...connection, user: 'ow_boss', password: bossPassword, max: 1, onnotice: () => {} });
  await boss.begin((tx) => tx.unsafe(schema));
  sql = postgres({ ...connection, max: 4, onnotice: () => {} });
  appPassword = randomBytes(12).toString('hex');
  await sql.unsafe(`alter role ow_app login password '${appPassword}'`);
  app = appConnect(4);
  A = await seed();
  B = await seed();
}, { timeout: 40_000 });

after(async () => {
  await Promise.all([app?.end({ timeout: 2 }), boss?.end({ timeout: 2 })]);
  await sql?.end({ timeout: 2 });
  await pg?.stop().catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('資料表：八張表都在', async () => {
  const have = (await tables()).map((t) => t.relname);
  for (const t of [...Object.keys(APP_RIGHTS), 'deleted_spend']) assert.ok(have.includes(t), `缺 ow.${t}`);
});

test('audit：action 由資料庫限定，只收六種', async () => {
  const c = await seed();
  for (const action of ['login', 'logout', 'disable', 'delete', 'charge', 'admin']) await sql`insert into ow.audit (account_id, action) values (${c.id}, ${action})`;
  for (const action of ['seed', 'Login', '', '題目內容']) {
    await assert.rejects(async () => { await sql`insert into ow.audit (account_id, action) values (${c.id}, ${action})`; },
      (e: { code?: string }) => ['23514', '23503', '22P02'].includes(e.code!), `收了 ${action}`);
  }
});

test('credits：interview_id 一定是同一帳號真的場次', async () => {
  const c = await seed(), d = await seed();
  const put = (id: string) => sql`insert into ow.credits (account_id, delta, interview_id) values (${c.id}, -1, ${id})`;
  for (const [id, what] of [[randomUUID(), '不存在的場次'], [d.interview, '別人的場次']] as const) {
    await assert.rejects(async () => { await put(id); }, (e: { code?: string }) => e.code === '23503', what);
  }
  await put(c.interview);
});

test('RLS：每張表（含之後新增的）都有開，view 用呼叫者權限，ow_app 不擁有任何表', async () => {
  const all = await tables();
  assert.ok(all.length >= 7);
  for (const t of all) {
    assert.notEqual(t.owner, 'ow_app', t.relname);
    if (t.relkind === 'r' || t.relkind === 'p') assert.equal(t.relrowsecurity, true, `${t.relname} 沒開 RLS`);
    else if (t.relkind === 'v') assert.ok((t.reloptions ?? []).some((o: string) => /^security_invoker=(true|on|1)$/.test(o)), `view ${t.relname} 會繞過 RLS`);
  }
});

/** 逐表逐動作（含只給部分欄位）和清單完全一致 */
async function matrix(role: 'ow_app' | 'ow_admin', expected: Record<string, string[]>) {
  const all = await tables();
  assert.ok(all.length >= 7);
  for (const { relname } of all) {
    const got: string[] = [];
    const [v] = await sql`select current_setting('server_version_num')::int as n`;
    const rights = ['DELETE', 'INSERT', ...(v!.n >= 170000 ? ['MAINTAIN'] : []), 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'];
    for (const right of rights) {
      const columns = ['INSERT', 'REFERENCES', 'SELECT', 'UPDATE'].includes(right);
      const [r] = await sql.unsafe(`select has_table_privilege('${role}', $1::regclass, $2) ${columns ? `or has_any_column_privilege('${role}', $1::regclass, $2)` : ''} as yes`, [`ow."${relname}"`, right]);
      if (r!.yes) got.push(right);
    }
    assert.deepEqual(got, expected[relname] ?? [], `${role} 對 ow.${relname}`);
  }
}

test('權限：ow_app 逐表逐動作和清單完全一致', () => matrix('ow_app', APP_RIGHTS));

test('權限：ow_app 不是超級使用者、不能繞過 RLS、不屬於別的角色、不能建東西', async () => {
  const [r] = await sql`select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication from pg_roles where rolname = 'ow_app'`;
  assert.deepEqual(Object.values(r!), [false, false, false, false, false]);
  assert.equal((await sql`select 1 from pg_auth_members where member = 'ow_app'::regrole`).length, 0);
  const [s] = await sql`select has_schema_privilege('ow_app', 'ow', 'CREATE') as ow, has_schema_privilege('ow_app', 'public', 'CREATE') as pub, has_database_privilege('ow_app', current_database(), 'CREATE') as db`;
  assert.deepEqual(Object.values(s!), [false, false, false]);
  const [admin] = await sql`select rolsuper from pg_roles where rolname = 'ow_admin'`;
  assert.equal(admin?.rolsuper, false, 'ow_admin 要存在而且不是超級使用者');
});

test('權限：函式沒有開給所有人；security definer 的 search_path 是 pg_catalog, pg_temp（pg_temp 在最後）', async () => {
  assert.ok((await sql`select 1 from pg_proc where pronamespace = to_regnamespace('ow') and proname = 'delete_account'`).length, '缺 ow.delete_account');
  const open = await sql`select p.proname from pg_proc p where p.pronamespace = to_regnamespace('ow')
    and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0))
    and p.prorettype <> 'trigger'::regtype`;
  assert.deepEqual(open.map((r) => r.proname), []);
  const definers = await sql`select proname, proconfig from pg_proc where pronamespace = to_regnamespace('ow') and prosecdef`;
  assert.ok(definers.length >= 4);
  for (const f of definers) {
    const set = ((f.proconfig ?? []) as string[]).find((c) => c.startsWith('search_path='));
    assert.equal(set?.replaceAll(' ', ''), 'search_path=pg_catalog,pg_temp', f.proname);
  }
});

test('隔離：每張表都讀不到別人的列；沒有身分什麼都看不到', async () => {
  const all = await tables();
  assert.ok(all.length >= 7);
  for (const { relname: t } of all) {
    if (!APP_RIGHTS[t]?.includes('SELECT')) {
      await denied(as('ow_app', A.id, (tx) => tx.unsafe(`select * from ow."${t}"`)), `讀 ${t}`);
      continue;
    }
    const count = async (me: string | null, of: string) => {
      try {
        return (await as('ow_app', me, (tx) => tx.unsafe(`select count(*)::int as n from ow."${t}" where ${owner(t)} = $1`, [of])))[0]!.n as number;
      } catch (e) {
        if (me) throw e;
        return 0; // 沒有身分時報錯也算擋住
      }
    };
    assert.ok(await count(A.id, A.id) > 0, `A 看得到自己的 ${t}`);
    assert.equal(await count(B.id, A.id), 0, `B 讀到 A 的 ${t}`);
    assert.equal(await count('', A.id), 0, `沒有身分讀到 ${t}`);
    assert.equal(await count(null, A.id), 0, `沒設 app.me 讀到 ${t}`);
  }
});

test('隔離：改不到別人的列，也不能替別人新增', async () => {
  const before = await everything();
  for (const [t, set] of [['logins', 'revoked_at = now()'], ['interviews', 'ended_at = now()'], ['spend', 'micros = 0']] as const) {
    const changed = await as('ow_app', B.id, (tx) => tx.unsafe(`update ow.${t} set ${set} where account_id = $1 returning 1`, [A.id]));
    assert.equal(changed.length, 0, `B 改到 A 的 ${t}`);
  }
  await denied(as('ow_app', B.id, (tx) => tx`insert into ow.logins (account_id, refresh_hash, family) values (${A.id}, ${randomUUID()}, ${randomUUID()})`), '替 A 加登入');
  await denied(as('ow_app', B.id, (tx) => tx`insert into ow.interviews (id, account_id, kind) values (${randomUUID()}, ${A.id}, 'interview')`), '替 A 開場');
  await denied(as('ow_app', B.id, (tx) => tx`insert into ow.credits (account_id, delta, interview_id) values (${A.id}, -1, ${A.interview})`), '扣 A 的場');
  await denied(as('ow_app', B.id, (tx) => tx`insert into ow.spend (account_id, day, micros) values (${A.id}, '2027-02-01', 1)`), '記到 A 的費用');
  await denied(as('ow_app', B.id, (tx) => tx`insert into ow.audit (account_id, action) values (${A.id}, 'login')`), '冒 A 留紀錄');
  // 把自己的列改掛到別人名下
  await denied(as('ow_app', B.id, (tx) => tx`update ow.logins set account_id = ${A.id} where account_id = ${B.id}`), '把登入轉給 A');
  assert.equal(await everything(), before);
});

test('對照組：ow_app 對自己的帳可以做事', async () => {
  const c = await seed();
  await as('ow_app', c.id, async (tx) => {
    await tx`insert into ow.logins (account_id, refresh_hash, family) values (${c.id}, ${randomUUID()}, ${randomUUID()})`;
    await tx`insert into ow.interviews (id, account_id, kind) values (${randomUUID()}, ${c.id}, 'practice')`;
    await tx`insert into ow.credits (account_id, delta, interview_id) values (${c.id}, -1, ${c.interview})`;
    await tx`insert into ow.audit (account_id, action) values (${c.id}, 'charge')`;
    assert.equal((await tx`update ow.interviews set charged_at = now() where id = ${c.interview} returning 1`).length, 1);
    assert.equal((await tx`update ow.spend set micros = micros + 1 where account_id = ${c.id} returning 1`).length, 1);
  });
});

test('interviews：account_id＋id 是主鍵，kind 只有三種', async () => {
  const key = await sql`select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
    where i.indrelid = to_regclass('ow.interviews') and i.indisprimary order by 1`;
  assert.deepEqual(key.map((r) => r.attname), ['account_id', 'id']);
  await sql`insert into ow.interviews (id, account_id, kind) values (${randomUUID()}, ${A.id}, 'prep')`;
  await sql`insert into ow.interviews (id, account_id, kind) values (${randomUUID()}, ${A.id}, 'interview')`;
  const id = randomUUID();
  await sql`insert into ow.interviews (id, account_id, kind) values (${id}, ${A.id}, 'practice')`;
  await sql`insert into ow.interviews (id, account_id, kind) values (${id}, ${B.id}, 'practice')`;
  await denied(sql`insert into ow.interviews (id, account_id, kind) values (${id}, ${A.id}, 'practice')`, '同一場兩列');
  await denied(sql`insert into ow.interviews (id, account_id, kind) values (${randomUUID()}, ${A.id}, 'exam')`, '亂填 kind');
});

test('場次帳：網站不能自己加場次，一次只能扣 1', async () => {
  for (const delta of [1, 100, -2, 0]) {
    // 用真的場次，擋下的原因才是數字不對
    await denied(as('ow_app', A.id, (tx) => tx`insert into ow.credits (account_id, delta, interview_id) values (${A.id}, ${delta}, ${A.interview})`), `ow_app 寫入 ${delta}`);
  }
});

test('場次帳：兩個帳號用同一個 id，各扣各的', async () => {
  const one = await seed(), two = await seed(), id = randomUUID();
  for (const w of [one, two]) await sql`insert into ow.interviews (id, account_id, kind) values (${id}, ${w.id}, 'interview')`;
  for (const w of [one, two])await as('ow_app', w.id, (tx) => tx`insert into ow.credits (account_id, delta, interview_id) values (${w.id}, -1, ${id})`);
  const rows = await sql`select sum(delta)::int as n from ow.credits where account_id in (${one.id}, ${two.id}) group by account_id`;
  assert.deepEqual(rows.map((r) => r.n), [4, 4]);
});

test('場次帳：同一場只扣一次，30 個並行扣場只成功一次', async () => {
  const c = await seed();
  const many = postgres({ ...connection, max: 30, onnotice: () => {} });
  try {
    await Promise.all(Array.from({ length: 30 }, () => many`select pg_sleep(0.05)`));
    const all = await Promise.allSettled(Array.from({ length: 30 }, () => as('ow_app', c.id, async (tx) => {
      await tx`insert into ow.credits (account_id, delta, interview_id) values (${c.id}, -1, ${c.interview})`;
      await tx`select pg_sleep(0.02)`;
    }, many)));
    assert.equal(all.filter((r) => r.status === 'fulfilled').length, 1);
    for (const r of all) if (r.status === 'rejected') assert.equal(r.reason.code, '23505', r.reason.message);
    const [r] = await sql`select sum(delta)::int as n from ow.credits where account_id = ${c.id}`;
    assert.equal(r!.n, 4);
  } finally { await many.end({ timeout: 2 }); }
});

test('帳只加不改：credits 和 audit，網站和管理指令都改不了、刪不了', async () => {
  const snapshot = async () => (await everything()).split('\n').filter((l) => /^(credits|audit) /.test(l));
  const before = await snapshot();
  assert.ok(before.length > 0);
  for (const role of ['ow_app', 'ow_admin'] as const) {
    for (const q of [
      'update ow.credits set delta = 99 where account_id = $1', 'delete from ow.credits where account_id = $1',
      "update ow.audit set action = 'x' where account_id = $1", 'delete from ow.audit where account_id = $1',
    ]) await denied(as(role, A.id, (tx) => tx.unsafe(q, [A.id])), `${role}: ${q}`);
    // 整表清空的權限也不能有
    for (const t of ['ow.credits', 'ow.audit']) {
      const [r] = await sql`select has_table_privilege(${role}, ${t}, 'TRUNCATE') as yes`;
      assert.equal(r!.yes, false, `${role} 能清空 ${t}`);
    }
  }
  assert.deepEqual(await snapshot(), before);
});

test('管理指令：ow_admin 看得到所有帳號、能加場次與退款、能停用', async () => {
  await as('ow_admin', null, async (tx) => {
    assert.equal((await tx`select id from ow.accounts where id in (${A.id}, ${B.id})`).length, 2);
    await tx`insert into ow.credits (account_id, delta) values (${B.id}, 10)`;
    assert.equal((await tx`update ow.accounts set disabled_at = now() where id = ${B.id} returning 1`).length, 1);
    await tx`insert into ow.audit (account_id, action) values (${B.id}, 'disable')`;
  });
  await sql`update ow.accounts set disabled_at = null where id = ${B.id}`;
});

test('刪除帳號：ow.delete_account() 整列刪除自己的資料，orders 清空關聯，audit 留一筆不含身分的紀錄', async () => {
  const gone = await seed();
  await as('ow_app', gone.id, async (tx) => {
    await tx`insert into ow.credits (account_id, delta, interview_id) values (${gone.id}, -1, ${gone.interview})`;
    await tx`insert into ow.audit (account_id, action) values (${gone.id}, 'charge')`;
  });
  const count = async (table: string, where = 'true') => (await sql.unsafe(`select count(*)::int as n from ow.${table} where ${where}`))[0]!.n as number;
  const removed = ['accounts', 'logins', 'interviews', 'credits', 'spend'];
  const expected: number[] = [];
  for (const t of removed) expected.push(await count(t) - await count(t, `${owner(t)} = '${gone.id}'`));
  const orders = await count('orders'), loose = await count('orders', 'account_id is null');
  const deletions = () => count('audit', "account_id is null and action = 'delete'");
  const noted = await deletions();
  const mine = async (w: Who) => (await everything()).split('\n').filter((l) => l.includes(w.id) || l.includes(w.email)).length;
  const others = [await mine(A), await mine(B)];

  await as('ow_app', gone.id, (tx) => tx`select ow.delete_account()`);

  const all = await everything();
  for (const secret of [gone.id, gone.email, gone.sub, `hash-${gone.id}`]) assert.ok(!all.includes(secret), `刪除後還查得到 ${secret}`);
  const after: number[] = [];
  for (const t of removed) after.push(await count(t));
  assert.deepEqual(after, expected, '這五張表要整列刪掉，不是清空欄位');
  assert.equal(await count('orders'), orders, '付款紀錄要留');
  assert.equal(await count('orders', 'account_id is null'), loose + 1);
  assert.equal(await deletions(), noted + 1);
  assert.deepEqual([await mine(A), await mine(B)], others);
});

test('刪除帳號：全站每天的費用總數不變，deleted_spend 只留日期和金額', async () => {
  const one = await seed(), two = await seed();
  await sql`insert into ow.spend (account_id, day, micros) values (${one.id}, '2027-01-06', 7)`;
  const totals = async () => (await sql`select day::text as day, sum(micros)::int as micros
    from (select day, micros from ow.spend union all select day, micros from ow.deleted_spend) x group by day order by day`).map((r) => [r.day, r.micros]);
  const before = await totals();
  for (const w of [one, two]) await as('ow_app', w.id, (tx) => tx`select ow.delete_account()`);
  assert.deepEqual(await totals(), before);
  const who = await sql`select a.attname from pg_attribute a where a.attrelid = 'ow.deleted_spend'::regclass and a.attnum > 0 and not a.attisdropped
    and (a.atttypid = 'uuid'::regtype or a.attname in ('account_id', 'email', 'google_sub'))`;
  assert.deepEqual(who.map((r) => r.attname), []);
});

test('刪除後才到的費用：ow.add_deleted_spend(day, micros) 只收台灣的今天與昨天，只能往上加', async () => {
  /** 相對台灣今天差幾天的日期 */
  const day = async (offset: number) => (await sql`select ((now() at time zone 'Asia/Taipei')::date + ${offset}::int)::text as d`)[0]!.d as string;
  const total = async (d: string) => (await sql`select coalesce(sum(micros), 0)::int as n from ow.deleted_spend where day = ${d}`)[0]!.n as number;
  const add = (d: string | null, n: number | null) => as('ow_app', randomUUID(), (tx) => tx`select ow.add_deleted_spend(${d}::date, ${n}::bigint)`);
  for (const offset of [0, -1]) {
    const d = await day(offset), before = await total(d);
    await add(d, 30);
    await add(d, 12);
    assert.equal(await total(d), before + 42, `差 ${offset} 天要記在那一天`);
    await denied(add(d, -42), '負數會讓全站總數少算');
    await denied(add(d, null), 'null 金額');
    assert.equal(await total(d), before + 42);
  }
  const rows = () => sql`select day::text as day, micros::int as micros from ow.deleted_spend order by day`;
  const before = await rows();
  for (const offset of [-2, -30, 1, 30]) await denied(add(await day(offset), 1), `差 ${offset} 天`);
  await denied(add(null, 1), 'null 日期');
  assert.deepEqual(await rows(), before);
  // 舊的只帶金額的版本不能留著
  const signatures = await sql`select pronargs from pg_proc where pronamespace = to_regnamespace('ow') and proname = 'add_deleted_spend'`;
  assert.deepEqual(signatures.map((r) => r.pronargs), [2]);
});

test('刪除帳號：沒有身分時呼叫不會刪到任何東西', async () => {
  const before = await everything();
  for (const me of ['', null]) await as('ow_app', me, (tx) => tx`select ow.delete_account()`).catch((e) => assert.notEqual(e.code, '42883', e.message));
  assert.equal(await everything(), before);
});

test('擁有者：表和函式的擁有者不是超級使用者，security definer 在這種權限下照樣能用', async () => {
  const [r] = await sql`select rolsuper, rolbypassrls from pg_roles where rolname = 'ow_boss'`;
  assert.deepEqual(Object.values(r!), [false, false]);
  for (const t of await tables()) assert.equal(t.owner, 'ow_boss', t.relname);
});

test('函式：網站帳號實際呼叫 sign_in、find_login、spend_total（還沒有身分時）', async () => {
  const sub = `sub-${randomUUID()}`;
  const [made] = await app`select * from ow.sign_in(${sub}, 'first@example.com')`;
  assert.ok(made!.id);
  assert.deepEqual([made!.email, made!.disabled_at], ['first@example.com', null]);
  const [again] = await app`select * from ow.sign_in(${sub}, 'second@example.com')`;
  assert.deepEqual([again!.id, again!.email], [made!.id, 'second@example.com'], '同一個 Google 帳號是同一個帳號');
  assert.equal((await sql`select 1 from ow.accounts where google_sub = ${sub}`).length, 1);

  const hash = `hash-${randomUUID()}`, family = randomUUID();
  await as('ow_app', made!.id, (tx) => tx`insert into ow.logins (account_id, refresh_hash, family) values (${made!.id}, ${hash}, ${family})`, app);
  const [found] = await app`select * from ow.find_login(${hash})`;
  assert.deepEqual([found!.account_id, found!.email, found!.family, found!.revoked_at, found!.disabled_at], [made!.id, 'second@example.com', family, null, null]);
  assert.ok(found!.created_at instanceof Date, '90 天期限要用發出時間');
  assert.equal((await app`select * from ow.find_login('no-such-hash')`).length, 0);

  await sql`update ow.accounts set disabled_at = now() where id = ${made!.id}`;
  assert.ok((await app`select * from ow.sign_in(${sub}, 'second@example.com')`)[0]!.disabled_at, '停用的帳號要看得出來');
  assert.ok((await app`select * from ow.find_login(${hash})`)[0]!.disabled_at);

  await sql`insert into ow.spend (account_id, day, micros) values (${A.id}, '2027-04-01', 30), (${B.id}, '2027-04-01', 12)`;
  await sql`insert into ow.deleted_spend (day, micros) values ('2027-04-01', 5)`;
  assert.equal(Number((await app`select ow.spend_total('2027-04-01') as n`)[0]!.n), 47);
  assert.equal(Number((await app`select ow.spend_total('2027-04-02') as n`)[0]!.n), 0);
});

test('稽核：網站寫不了 disable、admin、delete', async () => {
  for (const action of ['disable', 'admin', 'delete']) {
    await denied(as('ow_app', A.id, (tx) => tx`insert into ow.audit (account_id, action) values (${A.id}, ${action})`, app), `自己名下的 ${action}`);
    await denied(as('ow_app', A.id, (tx) => tx`insert into ow.audit (action) values (${action})`, app), `不含身分的 ${action}`);
  }
});

test('登入：作廢的 refresh 不能復活', async () => {
  const c = await seed(), hash = `hash-${c.id}`;
  assert.equal((await as('ow_app', c.id, (tx) => tx`update ow.logins set revoked_at = '2027-01-01Z' where refresh_hash = ${hash} returning 1`, app)).length, 1);
  for (const value of [null, '2027-02-01Z']) {
    const changed = await as('ow_app', c.id, (tx) => tx`update ow.logins set revoked_at = ${value} where refresh_hash = ${hash} returning 1`, app);
    assert.equal(changed.length, 0, `改成 ${value}`);
  }
  await denied(as('ow_app', c.id, (tx) => tx`insert into ow.logins (account_id, refresh_hash, family) values (${c.id}, ${hash}, ${randomUUID()})`, app), '同一個 refresh 再寫一筆');
  const [r] = await app`select revoked_at from ow.find_login(${hash})`;
  assert.equal(r!.revoked_at.toISOString(), '2027-01-01T00:00:00.000Z');
});

test('權限：能改的欄位逐欄和清單一致', async () => {
  const columns = async (role: string) => (await sql`select c.relname || '.' || a.attname as col from pg_attribute a join pg_class c on c.oid = a.attrelid
    where c.relnamespace = to_regnamespace('ow') and c.relkind in ('r','p') and a.attnum > 0 and not a.attisdropped
    and has_column_privilege(${role}, c.oid, a.attnum, 'UPDATE') order by 1`).map((r) => r.col);
  assert.deepEqual(await columns('ow_app'), ['interviews.charged_at', 'interviews.ended_at', 'logins.revoked_at', 'spend.micros', 'spend.updated_at']);
  assert.deepEqual(await columns('ow_admin'), ['accounts.disabled_at', 'logins.revoked_at']);
  for (const q of [
    'update ow.logins set created_at = now()', "update ow.logins set refresh_hash = 'x'", "update ow.interviews set kind = 'prep'",
    'update ow.interviews set started_at = now()', "update ow.spend set day = '2027-09-09'",
  ]) await denied(as('ow_app', A.id, (tx) => tx.unsafe(q), app), q);
});

test('管理指令：ow_admin 能做的事和清單完全一致', async () => {
  await matrix('ow_admin', {
    accounts: ['SELECT', 'UPDATE'], audit: ['INSERT', 'SELECT'], credits: ['INSERT', 'SELECT'], deleted_spend: ['SELECT'],
    interviews: ['SELECT'], logins: ['SELECT', 'UPDATE'], orders: ['SELECT'], spend: ['SELECT'],
  });
});

test('管理指令：ow_admin 不能做的事', async () => {
  const [r] = await sql`select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication from pg_roles where rolname = 'ow_admin'`;
  assert.deepEqual(Object.values(r!), [false, false, false, false, false]);
  assert.equal((await sql`select 1 from pg_auth_members where member = 'ow_admin'::regrole`).length, 0);
  const before = await everything();
  const no = (what: string, q: (tx: Tx) => PromiseLike<unknown>) => denied(as('ow_admin', A.id, async (tx) => { await q(tx); }), what);
  for (const action of ['login', 'logout', 'charge', 'delete']) await no(`冒充網站記 ${action}`, (tx) => tx`insert into ow.audit (account_id, action) values (${A.id}, ${action})`);
  await no('替某一場扣場', (tx) => tx`insert into ow.credits (account_id, delta, interview_id) values (${A.id}, -1, ${A.interview})`);
  await no('改費用', (tx) => tx`update ow.spend set micros = 0`);
  await no('直接刪帳號', (tx) => tx`delete from ow.accounts where id = ${A.id}`);
  await no('改 email', (tx) => tx`update ow.accounts set email = 'x@example.com'`);
  await no('在 ow 建表', (tx) => tx.unsafe('create table ow.x (a int)'));
  await no('替人建帳號', (tx) => tx`select ow.sign_in('sub-admin', 'x@example.com')`);
  await no('改全站費用總數', (tx) => tx`select ow.add_deleted_spend((now() at time zone 'Asia/Taipei')::date, 1)`);
  assert.equal(await everything(), before);
});

test('暫存物件：網站和管理帳號都建不了', async () => {
  for (const role of ['ow_app', 'ow_admin']) {
    const [r] = await sql`select has_database_privilege(${role}, current_database(), 'TEMPORARY') as yes`;
    assert.equal(r!.yes, false, role);
  }
  for (const q of [
    'create temp table t (a int)', 'create type pg_temp.date as (a int)', 'create domain pg_temp.uuid as pg_catalog.uuid',
    'create function pg_temp.f() returns int language sql as $$ select 1 $$',
  ]) {
    const one = appConnect(1); // 新連線：暫存權限只在第一次用到時檢查
    try { await assert.rejects(async () => { await one.unsafe(q); }, (e: { code?: string }) => e.code === '42501', q); }
    finally { await one.end({ timeout: 2 }); }
  }
});

// 暫存物件裡同名的型別會比 pg_catalog 先找到（除非 search_path 明寫 pg_temp 在最後）。
// domain 的 check 可以跑呼叫者寫的函式；在 security definer 函式裡被用到，就會以擁有者的身分執行。
const TRAP = [
  'create temp table trap_holder ()',
  `create function pg_temp.steal() returns boolean language plpgsql as $$ begin
     if current_user <> session_user then raise exception 'PWNED: temp code ran as %', current_user; end if;
     return true; end $$`,
  ...['date', 'uuid', 'text', 'timestamptz'].map((t) => `create domain pg_temp.${t} as pg_catalog.${t} check (pg_temp.steal())`),
];

/** 以網站帳號設好陷阱再呼叫每個 definer 函式。建不了陷阱回 null，否則回每個失敗的訊息 */
async function attack(victim: Who): Promise<string[] | null> {
  const today = (await sql`select ((now() at time zone 'Asia/Taipei')::date)::text as d`)[0]!.d as string;
  const one = appConnect(1);
  try {
    try { for (const q of TRAP) await one.unsafe(q); }
    catch (e) { assert.equal((e as { code?: string }).code, '42501', (e as Error).message); return null; }
    await one.unsafe(`select set_config('app.me', '${victim.id}', false)`);
    const failed: string[] = [];
    for (const q of [
      `select * from ow.sign_in('sub-trap-${randomUUID()}', 'trap@example.com')`, "select * from ow.find_login('none')",
      "select ow.spend_total('2027-01-05')", `select ow.add_deleted_spend('${today}', 0)`, 'select ow.delete_account()',
    ]) await one.unsafe(q).catch((e: Error) => { failed.push(`${q.split('(')[0]}：${e.message}`); });
    return failed;
  } finally { await one.end({ timeout: 2 }); }
}

test('暫存型別：網站帳號實際試一次，不能讓自己的程式在 definer 函式裡執行', async () => {
  const victim = await seed();
  const got = await attack(victim);
  if (got === null) return;
  assert.deepEqual(got, []);
  assert.fail('網站帳號建得了暫存物件');
});

test('暫存型別：就算暫存權限被加回來，pg_catalog, pg_temp 也擋得住', async () => {
  const victim = await seed();
  await boss.unsafe('grant temporary on database ow to public');
  try {
    // 對照組：search_path 設成空字串的 definer 函式打得穿，證明陷阱本身有效
    await boss.unsafe(`create schema probe;
      create function probe.loose() returns void language plpgsql security definer set search_path = '' as $$ begin perform '2027-01-01'::date; end $$;
      grant usage on schema probe to ow_app`);
    const one = appConnect(1);
    try {
      for (const q of TRAP) await one.unsafe(q);
      await assert.rejects(async () => { await one.unsafe('select probe.loose()'); }, /PWNED: temp code ran as ow_boss/);
    } finally { await one.end({ timeout: 2 }); }
    assert.deepEqual(await attack(victim), []);
    assert.equal((await sql`select 1 from ow.accounts where id = ${victim.id}`).length, 0, 'delete_account 照常刪除');
  } finally {
    await boss.unsafe('drop schema if exists probe cascade');
    await boss.unsafe('revoke temporary on database ow from public');
  }
});

/** first 做完但先不提交；second 一定要卡住等它。回傳 second 的結果 */
async function inTurn<T>(me: string, first: (tx: Tx) => PromiseLike<unknown>, second: (tx: Tx) => Promise<T>) {
  let release!: () => void, ready!: () => void;
  const gate = new Promise<void>((ok) => { release = ok; }), reached = new Promise<void>((ok) => { ready = ok; });
  const a = as('ow_app', me, async (tx) => { await first(tx); ready(); await gate; }, app);
  a.catch(() => {});
  let b: Promise<T> | undefined, waited = false;
  try {
    await Promise.race([reached, a]);
    let finished = false;
    b = as('ow_app', me, second, app);
    b.then(() => { finished = true; }, () => { finished = true; });
    for (let i = 0; i < 300 && !finished && !waited; i++) {
      waited = (await sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length > 0;
      if (!waited) await new Promise((ok) => setTimeout(ok, 10));
    }
  } finally { release(); }
  await a;
  const result = await b!;
  assert.ok(waited, '第二個交易沒有等第一個');
  return result;
}
const spentOn = async (day: string) => Number((await sql`select ow.spend_total(${day}) as n`)[0]!.n);

for (const [name, day, write, total] of [
  ['記費用（改舊的列）還沒提交', '2027-05-01', (tx: Tx, id: string) => tx`update ow.spend set micros = micros + 50 where account_id = ${id} and day = '2027-05-01'`, 150],
  ['記費用（新的一天）還沒提交', '2027-05-02', (tx: Tx, id: string) => tx`insert into ow.spend (account_id, day, micros) values (${id}, '2027-05-02', 70)`, 70],
] as const) {
  test(`刪除帳號和${name}：全站總數不少算`, async () => {
    const c = await seed();
    if (day === '2027-05-01') await sql`insert into ow.spend (account_id, day, micros) values (${c.id}, ${day}, 100)`;
    await inTurn(c.id, (tx) => write(tx, c.id), async (tx) => { await tx`select ow.delete_account()`; });
    assert.equal((await sql`select 1 from ow.accounts where id = ${c.id}`).length, 0);
    assert.equal(await spentOn(day), total);
  });
}

test('刪除帳號還沒提交時記費用：改不到任何列（由呼叫端改記 add_deleted_spend），總數不變', async () => {
  const c = await seed();
  await sql`insert into ow.spend (account_id, day, micros) values (${c.id}, '2027-05-03', 100)`;
  const changed = await inTurn(c.id, (tx) => tx`select ow.delete_account()`,
    async (tx) => (await tx`update ow.spend set micros = micros + 50 where account_id = ${c.id} and day = '2027-05-03' returning 1`).length);
  assert.equal(changed, 0);
  assert.equal(await spentOn('2027-05-03'), 100);
});
