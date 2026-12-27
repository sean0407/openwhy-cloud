// 約定「資料表」與不變的規則 5：db/0001_core.sql 套在真的 Postgres 上。
// 欄位名稱見下面的 seed()；沒列到的欄位要有預設值或可為空。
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
  sql = postgres({ ...connection, max: 4, onnotice: () => {} });
  await sql.unsafe(schema);
  A = await seed();
  B = await seed();
}, { timeout: 40_000 });

after(async () => {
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

test('權限：ow_app 逐表逐動作和清單完全一致', async () => {
  const all = await tables();
  assert.ok(all.length >= 7);
  for (const { relname } of all) {
    const got: string[] = [];
    const [v] = await sql`select current_setting('server_version_num')::int as n`;
    const rights = ['DELETE', 'INSERT', ...(v!.n >= 170000 ? ['MAINTAIN'] : []), 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'];
    for (const right of rights) {
      const columns = ['INSERT', 'REFERENCES', 'SELECT', 'UPDATE'].includes(right);
      const [r] = await sql.unsafe(`select has_table_privilege('ow_app', $1::regclass, $2) ${columns ? "or has_any_column_privilege('ow_app', $1::regclass, $2)" : ''} as yes`, [`ow."${relname}"`, right]);
      if (r!.yes) got.push(right);
    }
    assert.deepEqual(got, APP_RIGHTS[relname] ?? [], `ow.${relname}`);
  }
});

test('權限：ow_app 不是超級使用者、不能繞過 RLS、不屬於別的角色、不能建東西', async () => {
  const [r] = await sql`select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication from pg_roles where rolname = 'ow_app'`;
  assert.deepEqual(Object.values(r!), [false, false, false, false, false]);
  assert.equal((await sql`select 1 from pg_auth_members where member = 'ow_app'::regrole`).length, 0);
  const [s] = await sql`select has_schema_privilege('ow_app', 'ow', 'CREATE') as ow, has_schema_privilege('ow_app', 'public', 'CREATE') as pub, has_database_privilege('ow_app', current_database(), 'CREATE') as db`;
  assert.deepEqual(Object.values(s!), [false, false, false]);
  const [admin] = await sql`select rolsuper from pg_roles where rolname = 'ow_admin'`;
  assert.equal(admin?.rolsuper, false, 'ow_admin 要存在而且不是超級使用者');
});

test('權限：函式沒有開給所有人；security definer 都固定 search_path', async () => {
  assert.ok((await sql`select 1 from pg_proc where pronamespace = to_regnamespace('ow') and proname = 'delete_account'`).length, '缺 ow.delete_account');
  const open = await sql`select p.proname from pg_proc p where p.pronamespace = to_regnamespace('ow')
    and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0))
    and p.prorettype <> 'trigger'::regtype`;
  assert.deepEqual(open.map((r) => r.proname), []);
  const loose = await sql`select proname from pg_proc where pronamespace = to_regnamespace('ow') and prosecdef
    and not exists (select 1 from unnest(proconfig) c where c like 'search_path=%')`;
  assert.deepEqual(loose.map((r) => r.proname), []);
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

test('刪除後才到的費用：ow.add_deleted_spend 加進台灣當天，只能往上加', async () => {
  const total = async () => (await sql`select coalesce(sum(micros), 0)::int as n from ow.deleted_spend
    where day = (now() at time zone 'Asia/Taipei')::date`)[0]!.n as number;
  const add = (n: number) => as('ow_app', randomUUID(), (tx) => tx`select ow.add_deleted_spend(${n})`);
  const before = await total();
  await add(30);
  await add(12);
  assert.equal(await total(), before + 42);
  await denied(add(-42), '負數會讓全站總數少算');
  assert.equal(await total(), before + 42);
});

test('刪除帳號：沒有身分時呼叫不會刪到任何東西', async () => {
  const before = await everything();
  for (const me of ['', null]) await as('ow_app', me, (tx) => tx`select ow.delete_account()`).catch((e) => assert.notEqual(e.code, '42883', e.message));
  assert.equal(await everything(), before);
});
