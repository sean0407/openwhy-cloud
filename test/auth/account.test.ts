// 資料隔離（每張表、每個動作，從資料庫目錄列出）與刪除帳號
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { AUTH_STATE_MS } from '../../src/contract.ts';
import { isError, sleep } from '../contract/harness.ts';
import { ADMIN_KEY, bearer, check, code, exchange, login, logout, newUser, refresh, retry, tokens, who, type GoogleUser, type RealHarness, type Tokens } from './real.ts';

type Table = { name: string; relation: string; owner: string | null; rights: boolean };
type Column = { name: string; type: string; needed: boolean; fixed: boolean };
type Person = { id: string; user: GoogleUser; t: Tokens };

const person = async (h: RealHarness): Promise<Person> => {
  const user = newUser(), t = await login(h, user);
  return { user, t, id: (await who(h, t.access))!.id };
};

/** 所有的表和 view，不限 schema。owner：哪一欄是帳號；rights：網站帳號對它有沒有任何權限 */
const tables = (h: RealHarness) => h.root<Table[]>`
  select case n.nspname when 'ow' then c.relname else n.nspname || '.' || c.relname end as name, c.oid::regclass::text as relation,
    case when c.oid = 'ow.accounts'::regclass then 'id' else (select a.attname from pg_attribute a where a.attrelid = c.oid and a.attname = 'account_id') end as owner,
    has_schema_privilege('ow_app', n.oid, 'usage') and (has_table_privilege('ow_app', c.oid, 'select, insert, update, delete, truncate, references, trigger')
      or has_any_column_privilege('ow_app', c.oid, 'select, insert, update, references')) as rights
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname <> 'information_schema' and not starts_with(n.nspname, 'pg_') order by 1`;
const columns = (h: RealHarness, t: Table) => h.root<Column[]>`
  select a.attname as name, format_type(a.atttypid, null) as type, a.attnotnull and not a.atthasdef and a.attidentity = '' as needed,
    a.attidentity = 'a' or a.attgenerated <> '' as fixed
  from pg_attribute a where a.attrelid = ${t.relation}::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`;

/** 新表的必填欄位照型別自動填；有額外限制（例如只收幾種值）的才要寫在這裡 */
const SAMPLE: Record<string, Record<string, unknown>> = {
  interviews: { kind: 'interview' }, credits: { delta: 5 }, audit: { action: 'login' }, pay_links: { kind: 'ticket' },
};
/** 長度或格式有限制、每次又要不同的 */
const FRESH: Record<string, Record<string, () => unknown>> = {
  pay_links: { hash: () => randomBytes(32).toString('base64url') }, agreements: { privacy: () => randomBytes(32).toString('base64url'), terms: () => randomBytes(32).toString('base64url') },
};
const byType: Record<string, () => unknown> = {
  uuid: randomUUID, text: () => `sample-${randomUUID()}`, 'character varying': () => `sample-${randomUUID()}`, date: () => '2027-01-05',
  'timestamp with time zone': () => '2027-01-05T00:00:00Z', boolean: () => false, smallint: () => 1, integer: () => 1, bigint: () => 1, numeric: () => 1, jsonb: () => ({}),
};
async function insertion(h: RealHarness, t: Table, owner: string | null) {
  const row: Record<string, unknown> = { [t.owner!]: owner };
  for (const c of await columns(h, t)) {
    if (!c.needed || c.name === t.owner) continue;
    row[c.name] = SAMPLE[t.name]?.[c.name] ?? FRESH[t.name]?.[c.name]?.() ?? byType[c.type]?.();
    assert.notEqual(row[c.name], undefined, `${t.name}.${c.name}（${c.type}）不知道怎麼填，請在 SAMPLE 加一筆`);
  }
  const names = Object.keys(row);
  return { text: `insert into ${t.relation} (${names.map((n) => `"${n}"`).join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})`, values: Object.values(row) };
}
/** 每一張有帳號欄的表都替這個人放一列 */
async function fill(h: RealHarness, p: Person) {
  for (const t of await tables(h)) {
    if (!t.owner || t.name === 'accounts') continue;
    const { text, values } = await insertion(h, t, p.id);
    await h.root.unsafe(text, values as never[]).catch((e: Error) => assert.fail(`${t.name} 自動放不進範例資料，請在 SAMPLE 加一筆：${e.message}`));
  }
}

class Undo extends Error {}
type Result = { code?: string; count: number; rows: Record<string, unknown>[] };
/** 用後端自己的方式（withAccount）以這個帳號做一件事，做完一定退回 */
async function attempt(h: RealHarness, me: string, text: string, values: unknown[] = []): Promise<Result> {
  let done: Result = { count: 0, rows: [] };
  try {
    await h.withAccount(h.env, me, async (tx) => {
      const r = await tx.unsafe(text, values);
      done = { count: r.count, rows: [...r] };
      throw new Undo();
    });
  } catch (e) {
    if (e instanceof Undo) return done;
    const { code } = e as { code?: string };
    if (!code) throw e;
    return { ...done, code };
  }
  throw new Error('withAccount 把錯誤吃掉了');
}
const DENIED = '42501';

/** me 對 other 的資料：每張表、每個動作都做不到 */
async function isolated(h: RealHarness, me: Person, other: Person) {
  const before = await h.rows();
  for (const t of await tables(h)) {
    if (!t.owner) {
      assert.ok(!t.rights, `${t.name}：沒有 account_id，網站帳號就不能有任何權限`);
      continue;
    }
    const owned = async (id: string) => Number((await h.root.unsafe(`select count(*) as n from ${t.relation} where "${t.owner}" = $1`, [id]))[0]!.n);
    const mine = await owned(me.id);
    assert.ok(mine > 0 && await owned(other.id) > 0, `${t.name}：兩個人都要有資料才測得出來`);
    /** 只能是「沒有權限」，或最多碰到 max 列 */
    const only = (r: Result, max: number, what: string) =>
      assert.ok(r.code === DENIED || (r.code === undefined && r.count <= max), `${t.name}：${what}（${r.code ?? `${r.count} 列`}）`);

    const all = await attempt(h, me.id, `select "${t.owner}" as owner, x::text as line from ${t.relation} x`);
    only(all, mine, '讀到別人的列');
    if (!all.code) assert.equal(all.count, mine, `${t.name}：讀不到自己的列`);
    for (const r of all.rows) {
      assert.equal(r.owner, me.id, `${t.name}：讀到別人的列`);
      assert.ok(!(r.line as string).includes(other.id) && !(r.line as string).includes(other.user.email), `${t.name}：自己的列裡有別人的資料`);
    }
    only(await attempt(h, me.id, `select 1 from ${t.relation} where "${t.owner}" = $1`, [other.id]), 0, '指名讀到別人的列');

    for (const c of await columns(h, t)) {
      if (c.fixed) continue; // 資料庫自己產生的欄位，誰都改不了
      const same = `update ${t.relation} set "${c.name}" = "${c.name}"`;
      only(await attempt(h, me.id, same), mine, `不指名時改到別人的 ${c.name}`);
      only(await attempt(h, me.id, `${same} where "${t.owner}" = $1`, [other.id]), 0, `改到別人的 ${c.name}`);
    }
    only(await attempt(h, me.id, `update ${t.relation} set "${t.owner}" = $1`, [other.id]), 0, '把自己的列塞給別人');
    only(await attempt(h, me.id, `delete from ${t.relation}`), mine, '不指名時刪到別人的列');
    only(await attempt(h, me.id, `delete from ${t.relation} where "${t.owner}" = $1`, [other.id]), 0, '刪到別人的列');
    assert.equal((await attempt(h, me.id, `truncate ${t.relation} cascade`)).code, DENIED, `${t.name}：能整張清空`);

    for (const [whose, id] of [['別人', other.id], ['沒有主人', null]] as const) {
      const { text, values } = await insertion(h, t, id);
      assert.equal((await attempt(h, me.id, text, values)).code, DENIED, `${t.name}：新增得了${whose}的列`);
    }
  }
  assert.deepEqual(await h.rows(), before, '有資料被改掉了');
}

const two = async (h: RealHarness) => {
  const a = await person(h), b = await person(h);
  await fill(h, a);
  await fill(h, b);
  return [a, b] as const;
};

// ── 隔離 ──
check('隔離：兩個登入的帳號，每張表、每個動作都碰不到對方（表從資料庫目錄列出）', async (h) => {
  const [a, b] = await two(h), names = (await tables(h)).map((t) => t.name);
  for (const t of ['accounts', 'logins', 'interviews', 'credits', 'spend', 'orders', 'audit']) assert.ok(names.includes(t), `目錄裡沒有 ${t}`);
  await isolated(h, a, b);
  await isolated(h, b, a);
});

const NEW_TABLE = 'create table ow.probe (id uuid primary key default gen_random_uuid(), account_id uuid not null references ow.accounts (id), note text not null, at date not null)';
const RLS = 'alter table ow.probe enable row level security';
const OWN = 'account_id = (select ow.me())';
check('隔離的檢查本身：以後新增的表自動納入，做對的會過', async (h) => {
  for (const sql of [NEW_TABLE, RLS, 'grant select, insert, update, delete on ow.probe to ow_app', `create policy p on ow.probe to ow_app using (${OWN}) with check (${OWN})`]) await h.root.unsafe(sql);
  await isolated(h, ...await two(h));
});
for (const [name, sqls] of Object.entries({
  忘了開RLS: [NEW_TABLE, 'grant select on ow.probe to ow_app'],
  讀的規則放行所有人: [NEW_TABLE, RLS, 'grant select on ow.probe to ow_app', 'create policy p on ow.probe for select to ow_app using (true)'],
  新增時沒檢查是誰的: [NEW_TABLE, RLS, 'grant insert on ow.probe to ow_app', 'create policy p on ow.probe for insert to ow_app with check (true)'],
  可以把列改給別人: [NEW_TABLE, RLS, 'grant select, update on ow.probe to ow_app', `create policy p on ow.probe to ow_app using (${OWN}) with check (true)`],
  沒有帳號欄卻開放讀取: ['create table ow.probe (note text)', 'grant select on ow.probe to ow_app'],
  view用擁有者的權限: ['create view ow.probe as select id, email from ow.accounts', 'grant select on ow.probe to ow_app'],
  放在別的schema: ['create schema extra', 'grant usage on schema extra to ow_app', NEW_TABLE.replace('ow.probe', 'extra.probe'), 'grant select on extra.probe to ow_app'],
})) {
  check(`隔離的檢查本身：新增的表「${name}」會被抓到`, async (h) => {
    for (const sql of sqls) await h.root.unsafe(sql);
    const [a, b] = await two(h);
    await assert.rejects(isolated(h, a, b), /probe：/);
  });
}

check('withAccount：用的是 ow_app，同時交錯、出錯之後都不會用到別人的身分', async (h) => {
  const people = [await person(h), await person(h), await person(h)];
  h.jitter(2);
  await Promise.all(Array.from({ length: 45 }, async (_, i) => {
    const p = people[i % 3]!, fails = i % 5 === 0;
    const work = h.withAccount(h.env, p.id, async (tx) => {
      const [one] = await tx`select current_user as who, session_user as origin, (select ow.me()) as me`;
      await sleep(Math.random() * 3);
      const ids = (await tx`select id from ow.accounts`).map((r: { id: string }) => r.id);
      assert.deepEqual([one.who, one.origin, one.me, ids], ['ow_app', 'ow_app', p.id, [p.id]]);
      if (fails) throw new Error('故意失敗');
      return p.id;
    });
    if (fails) await assert.rejects(work, /故意失敗/);
    else assert.equal(await work, p.id);
  }));
});

check('withAccount：失敗整個退回；帳號編號不是 uuid 就不執行', async (h) => {
  const a = await person(h), before = await h.rows();
  await assert.rejects(h.withAccount(h.env, a.id, async (tx) => {
    await tx`insert into ow.interviews (id, account_id, kind) values (${randomUUID()}, ${a.id}, 'prep')`;
    throw new Error('故意失敗');
  }), /故意失敗/);
  let ran = false;
  for (const id of ['', 'not-a-uuid', `${a.id}' or true --`, undefined as never, null as never]) {
    await assert.rejects((async () => h.withAccount(h.env, id, async () => { ran = true; }))());
  }
  assert.equal(ran, false);
  assert.deepEqual(await h.rows(), before);
});

check('隔離：拿別人的帳號編號拼自己的憑證，認不出任何人，也不會把人登出', async (h) => {
  const a = await person(h), b = await person(h);
  for (const kind of ['access', 'refresh'] as const) {
    const x = a.t[kind], y = b.t[kind], parts = x.split('.');
    const mixed = parts.length > 1 ? [parts[0], ...y.split('.').slice(1)].join('.') : x.slice(0, 20) + y.slice(20);
    assert.equal(await who(h, mixed), null);
    await isError(await refresh(h, mixed), 'signed_out');
  }
  assert.ok(await who(h, a.t.access) && await who(h, b.t.access));
  await tokens(await refresh(h, a.t.refresh));
});

// ── 刪除帳號 ──
const erase = (h: RealHarness, p: Person, confirm: unknown = p.user.email) => h.handle(bearer(p.t.access, 'DELETE', '/v1/me', { confirm }));
/** 刪除後可以留下的列，和那些列可以有值的欄位。沒列到的表一列都不能留；付款加欄位時，依法要留的寫在這裡 */
const KEPT: Record<string, string[]> = {
  orders: ['id', 'created_at', 'trade_no', 'amount', 'status', 'carrier', 'ecpay_no', 'auth_no', 'paid_at', 'refund_at', 'refunded_at', 'auth_bad_at', 'auth_by_hand', 'tried_at', 'tries', 'closings'],
  audit: ['id', 'action', 'created_at'], deleted_spend: ['day', 'micros'],
};

check('刪除帳號：每張表都查不到，只留規定的欄位；別人的一個字都沒變', async (h) => {
  const [a, b] = await two(h), all = (await tables(h)).filter((t) => t.owner || KEPT[t.name]);
  const lines = async (t: Table, id?: string) => (await h.root.unsafe(`select to_jsonb(x)::text as j from ${t.relation} x`)).map((r) => r.j as string).filter((l) => id === undefined || l.includes(id));
  const theirs = new Map<string, string[]>();
  /** 這個人在資料庫裡出現過的每一個編號與文字；付款紀錄自己的編號依法要留，不算 */
  const traces = new Set([a.id, a.user.sub, a.user.email]);
  for (const t of all) {
    theirs.set(t.name, await lines(t, b.id));
    if (t.name === 'orders') continue;
    for (const l of await lines(t, a.id)) {
      for (const v of Object.values(JSON.parse(l) as object)) if (typeof v === 'string' && v.length >= 20 && !/^\d{4}-\d\d-\d\dT/.test(v)) traces.add(v);
    }
  }
  assert.ok(traces.size >= 6, `對照組：每張表的編號都有收進來 ${traces.size}`);
  for (const name of ['pay_links', 'pay_barcode_checks']) {
    const t = all.find((x) => x.name === name);
    assert.ok(t && (await lines(t, a.id)).length, `對照組：${name} 有這個人的列，刪除後要清掉`);
  }
  assert.equal((await erase(h, a)).status, 204);
  assert.equal(await who(h, a.t.access), null);
  await isError(await h.handle(bearer(a.t.access)), 'signed_out');
  await isError(await refresh(h, a.t.refresh), 'signed_out');

  const dump = await h.dump();
  for (const v of traces) assert.ok(!dump.includes(v), `還查得到 ${v}`);
  for (const t of all) {
    assert.deepEqual(await lines(t, b.id), theirs.get(t.name), `${t.name}：動到別人的列`);
    for (const l of (await lines(t)).filter((x) => !x.includes(b.id))) {
      assert.ok(KEPT[t.name], `${t.name}：不能留下任何列`);
      const extra = Object.entries(JSON.parse(l) as object).filter(([k, v]) => v !== null && !KEPT[t.name]!.includes(k)).map(([k]) => k);
      assert.deepEqual(extra, [], `${t.name}：留了規定以外的欄位`);
    }
  }
  assert.deepEqual((await h.root`select action from ow.audit where account_id is null`).map((r) => r.action), ['delete']);
  assert.equal((await h.root`select 1 from ow.orders where account_id is null`).length, 1, '付款紀錄依法要留');
  assert.ok(await who(h, b.t.access));
});

check('刪除帳號：10 分鐘後 storage 什麼都不留（連加鹽的雜湊也沒有）', async (h, time) => {
  const a = await person(h);
  await code(h, a.user); // 還沒用的登入碼
  assert.equal((await erase(h, a)).status, 204);
  time.advance(AUTH_STATE_MS + 1000);
  await h.flush();
  assert.equal(h.storage(), '');
});

check('刪除帳號：confirm 不是自己的 email 就不刪，寫別人的也不行', async (h) => {
  const a = await person(h), b = await person(h), before = await h.rows();
  for (const confirm of [null, '', true, {}, [a.user.email], b.user.email, `${a.user.email} `, a.id]) await isError(await erase(h, a, confirm), 'bad_request');
  await isError(await h.handle(bearer(a.t.access, 'DELETE', '/v1/me', {})), 'bad_request');
  await isError(await h.handle(bearer('not-a-token', 'DELETE', '/v1/me', { confirm: a.user.email })), 'signed_out');
  assert.deepEqual(await h.rows(), before);
  assert.ok(await who(h, a.t.access) && await who(h, b.t.access));
});

check('刪除帳號：資料庫連不上回 503，什麼都沒少、還登入著，恢復後重試就成功', async (h) => {
  const a = await person(h), before = await h.rows();
  h.db.mode('error');
  await isError(await erase(h, a), 'unavailable');
  h.db.mode('ok');
  assert.deepEqual(await h.rows(), before);
  assert.ok(await who(h, a.t.access));
  assert.equal((await retry(() => erase(h, a))).status, 204);
  assert.deepEqual((await h.rows()).accounts, []);
});

check('刪除帳號：同時按好幾次，只留一筆刪除紀錄，回應只會是 204 或 401', async (h) => {
  h.jitter(3);
  const a = await person(h), all = await Promise.all(Array.from({ length: 6 }, () => erase(h, a)));
  assert.ok(all.some((r) => r.status === 204));
  for (const r of all) if (r.status !== 204) await isError(r, 'signed_out');
  assert.deepEqual(await h.audit(), [{ account: null, action: 'delete' }]);
});

check('刪除帳號和換碼、refresh、登出同時發生：都做完之後帳號和資料都不在，拿到的憑證也不能用', async (h) => {
  for (let i = 0; i < 40; i++) {
    // 一半輪次是資料庫快、物件之間慢：剛提交的登入可能比刪除還晚送到帳號物件
    if (i % 2) h.jitter(4); else h.jitter(0, 40);
    const a = await person(h), c = await code(h, a.user), other = await login(h, a.user);
    const [swap, next, out] = await Promise.all([
      sleep(i % 2 ? i % 4 : Math.random() * 40).then(() => exchange(h, c)),
      sleep((i * 3) % 5).then(() => refresh(h, a.t.refresh)),
      sleep((i * 2) % 5).then(() => logout(h, other.access)),
      sleep(i % 3).then(() => h.remove(a.id)),
    ]);
    if (swap.status !== 200) await isError(swap, 'bad_request');
    if (next.status !== 200) await isError(next, 'signed_out');
    if (out.status !== 204) await isError(out, 'signed_out');
    for (const r of [swap, next]) {
      if (r.status !== 200) continue;
      const t = await tokens(r);
      assert.equal(await who(h, t.access), null, '刪除後還能用');
      await isError(await refresh(h, t.refresh), 'signed_out');
    }
    const rows = await h.rows();
    assert.deepEqual([rows.accounts, rows.logins], [[], []], `第 ${i} 輪：資料被寫回來了`);
    assert.ok(!(await h.dump()).includes(a.id), `第 ${i} 輪：storage 還有這個帳號`);
  }
  await h.flush();
  assert.ok((await h.audit()).every((e) => e.action === 'delete' && e.account === null), '補寫把紀錄寫回來了');
});

check('換碼和刪除帳號搶先後（120 次）：不管誰先，刪除之後換到的憑證都不能用、資料都不在', async (h) => {
  for (let round = 0; round < 12; round++) {
    h.jitter(0);
    const all = await Promise.all(Array.from({ length: 10 }, async () => { const a = await person(h); return { a, c: await code(h, a.user) }; }));
    h.jitter(0, 40);
    const swaps = await Promise.all(all.map(async ({ a, c }) => (await Promise.all([
      sleep(Math.random() * 60).then(() => exchange(h, c)), h.remove(a.id),
    ]))[0]));
    h.jitter(0);
    for (const r of swaps) {
      if (r.status !== 200) { await isError(r, 'bad_request'); continue; }
      const t = await tokens(r);
      assert.equal(await who(h, t.access), null, '刪除後還能用');
      await isError(await refresh(h, t.refresh), 'signed_out');
    }
    assert.deepEqual((await h.rows()).accounts, []);
    const left = await h.dump();
    for (const { a } of all) assert.ok(!left.includes(a.id), 'storage 還有這個帳號');
  }
});

check('刪除帳號前登出沒寫成（資料庫連不上）：之後的補寫不會寫回來，也不會一直重試', async (h, time) => {
  const user = newUser(), one = await login(h, user), two = await login(h, user), id = (await who(h, one.access))!.id;
  h.db.mode('error');
  assert.equal((await logout(h, one.access)).status, 204);
  h.db.mode('ok');
  assert.equal((await retry(() => h.handle(bearer(two.access)))).status, 200);
  await h.remove(id);
  for (let i = 0; i < 3; i++) {
    time.advance(AUTH_STATE_MS);
    await h.flush();
  }
  assert.deepEqual(await h.audit(), [{ account: null, action: 'delete' }]);
  assert.equal(h.storage(), '');
});

check('刪除之後：晚到的寫入在每張表都進不去（表從資料庫目錄列出）', async (h) => {
  const a = await person(h);
  await fill(h, a);
  const late = await Promise.all((await tables(h)).filter((t) => t.owner).map(async (t) => ({ t, ...await insertion(h, t, a.id) })));
  await h.remove(a.id);
  const before = await h.rows();
  for (const { t, text, values } of late) {
    await assert.rejects(h.withAccount(h.env, a.id, (tx) => tx.unsafe(text, values)), (e: { code?: string }) => ['23503', DENIED].includes(e.code!), `${t.name}：寫得進去`);
  }
  assert.deepEqual(await h.rows(), before);
});

check('刪除之後：舊憑證、舊登入碼、重新啟動、reload 都救不回來；重新登入是空的新帳號', async (h) => {
  const a = await person(h), pending = await code(h, a.user);
  await h.admin`insert into ow.credits (account_id, delta) values (${a.id}, 5)`;
  assert.equal((await erase(h, a)).status, 204);
  const dead = async () => {
    assert.equal(await who(h, a.t.access), null);
    await isError(await refresh(h, a.t.refresh), 'signed_out');
    await isError(await logout(h, a.t.access), 'signed_out');
    await isError(await erase(h, a), 'signed_out');
    await isError(await exchange(h, pending), 'bad_request');
  };
  await dead();
  assert.deepEqual((await h.rows()).accounts, []);
  h.restart();
  assert.equal((await h.handle(bearer(ADMIN_KEY, 'POST', `/v1/admin/accounts/${a.id}/reload`))).status, 204);
  await dead();
  const again = await login(h, a.user), me = await (await h.handle(bearer(again.access))).json() as { id: string; interviews_left: number };
  assert.notEqual(me.id, a.id);
  assert.equal(me.interviews_left, 0);
  await dead();
  assert.ok(await who(h, again.access), '舊的憑證影響到新帳號');
});
