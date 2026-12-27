// 付款檢查共用：真的 Postgres（ow_app、ow_pay 兩種身分）、真的扣場模組、綠界替身（ecpay.ts）、可以往後撥的時鐘、一個小瀏覽器。
// 下面的型別就是 src/pay/index.ts 的介面；路徑、畫面的標記、資料庫函式以 CONTRACT.md「付款」為準。只看外面看得到的結果，不管程式怎麼寫。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { inspect } from 'node:util';
import postgres from 'postgres';
import { ApiError, type Account, type Quota } from '../../src/contract.ts';
import { openPostgres, outcome, type Bench, type Outcome } from '../quota/quota-kit.ts';
import { BILL, CARD, RAW, SHOP, ecpay, taipei, type Ecpay, type Fields, type Trade } from './ecpay.ts';

export type Env = Record<string, string | undefined>;
export type Config = { mode: 'test' | 'live'; base: string; seller: { name: string; tax_id: string } | null };
export type Swept = { done: boolean; stuck: { kind: 'refund' | 'auth' | 'invoice'; trade_no: string; since: Date }[] };
export type Pay = { handle(request: Request): Promise<Response>; sweep(): Promise<Swept> };
type Deps = { identify(r: Request): Promise<Account | null>; quota(id: string): { flush(): Promise<boolean> }; deps: { now: () => number; fetch: typeof fetch } };
export type PayModule = { payConfig(env: Env): Config | null; createPay(env: object): Pay };
// 路徑放變數：檔案還沒有時是各條檢查失敗，不是整個檔案載入失敗
// PAY_MODULE、PAY_SQL：換成故意改壞的副本，看檢查抓不抓得到
const MODULE: string = process.env.PAY_MODULE ?? new URL('../../src/pay/index.ts', import.meta.url).href;
export const load = async () => (await import(MODULE)) as unknown as PayModule;

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, PRICE = 129;
export const BASE = 'https://pay.example.com';
/** 測試環境的設定，全部是編的 */
export const ENV: Env = {
  ENVIRONMENT: 'staging', PUBLIC_BASE_URL: BASE, ECPAY_MODE: 'test',
  ECPAY_MERCHANT_ID: SHOP.merchant, ECPAY_HASH_KEY: SHOP.key, ECPAY_HASH_IV: SHOP.iv, ECPAY_CREDIT_CHECK: SHOP.check,
  ECPAY_INVOICE_MERCHANT_ID: BILL.merchant, ECPAY_INVOICE_HASH_KEY: BILL.key, ECPAY_INVOICE_HASH_IV: BILL.iv,
};
export const LIVE: Env = { ...ENV, ENVIRONMENT: 'production', ECPAY_MODE: 'live', ECPAY_SELLER_NAME: '虛構收款有限公司', ECPAY_SELLER_TAX_ID: '00000022' };

// ── 程式印出來的每一行：最後檢查有沒有卡號、金鑰與個資 ──
const said: string[] = [];
for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  console[k] = (...a: unknown[]) => { said.push(a.map((x) => (typeof x === 'string' ? x : inspect(x, { depth: 9 }))).join(' ')); };
}
/** 數字的要單獨出現才算：時間的微秒、隨機編號裡剛好有同樣的數字不算 */
const alone = (n: string) => `(?<![0-9A-Za-z.-])${n}(?![0-9A-Za-z-])`;
const SECRET = new RegExp([SHOP.key, SHOP.iv, BILL.key, BILL.iv, CARD.auth_code, ...[SHOP.check, CARD.card6no, CARD.card4no].map(alone)].join('|'));
export const clean = (what: string, v: unknown) => assert.doesNotMatch(typeof v === 'string' ? v : inspect(v, { depth: 9, maxArrayLength: null, maxStringLength: null }), SECRET, `${what}有卡號或金鑰`);

// ── 看網頁 ──
const unescape = (s: string) => s.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (_, d?: string, h?: string, n?: string) =>
  d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(parseInt(h, 16)) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Fields)[n!] ?? `&${n};`);
const attrs = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].map((m) => [m[1]!.toLowerCase(), unescape(m[2] ?? m[3] ?? m[4] ?? '')])) as Fields;
/** 人看得到的字 */
export const words = (html: string) => unescape(html.replace(/<(script|style|title)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
export type Form = { action: string; method: string; fields: Fields; names: string[]; html: string };
/** 每個表單，和瀏覽器什麼都不改就送出時會帶的欄位 */
export const forms = (html: string): Form[] => [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map(([, tag, inner]) => {
  const a = attrs(tag!), inputs = [...inner!.matchAll(/<input\b([^>]*)>/gi)].map((m) => attrs(m[1]!)).filter((i) => i.name);
  const sent = inputs.filter((i) => !['radio', 'checkbox'].includes(i.type ?? '') || 'checked' in i);
  return { action: a.action ?? '', method: (a.method ?? 'get').toLowerCase(), fields: Object.fromEntries(sent.map((i) => [i.name!, i.value ?? ''])), names: inputs.map((i) => i.name!), html: inner! };
});
export const formTo = (html: string, action: string | RegExp) => {
  const f = forms(html).find((x) => (typeof action === 'string' ? x.action === action : action.test(x.action)));
  assert.ok(f, `頁面上沒有送到 ${action} 的表單：${words(html).slice(0, 300)}`);
  return f;
};
/** 某一張訂單那一塊的原文 */
export const orderIn = (html: string, no: string) => new RegExp(`<li\\b[^>]*data-order="${no}"[^>]*>([\\s\\S]*?)</li>`).exec(html)?.[1];
export const alertIn = (html: string) => { const m = /<(\w+)\b[^>]*role="alert"[^>]*>([\s\S]*?)<\/\1>/.exec(html); return m ? words(m[2]!) : undefined; };

export type Page = { status: number; html: string; headers: Headers };
/** 一個瀏覽器：記得 cookie、跟著自己網站的轉址走 */
export function browser(pay: Pay) {
  let cookie = '';
  const seen: { url: string; status: number; location: string | null; setCookie: string | null }[] = [];
  async function go(url: string, init: { method?: string; body?: string; headers?: Fields } = {}): Promise<Page> {
    for (let hop = 0; hop < 4; hop++) {
      const r = await pay.handle(new Request(url, { ...init, redirect: 'manual', headers: { ...(init.body !== undefined && { 'content-type': 'application/x-www-form-urlencoded' }), ...(cookie && { cookie }), ...init.headers } }));
      const setCookie = r.headers.get('set-cookie'), location = r.headers.get('location');
      seen.push({ url, status: r.status, location, setCookie });
      if (setCookie) cookie = setCookie.split(';')[0]!;
      if (r.status !== 303 || !location) return { status: r.status, html: await r.text(), headers: r.headers };
      url = new URL(location, url).href;
      assert.equal(new URL(url).origin, BASE, '轉到別的網站');
      init = {};
    }
    assert.fail('一直轉址');
  }
  return {
    seen, go, cookie: () => cookie, setCookie: (c: string) => { cookie = c; },
    page: (lang = 'zh') => go(`${BASE}/pay?lang=${lang}`),
    /** 送出表單；change 是使用者改掉的欄位 */
    submit: (f: Form, change: Fields = {}) => { assert.equal(f.method, 'post'); return go(new URL(f.action, BASE).href, { method: 'POST', body: new URLSearchParams({ ...f.fields, ...change }).toString() }); },
  };
}
export type Browser = ReturnType<typeof browser>;

// ── 資料庫 ──
/** 停在提交前用的鎖，每張表一把 */
const GATES = { credits: 9001, orders: 9002, accounts: 9003, interviews: 9004, pay_barcode_checks: 9005 } as const;
const moved = new URL('../../db/0002_pay.sql', import.meta.url), proposal = new URL('./0002_pay.sql', import.meta.url);
/** test/pay 裡有提案就先用提案；總控搬進 db/ 之後把提案拿掉 */
const schema = process.env.PAY_SQL ?? (existsSync(proposal) ? proposal : moved);
/** 帳號 ow_test_ops 是一位營運人員的登入帳號 */
export const OPS = 'ow_test_ops';

export type Pg = Awaited<ReturnType<typeof openPay>>;
export async function openPay() {
  const clock = { now: () => Date.now() }, now = () => clock.now();
  const cluster = await openPostgres();
  try {
    const bench: Bench = await cluster.make({ now }), root = bench.root;
    const text = await readFile(schema, 'utf8');
    await root.begin(async (tx) => { await tx`set local role ow_boss`; await tx.unsafe(text); });
    const { port, pass: secret } = root.options as unknown as { port: number[]; pass: unknown };
    const pass = String(typeof secret === 'function' ? await secret() : secret);
    await root.unsafe(`alter role ow_pay login password '${pass}'; create role ${OPS} login password '${pass}' in role ow_ops;
      create function public.test_gate() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock_shared(tg_argv[0]::bigint); return null; end $$;
      create constraint trigger zz_gate after insert on ow.credits deferrable initially deferred for each row execute function public.test_gate(${GATES.credits});
      create constraint trigger zz_gate after insert or update on ow.orders deferrable initially deferred for each row execute function public.test_gate(${GATES.orders});
      create constraint trigger zz_gate after insert on ow.interviews deferrable initially deferred for each row execute function public.test_gate(${GATES.interviews});
      create constraint trigger zz_gate after insert on ow.pay_barcode_checks deferrable initially deferred for each row execute function public.test_gate(${GATES.pay_barcode_checks});
      create constraint trigger zz_gate after delete on ow.accounts deferrable initially deferred for each row execute function public.test_gate(${GATES.accounts})`);
    const url = (user: string) => `postgres://${user}:${pass}@127.0.0.1:${port[0]}/ow`;
    return { bench, root, clock, url, close: async () => { await bench.close?.(); await cluster.close(); } };
  } catch (e) { await cluster.close(); throw e; }
}

/** first 寫好、停在提交前（卡在 table 這張表）時開始 second；等 second 也停住或做完，才放行。waits：second 一定要等 first，不能先做完 */
export async function overlap<A, B>(pg: Pg, table: keyof typeof GATES, first: () => Promise<A>, second: () => Promise<B>, waits = true): Promise<[Outcome<A>, Outcome<B>]> {
  const c = await pg.root.reserve();
  const stopped = async (gate: boolean) => Number((await c`select count(distinct pid) as n from pg_locks where not granted and (not ${gate} or (locktype = 'advisory' and objid = ${GATES[table]} and objsubid = 1))`)[0]!.n);
  await c`select pg_advisory_lock(${GATES[table]}::bigint)`;
  let a: Promise<Outcome<A>> | undefined, b: Promise<Outcome<B>> | undefined;
  const wait = async (what: string, p: Promise<Outcome<unknown>>, gate: boolean, n: number, may: boolean) => {
    let over = false;
    void p.then(() => { over = true; });
    for (let i = 0; (await stopped(gate)) < n; i++) {
      if (over && may) return;
      if (over) { const r = await p; assert.fail(`${what}：${inspect(r.ok ? r.value : r.error, { depth: 2 }).slice(0, 600)}`); }
      assert.ok(i < 400, `${what}：等不到`);
      await new Promise((ok) => { setTimeout(ok, 10); });
    }
  };
  try {
    a = outcome(first());
    await wait('第一個沒有寫進資料庫就結束', a, true, 1, false);
    b = outcome(second());
    await wait('第二個沒有等第一個', b, false, 2, !waits);
  } finally {
    await c`select pg_advisory_unlock(${GATES[table]}::bigint)`;
    c.release();
    await Promise.all([a, b]);
  }
  return [await a, await b!];
}

// ── 一條檢查的世界 ──
export type Setup = { credits?: number; at?: string; live?: boolean; env?: Env; email?: string };
export type Order = { t: Trade };
export type Status = 'pending' | 'paid' | 'failed' | 'expired' | 'refunding' | 'refunded';

export async function world(pg: Pg, { credits = 0, at, live = false, env = {}, email }: Setup = {}) {
  const m = await load(), { bench, root } = pg;
  // 剛好碰到 20:15–20:30 不能退款的時段就往前一小時
  const t = taipei(Date.now()).slice(11, 16), start = at ? Date.parse(at) : Date.now() - (t >= '20:05' && t < '20:35' ? HOUR : 0), began = Date.now();
  let ahead = 0;
  const now = () => start + ahead + Date.now() - began;
  pg.clock.now = now;
  const ec = ecpay({ now, live }), from = said.length, tokens = new Set<string>(), flushed: string[] = [];
  let flushing: 'ok' | 'down' = 'ok';
  const person = async (n = 0): Promise<Account> => {
    const a = await bench.account({ credits: n });
    if (email) { await root`update ow.accounts set email = ${email} where id = ${a.id}`; a.email = email; }
    return a;
  };
  const a = await person(credits), signedOut = new Set<string>();
  const deps: Deps = {
    identify: async (r) => { const id = /^Bearer (\S+)$/.exec(r.headers.get('authorization') ?? '')?.[1] ?? ''; const [x] = /^[\da-f-]{36}$/.test(id) && !signedOut.has(id) ? await root`select id, email from ow.accounts where id = ${id} and disabled_at is null` : []; return x ? (x as unknown as Account) : null; },
    quota: (id) => ({ flush: async () => { flushed.push(id); if (flushing === 'down') throw new Error('Network connection lost.'); return bench.object(id).flush(); } }),
    deps: { now, fetch: ec.fetch },
  };
  const settings: Env = { ...(live ? LIVE : ENV), DATABASE_URL: pg.url('ow_app'), PAY_DATABASE_URL: pg.url('ow_pay'), ...env };
  const make = (more: Env = {}) => m.createPay({ ...settings, ...more, ...deps });
  const pay = make();

  const api = async (method: string, path: string, who: Account | null = a, body?: unknown, on = pay) => {
    const r = await on.handle(new Request(`${BASE}${path}`, { method, headers: { ...(who && { authorization: `Bearer ${who.id}` }), ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
    const text = await r.text();
    return { status: r.status, headers: r.headers, body: (text ? JSON.parse(text) : null) as any };
  };
  const w = {
    m, a, ec, pay, pg, root, bench, now, api, make, deps, tokens, flushed, signedOut, person, live,
    flushing: (how: 'ok' | 'down') => { flushing = how; },
    /** 排程剛跑完（真的網站每 10 分鐘一次）。沒有這個就不能下單 */
    alive: () => root`update ow.pay_state set swept_at = ${new Date(now())}`,
    swept: async () => (await root`select swept_at from ow.pay_state`)[0]!.swept_at as Date | null,
    /** 往後撥；碰到不能退款的時段就再多 20 分鐘 */
    later(ms: number) { ahead += ms; const x = taipei(now()).slice(11, 16); if (x >= '20:14' && x < '20:31') ahead += 20 * MIN; },
    until(iso: string) { ahead += Date.parse(iso) - now(); },
    /** App 要一個付款連結 */
    async link(who: Account = a, lang?: string, on = pay): Promise<string> {
      const r = await api('POST', '/v1/pay/link', who, lang ? { lang } : {}, on);
      assert.equal(r.status, 200, `要不到付款連結：${JSON.stringify(r.body)}`);
      const token = new URL(r.body.url).searchParams.get('ticket');
      if (token) tokens.add(token);
      return r.body.url as string;
    },
    /** App 開付款頁：新的瀏覽器，停在付款頁 */
    async visit(who: Account = a, lang?: string, on = pay): Promise<{ b: Browser; html: string }> {
      const b = browser(on), p = await b.go(await w.link(who, lang, on));
      assert.equal(p.status, 200, words(p.html).slice(0, 200));
      const c = b.cookie().split('=')[1];
      if (c) tokens.add(c);
      return { b, html: p.html };
    },
    /** 在付款頁按「前往付款」 */
    async buy(change: Fields = {}, who: Account = a, lang?: string): Promise<Page> {
      const { b, html } = await w.visit(who, lang);
      return b.submit(formTo(html, '/pay/buy'), change);
    },
    /** 下單並送到綠界，還沒付 */
    async order(change: Fields = {}, who: Account = a, lang?: string): Promise<Order> {
      await w.alive();
      const p = await w.buy(change, who, lang);
      assert.equal(p.status, 200, `不能下單：${alertIn(p.html) ?? words(p.html).slice(0, 200)}`);
      clean('給瀏覽器的表單', p.html);
      const f = formTo(p.html, /AioCheckOut/);
      return { t: ec.checkout(f.action, f.fields) };
    },
    async notify(body: string): Promise<string> {
      const r = await pay.handle(new Request(`${BASE}/pay/notify`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } }));
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') ?? '', /^text\/plain/);
      return r.text();
    },
    /** 下單、付款、收到通知 */
    async paid(change: Fields = {}, who: Account = a): Promise<Order> {
      const o = await w.order(change, who);
      assert.equal(await w.notify(ec.notice(ec.pay(o.t))), '1|OK');
      return o;
    },
    sweep: () => pay.sweep(),
    /** 資料庫裡的那一列（超級使用者看的） */
    row: async (o: Order) => (await root`select o.*, i.status as invoice, i.number, i.tries as invoice_tries from ow.orders o left join ow.pay_invoices i on i.order_id = o.id where o.trade_no = ${o.t.no}`)[0]! as Record<string, any>,
    /** 網站看到的：現在為什麼不能退；null 是可以 */
    async block(o: Order, who: Account = a): Promise<string | null> {
      return (await w.as(who, (tx) => tx`select ow.pay_refund_block(id, ${new Date(now())}) as why from ow.orders where trade_no = ${o.t.no}`))[0]?.why ?? null;
    },
    /** 以網站身分在一個交易裡做事 */
    as: (who: Account | null, f: (tx: postgres.TransactionSql) => PromiseLike<postgres.Row[]>) => root.begin(async (tx) => {
      await tx`set local role ow_app`;
      if (who) await tx`select set_config('app.me', ${who.id}, true)`;
      return f(tx);
    }) as Promise<postgres.Row[]>,
    /** 以收款身分執行 */
    sys: (f: (tx: postgres.TransactionSql) => PromiseLike<postgres.Row[]>) => root.begin(async (tx) => { await tx`set local role ow_pay`; return f(tx); }) as Promise<postgres.Row[]>,
    /** 在付款頁按退款再按確定。頁面上沒有退款按鈕的話，直接把表單送過去，看後端擋不擋 */
    async refund(o: Order, who: Account = a): Promise<Page> {
      const { b, html } = await w.visit(who), mine = forms(orderIn(html, o.t.no) ?? '').find((f) => f.action === '/pay/refund');
      if (mine) return b.submit(mine);
      const { form, lang } = formTo(html, '/pay/buy').fields;
      return b.submit({ action: '/pay/refund', method: 'post', names: [], html: '', fields: { form: form!, lang: lang!, order: (await w.row(o)).id } });
    },
    /** 以營運人員的帳號執行 */
    async ops(f: (c: postgres.Sql, at: Date) => PromiseLike<unknown>) {
      const c = postgres(pg.url(OPS), { max: 1, onnotice: () => {} });
      try { await f(c, new Date(now())); } finally { await c.end({ timeout: 1 }); }
    },
    /** 營運人員結案 */
    close: (o: Order, done: boolean | null, reason: string | null = '後台查過了') => w.ops((c, at) => c`select ow.pay_close_refund(${o.t.no}, ${done}, ${reason}, ${at})`),
    /** 營運人員補授權單號 */
    setAuth: (o: Order, no: string, reason = '後台查到的') => w.ops((c, at) => c`select ow.pay_set_auth(${o.t.no}, ${no}, ${reason}, ${at})`),
    left: (who: Account = a) => bench.left(who),
    /** 用掉一場：開場、第一個字、結束 */
    async use(who: Account = a) { const g = await w.open(who); await bench.quota.firstText(g.grant); await bench.quota.end(who, g.id); await bench.flush(); },
    async open(who: Account = a) { const id = crypto.randomUUID(); return { id, ...await bench.quota.open(who, id, 'interview') }; },
    quota: bench.quota as Quota,
    remove: (who: Account = a) => bench.remove(who.id),
    /** 這段時間程式印出來的 */
    async said(f: () => Promise<unknown>) { const n = said.length; await f(); return said.slice(n); },
    /** 訂單狀態、剩餘場數、綠界實際退了多少，一起核對 */
    async books(left: number, all: [Order, Status][], who: Account = a) {
      for (const [o, status] of all) {
        assert.equal((await w.row(o)).status, status, '訂單狀態');
        assert.equal(o.t.refunded, status === 'refunded' ? o.t.amount : 0, '綠界退出去的錢');
      }
      assert.equal(await w.left(who), left, '剩餘場數');
    },
    /** 每一條檢查結束都要過 */
    async done() {
      assert.deepEqual(ec.problems, []);
      const own = said.slice(from).join('\n');
      clean('程式的記錄', own);
      const about = (await root`select email from ow.accounts union select email from ow.orders union select barcode from ow.orders union select a.id::text from ow.accounts a`).map((r) => r.email as string | null);
      for (const x of [...about, ...RAW, ...tokens, '00000022', pg.url('ow_pay'), pg.url('ow_app')]) if (x) assert.ok(!own.includes(x), `記錄裡有個資、憑證或綠界的原文：${x}`);
      for (const { relname } of await root`select relname from pg_class where relnamespace = 'ow'::regnamespace and relkind = 'r'`) {
        const all = (await root.unsafe(`select t::text as x from ow.${relname} t`)).map((r) => r.x as string).join('\n');
        clean(`資料表 ${relname} `, all);
        for (const x of tokens) assert.ok(!all.includes(x), `資料表 ${relname} 存了代碼或 cookie 的原文`);
      }
      assert.equal((await root`select 1 from (select sum(delta) over (partition by account_id order by id) as n from ow.credits) x where n < 0`).length, 0, '餘額曾經是負的');
      // Worker 的連線不能跨請求共用，也不能留著不關
      for (let i = 0; (await root`select 1 from pg_stat_activity where usename = 'ow_pay'`).length; i++) {
        assert.ok(i < 100, '收款的資料庫連線沒有關');
        await new Promise((ok) => { setTimeout(ok, 30); });
      }
    },
  };
  return w;
}
export type World = Awaited<ReturnType<typeof world>>;

/** 排程會處理所有人的訂單：先把前面的檢查留下、還沒做完的收掉，不然會拿去問這一條的替身 */
async function quiet({ root }: Pg) {
  await root`update ow.pay_invoices set status = 'none' where status = 'todo'`;
  await root`update ow.pay_invoices i set status = 'void' from ow.orders o where o.id = i.order_id and i.status = 'issued' and o.status = 'refunded'`;
  await root`update ow.orders set status = 'paid', ecpay_no = coalesce(ecpay_no, 'Q' || left(md5(id::text), 19)), paid_at = coalesce(paid_at, created_at) where status not in ('paid', 'refunded')`;
  await root`update ow.pay_state set swept_at = null, paused_until = null, barcode_paused_until = null`;
}
/** 一個檔案一台資料庫。回傳的 check：開一個帳號與一個綠界替身，做完再核對一次 */
export function suite() {
  let pg: Pg | undefined, why: unknown;
  // 開不起來就讓每條檢查自己報錯，不在這裡擋掉整個檔案
  before(async () => { try { pg = await openPay(); } catch (e) { why = e; } }, { timeout: 60_000 });
  after(() => pg?.close());
  return (name: string, f: (w: World) => Promise<void>, setup: Setup = {}) => test(name, { timeout: 60_000 }, async () => {
    if (!pg) throw why;
    await quiet(pg);
    const w = await world(pg, setup);
    await w.alive();
    try { await f(w); } finally { w.ec.release(); }
    await w.done();
  });
}
/** 資料庫丟的代碼 */
export const raises = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: Error) => { assert.equal(e.message, code); return true; });
/** 沒有權限 */
export const denied = (p: PromiseLike<unknown>, what: string) => assert.rejects(async () => { await p; }, (e: { code?: string }) => { assert.ok(['42501', '0LP01'].includes(e.code!), `${what}：${String(e)}`); return true; }, what);
export const value = <T>(r: Outcome<T>): T => { if (!r.ok) throw r.error; return r.value; };
export const isApi = (r: Outcome<unknown>, code: string) => assert.ok(!r.ok && r.error instanceof ApiError && r.error.code === code, `應該是 ${code}，實際 ${inspect(r)}`);
export type { Ecpay };
