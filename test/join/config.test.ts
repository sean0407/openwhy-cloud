// 接線：設定缺了或寫錯。寫功能的人不能改 test/join。
import assert from 'node:assert/strict';
import { VERSIONS, VERSION_ENV } from '../contract/signin.ts';
import { ADMIN_KEY, ALERT_URL, PAY, check, isCode, type Env, type World } from './kit.ts';

const NEON = 'postgres://ow_app:not-a-real-pass@ep-fake-1-pooler.ap-southeast-1.aws.neon.tech/ow?sslmode=require';
const PAYDB = NEON.replace('ow_app:not-a-real-pass', 'ow_pay:not-a-real-pay');
const OFF = Object.fromEntries(Object.keys(PAY).filter((k) => k.startsWith('ECPAY_')).map((k) => [k, undefined]));
/** 不碰資料庫就看得出設定過不過：過了是 404，沒過是 503 */
const probe = (w: World) => w.api('GET', '/nope', null);
const configLines = (w: World) => w.logs().split('\n').filter((l) => l.startsWith('[config]'));
async function refused(w: World, ...names: string[]) {
  const plain = { error: { code: 'unavailable' } };
  for (const [method, path] of [['GET', '/nope'], ['GET', '/v1/me'], ['GET', '/v1/auth/start'], ['GET', '/pay'], ['POST', '/pay/notify'], ['POST', '/v1/agreements']] as const) {
    const r = await w.api(method, path, null);
    assert.deepEqual([r.status, r.body.error.code], [503, plain.error.code], path);
    for (const n of names) assert.ok(!r.text.includes(n), '回應裡不寫名稱');
  }
  const [line = ''] = configLines(w);
  assert.deepEqual((line.match(/[A-Z][A-Z_]{3,}/g) ?? []).sort(), [...names].sort(), `紀錄要列出缺的名稱：${line}`);
}
const bad = (what: string, env: Env, ...names: string[]) => check(`${what}：全部 503，紀錄寫 ${names.join('、')}，不寫值`, (w) => refused(w, ...names), { env });

for (const name of ['ENVIRONMENT', 'DATABASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ANTHROPIC_API_KEY', 'ADMIN_KEY', 'ACCOUNTS', 'SIGNINS', 'SITE', 'START_LIMIT']) bad(`沒有 ${name}`, { [name]: undefined, ...(name === 'ENVIRONMENT' && { DATABASE_URL: NEON }) }, name);
bad('只有空白', { ANTHROPIC_API_KEY: '  ', ADMIN_KEY: '' }, 'ANTHROPIC_API_KEY', 'ADMIN_KEY');
bad('環境名稱不認得', { ENVIRONMENT: 'prod', DATABASE_URL: NEON }, 'ENVIRONMENT');
for (const value of ['0', '-1', '1.5', '3 dollars', '1e9', 'Infinity']) bad(`個人費用上限寫成「${value}」`, { SPEND_PER_ACCOUNT_DAY_MICROS: value }, 'SPEND_PER_ACCOUNT_DAY_MICROS');
bad('全站費用上限寫錯', { SPEND_GLOBAL_DAY_MICROS: 'NaN' }, 'SPEND_GLOBAL_DAY_MICROS');
// 說明與條款的版本：沒有核准的文字就開不起來
const [[P1, P2], [T1, T2]] = [VERSIONS.privacy, VERSIONS.terms] as [string[], string[]];
for (const [what, value] of [
  ['沒有', undefined], ['空的', ''], ['只有空白', '  '], ['只有逗號', ','], ['最後多一個逗號', `${P1},`], ['前面多一個逗號', `,${P1}`], ['中間空一格', `${P1},,${P2}`], ['逗號後面有空白', `${P1}, ${P2}`], ['最後換行', `${P1}\n`], ['重複', `${P1},${P1}`], ['隔著重複', `${P2},${P1},${P2}`],
  ['少一個字', P1!.slice(1)], ['多一個字', `${P1}A`], ['有不能用的字', `${P1},${P2!.slice(0, 42)}+`], ['補了等號', `${P1!.slice(0, 42)}=`], ['用分號隔開', `${P1};${P2}`], ['加了引號', `"${P1}"`], ['還沒填的字樣', 'TODO'],
] as const) for (const name of ['PRIVACY_VERSIONS', 'TERMS_VERSIONS']) bad(`${name}：${what}`, { [name]: value }, name);
bad('兩份版本都沒有', { PRIVACY_VERSIONS: undefined, TERMS_VERSIONS: undefined }, 'PRIVACY_VERSIONS', 'TERMS_VERSIONS');
for (const ENVIRONMENT of ['staging', 'production']) bad(`${ENVIRONMENT} 沒有核准的版本`, { ENVIRONMENT, DATABASE_URL: NEON, ...OFF, PRIVACY_VERSIONS: undefined, TERMS_VERSIONS: undefined }, 'PRIVACY_VERSIONS', 'TERMS_VERSIONS');
check('版本只有一個、或有好幾個：都收，不寫紀錄', async (w) => {
  isCode(await probe(w), 404, 'not_found');
  Object.assign(w.env, VERSION_ENV, { TERMS_VERSIONS: `${T1},${T2},${P1}` });
  isCode(await probe(w), 404, 'not_found');
  assert.deepEqual(configLines(w), []);
}, { env: { PRIVACY_VERSIONS: P1, TERMS_VERSIONS: T1 } });

for (const ENVIRONMENT of ['staging', 'production']) {
  check(`${ENVIRONMENT}：Neon 連線池加 sslmode=require 才收`, async (w) => {
    isCode(await probe(w), 404, 'not_found');
    assert.deepEqual(configLines(w), []);
  }, { env: { ENVIRONMENT, DATABASE_URL: NEON, PAY_DATABASE_URL: PAYDB, ...OFF } });
  for (const [what, url] of [
    ['沒有 sslmode', NEON.replace('?sslmode=require', '')], ['sslmode=prefer', NEON.replace('require', 'prefer')], ['sslmode=disable', NEON.replace('require', 'disable')],
    ['兩個 sslmode', `${NEON}&sslmode=disable`], ['不是連線池', NEON.replace('-pooler', '')], ['不是 Neon', NEON.replace('neon.tech', 'example.com')], ['像 Neon 的別人', NEON.replace('neon.tech', 'neon.tech.example.com')],
    ['結尾像 neon.tech', NEON.replace('aws.neon.tech', 'aws.notneon.tech')], ['-pooler 不在第一段', NEON.replace('ep-fake-1-pooler.', 'ep-fake-1.x-pooler.')],
    ['host 參數', `${NEON}&host=evil.example.com`], ['channel_binding=require', `${NEON}&channel_binding=require`], ['這台電腦', 'postgres://ow_app:x@127.0.0.1:5432/ow?sslmode=require'], ['不是 postgres', NEON.replace('postgres:', 'https:')], ['看不懂', 'not a url'],
  ] as const) bad(`${ENVIRONMENT} 的 DATABASE_URL：${what}`, { ENVIRONMENT, DATABASE_URL: url, ...OFF }, 'DATABASE_URL');
}
// 從 Neon 後台複製下來的網址就帶著它。Workers 裡的資料庫套件拿不到伺服器憑證，一定連不上（見 binding.test.ts）
for (const [what, more] of [['require', 'channel_binding=require'], ['兩個', 'channel_binding=prefer&channel_binding=require'], ['看不懂的', 'channel_binding=sometimes']] as const) {
  const add = (url: string) => `${url}${url.includes('?') ? '&' : '?'}${more}`;
  const reason = (w: World, name: string) => {
    const lines = configLines(w).filter((l) => l.includes(name));
    assert.ok(lines.length > 0 && lines.every((l) => l.includes('channel_binding') && !/require|prefer|sometimes|postgres|neon/.test(l)), lines.join('\n') || w.logs());
  };
  check(`DATABASE_URL 帶 channel_binding（${what}）：開發環境也是全部 503，紀錄寫名稱與原因，不寫值`, async (w) => {
    await refused(w, 'DATABASE_URL');
    reason(w, 'DATABASE_URL');
  }, (db) => ({ env: { DATABASE_URL: add(db.url) } }));
  check(`PAY_DATABASE_URL 帶 channel_binding（${what}）：只關付款，紀錄與通知寫名稱與原因`, async (w) => {
    const p = await w.signIn();
    assert.equal((await w.api('GET', '/v1/pay', p.t)).body.open, false);
    reason(w, 'PAY_DATABASE_URL');
    await w.answer(p, await w.open(p, 'practice'));
    await w.scheduled();
    assert.equal(w.alerts.length, 1);
    assert.match(w.alerts[0]!.body, /PAY_DATABASE_URL[^A-Z]*channel_binding/);
  }, (db) => ({ env: { ALERT_URL, PAY_DATABASE_URL: add(db.url.replace('ow_app', 'ow_pay')) } }));
}
check('DATABASE_URL 沒問題的 channel_binding（prefer、disable）照收', async (w) => {
  isCode(await probe(w), 404, 'not_found');
  w.env.DATABASE_URL = `${NEON}&channel_binding=disable`;
  isCode(await probe(w), 404, 'not_found');
  assert.deepEqual(configLines(w), []);
}, { env: { ENVIRONMENT: 'staging', DATABASE_URL: `${NEON}&channel_binding=prefer`, PAY_DATABASE_URL: PAYDB, ...OFF } });
check('PAY_DATABASE_URL 不合：只關付款，其他照常；紀錄寫名稱', async (w) => {
  isCode(await probe(w), 404, 'not_found');
  await w.api('GET', '/pay', null);
  assert.match(w.logs(), /PAY_DATABASE_URL/);
}, { env: { ENVIRONMENT: 'staging', DATABASE_URL: NEON, PAY_DATABASE_URL: PAYDB.replace('-pooler', '') } });
check('ECPAY_* 全空：付款關閉，登入、場次、轉送照常', async (w) => {
  const p = await w.signIn();
  await w.answer(p, await w.open(p, 'practice'));
  const link = await w.api('POST', '/v1/pay/link', p.t, {});
  assert.deepEqual([link.status, link.body.error.message], [503, '付款還沒開放。']);
  assert.equal((await w.api('GET', '/v1/pay', p.t)).body.open, false);
}, { env: OFF });
check('少一個 ECPAY_ 設定：只關付款，紀錄寫名稱', async (w) => {
  const p = await w.signIn();
  assert.equal((await w.api('GET', '/v1/pay', p.t)).body.open, false);
  assert.match(w.logs(), /ECPAY_HASH_IV/);
}, { env: { ECPAY_HASH_IV: undefined } });
for (const [who, env] of [['個人', { SPEND_PER_ACCOUNT_DAY_MICROS: '1' }], ['全站', { SPEND_GLOBAL_DAY_MICROS: '1' }]] as const)
  check(`${who}費用上限的設定真的有用`, async (w) => {
    const p = await w.signIn(), id = await w.open(p, 'practice');
    let r: Response;
    for (let i = 0; ; i++) {
      r = await w.ask(p, id);
      if (r.status !== 503) break;
      await r.text();
      assert.ok(i < 40);
      await new Promise((ok) => { setTimeout(ok, 50); });
      w.time.advance(3000);
    }
    assert.deepEqual([r.status, (await r.json() as any).error.code, w.asked.length], [429, 'spend_limit', 0]);
  }, { env });
check('AI 金鑰只送往 AI；管理密鑰不能當金鑰用', async (w) => {
  const p = await w.signIn();
  await w.answer(p, await w.open(p, 'practice'));
  assert.equal(w.asked[0]!.headers.get('x-api-key'), w.env.ANTHROPIC_API_KEY);
  for (const [, v] of w.asked[0]!.headers) assert.ok(!v.includes(p.t.access) && !v.includes(ADMIN_KEY));
});
