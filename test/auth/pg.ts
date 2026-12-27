// 本機 Postgres：每個測試檔一台，開始前先開好；每條檢查各有一個全新的資料庫。
// 後端只拿得到 ow_app 的連線字串，而且中間隔著一個轉接站，用來模擬資料庫連不上、卡住、忽快忽慢。
import { after, before } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import type { DbControl } from '../contract/harness.ts';

export type Sql = postgres.Sql;

const HOST = '127.0.0.1';
const password = () => randomBytes(12).toString('hex');
const quiet = { onnotice: () => {}, connection: { lock_timeout: 6000, statement_timeout: 8000 } };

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
    appPassword: c.appPassword, root, admin, control: proxy.control, settled: proxy.settled, jitter: proxy.jitter,
    async close() {
      proxy.close();
      await Promise.all([root.end({ timeout: 2 }), admin.end({ timeout: 2 })]);
      await c.root.unsafe(`drop database if exists ${database} with (force)`);
    },
  };
}

async function makeProxy(target: number) {
  let mode: 'ok' | 'error' | 'hang' = 'ok', calls = 0, slow = 0, settled = Promise.resolve();
  const open = new Set<{ kill(): void; drain(): void }>();
  const server = createServer((client: Socket) => {
    if (mode === 'error') { client.destroy(); return; }
    const up = connect(target, HOST), waiting: Buffer[] = [];
    client.setNoDelay(true);
    up.setNoDelay(true);
    let timer: NodeJS.Timeout | undefined;
    const drain = () => {
      if (mode === 'hang' || timer) return;
      if (!slow) { for (const b of waiting.splice(0)) up.write(b); return; }
      if (!waiting.length) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (mode !== 'hang') { const b = waiting.shift(); if (b) up.write(b); }
        drain();
      }, Math.random() * slow);
    };
    const me = { kill() { clearTimeout(timer); open.delete(me); client.destroy(); up.destroy(); }, drain };
    open.add(me);
    client.on('data', (b: Buffer) => {
      if (b[0] === 0x51 || b[0] === 0x50 || b[0] === 0x42) calls++; // Q、P、B 開頭才是查詢；連線、登入、道別不算
      waiting.push(b);
      drain();
    });
    up.on('data', (b: Buffer) => { client.write(b); });
    for (const s of [client, up]) { s.on('error', me.kill); s.on('close', me.kill); }
  });
  await new Promise<void>((ok) => { server.listen(0, HOST, ok); });
  server.unref();
  const control: DbControl = {
    mode(m) {
      if (mode === 'error' && m !== 'error') settled = new Promise((ok) => { setTimeout(ok, 30); });
      mode = m;
      for (const c of [...open]) if (m === 'error') c.kill(); else c.drain();
    },
    calls: () => calls,
  };
  return {
    port: (server.address() as AddressInfo).port, control, settled: () => settled,
    jitter: (ms: number) => { slow = ms; for (const c of open) c.drain(); },
    close: () => { mode = 'error'; for (const c of [...open]) c.kill(); server.close(); },
  };
}
