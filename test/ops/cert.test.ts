// 營運工具連遠端資料庫：憑證一定要驗證。自己一個檔案：test/auth/pg.ts 會擋掉所有連到別台的連線，這裡就驗不到東西。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import dns from 'node:dns';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as listen, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TLSSocket } from 'node:tls';
import { openDb } from '../../scripts/ops.ts';

/** 資料庫說這個人不能登入：不回的話，套件會當成等一下就好，一直重試 */
const NO = (() => { const body = Buffer.from('SFATAL\0C28000\0Mno\0\0'), head = Buffer.alloc(5); head.write('E'); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); })();
const HOST = 'db.example.com';
test('營運｜資料庫不在這台電腦：憑證不可信、主機名稱不符、不肯加密，都在送出帳號之前就斷；對的才繼續', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openwhy-ops-')), at = (f: string) => path.join(dir, f);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [HOST, 'other.example.com']) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`, '-keyout', at(`${name}.key`), '-out', at(`${name}.crt`)], { stdio: 'ignore' });
  }
  let cert: string | null = HOST;
  const heard: string[] = [], open = new Set<Socket>();
  /** 假裝的資料庫：回答要不要加密，再記下加密之後（或沒加密）收到的第一段話 */
  const server = listen((c) => {
    open.add(c);
    c.on('error', () => {});
    c.once('data', () => {
      c.write(cert ? 'S' : 'N');
      const s = cert ? new TLSSocket(c, { isServer: true, key: readFileSync(at(`${cert}.key`)), cert: readFileSync(at(`${cert}.crt`)) }) : c;
      s.on('error', () => {});
      s.once('data', (b: Buffer) => { heard.push(b.toString('latin1')); s.end(NO); });
    });
  });
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  t.after(() => { for (const c of open) c.destroy(); server.close(); });
  // 名字查到這台電腦，但看起來是遠端的
  t.mock.method(dns, 'lookup', (_host: string, o: any, done: any) => { const all = typeof o === 'object' && o?.all; (done ?? o)(null, all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4); });
  const { port } = server.address() as AddressInfo;
  const go = async (query: string) => { heard.length = 0; await assert.rejects(openDb(`postgres://ow_someone:not-a-real-pass@${HOST}:${port}/d${query}`)); return heard.join(); };
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => { if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before; });
  for (const query of ['', '?sslmode=require', '?sslmode=disable', '?sslmode=prefer']) assert.equal(await go(query), '', `自己簽的憑證 ${query}`);
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  assert.equal(await go('?sslmode=require'), '', '環境變數關不掉');
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  assert.match(await go(`?sslrootcert=${at(`${HOST}.crt`)}`), /ow_someone/, '可信而且名稱對的要繼續，不然上面幾條不算數');
  cert = 'other.example.com';
  assert.equal(await go(`?sslrootcert=${at('other.example.com.crt')}`), '', '名稱不符');
  cert = null;
  assert.equal(await go('?sslmode=prefer'), '', '不肯加密');
});
