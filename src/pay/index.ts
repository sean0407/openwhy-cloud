// 付款：綠界信用卡一次付清、付款頁、退款、電子發票、排程。約定見 CONTRACT.md「付款」。
// 只有骨架，還沒寫。要做到的事寫在 test/pay/；介面就是下面兩個函式。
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
  ECPAY_CREDIT_CHECK?: string;
  ECPAY_INVOICE_MERCHANT_ID?: string;
  ECPAY_INVOICE_HASH_KEY?: string;
  ECPAY_INVOICE_HASH_IV?: string;
  ECPAY_SELLER_NAME?: string;
  ECPAY_SELLER_TAX_ID?: string;
  /** 登入模組的 auth.identify */
  identify(request: Request): Promise<Account | null>;
  /** 帳號物件裡扣場那一半的遠端代理：退款前先叫它把還沒寫進資料庫的扣場補寫 */
  quota(accountId: string): { flush(): Promise<void> };
  /** 只有測試會給 */
  deps?: { now?: () => number; fetch?: typeof fetch };
};
/** 有金鑰，不能送到瀏覽器，也不能印出來。其他欄位由寫的人決定 */
export type PayConfig = { mode: 'test' | 'live'; base: string; seller: { name: string; tax_id: string } | null };
export type Swept = { done: boolean; stuck: { kind: 'refund' | 'invoice'; trade_no: string; since: Date }[] };

/** 沒有任何 ECPAY_ 設定是 null（還沒開放付款）。缺一部分、寫錯或混用就丟錯，訊息只有變數名稱 */
export function payConfig(_env: Partial<PayEnv>): PayConfig | null {
  throw new Error('付款還沒寫');
}

/** handle：/v1/pay*、/pay*。sweep：Worker 的 scheduled 每 10 分鐘呼叫一次，不丟錯 */
export function createPay(_env: PayEnv): { handle(request: Request): Promise<Response>; sweep(): Promise<Swept> } {
  throw new Error('付款還沒寫');
}
