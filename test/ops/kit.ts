// 營運工具的檢查共用：接在 test/join/kit.ts 的世界上，另外開營運人員的資料庫登入。規則見 CONTRACT.md「營運工具」。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import postgres from 'postgres';
import { post } from '../contract/signin.ts';
import { ADMIN_KEY, check as joined, type Person, type Setup, type World } from '../join/kit.ts';

export type Row = Record<string, any>;
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;
export type Db = { tx<T>(run: (q: Query) => Promise<T>): Promise<T>; end(): Promise<void> };
export type Tool = {
  ops(args: string[], o: { on: Db; admin: (path: string) => Promise<number>; say: (line: string) => void; where: { site: string; database: string } }): Promise<number>;
  openDb(url: string): Promise<Db>;
};
export const SCRIPT = new URL('../../scripts/ops.ts', import.meta.url).pathname;
export const ROLLBACK = new URL('../../db/rollback/0003_ops.sql', import.meta.url);

/** 每條檢查的第一步：還沒寫的檔案說清楚是哪一個 */
export async function need(w: World, what: 'db' | 'tool' = 'tool') {
  const [r] = await w.root`select to_regprocedure('ow.ops_begin(text,text,text,text)') is not null as yes`;
  assert.ok(r!.yes, '還沒有 db/0003_ops.sql');
  if (what === 'tool') await access(SCRIPT).catch(() => assert.fail('還沒有 scripts/ops.ts'));
}
export const tool = async () => await import(SCRIPT) as Tool;
/** 營運的函式用資料庫真的時鐘，所以檢查的世界從最近一個台灣上午十點開始；綠界晚上結帳的那一刻也碰不到 */
const DAY = 24 * 60 * 60 * 1000, TEN = 2 * 60 * 60 * 1000;
export const recent = () => new Date(Math.floor((Date.now() - TEN) / DAY) * DAY + TEN).toISOString();
export const check = (name: string, f: (w: World) => Promise<void>, setup: Setup = {}) => joined(`營運｜${name}`, async (w) => {
  await w.scheduled(); // 排程跑過一次才能下單
  await f(w);
}, { at: recent(), ...setup });

/** 一個資料庫登入的連線字串。預設是合規的營運帳號；角色是整台共用的，所以每次重設 */
export async function login(w: World, name: string, how = 'noinherit', groups = ['ow_ops']) {
  const pass = randomBytes(12).toString('hex'), at = w.root.options, url = new URL(`postgres://${at.host[0]}:${at.port[0]}/${at.database}`);
  await w.root.unsafe(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${name}') then create role ${name}; end if; end $$;
    alter role ${name} login ${how} password '${pass}';${groups.map((g) => ` grant ${g} to ${name} with inherit ${how.includes('noinherit') ? 'false' : 'true'};`).join('')}`);
  w.secrets.add(pass);
  url.username = name;
  url.password = pass;
  return url.href;
}

export const CHECK = /^\/v1\/admin\/runs\/([^/]+)\/check$/, WHERE = { site: 'pay.example.com', database: 'db.example.com/ow_example' };
export type Operator = Awaited<ReturnType<typeof operator>>;
/** 一位營運人員：go 執行一行指令；begin、act 直接叫資料庫 */
export async function operator(w: World, name = 'ow_test_op_a') {
  const sql = postgres(await login(w, name), { max: 4, onnotice: () => {} });
  const real: Db = {
    tx: (run) => sql.begin(async (t) => { await t.unsafe('set local role ow_ops'); return run(async (text, params) => [...await t.unsafe(text, (params ?? []) as any[])]); }) as Promise<any>,
    end: () => sql.end({ timeout: 2 }),
  };
  /** 網站的管理路徑收到什麼，那時訂單與開關是什麼樣子由檢查自己看 */
  const calls: string[] = [], checks: string[] = [], hook: { check: ((path: string) => number | null | Promise<number | null>) | null; admin: ((path: string) => number | null | Promise<number | null>) | null; tx: ((n: number, run: () => Promise<unknown>) => Promise<unknown>) | null } = { check: null, admin: null, tx: null };
  let txs = 0;
  const o = {
    name, sql, real, calls, checks, hook, txs: () => txs,
    async go(...args: string[]) {
      const lines: string[] = [];
      txs = 0;
      const code = await (await tool()).ops(args, {
        say: (l) => { lines.push(l); },
        on: { tx: (run) => { txs++; return (hook.tx ? hook.tx(txs, () => real.tx(run)) : real.tx(run)) as Promise<any>; }, end: async () => {} },
        where: WHERE,
        // 確認環境的那一次分開記：其他檢查只看真的做事的
        admin: async (path) => { const first = CHECK.test(path); (first ? checks : calls).push(path); return await (first ? hook.check : hook.admin)?.(path) ?? (await w.send(post(path, undefined, ADMIN_KEY))).status; },
      });
      const text = lines.join('\n');
      assert.ok(!text.includes(ADMIN_KEY), '印出了密鑰');
      return { code, text };
    },
    /** 要成功的 */
    async does(...args: string[]) { const r = await o.go(...args); assert.equal(r.code, 0, `${args.join(' ')}：${r.text}`); return r.text; },
    /** 要被拒絕的，最後一筆紀錄是這個代碼 */
    async refused(code: string, ...args: string[]) {
      const r = await o.go(...args);
      assert.deepEqual([r.code, (await o.last()).code], [1, code], `${args.join(' ')}：${r.text}`);
      return r.text;
    },
    begin: async (action: string, target: string | null = null, reason: string | null = null, ticket: string | null = null) =>
      (await real.tx((q) => q('select * from ow.ops_begin($1, $2, $3, $4)', [action, target, reason, ticket])))[0] as { run: string; code: string | null },
    call: (text: string, params: unknown[] = []) => real.tx((q) => q(text, params)),
    log: async () => await w.root`select * from ow.ops_log order by id` as Row[],
    /** 最近一次動作：開頭那列加上結果 */
    async last() {
      const all = await o.log(), open = all.filter((r) => r.code === null).at(-1);
      assert.ok(open, '沒有紀錄');
      return { ...open, code: all.find((r) => r.run === open.run && r.code !== null)?.code ?? null } as Row;
    },
  };
  return o;
}
/** 開一位營運人員、做完關掉 */
export function ops(name: string, f: (w: World, o: Operator) => Promise<void>, what: 'db' | 'tool' = 'tool') {
  check(name, async (w) => {
    await need(w, what);
    const o = await operator(w);
    try { await f(w, o); } finally { await o.real.end(); }
  });
}

/** 資料庫丟出的固定代碼 */
export const raises = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: any) => { assert.deepEqual([e.code, e.message], ['P0001', code]); return true; });
export const denied = (p: Promise<unknown>) => assert.rejects(p, (e: any) => { assert.equal(e.code, '42501', e.message); return true; });
/** 紀錄的每一格都不能有這些字 */
export async function clean(o: Operator, ...words: string[]) {
  const text = JSON.stringify(await o.log());
  for (const x of words) assert.ok(!text.includes(x), `操作紀錄裡有「${x}」`);
}
export const account = async (w: World, p: Person) => (await w.root`select * from ow.accounts where id = ${p.id}`)[0]!;
export const audits = async (w: World, p: Person) => (await w.root`select action from ow.audit where account_id = ${p.id} and action in ('disable', 'admin') order by id`).map((r) => r.action as string);
/** 只改資料庫的開關，不通知網站 */
export const flip = (w: World, name: 'ai' | 'signup', stopped: boolean) => w.root`update ow.ops_switches set stopped = ${stopped} where name = ${name}`;
export const reload = async (w: World) => (await w.send(post('/v1/admin/site/reload', undefined, ADMIN_KEY))).status;
