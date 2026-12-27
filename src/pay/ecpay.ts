// 和綠界說話：檢查碼、加密、送要求。看不懂的回覆一律丟 Unclear，不當成功也不當失敗。
// 文件（https://developers.ecpay.com.tw 底下）：檢查碼 /2902/、產生訂單 /2862/、付款結果通知 /2878/、額外欄位 /5675/、查詢訂單 /2890/、
//   請退款 /2885/ 與流程 /2883/、信用卡明細 /2894/、開立發票 /7896/、作廢 /7906/、折讓 /7901/、查發票 /7923/、加密 /7958/
import { createCipheriv, createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import type { PayConfig } from './config.ts';

export type Fields = Record<string, string>;
export type Row = Record<string, any>;
/** 這一筆問不出結果，留給下一次或人工。訊息只能是程式裡寫好的字，會進記錄 */
export class Unclear extends Error {}

export const PRICE = 129;
export const ITEM = '面試場次 1 場';
const hosts = (c: PayConfig) => { const stage = c.mode === 'live' ? '' : '-stage'; return { pay: `https://payment${stage}.ecpay.com.tw`, bill: `https://einvoice${stage}.ecpay.com.tw` }; };
export const payHost = (c: PayConfig) => hosts(c).pay;

/** 台灣時間 yyyy/MM/dd HH:mm:ss */
export const taipei = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ').replaceAll('-', '/');
export function fromTaipei(v: unknown): Date {
  const m = /^(\d{4})[/-](\d\d)[/-](\d\d) (\d\d:\d\d:\d\d)$/.exec(String(v)), at = new Date(m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}+08:00` : NaN);
  if (Number.isNaN(at.getTime())) throw new Unclear('bad_time');
  return at;
}

export const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
export const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

/** 和 .NET 的 UrlEncode 一樣，差在大小寫；檢查碼會再全部轉小寫 */
const urlencode = (s: string) => encodeURIComponent(s).replace(/~/g, '%7E').replace(/'/g, '%27').replace(/%20/g, '+');
function mac(f: Fields, { shop }: PayConfig): string {
  const low = (s: string) => s.toLowerCase(), names = Object.keys(f).filter((k) => k !== 'CheckMacValue').sort((a, b) => (low(a) < low(b) ? -1 : 1));
  return createHash('sha256').update(low(urlencode(`HashKey=${shop.key}&${names.map((k) => `${k}=${f[k]}`).join('&')}&HashIV=${shop.iv}`))).digest('hex').toUpperCase();
}
export const signed = (f: Fields, c: PayConfig): Fields => ({ ...f, CheckMacValue: mac(f, c) });
export function parse(text: string): Fields {
  const all = [...new URLSearchParams(text)], f = Object.fromEntries(all);
  if (Object.keys(f).length !== all.length) throw new Unclear('repeated_field');
  return f;
}
/** 綠界簽過的內容：檢查碼與商店編號都要對 */
export function verified(text: string, c: PayConfig): Fields {
  const f = parse(text);
  if (!same(f.CheckMacValue ?? '', mac(f, c))) throw new Unclear('bad_mac');
  if (f.MerchantID !== c.shop.merchant) throw new Unclear('other_merchant');
  return f;
}

/** 送往綠界的表單 */
export const checkout = (o: Row, lang: string, c: PayConfig): { action: string; fields: Fields } => ({
  action: `${payHost(c)}/Cashier/AioCheckOut/V5`,
  fields: signed({
    MerchantID: c.shop.merchant, MerchantTradeNo: o.trade_no, MerchantTradeDate: taipei(o.created_at.getTime()), PaymentType: 'aio', TotalAmount: String(o.amount),
    TradeDesc: '面試場次', ItemName: ITEM, ReturnURL: `${c.base}/pay/notify`, ClientBackURL: `${c.base}/pay?lang=${lang}`, ChoosePayment: 'Credit', EncryptType: '1',
    // 退款要用通知裡的授權單號。銀聯卡關帳前不能取消，所以不收
    NeedExtraPaidInfo: 'Y', UnionPay: '2', ...(lang === 'en' && { Language: 'ENG' }),
  }, c),
});

/** 一次請求或一次排程用的綠界。blocked：綠界回 403（問太快）時呼叫 */
export function makeEcpay(c: PayConfig, now: () => number, fetcher: typeof fetch, blocked: () => Promise<unknown>) {
  let sent = 0;
  async function post(url: string, type: string, body: string): Promise<string> {
    sent++;
    let status: number, text: string;
    try {
      // Workers 不支援 redirect: 'error'；manual 時轉址不是 2xx，下面會擋
      const r = await fetcher(url, { method: 'POST', headers: { 'content-type': type }, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      status = r.status;
      text = await r.text();
    } catch { throw new Unclear('no_answer'); }
    if (status === 403) await blocked();
    if (status < 200 || status > 299) throw new Unclear(`http_${status}`);
    return text;
  }
  return {
    /** 送過幾個要求 */
    sent: () => sent,
    ask: (path: string, f: Fields) => post(hosts(c).pay + path, 'application/x-www-form-urlencoded', new URLSearchParams(signed(f, c)).toString()),
    /** 發票：傳輸成功而且解得開才有回覆；有沒有做成看 RtnCode */
    async bill(path: string, data: Row): Promise<Row> {
      const { merchant, key, iv } = c.bill, lock = createCipheriv('aes-128-cbc', key, iv);
      const Data = Buffer.concat([lock.update(urlencode(JSON.stringify({ MerchantID: merchant, ...data })), 'utf8'), lock.final()]).toString('base64');
      const text = await post(hosts(c).bill + path, 'application/json', JSON.stringify({ MerchantID: merchant, RqHeader: { Timestamp: Math.floor(now() / 1000) }, Data }));
      try {
        const o = JSON.parse(text) as Row, open = createDecipheriv('aes-128-cbc', key, iv);
        if (Number(o.TransCode) !== 1 || String(o.MerchantID) !== merchant) throw new Error();
        const r = JSON.parse(decodeURIComponent(Buffer.concat([open.update(Buffer.from(o.Data, 'base64')), open.final()]).toString('utf8').replace(/\+/g, '%20'))) as Row;
        if (!/^\d+$/.test(String(r.RtnCode))) throw new Error();
        return r;
      } catch { throw new Unclear('invoice_unreadable'); }
    },
  };
}
export type Ecpay = ReturnType<typeof makeEcpay>;
