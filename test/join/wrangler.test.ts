// 接線：wrangler.jsonc 的內容。只讀檔案，不登入、不部署。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { WRANGLER, rawWrangler, wrangler, type Config } from './settings.ts';

const text = () => readFileSync(WRANGLER, 'utf8');
const raw = () => rawWrangler() as Config & { env?: Record<string, Config> };
const ENVS = ['staging', 'production'] as const;
const NEEDED = ['ADMIN_KEY', 'ANTHROPIC_API_KEY', 'DATABASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'];
const PAID = ['PAY_DATABASE_URL', 'ECPAY_MERCHANT_ID', 'ECPAY_HASH_KEY', 'ECPAY_HASH_IV', 'ECPAY_INVOICE_MERCHANT_ID', 'ECPAY_INVOICE_HASH_KEY', 'ECPAY_INVOICE_HASH_IV', 'ALERT_URL'];

test('wrangler｜進入點、相容日期、nodejs_compat、每 10 分鐘的排程', () => {
  const c = raw();
  assert.equal(c.main, 'src/index.ts');
  assert.ok(/^\d{4}-\d\d-\d\d$/.test(c.compatibility_date!) && c.compatibility_date! >= '2026-11-17', c.compatibility_date);
  assert.ok(c.compatibility_flags?.includes('nodejs_compat'));
  assert.ok(!c.compatibility_flags!.some((f) => /^(no_|disable_)/.test(f)), '不能關掉預設的行為');
  for (const env of ENVS) assert.deepEqual(wrangler(env).triggers?.crons, ['*/10 * * * *'], env);
});
test('wrangler｜三個持久物件用 SQLite 儲存建立，兩個環境都綁好', () => {
  assert.deepEqual(raw().migrations?.flatMap((m) => m.new_sqlite_classes ?? []).sort(), ['Accounts', 'Signins', 'Site']);
  assert.ok(raw().migrations!.every((m) => m.tag && !m.new_classes && !m.deleted_classes), '免費方案只有 SQLite；不能刪類別');
  for (const env of ENVS) assert.deepEqual(wrangler(env).durable_objects?.bindings!.map((b) => [b.name, b.class_name, b.script_name]).sort(), [['ACCOUNTS', 'Accounts', undefined], ['SIGNINS', 'Signins', undefined], ['SITE', 'Site', undefined]], env);
});
test('wrangler｜開始登入的次數限制：兩個環境各自計算', () => {
  const ids = ENVS.map((env) => {
    const all = wrangler(env).ratelimits;
    assert.equal(all?.length, 1, env);
    assert.equal(all![0]!.name, 'START_LIMIT');
    assert.deepEqual(all![0]!.simple, { limit: 20, period: 60 });
    assert.match(all![0]!.namespace_id, /^[1-9]\d*$/);
    return all![0]!.namespace_id;
  });
  assert.notEqual(ids[0], ids[1]);
});
test('wrangler｜只有 staging 與 production；名稱、變數分開，必要的密鑰只列名稱', () => {
  const c = raw();
  assert.deepEqual(Object.keys(c.env ?? {}).sort(), ['production', 'staging']);
  assert.deepEqual([c.vars ?? {}, c.durable_objects?.bindings ?? [], c.ratelimits ?? []], [{}, [], []], '沒選環境就部署時，不能是一個能用的後端');
  for (const env of ENVS) {
    const e = c.env![env]!;
    assert.equal(e.vars?.ENVIRONMENT, env);
    for (const k of NEEDED) assert.ok(e.secrets?.required?.includes(k), `${env} 少了 ${k}`);
    for (const k of Object.keys(e.vars ?? {})) assert.ok(![...NEEDED, ...PAID].includes(k), `${k} 是密鑰，不能寫在變數裡`);
    assert.equal(e.vars?.TEST_ISSUER, undefined);
  }
  assert.notEqual(wrangler('staging').name, wrangler('production').name);
});
test('wrangler｜說明與條款的版本：staging 有編的，寫在變數裡；正式環境在文字核准之前沒有，也不列成密鑰', () => {
  const c = raw(), names = ['PRIVACY_VERSIONS', 'TERMS_VERSIONS'] as const, seen: string[] = [];
  for (const name of names) {
    const all = String(c.env!.staging!.vars?.[name] ?? '').split(',');
    assert.ok(all.every((v) => /^[A-Za-z0-9_-]{43}$/.test(v)) && new Set(all).size === all.length, `staging 的 ${name}：${all.join()}`);
    seen.push(...all);
    // 核准之後換成真的版本時，連這裡一起改：要是核准的那幾個，而且不能有 staging 編的
    assert.equal(c.env!.production!.vars?.[name], undefined, `production 不能有還沒核准的 ${name}`);
    for (const env of ENVS) assert.ok(!c.env![env]!.secrets?.required?.includes(name), `${name} 不是密鑰`);
  }
  assert.equal(new Set(seen).size, seen.length, '兩份的版本不能一樣');
});
test('wrangler｜平台自己的紀錄不能有網址參數：關掉每次請求的紀錄與追蹤', () => {
  for (const env of ENVS) {
    const c = wrangler(env), o = c.observability!;
    assert.deepEqual([o.redact_query_string, o.logs?.invocation_logs, o.traces?.enabled ?? false], [true, false, false], env);
    assert.ok(!c.logpush && !c.tail_consumers?.length && !(c as any).streaming_tail_consumers?.length, env);
    assert.ok(o.logs?.enabled || o.enabled, '自己寫的紀錄要留得到');
    assert.ok(!o.logs?.destinations?.length, env);
  }
});
test('wrangler｜檔案裡沒有帳號代碼、金鑰、連線字串、真的網域', () => {
  const t = text();
  assert.doesNotMatch(t, /account_id|zone_id|api_token|postgres(ql)?:|neon\.tech|sk-ant|-----BEGIN|@/);
  assert.doesNotMatch(t, /\b[\da-f]{32}\b/i, '像是帳號代碼');
  for (const [, host] of t.matchAll(/https?:\/\/([^/"\s]+)/g)) assert.match(host!, /(^|\.)(example\.com|cloudflare\.com)$/, '公開專案只用虛構的網域');
});
test('wrangler｜不開預覽網址：每次部署不會多一個公開的入口', () => {
  for (const env of ENVS) assert.equal(wrangler(env).preview_urls, false, env);
  assert.equal(rawWrangler().preview_urls, false); // 沒寫明時，有 workers.dev 就會自動打開
});
