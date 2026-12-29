// 上線前驗資料庫的工具：健康的資料庫全過；不該碰的一律不碰；規則被弄壞時真的抓得到；印出來的沒有秘密。
// 這台電腦的 Postgres 沒有連線池，所以只能證明工具本身對，不能代替在 Neon 上跑一次。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import { codeOf, verify } from '../../scripts/verify-db.ts';

const HOST = '127.0.0.1', script = fileURLToPath(new URL('../../scripts/verify-db.ts', import.meta.url)), password = randomBytes(12).toString('hex');
let dir: string, pg: EmbeddedPostgres, port: number, server: postgres.Sql, root: postgres.Sql;
const connect = (database: string) => postgres({ host: HOST, port, user: 'postgres', password, database, max: 1, onnotice: () => {} });
const url = (database = 'ow', user = 'ow_boss', pass = password) => `postgres://${user}:${pass}@${HOST}:${port}/${database}`;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'openwhy-verify-'));
  port = await new Promise<number>((ok) => { const s = createServer().listen(0, HOST, () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); }); });
  pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), port, user: 'postgres', password, authMethod: 'scram-sha-256', persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C', '--no-sync'], postgresFlags: ['-c', 'fsync=off'], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  server = connect('postgres');
  await server.unsafe(`create role ow_boss login password '${password}' nosuperuser createrole createdb nobypassrls noreplication`);
  for (const name of ['ow', 'other']) await server.unsafe(`create database ${name} owner ow_boss`);
  root = connect('ow');
}, { timeout: 60_000 });
after(async () => {
  await Promise.all([root?.end({ timeout: 1 }), server?.end({ timeout: 1 })]);
  await pg?.stop().catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** 照使用的人的跑法：另開一個程式，連線字串從標準輸入給 */
async function run(owner: string, ...args: string[]) {
  const child = spawn(process.execPath, [script, ...args], { stdio: 'pipe' });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
  child.stdin.on('error', () => {});
  child.stdin.end(owner);
  const code = await new Promise((ok) => { child.on('close', ok); });
  for (const s of [password, 'postgres:', 'postgresql:', HOST, String(port), 'ow_boss', 'secret-pass', 'example.com', 'neon.tech']) assert.ok(!out.includes(s), `印出了 ${s}`);
  return { code, out };
}
/** 每一張表、角色、擁有者建的東西：拒絕之後要一個字都沒變 */
const state = async (sql: postgres.Sql) => JSON.stringify([
  await sql`select oid::regclass::text, relkind from pg_class where relnamespace not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace, 'pg_toast'::regnamespace) order by 1`,
  await sql`select rolname, rolcanlogin, rolpassword from pg_authid order by 1`]);
/** 在程式裡跑一次，回傳沒過的那幾項的名稱與代碼 */
async function failed(): Promise<string[]> {
  const lines: string[] = [], ok = await verify(url(), HOST, (l) => lines.push(l));
  const bad = lines.filter((l) => l.startsWith('沒過')).map((l) => l.replace(/^沒過：([^：，]+).*（(\w+)）$/, '$1 $2'));
  assert.equal(ok, !bad.length);
  assert.equal(lines.some((l) => l.startsWith('VERIFY')), ok);
  return bad;
}

test('驗資料庫｜網址或確認的字不對：不連線就停', async () => {
  const neon = 'ep-a-1.region.aws.neon.tech', at = (host: string, query = '?sslmode=require') => `postgresql://owner:secret-pass@${host}/db${query}`;
  for (const [owner, host, code] of [
    ['', '', 'not_neon'], ['not a url', 'x', 'not_neon'], [at('db.example.com'), 'db.example.com', 'not_neon'], [at('localhost'), 'localhost', 'not_neon'], [at('neon.tech.example.com'), 'neon.tech.example.com', 'not_neon'],
    [at(`evil.example.com,${neon}`), neon, 'not_neon'], [at(neon, '?sslmode=require&host=db.example.com'), neon, 'not_neon'], [`https://${neon}/db`, neon, 'not_neon'],
    [at('ep-a-1-pooler.region.aws.neon.tech'), 'ep-a-1-pooler.region.aws.neon.tech', 'pooled'], [at(neon, ''), neon, 'no_ssl'], [at(neon, '?sslmode=disable'), neon, 'no_ssl'],
    [at(neon), '', 'confirm'], [at(neon), 'ep-a-2.region.aws.neon.tech', 'confirm'], [at(neon), 'ep-a-1', 'confirm'], [url(), 'localhost', 'confirm'],
  ] as const) await assert.rejects(verify(owner, host, () => assert.fail('開始做了')), (e) => codeOf(e) === code, `${owner} ${host}`);
  for (const args of [[], [HOST], [`--throwaway=${HOST}`, '--yes']]) {
    const { code, out } = await run(url(), ...args);
    assert.equal(code, 1);
    assert.match(out, /^沒有做：usage。/);
  }
});

test('驗資料庫｜裡面已經有東西、不是擁有者、密碼不對：什麼都不改', async () => {
  const other = connect('other');
  try {
    const refuse = async (code: string, owner = url('other')) => {
      const before = await state(other), r = await run(owner, `--throwaway=${HOST}`);
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`^沒有做：${code}。`));
      assert.equal(await state(other), before, code);
    };
    for (const [make, drop] of [
      ['create table public.notes (a int)', 'drop table public.notes'], ['create schema app authorization ow_boss', 'drop schema app'], ["create type public.mood as enum ('ok')", 'drop type public.mood'],
      ['create function public.f() returns int language sql as $$ select 1 $$', 'drop function public.f()'],
      ['create schema ow; create table ow.accounts (id int)', 'drop schema ow cascade'], ['create role ow_app nologin', 'drop role ow_app'],
      ['create table public.openwhy_verify_only (note text)', 'drop table public.openwhy_verify_only'], // 不是這支工具（擁有者）建的
    ] as const) {
      await other.unsafe(make);
      await refuse(make.includes('role') ? 'ow_in_use' : 'not_empty');
      await other.unsafe(drop);
    }
    await refuse('not_owner', url('other', 'postgres'));
    await refuse('28P01', url('other', 'ow_boss', 'secret-pass'));
  } finally { await other.end({ timeout: 1 }); }
});

test('驗資料庫｜健康的資料庫：全過、沒有秘密；同一個可以再跑一次', async () => {
  const { code, out } = await run(url(), `--throwaway=${HOST}`), lines = out.trim().split('\n');
  assert.equal(code, 0, out);
  assert.match(lines[0]!, /^網路來回 \d+ 毫秒$/);
  assert.equal(lines.at(-1), `VERIFY cases=${lines.length - 2}`);
  assert.ok(lines.slice(1, -1).every((l) => l.startsWith('過：')), out);
  for (const { relname } of await root`select relname from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'r'`) assert.ok(out.includes(`過：隔離 ${relname}：`), relname);
  assert.deepEqual(await failed(), []);
});

test('驗資料庫｜準備過的，之後拿去放別的帳號、記號不見、別的資料庫在用同樣的身分：不碰', async () => {
  const refuse = async (code: string) => {
    const before = await state(root);
    await assert.rejects(verify(url(), HOST, () => assert.fail('開始做了')), (e) => codeOf(e) === code, code);
    assert.equal(await state(root), before, code);
  };
  await root`insert into ow.accounts (email, google_sub) values ('someone@example.com', '1234567890')`;
  await refuse('real_data');
  await root`delete from ow.accounts where google_sub = '1234567890'`;
  await root`alter table public.openwhy_verify_only rename to hidden`;
  await refuse('ow_in_use');
  await root`alter table public.hidden rename to openwhy_verify_only`;
  const other = connect('other');
  try {
    await other`create table public.used ()`;
    await other`grant select on public.used to ow_app`;
    await refuse('shared');
    await other`drop table public.used`;
  } finally { await other.end({ timeout: 1 }); }
});

// ── 弄壞一條規則，就要剛好是那幾項沒過 ──
const ALL = '只有 db/*.sql 建的身分';
for (const [what, make, undo, want] of [
  ['關掉一張表的 RLS、網站多一項權限、收款讀得到表、多一個屬性、營運身分能登入、修改的政策寫反',
    'alter policy app_change on ow.interviews using (account_id <> (select ow.me())) with check (true); alter table ow.spend disable row level security; grant delete on ow.logins to ow_app; grant select (id) on ow.accounts to ow_pay; alter role ow_ops createdb; alter role ow_admin login',
    'alter policy app_change on ow.interviews using (account_id = (select ow.me())) with check (account_id = (select ow.me())); alter table ow.spend enable row level security; revoke delete on ow.logins from ow_app; revoke select (id) on ow.accounts from ow_pay; alter role ow_ops nocreatedb; alter role ow_admin nologin',
    [`${ALL} rls_off`, 'ow_app extra_right', 'ow_admin attributes', 'ow_pay extra_right', 'ow_ops attributes', 'ow_pay 經過連線池 readable', '隔離 interviews changed_other', '隔離 spend read_other', '同一場 books']],
  ['政策各壞一種：讀、加、只有改；新表忘了政策；函式開給所有人；少一項權限',
    `create policy bad on ow.spend for update to ow_app using (true) with check (true); create policy bad on ow.interviews for select to ow_app using (true); create policy bad on ow.agreements for insert to ow_app with check (true); drop policy app_read on ow.logins;
      create table ow.fresh (account_id uuid not null references ow.accounts (id), n integer not null); alter table ow.fresh owner to ow_boss; alter table ow.fresh enable row level security; grant select on ow.fresh to ow_app; create policy bad on ow.fresh using (true);
      grant execute on function ow.pay_held(uuid, timestamptz) to public; revoke select on ow.audit from ow_admin`,
    `drop policy bad on ow.spend; drop policy bad on ow.interviews; drop policy bad on ow.agreements; create policy app_read on ow.logins for select to ow_app using (account_id = (select ow.me())); drop table ow.fresh;
      revoke execute on function ow.pay_held(uuid, timestamptz) from public; grant select on ow.audit to ow_admin`,
    [`${ALL} open_to_all`, 'ow_app extra_right', 'ow_admin missing_right', '隔離 agreements added_for_other', '隔離 fresh read_other', '隔離 interviews read_other', '隔離 logins cannot_read_own', '隔離 spend changed_other', '同一個 refresh 在兩個物件同時換 did_not_wait']],
  ['做到一半斷線：說是斷線，不說改得到別人的',
    `create schema shadow; grant usage on schema shadow to public; create function shadow.cut() returns boolean language plpgsql as $$ begin raise exception using errcode = '57P01'; end $$; alter policy app_change on ow.interviews using (case when (select ow.me()) is null then shadow.cut() else account_id = (select ow.me()) end)`,
    'alter policy app_change on ow.interviews using (account_id = (select ow.me())); drop schema shadow cascade',
    ['隔離 interviews 57P01']],
  ['鎖不見了：每一把都拿得到',
    'create schema shadow; grant usage on schema shadow to public; create function shadow.pg_advisory_xact_lock(bigint) returns void language sql as $$ select $$; alter database ow set search_path = shadow, pg_catalog',
    'alter database ow reset search_path; drop schema shadow cascade',
    ['最後一場 did_not_wait', '同一場 did_not_wait', '拿著鎖的交易做到一半斷線 did_not_wait']],
  ['鎖跟著連線、不跟著交易：在連線池裡會一直占著',
    'create schema shadow; grant usage on schema shadow to public; create function shadow.pg_advisory_xact_lock(bigint) returns void language sql set lock_timeout = 500 as $$ select pg_catalog.pg_advisory_lock($1) $$; alter database ow set search_path = shadow, pg_catalog',
    'alter database ow reset search_path; drop schema shadow cascade', ['最後一場 opened', '同一場 unavailable']],
  ['作廢舊的 refresh 沒寫進去；連線一開始就帶著身分；刪除帳號少刪一張表',
    `alter database ow set app.me = '00000000-0000-4000-8000-000000000000'; create function ow.undo() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$ begin new.revoked_at := null; return new; end $$; revoke all on function ow.undo() from public; create trigger undo before update on ow.logins for each row execute function ow.undo();
      alter table ow.interviews drop constraint interviews_account_id_fkey; create function ow.keep() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$ begin return null; end $$; revoke all on function ow.keep() from public; create trigger keep before delete on ow.interviews for each row execute function ow.keep()`,
    'alter database ow reset app.me; drop function ow.undo() cascade; drop function ow.keep() cascade; delete from ow.interviews i where not exists (select 1 from ow.accounts a where a.id = i.account_id); alter table ow.interviews add constraint interviews_account_id_fkey foreign key (account_id) references ow.accounts (id)',
    ['同一個 refresh 在兩個物件同時換 winners', '刪除帳號和扣場同時 left_behind', '刪除帳號和扣場同時 left_behind', '身分只到交易結束 leaked']],
] as [string, string, string, string[]][]) test(`驗資料庫｜抓得到：${what}`, async () => {
  await root.unsafe(make);
  try {
    assert.deepEqual(await failed(), want);
  } finally { await root.unsafe(undo); }
});
