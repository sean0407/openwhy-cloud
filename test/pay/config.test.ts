// 收款設定：測試與正式不能混用；缺一部分就關閉；錯誤訊息只有變數名稱。寫功能的人不能改 test/pay。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BILL, PATH, SHOP } from './ecpay.ts';
import { ENV, HOUR, LIVE as REAL, clean, load, suite, words, type Env } from './kit.ts';

const check = suite();
const DB = { DATABASE_URL: 'postgres://ow_app:x@localhost/ow', PAY_DATABASE_URL: 'postgres://ow_pay:y@localhost/ow' };
const TEST: Env = { ...DB, ...ENV }, LIVE: Env = { ...DB, ...REAL };
const KEYS = Object.keys(ENV).filter((k) => k !== 'ENVIRONMENT' && k !== 'ECPAY_MODE').concat('PAY_DATABASE_URL');
/** 要丟錯，訊息提到那個變數，而且沒有任何值 */
async function stops(env: Env, about: string) {
  const { payConfig } = await load();
  assert.throws(() => payConfig(env), (e: Error) => {
    assert.ok(e.message.includes(about), `${about}：${e.message}`);
    clean('錯誤訊息', `${e.message}${e.stack}`);
    for (const v of ['ow_pay:y', '虛構收款', '00000022']) assert.ok(!e.message.includes(v));
    return true;
  }, about);
}

test('完全沒有設定：還沒開放，不是錯誤', async () => {
  const { payConfig } = await load();
  for (const env of [{}, { ...DB, ENVIRONMENT: 'production' }, { ECPAY_MODE: '', ECPAY_HASH_KEY: ' ' }] as Env[]) assert.equal(payConfig(env), null);
});
test('正式：少任何一個都不行，收款單位的名稱與統編也是', async () => {
  const { payConfig } = await load(), c = payConfig(LIVE)!;
  assert.deepEqual([c.mode, c.base, c.seller], ['live', 'https://pay.example.com', { name: LIVE.ECPAY_SELLER_NAME, tax_id: LIVE.ECPAY_SELLER_TAX_ID }]);
  for (const k of [...KEYS, 'ECPAY_SELLER_NAME', 'ECPAY_SELLER_TAX_ID']) for (const v of [undefined, '', '  ']) await stops({ ...LIVE, [k]: v }, k);
  await stops({ ...LIVE, ECPAY_SELLER_TAX_ID: '12345678' }, 'ECPAY_SELLER_TAX_ID');
});
test('測試：收款單位可以還沒有，其他缺了就不行', async () => {
  const { payConfig } = await load(), c = payConfig(TEST)!;
  assert.deepEqual([c.mode, c.seller], ['test', null]);
  for (const k of KEYS) await stops({ ...TEST, [k]: undefined }, k);
});
test('不需要商家檢查碼：沒有也能用；舊的還留著、寫成什麼都不算錯，也不算有設定', async () => {
  const { payConfig } = await load();
  for (const v of [undefined, '', ' ', 'abc', '11223344']) {
    for (const env of [TEST, LIVE]) assert.deepEqual(payConfig({ ...env, ECPAY_CREDIT_CHECK: v }), payConfig(env));
    assert.equal(payConfig({ ...DB, ENVIRONMENT: 'production', ECPAY_CREDIT_CHECK: v }), null);
  }
});
test('模式沒寫、寫錯、只設了一部分：不猜', async () => {
  for (const mode of [undefined, '', 'production', 'TEST', 'live ', 'stage']) await stops({ ...TEST, ECPAY_MODE: mode }, 'ECPAY_MODE');
  await stops({ ECPAY_HASH_KEY: SHOP.key }, 'ECPAY_MODE');
});
test('測試與正式不能混用：正式環境只能用 live，其他環境只能用 test；沒寫是哪個環境也不行', async () => {
  for (const ENVIRONMENT of ['staging', 'development', 'preview', 'Production']) await stops({ ...LIVE, ENVIRONMENT }, 'ECPAY_MODE');
  await stops({ ...TEST, ENVIRONMENT: 'production' }, 'ECPAY_MODE');
  for (const env of [LIVE, TEST]) for (const ENVIRONMENT of [undefined, '', ' ']) await stops({ ...env, ENVIRONMENT }, 'ENVIRONMENT');
});
test('正式網址一定是 https、沒有路徑與連接埠；金鑰長度要對', async () => {
  for (const url of ['http://pay.example.com', 'pay.example.com', 'https://localhost', 'https://pay.example.com/x', 'https://pay.example.com:8443', 'https://u:p@pay.example.com']) await stops({ ...LIVE, PUBLIC_BASE_URL: url }, 'PUBLIC_BASE_URL');
  for (const k of ['ECPAY_HASH_KEY', 'ECPAY_HASH_IV', 'ECPAY_INVOICE_HASH_KEY', 'ECPAY_INVOICE_HASH_IV']) await stops({ ...LIVE, [k]: BILL.key.slice(1) }, k);
});
test('收款的連線不能和網站的一樣：網站身分一定加不了場次', async () => {
  await stops({ ...LIVE, PAY_DATABASE_URL: LIVE.DATABASE_URL }, 'PAY_DATABASE_URL');
  await stops({ ...TEST, PAY_DATABASE_URL: 'postgres://ow_app:z@localhost/ow' }, 'PAY_DATABASE_URL');
});
for (const live of [false, true])
  check(`${live ? '正式' : '測試'}設定：付款、查詢、退款、發票全部只連${live ? '正式' : '測試'}網址，頁面說得清楚`, async (w) => {
    const a = await w.order(), b = await w.paid();
    w.ec.pay(a.t);
    w.later(HOUR);
    await w.sweep();
    assert.equal((await w.refund(b)).status, 200);
    w.later(HOUR);
    await w.sweep();
    await w.books(1, [[a, 'paid'], [b, 'refunded']]);
    const seen = new Set(w.ec.calls.map((c) => c.path));
    for (const p of [PATH.query, PATH.detail, PATH.act, PATH.issue, PATH.void]) assert.ok(seen.has(p), p);
    const { html } = await w.visit(), all = words(html);
    assert.equal(all.includes('測試環境'), !live);
    if (live) assert.ok(all.includes('虛構收款有限公司') && all.includes('00000022'), '要寫收款單位');
  }, { live });
