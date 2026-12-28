// 收款設定。金鑰只從環境變數來；設定錯了只關閉付款，訊息只有變數名稱，沒有值。
import type { Account } from '../contract.ts';

export type PayEnv = {
  /** ow_app 的連線字串：付款連結、下單、開始退款 */
  DATABASE_URL: string;
  /** ow_pay 的連線字串：只用來記綠界的回覆與排程 */
  PAY_DATABASE_URL?: string;
  ENVIRONMENT?: string;
  PUBLIC_BASE_URL?: string;
  ECPAY_MODE?: string;
  ECPAY_MERCHANT_ID?: string;
  ECPAY_HASH_KEY?: string;
  ECPAY_HASH_IV?: string;
  ECPAY_INVOICE_MERCHANT_ID?: string;
  ECPAY_INVOICE_HASH_KEY?: string;
  ECPAY_INVOICE_HASH_IV?: string;
  ECPAY_SELLER_NAME?: string;
  ECPAY_SELLER_TAX_ID?: string;
  /** 登入模組的 auth.identify */
  identify(request: Request, by?: number): Promise<Account | null>;
  /** 沒寫或 on 照賣；off 只停止下單 */
  PAY_SALES?: string;
  /** 帳號物件裡扣場那一半的遠端代理：退款前先叫它把還沒寫進資料庫的扣場補寫，回 true 才算都寫進去了。by：最晚什麼時候要回答 */
  quota(accountId: string): { flush(by?: number): Promise<boolean> };
  /** 回覆之後還要做完的事：ctx.waitUntil。排程不用給 */
  waitUntil?(work: Promise<unknown>): void;
  /** 只有測試會給 */
  deps?: { now?: () => number; fetch?: typeof fetch };
};
type Keys = { merchant: string; key: string; iv: string };
/** 有金鑰，不能送到瀏覽器，也不能印出來 */
export type PayConfig = { mode: 'test' | 'live'; base: string; seller: { name: string; tax_id: string } | null; db: string; shop: Keys; bill: Keys };

/** 統一編號的檢查碼（財政部的規則） */
function taxOk(v: string): boolean {
  if (!/^\d{8}$/.test(v) || v === '00000000') return false;
  const sum = [...v].reduce((n, c, i) => { const x = Number(c) * [1, 2, 1, 2, 1, 2, 4, 1][i]!; return n + Math.floor(x / 10) + (x % 10); }, 0);
  return sum % 5 === 0 || (v[6] === '7' && sum % 5 === 4);
}
const userOf = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).username : '');

/** 沒有任何 ECPAY_ 設定是 null（還沒開放付款）。缺一部分、寫錯或混用就丟錯，訊息只有變數名稱 */
export function payConfig(env: Partial<PayEnv>): PayConfig | null {
  const all = env as Record<string, unknown>, get = (name: string) => { const v = all[name]; return typeof v === 'string' ? v.trim() : ''; };
  // 商家檢查碼（ECPAY_CREDIT_CHECK）已經不用，舊的還留著也不看
  if (!Object.keys(all).some((k) => k.startsWith('ECPAY_') && k !== 'ECPAY_CREDIT_CHECK' && get(k))) return null;
  const need = (name: string, ok: (v: string) => boolean = Boolean) => {
    const v = get(name);
    if (!v || !ok(v)) throw new Error(`${name} is missing or invalid`);
    return v;
  };
  // 不去空白、不猜
  const mode = env.ECPAY_MODE;
  if (mode !== 'test' && mode !== 'live') throw new Error('ECPAY_MODE must be test or live');
  if ((need('ENVIRONMENT') === 'production') !== (mode === 'live')) throw new Error('ECPAY_MODE must be live in production, and test everywhere else');
  // 綠界只送得到 443
  const base = need('PUBLIC_BASE_URL', (v) => { const u = URL.canParse(v) ? new URL(v) : null; return !!u && u.protocol === 'https:' && !u.port && u.href === `${u.origin}/` && /\.[a-z]/i.test(u.hostname); });
  const keys = (name: string): Keys => ({
    merchant: need(`${name}MERCHANT_ID`, (v) => /^[0-9A-Za-z]{1,10}$/.test(v)),
    key: need(`${name}HASH_KEY`, (v) => /^[\x21-\x7e]{16}$/.test(v)), iv: need(`${name}HASH_IV`, (v) => /^[\x21-\x7e]{16}$/.test(v)),
  });
  return {
    mode, base: new URL(base).origin,
    // 和網站同一個身分的話，網站就加得了場次
    db: need('PAY_DATABASE_URL', (v) => !!userOf(v) && userOf(v) !== userOf(env.DATABASE_URL)),
    shop: keys('ECPAY_'), bill: keys('ECPAY_INVOICE_'),
    seller: mode === 'live' || get('ECPAY_SELLER_NAME') || get('ECPAY_SELLER_TAX_ID') ? { name: need('ECPAY_SELLER_NAME'), tax_id: need('ECPAY_SELLER_TAX_ID', taxOk) } : null,
  };
}
