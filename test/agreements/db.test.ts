// 同意的紀錄在資料庫那一半：誰能做什麼（用 ow_app 自己的登入直接下 SQL）、只加不改、新舊程式與新舊資料表、回復。寫功能的人不能改 test/agreements。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { IN_FORCE } from '../contract/signin.ts';
import { isCode, type Person, type World } from '../join/kit.ts';
import { BEFORE, FILE, KINDS, OLD, agree, agrees, asBoss, check, kept, pairs, put, sqlFile, traces, undo, wipe } from './kit.ts';

type Tx = postgres.TransactionSql;
const made = () => randomBytes(32).toString('base64url');
/** 要被資料庫用這個代碼擋下；表不存在、寫錯字不算 */
const refused = (code: string | RegExp, p: PromiseLike<unknown>, what: string) => assert.rejects(async () => { await p; }, (e: any) => {
  if (typeof code === 'string') assert.equal(e.code, code, `${what}：${e.message}`); else assert.match(String(e.code), code, `${what}：${e.message}`);
  return true;
}, what);
const NO = '42501', RAISED = /^(P0001|23\d{3}|42501|0A000|55000)$/;
/** ow_app 自己的登入，每次一個交易；me 是 app.me，null＝沒設 */
async function site(w: World, f: (as: <T>(me: string | null, work: (tx: Tx) => Promise<T>) => Promise<T>) => Promise<void>) {
  await kept(w);
  const sql = postgres(w.db.url, { max: 2, onnotice: () => {} });
  try {
    await f((me, work) => sql.begin(async (tx) => { if (me !== null) await tx`select set_config('app.me', ${me}, true)`; return work(tx); }) as Promise<any>);
  } finally { await sql.end({ timeout: 2 }); }
}
const add = (tx: Tx, id: string, v = { privacy: made(), terms: made() }) => tx`insert into ow.agreements (account_id, privacy, terms) values (${id}, ${v.privacy}, ${v.terms})`;

// ── 權限 ──
check('權限：ow_app 只能讀整列、新增帳號與兩個版本（時間不行）；其他身分與所有人什麼都不能', async (w) => {
  await kept(w);
  const columns = (await w.root`select attname from pg_attribute where attrelid = 'ow.agreements'::regclass and attnum > 0 and not attisdropped order by attnum`).map((r) => r.attname as string);
  assert.ok(['account_id', 'privacy', 'terms', 'created_at'].every((c) => columns.includes(c)), columns.join());
  const RIGHTS = ['select', 'insert', 'update', 'references'], can = async (role: string) => {
    const [t] = await w.root`select ${w.root.unsafe([...RIGHTS, 'delete', 'truncate', 'trigger', 'maintain'].map((r) => `has_table_privilege('${role}', 'ow.agreements', '${r}') as "${r}"`).join(', '))}`;
    const cols = await w.root`select a.attname as name, ${w.root.unsafe(RIGHTS.map((r) => `has_column_privilege('${role}', a.attrelid, a.attnum, '${r}') as "${r}"`).join(', '))} from pg_attribute a where a.attrelid = 'ow.agreements'::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`;
    return { table: Object.keys(t!).filter((k) => t![k]), columns: Object.fromEntries(RIGHTS.map((r) => [r, cols.filter((c) => c[r]).map((c) => c.name).sort()])) };
  };
  const none = { table: [], columns: { select: [], insert: [], update: [], references: [] } };
  const app = await can('ow_app');
  assert.deepEqual([app.table.filter((r) => r !== 'select'), app.columns], [[], { ...none.columns, select: [...columns].sort(), insert: ['account_id', 'privacy', 'terms'] }]);
  for (const role of ['ow_admin', 'ow_pay', 'ow_ops', 'public']) assert.deepEqual(await can(role), none, role);
  const [t] = await w.root`select relrowsecurity as rls, pg_get_userbyid(relowner) as owner from pg_class where oid = 'ow.agreements'::regclass`;
  assert.deepEqual({ ...t }, { rls: true, owner: 'ow_boss' });
});
check('直接下 SQL（ow_app）：只看得到、加得了自己的；沒有身分什麼都沒有；改、刪、清空、指定時間都不行', async (w) => {
  const a = await w.signIn(), b = await w.signIn(), before = await kept(w);
  assert.equal(before.length, 2);
  await site(w, async (as) => {
    for (const [me, want] of [[a.id, [a.id]], [b.id, [b.id]], [null, []], ['', []], [randomUUID(), []]] as const)
      assert.deepEqual((await as(me, (tx) => tx`select account_id from ow.agreements`)).map((r) => r.account_id), want, `讀：${me}`);
    assert.equal((await as(a.id, (tx) => tx`select 1 from ow.agreements where account_id = ${b.id}`)).length, 0);
    await refused(NO, as(a.id, (tx) => add(tx, b.id)), '加給別人');
    await refused(NO, as(null, (tx) => add(tx, a.id)), '沒有身分就加');
    await refused(NO, as(a.id, (tx) => tx`insert into ow.agreements (account_id, privacy, terms, created_at) values (${a.id}, ${made()}, ${made()}, '2020-01-01')`), '自己說時間');
    for (const who of [a.id, b.id]) for (const set of ['privacy = privacy', "created_at = '2020-01-01'", 'account_id = account_id']) await refused(NO, as(who, (tx) => tx.unsafe(`update ow.agreements set ${set}`)), `改 ${set}`);
    await refused(NO, as(a.id, (tx) => tx`delete from ow.agreements where account_id = ${a.id}`), '刪');
    await refused(NO, as(a.id, (tx) => tx`truncate ow.agreements`), '清空');
    await refused(NO, as(a.id, (tx) => tx`alter table ow.agreements disable row level security`), '關掉隔離');
    await refused('23505', as(a.id, (tx) => add(tx, a.id, IN_FORCE)), '同一組第二次');
    assert.equal((await as(a.id, (tx) => tx`insert into ow.agreements (account_id, privacy, terms) values (${a.id}, ${IN_FORCE.privacy}, ${IN_FORCE.terms}) on conflict do nothing`)).count, 0);
  });
  assert.deepEqual(await kept(w), before);
});
check('格式由資料庫限定：兩個版本都要剛好 43 個 base64url 的字，一個都不能空', async (w) => {
  const p = await w.signIn(undefined, false), good = made();
  await site(w, async (as) => {
    for (const bad of ['', good.slice(1), `${good}A`, `${good}\n`, `${good.slice(0, 42)}+`, `${good.slice(0, 42)}=`, `${good.slice(0, 42)} `, '版'.repeat(43)])
      for (const v of [{ privacy: bad, terms: good }, { privacy: good, terms: bad }]) await refused(/^(23514|22001)$/, as(p.id, (tx) => add(tx, p.id, v)), JSON.stringify(v));
    for (const v of [{ privacy: null, terms: good }, { privacy: good, terms: null }]) await refused(/^235(02|14)$/, as(p.id, (tx) => add(tx, p.id, v as any)), '空的');
  });
  assert.deepEqual(await kept(w), []);
});
check('只加不改：資料庫擁有者與超級使用者也改不了、刪不掉、清不空；直接刪帳號那一列也不會連帶刪掉', async (w) => {
  const p = await w.signIn(), before = await kept(w);
  assert.equal(before.length, 1);
  for (const [what, sql] of [
    ['改版本', `update ow.agreements set privacy = '${made()}'`], ['改時間', 'update ow.agreements set created_at = now()'], ['換帳號', 'update ow.agreements set account_id = account_id'], ['刪', 'delete from ow.agreements'], ['清空', 'truncate ow.agreements'],
    ['刪帳號那一列', `delete from ow.accounts where id = '${p.id}'`],
  ] as const) {
    await refused(RAISED, asBoss(w, sql), `擁有者${what}`);
    await refused(RAISED, w.root.unsafe(sql), `超級使用者${what}`);
  }
  assert.deepEqual(await kept(w), before);
});
check('ow.delete_account()：自己的全部刪掉，別人的一列都不動；之後同意的紀錄還是刪不掉', async (w) => {
  const a = await w.signIn(), b = await w.signIn();
  await agrees(w, a, OLD);
  const theirs = await kept(w, b);
  await site(w, async (as) => {
    await as(a.id, async (tx) => {
      await tx`select ow.delete_account()`;
      await refused(NO, tx.savepoint((s) => s`delete from ow.agreements`), '刪完自己的帳號，順手刪別人的');
    });
  });
  assert.deepEqual(await kept(w), theirs);
  await refused(RAISED, asBoss(w, 'delete from ow.agreements'), '擁有者刪');
});

// ── 新舊程式、新舊資料表 ──
/** 一個資料庫的 ow 長什麼樣子：欄位、限制、索引、權限、規則、觸發器、函式的原文與權限 */
const shape = async (sql: postgres.Sql) => (await sql`
  select 'column ' || c.relname || '.' || a.attname as k, format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || ' ' || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(a.attacl) x), '') as v
    from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where c.relnamespace = 'ow'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
  union all select 'relation ' || relname, relkind::text || ' ' || relrowsecurity || ' ' || relforcerowsecurity || ' ' || pg_get_userbyid(relowner) || ' ' || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(relacl) x), '') from pg_class where relnamespace = 'ow'::regnamespace
  union all select 'constraint ' || conrelid::regclass || '.' || conname, pg_get_constraintdef(oid) from pg_constraint where connamespace = 'ow'::regnamespace
  union all select 'index ' || indexname, indexdef from pg_indexes where schemaname = 'ow'
  union all select 'policy ' || tablename || '.' || policyname, permissive || roles::text || cmd || coalesce(qual, '') || coalesce(with_check, '') from pg_policies where schemaname = 'ow'
  union all select 'trigger ' || tgrelid::regclass || '.' || tgname, pg_get_triggerdef(oid) || tgenabled::text from pg_trigger where not tgisinternal
  union all select 'function ' || oid::regprocedure, pg_get_functiondef(oid) || pg_get_userbyid(proowner) || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(proacl) x), '') from pg_proc where pronamespace = 'ow'::regnamespace
  union all select 'schema ' || nspname, coalesce((select string_agg(x::text, ',' order by x::text) from unnest(nspacl) x), '') from pg_namespace where nspname = 'ow'
  order by 1, 2`).map((r) => `${r.k} ＝ ${r.v}`);
/** 只套用到 0003 的資料庫長什麼樣子 */
async function before(w: World): Promise<string[]> {
  const name = `ow_before_${randomBytes(4).toString('hex')}`, at = w.root.options;
  await w.root.unsafe(`create database ${name} owner ow_boss`);
  const sql = postgres({ host: at.host[0]!, port: at.port[0]!, user: at.user, password: at.pass as string, database: name, max: 1, onnotice: () => {} });
  try {
    // 身分是整台共用的，已經有了
    for (const f of BEFORE) { const text = (await sqlFile(f)).replace(/^create role .*;$/gm, ''); await sql.begin(async (x) => { await x`set local role ow_boss`; await x.unsafe(text); }); }
    return await shape(sql);
  } finally {
    await sql.end({ timeout: 2 });
    await w.root.unsafe(`drop database ${name} with (force)`);
  }
}
check('0004 只加同意的紀錄、只換 ow.delete_account：其他的表、權限、函式一個字都不變；回復後和 0003 完全一樣，再套用也行', async (w) => {
  await kept(w);
  const old = await before(w), now = await shape(w.root), mine = (l: string) => /agreements/.test(l.split(' ＝ ')[0]!), deleting = (l: string) => l.startsWith('function ow.delete_account()');
  assert.ok(old.length > 100 && old.some(deleting), '對照組');
  // 觸發器的函式名稱不限，所以多出來的函式只看是不是只給那張表用
  const extra = now.filter((l) => !old.includes(l) && !mine(l) && !deleting(l)), helpers = (await w.root`select distinct tgfoid::regprocedure::text as f from pg_trigger where tgrelid = 'ow.agreements'::regclass and not tgisinternal`).map((r) => `function ${r.f} ＝`);
  assert.deepEqual(extra.filter((l) => !helpers.some((h) => l.startsWith(h))), [], '多了或改了別的');
  assert.deepEqual(old.filter((l) => !now.includes(l) && !deleting(l)), [], '少了或改了別的');
  await undo(w);
  assert.deepEqual(await shape(w.root), old);
  await asBoss(w, await sqlFile(FILE));
  assert.deepEqual(await shape(w.root), now);
  const p = await w.signIn(undefined, false);
  await agrees(w, p);
  assert.equal((await put(w, p)).status, 200);
});
check('回復：已經有任何一筆同意就拒絕，什麼都不動，刪除帳號照樣會刪掉紀錄', async (w) => {
  const p = await w.signIn(), rows = await kept(w), now = await shape(w.root), text = await sqlFile(`rollback/${FILE}`);
  assert.equal(rows.length, 1);
  await refused('P0001', asBoss(w, text), '有紀錄還是回復了');
  // 更早的也要跟著拒絕：少了這張表的 ow.delete_account 會讓同意過的人刪不了帳號
  for (const older of ['0003_ops.sql', '0002_pay.sql']) await refused('P0001', asBoss(w, await sqlFile(`rollback/${older}`)), `0004 還在，${older} 卻回復了`);
  assert.deepEqual([await kept(w), await shape(w.root)], [rows, now]);
  assert.equal((await w.api('DELETE', '/v1/me', p.t, { confirm: p.user.email })).status, 204);
  assert.deepEqual(await kept(w), []);
  await asBoss(w, text);
  assert.equal((await w.root`select to_regclass('ow.agreements') as t`)[0]!.t, null);
});
check('新程式遇到還沒套用 0004 的資料庫：同意與開新的一場回 503，不會不問就開；其他照常；補套用後馬上能用，不用重新部署', async (w) => {
  const make = async () => { const p = await w.signIn(); return { p, id: await w.open(p, 'practice') }; };
  const { p, id } = await make(), gone = await w.signIn(undefined, false);
  await w.credits(p, 1);
  await wipe(w);
  await undo(w);
  w.objects.restart();
  const had = await traces(w, p);
  for (const who of [p, gone]) {
    isCode(await agree(w, who), 503, 'unavailable');
    for (const kind of KINDS) isCode(await put(w, who, kind), 503, 'unavailable');
  }
  assert.deepEqual([await traces(w, p), await traces(w, gone)], [had, { interviews: 0, credits: 0, object: 0 }]);
  // 內容不對、沒登入的照舊
  isCode(await agree(w, p, {}), 400, 'bad_request');
  isCode(await w.api('POST', '/v1/agreements', null, IN_FORCE), 401, 'signed_out');
  assert.equal(await w.left(p), 1);
  assert.match(await w.answer(p, id), /ANSWER-TEXT/);
  await w.settled();
  assert.equal((await w.api('POST', `/v1/interviews/${id}/end`, p.t)).status, 200);
  await w.scheduled();
  assert.equal((await w.order(await w.paid(p))).status, 'paid');
  assert.equal((await w.api('DELETE', '/v1/me', gone.t, { confirm: gone.user.email })).status, 204);
  await asBoss(w, await sqlFile(FILE));
  await agrees(w, p);
  assert.equal((await put(w, p)).status, 200);
});
check('舊程式遇到 0004：登入、開場（不問同意）、扣場、結束、記費用、刪除帳號的 SQL 照常，刪除也刪掉同意的紀錄', async (w) => {
  const a = await w.signIn(), b = await w.signIn(undefined, false);
  await site(w, async (as) => {
    /** 舊程式做的事，照它的先後；它不知道有同意這張表 */
    const old = async (p: Person) => {
      const [me] = await as(null, (tx) => tx`select * from ow.sign_in(${p.user.sub}, ${p.user.email})`), id = randomUUID();
      assert.deepEqual([me!.id, me!.disabled_at], [p.id, null]);
      await as(p.id, (tx) => tx`insert into ow.logins (account_id, refresh_hash, family) values (${p.id}, ${`hash-${id}`}, ${randomUUID()})`);
      await as(p.id, async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`quota:${p.id}`}, 0))`;
        for (const kind of KINDS) await tx`insert into ow.interviews (id, account_id, kind, started_at) values (${kind === 'interview' ? id : randomUUID()}, ${p.id}, ${kind}, now())`;
      });
      await w.credits(p, 1);
      await as(p.id, async (tx) => {
        await tx`insert into ow.credits (account_id, delta, interview_id) values (${p.id}, -1, ${id})`;
        await tx`update ow.interviews set charged_at = now(), ended_at = now() where account_id = ${p.id} and id = ${id}`;
        await tx`insert into ow.audit (account_id, action) values (${p.id}, 'charge')`;
        await tx`insert into ow.spend (account_id, day, micros) values (${p.id}, '2027-01-05', 10)`;
      });
    };
    await old(a);
    await old(b);
    assert.deepEqual([(await pairs(w, a)).length, (await pairs(w, b)).length], [1, 0]);
    for (const p of [a, b]) await as(p.id, async (tx) => { await tx`select ow.delete_account()`; });
  });
  assert.deepEqual([await kept(w), (await w.root`select 1 from ow.accounts`).length, (await w.root`select 1 from ow.interviews`).length], [[], 0, 0]);
});
