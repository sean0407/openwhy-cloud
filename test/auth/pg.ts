// 本機 Postgres：每個測試檔一台，開始前先開好；每條檢查各有一個全新的資料庫。
// 後端只拿得到 ow_app 的連線字串，而且中間隔著一個轉接站，用來模擬資料庫連不上、卡住、忽快忽慢。
import { after, before } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { Socket, connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import type { DbControl } from '../contract/harness.ts';

export type Sql = postgres.Sql;

const HOST = '127.0.0.1';
const password = () => randomBytes(12).toString('hex');
const quiet = { onnotice: () => {}, connection: { lock_timeout: 6000, statement_timeout: 8000 } };

/** 有人想連到這台電腦以外的地方：不連，記下來 */
export const outside: string[] = [];
const real = Socket.prototype.connect;
Socket.prototype.connect = function (this: Socket, ...args: any[]) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0], host = typeof o === 'object' ? o.path ?? o.host ?? 'localhost' : typeof args[1] === 'string' ? args[1] : 'localhost';
  if (/^(127\.0\.0\.1|localhost|::1|\/.*)$/.test(host)) return (real as any).apply(this, args);
  outside.push(host);
  process.nextTick(() => this.destroy(Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' })));
  return this;
} as typeof real;

const freePort = () => new Promise<number>((ok) => {
  const s = createServer().listen(0, HOST, () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)); });
});

type Cluster = { port: number; root: Sql; rootPassword: string; appPassword: string; adminPassword: string; n: number };
let cluster: Promise<Cluster> | undefined;
const stops: (() => Promise<unknown>)[] = [];
// 開不起來就讓每條檢查自己報錯，不在這裡擋掉整個檔案
before(async () => { await (cluster ??= start()).catch(() => {}); }, { timeout: 60_000 });
after(async () => { for (const stop of stops.reverse()) await stop().catch(() => {}); });

async function start(): Promise<Cluster> {
  const dir = await mkdtemp(path.join(tmpdir(), 'openwhy-auth-'));
  stops.push(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort(), rootPassword = password(), appPassword = password(), adminPassword = password(), bossPassword = password();
  const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, 'data'), port, user: 'postgres', password: rootPassword, authMethod: 'scram-sha-256', persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C', '--no-sync'], postgresFlags: ['-c', 'fsync=off', '-c', 'full_page_writes=off'], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  stops.push(() => pg.stop());
  const root = postgres({ host: HOST, port, user: 'postgres', password: rootPassword, database: 'postgres', max: 1, ...quiet });
  stops.push(() => root.end({ timeout: 2 }));
  // 和正式環境一樣，由不是超級使用者的擁有者套用 db/ 裡的每一份（照檔名順序，新加的自動包含）
  await root.unsafe(`create role ow_boss login password '${bossPassword}' nosuperuser createrole createdb nobypassrls noreplication`);
  await root.unsafe('create database ow_template owner ow_boss');
  const boss = postgres({ host: HOST, port, user: 'ow_boss', password: bossPassword, database: 'ow_template', max: 1, ...quiet });
  const folder = new URL('../../db/', import.meta.url);
  for (const file of (await readdir(folder)).filter((f) => f.endsWith('.sql')).sort()) {
    const text = await readFile(new URL(file, folder), 'utf8');
    await boss.begin((tx) => tx.unsafe(text));
  }
  await boss.end();
  await root.unsafe(`alter role ow_app login password '${appPassword}'`);
  await root.unsafe(`alter role ow_admin login password '${adminPassword}'`);
  return { port, root, rootPassword, appPassword, adminPassword, n: 0 };
}

export type Database = {
  /** 給後端用的 ow_app 連線字串（經過轉接站） */
  url: string;
  appPassword: string;
  /** 超級使用者，只用來備料和檢查；不經過轉接站 */
  root: Sql;
  /** 管理指令的連線（ow_admin）；不經過轉接站 */
  admin: Sql;
  control: DbControl;
  /** 從連不上恢復之後，等斷線的消息都傳到後端；不等的話，剛恢復的那一下還會撞到舊連線 */
  settled(): Promise<void>;
  /** 每一段送往資料庫的資料隨機慢 0 到 ms 毫秒，用來打亂同時發生的事的先後 */
  jitter(ms: number): void;
  /** 送到這種內容（查詢或參數）的連線從此不出聲：連著、收下、永遠不回。null＝之後的不再這樣，已經不出聲的還是不出聲 */
  silence(match: RegExp | null): void;
  /** 接下來跳過 skip 條，再拒絕 n 條新連線：連線不足 */
  refuse(n: number, skip?: number): void;
  /**
   * mode('error') 時怎麼斷新的連線。reset（平常）：對方直接切斷，驅動程式馬上放棄；
   * polite：接起來、好好道別（連線池重啟、滿載時會這樣），驅動程式當作等一下就好，自己一直重試
   */
  hangUp(how: 'reset' | 'polite'): void;
  /** 還有幾條沒拒絕到；0＝該拒絕的都拒絕過了 */
  refusing(): number;
  /** 下一個送查詢的連線從此卡死，別條不受影響 */
  stallNext(): void;
  /**
   * 跳過 skip 個之後的下一個 commit 出事。
   * cut：真的提交了，但回應送不回後端，連線斷掉；silent：真的提交了，但回應永遠不來，連線開著；never：沒送到資料庫就斷線，沒有提交；
   * held：還在路上，後端斷線了交易也還開著，等 land() 決定
   */
  loseCommit(skip?: number, how?: 'cut' | 'silent' | 'never' | 'held'): void;
  /** 停在路上的 commit：true＝終於送到、真的提交；false＝沒送到，整筆退回。回傳有沒有這樣的 commit */
  land(commit: boolean): boolean;
  /** 後端同時開著的連線：現在幾條；上次 count(true) 之後最多幾條 */
  /** 轉接站現在是不是正常 */
  ok(): boolean;
  count(reset?: boolean): { open: number; peak: number };
  close(): Promise<void>;
};

export async function makeDatabase(): Promise<Database> {
  const c = await (cluster ??= start()), database = `ow_${++c.n}`;
  await c.root.unsafe(`create database ${database} template ow_template owner ow_boss`);
  await c.root.unsafe(`revoke temporary on database ${database} from public`); // 資料庫層級的權限不會跟著範本複製
  const proxy = await makeProxy(c.port);
  const open = (user: string, pass: string, max: number) => postgres({ host: HOST, port: c.port, user, password: pass, database, max, ...quiet });
  const root = open('postgres', c.rootPassword, 3), admin = open('ow_admin', c.adminPassword, 2);
  return {
    url: `postgres://ow_app:${c.appPassword}@${HOST}:${proxy.port}/${database}`,
    appPassword: c.appPassword, root, admin, control: proxy.control, settled: proxy.settled, jitter: proxy.jitter, refuse: proxy.refuse, refusing: proxy.refusing, stallNext: proxy.stallNext, silence: proxy.silence, hangUp: proxy.hangUp, loseCommit: proxy.loseCommit, land: proxy.land, count: proxy.count, ok: proxy.ok,
    async close() {
      proxy.close();
      await Promise.all([root.end({ timeout: 2 }), admin.end({ timeout: 2 })]);
      await c.root.unsafe(`drop database if exists ${database} with (force)`);
    },
  };
}

/** 資料庫連線用完時回的 FATAL */
const tooMany = (() => {
  const body = Buffer.from('SFATAL\0VFATAL\0C53300\0Msorry, too many clients already\0\0'), head = Buffer.alloc(5);
  head.write('E');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
})();

async function makeProxy(target: number) {
  let mode: 'ok' | 'error' | 'hang' = 'ok', calls = 0, slow = 0, settled = Promise.resolve();
  let refusing = 0, skipping = 0, stalling = false, losing = -1, polite = false, how: 'cut' | 'silent' | 'never' | 'held' = 'cut', peak = 0;
  let silent: RegExp | null = null;
  let held: ((commit: boolean) => void) | undefined;
  const open = new Set<{ kill(): void; drain(): void }>();
  const server = createServer((client: Socket) => {
    if (mode === 'error') {
      // 等它先開口再斷：接起來就斷的話，後端看到的是哪一種要看作業系統
      client.on('error', () => {});
      client.once('data', () => { if (polite) client.end(); else client.resetAndDestroy(); });
      return;
    }
    if (skipping > 0) skipping--;
    else if (refusing > 0) {
      refusing--;
      client.on('error', () => {});
      client.once('data', () => { client.end(tooMany); });
      return;
    }
    const up = connect(target, HOST), waiting: Buffer[] = [];
    let stuck = false, lost = false, holding = false, gone = false;
    client.setNoDelay(true);
    up.setNoDelay(true);
    let timer: NodeJS.Timeout | undefined;
    const drain = () => {
      if (stuck || mode === 'hang' || timer) return;
      if (!slow) { for (const b of waiting.splice(0)) up.write(b); return; }
      if (!waiting.length) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!stuck && mode !== 'hang') { const b = waiting.shift(); if (b) up.write(b); }
        drain();
      }, Math.random() * slow);
    };
    const me = { kill() { clearTimeout(timer); open.delete(me); client.destroy(); if (holding) gone = true; else up.destroy(); }, drain };
    open.add(me);
    peak = Math.max(peak, open.size);
    client.on('data', (b: Buffer) => {
      if (holding) return; // 後端道別也傳不過去
      if (b[0] === 0x51 || b[0] === 0x50 || b[0] === 0x42) calls++; // Q、P、B 開頭才是查詢；連線、登入、道別不算
      if (stalling && (b[0] === 0x51 || b[0] === 0x50 || b[0] === 0x42)) { stalling = false; stuck = true; }
      if (silent && (b[0] === 0x51 || b[0] === 0x50 || b[0] === 0x42) && silent.test(b.toString('latin1'))) stuck = true;
      if (losing >= 0 && /\bcommit\b/i.test(b.toString('latin1'))) lost = losing-- === 0;
      if (lost && how === 'never') { me.kill(); return; }
      if (lost && how === 'held') {
        lost = false;
        holding = true;
        held = (commit) => { holding = false; if (commit) up.write(b); else me.kill(); };
        return;
      }
      waiting.push(b);
      drain();
    });
    up.on('data', (b: Buffer) => { if (gone) me.kill(); else if (!lost || !b.includes('COMMIT')) client.write(b); else if (how === 'cut') me.kill(); });
    for (const s of [client, up]) { s.on('error', me.kill); s.on('close', me.kill); }
  });
  /** 斷線的消息都傳到了，而且新的連線真的通得到資料庫（只打招呼，不算查詢） */
  async function reachable() {
    await new Promise((ok) => { setTimeout(ok, 30); });
    const s = connect(port, HOST);
    await new Promise((ok) => { s.on('error', ok); s.on('close', ok); s.on('data', ok); s.on('connect', () => { s.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])); }); });
    s.destroy();
  }
  await new Promise<void>((ok) => { server.listen(0, HOST, ok); });
  server.unref();
  const { port } = server.address() as AddressInfo;
  const control: DbControl = {
    mode(m) {
      if (mode === 'error' && m !== 'error' && server.listening) settled = reachable();
      mode = m;
      for (const c of [...open]) if (m === 'error') c.kill(); else c.drain();
    },
    calls: () => calls,
  };
  return {
    port, control, settled: () => settled,
    refuse: (n: number, skip = 0) => { refusing = n; skipping = skip; },
    refusing: () => refusing,
    stallNext: () => { stalling = true; },
    silence: (match: RegExp | null) => { silent = match; },
    ok: () => mode === 'ok',
    loseCommit: (skip = 0, kind = 'cut' as typeof how) => { losing = skip; how = kind; },
    land: (commit: boolean) => { const go = held; held = undefined; go?.(commit); return !!go; },
    hangUp: (kind: 'reset' | 'polite') => { polite = kind === 'polite'; },
    count: (reset = false) => { if (reset) peak = open.size; return { open: open.size, peak }; },
    jitter: (ms: number) => { slow = ms; for (const c of open) c.drain(); },
    close: () => { mode = 'error'; held?.(false); for (const c of [...open]) c.kill(); server.close(); },
  };
}
