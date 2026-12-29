// 量測試環境：後端多花多少時間、斷線與停用多久生效、資料庫睡著後第一次多久、Worker 中斷後帳有沒有補回。
// 一定要先部署 staging/index.ts（假的 AI）；不是它就不動手。只建虛構帳號（measure-…@example.com），最後刪掉。
//   本機：node scripts/measure-staging.ts --local=<空的暫存資料夾>（量完由你清掉）
//   測試環境：見 STAGING.md。擁有者的連線字串從標準輸入來，管理密鑰是 MEASURE_ADMIN_KEY，都不會印出來。
//   只量幾項：--only=first,cut,disable,interrupted,cold；總時限：--minutes=（本機 8、測試環境 60）
// 每一步都有時限：逾時印出卡在哪一步，收掉自己開的程式，以非 0 結束。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { unstable_readConfig } from 'wrangler';
import { CALL_MS } from '../src/contract.ts';
import type { Mark } from '../staging/index.ts';

type Place = {
  url: string; key: string; db: string; callMs: number; idleMs: number;
  /** 本機：把 Worker 整個關掉再開。測試環境沒有，改用 CPU 超時 */
  restart?: () => Promise<string>;
  close?: () => Promise<void>;
  /** 一個要求最久等多久 */
  replyMs: number;
};
let step = '開始';
/** 超過時限就當作失敗，不管它最後會不會做完 */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new assert.AssertionError({ message: `卡在「${step}」${what}，超過 ${ms / 1000} 秒` })), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer!); }
}
const doing = <T>(name: string, seconds: number, work: () => Promise<T>) => { step = name; return within(seconds * 1000, '', work()); };
/** 收尾：各自收、各自有時限，一個失敗或卡住不影響別的。資料庫沒收掉的話，Node 不會結束 */
export async function closeAll(jobs: (() => Promise<unknown>)[], ms = 15_000): Promise<void> {
  await Promise.allSettled(jobs.map((job) => within(ms, '的收尾', Promise.resolve().then(job))));
}
const sleep = (ms: number) => new Promise<void>((ok) => { setTimeout(ok, ms); });
const at = (all: number[], p: number) => [...all].sort((a, b) => a - b)[Math.max(0, Math.ceil(all.length * p) - 1)]!;
const median = (all: number[]) => { const s = [...all].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2; };
const show = (all: number[]) => `中位 ${median(all).toFixed(0)}、95% ${at(all, 0.95).toFixed(0)}、最久 ${at(all, 1).toFixed(0)} 毫秒（${all.length} 次）`;
const say = (what: string, result: string) => console.log(`${what}：${result}`);

/** 測試環境的設定，和部署時讀的是同一份 */
const staging = () => unstable_readConfig({ config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), env: 'staging' }, { hideWarnings: true });
/** 說明與條款現行的版本：沒同意就開不了場 */
const inForce = (value: unknown) => String(value).split(',').at(-1)!;

export async function measure(place: Place, only: string[]) {
  let { url } = place;
  const want = (name: string) => !only.length || only.includes(name);
  const agents = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) };

  /** 自己送，才知道第一個字何時到，也才能中途切斷 */
  function send(method: string, path: string, token: string, body?: unknown) {
    const u = new URL(path, url), secure = u.protocol === 'https:', data = body === undefined ? undefined : JSON.stringify(body);
    const headers = { authorization: `Bearer ${token}`, ...(data !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) };
    const word = Promise.withResolvers<void>(), end = Promise.withResolvers<void>();
    const got = { status: 0, text: '', first: 0, ended: 0, word: word.promise, end: end.promise, cut: () => { req.destroy(); } };
    const over = () => { got.ended ||= performance.now(); word.resolve(); end.resolve(); };
    const began = performance.now();
    const req = (secure ? https : http).request(u, { method, headers, agent: secure ? agents.https : agents.http }, (res) => {
      got.status = res.statusCode!;
      res.setEncoding('utf8');
      res.on('data', (s: string) => {
        got.text += s;
        if (!got.first && got.text.includes('text_delta')) { got.first = performance.now() - began; word.resolve(); }
      });
      res.on('close', over);
      res.on('error', over);
    });
    req.on('error', over);
    req.end(data);
    return got;
  }
  const named = (method: string, path: string) => `，等 ${method} ${path.replace(/[\da-f]{8}-[\da-f-]{27}/g, '…')}`;
  const call = async (method: string, path: string, token: string, body?: unknown) => { const r = send(method, path, token, body); await within(place.replyMs, named(method, path), r.end); return r; };
  const plan = (tag: string, how: string) => ({ model: 'claude-haiku-5-5', max_tokens: 64, stream: true, messages: [{ role: 'user', content: `measure:${tag},${how};` }] });

  // 先確定對面是假的 AI，才碰資料庫
  step = '確認對面是假的 AI';
  assert.equal((await call('GET', '/__fake/', place.key)).text, '{"fake":true}', '對面不是 staging/index.ts，或管理密鑰不對');
  const { vars } = staging(), versions = { privacy: inForce(vars.PRIVACY_VERSIONS), terms: inForce(vars.TERMS_VERSIONS) };
  const sql = postgres(place.db, { max: 1, idle_timeout: 2, connect_timeout: 30, onnotice: () => {} });

  // ── 虛構帳號 ──
  type Person = { id: string; access: string };
  const people: string[] = [];
  /** 登入碼由測試進入點發給它自己編的人，不經過 Google；換憑證走真的那一條 */
  async function person(credits = 0): Promise<Person> {
    const code = await call('POST', '/__fake/login', place.key);
    assert.equal(code.status, 200, `登入碼 ${code.status}`);
    const r = await call('POST', '/v1/auth/token', '', JSON.parse(code.text));
    assert.equal(r.status, 200, `換憑證 ${r.status}`);
    const { access } = JSON.parse(r.text) as { access: string }, id = access.split('.')[0]!;
    people.push(id);
    const agreed = await call('POST', '/v1/agreements', access, versions);
    assert.equal(agreed.status, 204, `同意說明與條款 ${agreed.status}。400：部署的版本和這裡的 wrangler.jsonc 不一樣`);
    if (credits) await sql`insert into ow.credits (account_id, delta) values (${id}, ${credits})`;
    return { id, access };
  }
  async function open(p: Person, kind: 'practice' | 'interview'): Promise<string> {
    const id = randomUUID();
    for (let i = 0; ; i++) {
      const r = await call('PUT', `/v1/interviews/${id}`, p.access, { kind });
      if (r.status === 200) return id;
      assert.ok(r.status === 503 && i < 10, `開場 ${r.status}`);
      await sleep(500);
    }
  }
  /** 問一題，等到第一個字。全站物件第一次要先算今天的費用，會先回 503 */
  async function ask(p: Person, interview: string, how: string) {
    for (let i = 0; ; i++) {
      const tag = randomUUID(), r = send('POST', `/v1/interviews/${interview}/messages`, p.access, plan(tag, how));
      await within(place.replyMs, '，等第一個字', r.word);
      if (r.status === 200) return Object.assign(r, { tag });
      assert.ok(r.status === 503 && i < 20, `問一題 ${r.status}`);
      await sleep(500);
    }
  }
  const marks = async (tag: string) => JSON.parse((await call('GET', `/__fake/marks/${tag}`, place.key)).text) as Mark[];
  const reload = (id: string) => call('POST', `/v1/admin/accounts/${id}/reload`, place.key);
  const remove = async (id: string) => {
    await sql.begin(async (tx) => { await tx`select set_config('app.me', ${id}, true)`; await tx`select ow.delete_account()`; });
    await reload(id); // 帳號物件也要知道它不在了
  };
  const leftovers = async () => (await sql<{ id: string }[]>`select id from ow.accounts where email like 'measure-%@example.com' and google_sub like 'measure-%'`).map((r) => r.id);

  try {
    await doing('清掉上次留下的', 120, async () => { for (const id of await leftovers()) await remove(id); });

    // ── Worker 中斷：先開始、最後再看，中間的時間拿去量別的 ──
    let broken: (Person & { at: number }) | undefined;
    if (want('interrupted')) await doing('Worker 中斷', 120, async () => {
      const p = await person(1), id = await open(p, 'interview');
      const r = await ask(p, id, `first=100,every=100,count=2000,burn=${place.restart ? 0 : 5}`);
      await sleep(300);
      broken = { ...p, at: Date.now() };
      if (place.restart) {
        url = await place.restart();
        assert.ok((await marks(r.tag)).some((m) => m.what === 'start'), '重開後儲存的東西不見了，量出來的帳不算數');
      }
      await Promise.race([r.end, sleep(30_000)]);
      say('Worker 中斷', r.ended ? '回答斷在一半，開始等' : '30 秒後還沒斷，平台沒有中斷它：下面「中斷後」兩行不算數');
      if (!r.ended) r.cut();
    });

    if (want('first')) await doing('第一個字', 240, async () => {
      const p = await person(), id = await open(p, 'practice'), direct: number[] = [], through: number[] = [], how = 'first=100,every=10,count=2';
      const straight = async () => { const r = await call('POST', '/__fake/messages', place.key, plan(randomUUID(), how)); assert.equal(r.status, 200); return r.first; };
      await (await ask(p, id, how)).end; // 第一次要叫醒物件，不算
      await straight();
      for (let i = 0; i < 30; i++) {
        await sleep(2100); // 每 60 秒最多 30 題
        const both = [async () => { direct.push(await straight()); }, async () => { const r = await ask(p, id, how); through.push(r.first); await r.end; }];
        for (const one of i % 2 ? both.reverse() : both) await one();
      }
      say('第一個字，直接問假的 AI（它自己等 100 毫秒）', show(direct));
      say('第一個字，經過後端', show(through));
      say('後端多花', `中位相差 ${(median(through) - median(direct)).toFixed(0)}、95% 相差 ${(at(through, 0.95) - at(direct, 0.95)).toFixed(0)} 毫秒`);
    });

    if (want('cut')) await doing('App 斷線', 120, async () => {
      const took: number[] = [], extra: number[] = [], p = await person(), id = await open(p, 'practice');
      for (let i = 0; i < 10; i++) {
        const r = await ask(p, id, 'first=50,every=50,count=1000');
        await sleep(500);
        const seen = r.text.split('text_delta').length - 1, began = performance.now();
        r.cut();
        for (let stop: Mark | undefined; !stop;) {
          stop = (await marks(r.tag)).find((m) => m.what === 'stop');
          if (stop) { took.push(performance.now() - began); extra.push(stop.sent - seen); } else assert.ok(performance.now() - began < 60_000, '斷線 60 秒後還在讀');
        }
      }
      say('App 斷線到不再讀 AI', `${show(took)}，含查詢來回；最多多讀 ${Math.max(...extra)} 段（每 50 毫秒一段）`);
    });

    if (want('disable')) await doing('停用帳號', 120, async () => {
      const stopped: number[] = [];
      for (let i = 0; i < 5; i++) {
        const p = await person(), id = await open(p, 'practice'), r = await ask(p, id, 'first=50,every=50,count=1000');
        await sql`update ow.accounts set disabled_at = now() where id = ${p.id}`;
        const began = performance.now(), told = await reload(p.id);
        assert.ok(told.status >= 200 && told.status < 300, `reload ${told.status}`);
        assert.equal((await call('GET', '/v1/me', p.access)).status, 401, '停用後還進得來');
        await Promise.race([r.end, sleep(30_000)]);
        assert.ok(r.ended && !r.text.includes('message_stop'), '停用後回答還在送');
        stopped.push(r.ended - began);
      }
      say('停用帳號到正在回答的那一題停下', `${show(stopped)}，從送出 reload 算；下一個要求 5 次都是 401`);
    });

    if (broken) {
      const { id, at: began } = broken;
      await doing('等 Worker 中斷後的帳', place.callMs / 1000 + 150, async () => {
      const spent = async () => (await sql<{ micros: string }[]>`select micros from ow.spend where account_id = ${id}`)[0]?.micros;
      const early = Date.now() < began + place.callMs ? await spent() : undefined;
      await sleep(Math.max(0, began + place.callMs - Date.now()));
      let micros: string | undefined;
      for (const until = Date.now() + 120_000; (micros = await spent()) === undefined && Date.now() < until;) await sleep(1000);
      const [{ left } = { left: NaN }] = await sql<{ left: number }[]>`select coalesce(sum(delta), 0)::int as left from ow.credits where account_id = ${id}`;
      say('Worker 中斷後的帳', micros === undefined ? '沒有補回費用' : early !== undefined ? `時間還沒到就有 ${micros}（百萬分之一美元），不是靠補的` : `最晚 ${((Date.now() - began) / 1000).toFixed(0)} 秒後查到已補上費用 ${micros}（百萬分之一美元）`);
      say('Worker 中斷後的場次', left === 0 ? '剛好扣 1 場' : `剩 ${left} 場，應該是 0`);
      });
    }

    if (want('cold')) await doing('資料庫冷啟動', (place.idleMs * 3) / 1000 + 200, async () => {
      const p = await person(), took: number[] = [], codes: number[] = [];
      for (let i = 0; i < 3; i++) {
        await sleep(place.idleMs); // 兩邊的連線都閒置關掉，資料庫才會睡著
        const began = performance.now();
        for (;;) {
          const { status } = await call('GET', '/v1/me', p.access);
          codes.push(status);
          if (status === 200) break;
          assert.ok(status === 503 && performance.now() - began < 60_000, `冷啟動 ${status}`);
        }
        took.push(performance.now() - began);
      }
      say(place.restart ? '資料庫閒置後第一次（本機不會睡著，只是重連）' : '資料庫睡著後第一次', `${took.map((n) => n.toFixed(0)).join('、')} 毫秒；依序的狀態碼 ${codes.join(' ')}`);
    });
  } finally {
    const stuck = step;
    await doing('刪掉虛構帳號', 60, async () => {
    for (const id of new Set([...people, ...await leftovers().catch(() => [])])) await remove(id).catch(() => {});
    await call('DELETE', '/__fake/marks', place.key);
    say('清理', `還剩 ${(await leftovers()).length} 個虛構帳號。留下的只有不含身分的刪除紀錄與每日費用總數`);
    }).catch((e: Error) => { console.error('沒有清完，再跑一次就會清掉：', e instanceof assert.AssertionError ? e.message : (e as { code?: string }).code ?? e.name); process.exitCode = 1; });
    step = stuck;
    await closeAll([() => sql.end({ timeout: 5 }), async () => { agents.http.destroy(); agents.https.destroy(); }]);
  }
}

/** 這台電腦：真的 workerd、真的 Postgres、同一份進入點。只把「多久沒結帳就補」從 10 分鐘縮成 20 秒 */
let running: (() => Promise<void>) | undefined;
async function local(dir: string): Promise<Place> {
  const { build } = await import('esbuild'), { Miniflare, convertV4MiniflareOptions } = await import('miniflare'), { default: EmbeddedPostgres } = await import('embedded-postgres');
  const path = await import('node:path'), { createServer } = await import('node:net'), { prepare } = await import('./staging-db.ts');
  assert.ok(path.isAbsolute(dir), '--local= 要給暫存資料夾的完整路徑');
  const root = path.resolve(import.meta.dirname, '..'), key = randomBytes(24).toString('hex'), password = randomBytes(24).toString('hex'), callMs = 20_000;
  const port = await new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); }); });
  const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, `data-${port}`), port, user: 'postgres', password, authMethod: 'scram-sha-256', persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} });
  let mf: InstanceType<typeof Miniflare> | undefined;
  // workerd 起不來時 dispose 會把同一個錯再丟一次；資料庫停不下來就直接結束它
  const close = async () => {
    const server = (pg as unknown as { process?: { exitCode: number | null; kill(how: string): void } }).process;
    await closeAll([async () => mf?.dispose(), async () => pg.stop()]);
    if (server?.exitCode === null) server.kill('SIGKILL');
  };
  running = close;
  try {
    await doing('開資料庫', 90, async () => { await pg.initialise(); await pg.start(); });
    const admin = postgres({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 1, onnotice: () => {} });
    await admin.unsafe(`create role ow_boss login password '${password}' nosuperuser createrole createdb bypassrls`); // 和 Neon 的擁有者一樣
    await admin.unsafe('create database ow owner ow_boss');
    await admin.end();
    const db = `postgres://ow_boss:${password}@127.0.0.1:${port}/ow`, { app } = await doing('建資料表', 60, () => prepare(db));
    const { outputFiles } = await doing('打包', 60, () => build({
      entryPoints: [path.join(root, 'staging/index.ts')], bundle: true, write: false, format: 'esm', target: 'es2024', platform: 'node', conditions: ['workerd', 'worker'], external: ['cloudflare:*'], logLevel: 'silent',
      plugins: [{ name: 'short', setup(b) {
        b.onLoad({ filter: /src\/contract\.ts$/ }, ({ path: file }) => {
          const text = readFileSync(file, 'utf8'), contents = text.replace(/(export const CALL_MS = )[^;]+;/, `$1${callMs};`);
          assert.notEqual(contents, text);
          return { contents, loader: 'ts' as const };
        });
      } }],
    }));
    const c = staging();
    const start = async () => {
      mf = new Miniflare(convertV4MiniflareOptions({
        modules: true, script: outputFiles[0]!.text, compatibilityDate: c.compatibility_date!, compatibilityFlags: c.compatibility_flags,
        durableObjects: Object.fromEntries(c.durable_objects.bindings.map((b) => [b.name, { className: b.class_name!, useSQLite: true }])), resourcePersistencePath: path.join(dir, `objects-${port}`),
        ratelimits: Object.fromEntries(c.ratelimits.map((r) => [r.name, { namespace_id: r.namespace_id, simple: r.simple }])),
        bindings: { ...c.vars, ENVIRONMENT: 'development', DATABASE_URL: app, GOOGLE_CLIENT_ID: 'not-set-yet', GOOGLE_CLIENT_SECRET: 'not-set-yet', ANTHROPIC_API_KEY: 'fake-staging-has-no-key', ADMIN_KEY: key },
        outboundService: () => { throw new Error('本機量測不連到外面'); },
      } as any));
      return (await within(30_000, '，開 workerd', mf.ready)).href;
    };
    step = '開後端';
    return { url: await start(), key, db, callMs, idleMs: 3000, replyMs: 20_000, close, async restart() { await within(20_000, '，關 workerd', mf!.dispose()); return start(); } };
  } catch (e) { await close(); throw e; }
}

/** 網址的名字裡要有 staging，正式環境的不收 */
async function remote(): Promise<Place> {
  const url = process.env.STAGING_URL ?? '', key = process.env.MEASURE_ADMIN_KEY ?? '';
  assert.ok(URL.canParse(url) && new URL(url).protocol === 'https:' && /(^|[-.])staging[-.]/.test(new URL(url).hostname), 'STAGING_URL 要是測試環境的 https 網址');
  assert.ok(key && !process.stdin.isTTY, '管理密鑰放 MEASURE_ADMIN_KEY，擁有者的連線字串從標準輸入來，見 STAGING.md');
  step = '等標準輸入的連線字串';
  const db = (await text(process.stdin)).trim();
  assert.ok(URL.canParse(db) && new URL(db).hostname.endsWith('.neon.tech'), '標準輸入不是 Neon 的連線字串');
  return { url, key, db, callMs: CALL_MS, idleMs: 6 * 60_000, replyMs: 60_000 };
}

if (import.meta.main) {
  const option = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const dir = option('local'), minutes = Number(option('minutes') ?? (dir ? 8 : 60));
  /** 不等沒做完的事：收掉自己開的，然後一定結束 */
  const leave = async (code: number) => { await running?.(); process.exit(code); };
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]] as const) process.once(signal, () => { console.error(`被停下，正在「${step}」`); void leave(code); });
  try {
    // 收尾也算在總時限裡，先留 30 秒
    await within(minutes * 60_000 - 30_000, `，總時限 ${minutes} 分鐘`, (async () => measure(dir ? await local(dir) : await remote(), option('only')?.split(',') ?? []))());
    await leave(Number(process.exitCode ?? 0));
  } catch (e) {
    // 資料庫的錯誤可能帶主機名稱，只印種類；自己寫的檢查才印原文
    console.error('沒有量完：', e instanceof assert.AssertionError ? e.message : (e as { code?: string }).code ?? (e as Error).name);
    if (dir && !(e instanceof assert.AssertionError)) console.error(e);
    await leave(1);
  }
}
