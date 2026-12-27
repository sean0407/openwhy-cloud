// 綠界的替身：照官方文件的欄位、檢查碼與加密另外寫一份，和被測的程式沒有共用，兩邊才對得出錯。完全不連網路。
// 商店編號、金鑰、卡號都是編的，不是綠界公開的測試商店。
// 文件（https://developers.ecpay.com.tw 底下）：檢查碼 /2902/、產生訂單 /2862/、付款結果通知 /2878/、額外回傳參數 /5675/、查詢訂單 /2890/、
//   請退款 /2885/ 與流程 /2883/、信用卡明細 /2894/、用訂單編號查明細 /9088/（加密 /9103/）、手機條碼驗證 /7886/、開立發票 /7896/、作廢 /7906/、
//   折讓 /7901/、查發票 /7923/、加密 /7958/
// 文件互相矛盾，兩種都做得出來：查詢訂單的回覆有沒有授權單號（/2890/ 沒列、/5675/ 說有；預設是比較難的沒有），見 extra()；
//   明細的授權時間是 24 小時制還是「上午／下午」（/2894/ 的說明和範例不同；預設 24 小時制），見 twelve()。
// 文件沒寫、這裡用猜的（到測試環境要核對）：退刷在 close_data 是一筆負的還是正的金額，見 plus()；沒成立的訂單查詢回 10200047；
//   查不到發票與編號重複的代碼；查詢與退款的回覆是沒有編碼的 a=b&c=d；不存在的手機條碼開立時會被拒；
//   個人發票不帶統編時 CustomerIdentifier 送空字串、CustomerName 可以是空的；放棄（N）當天就能送。
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

export const SHOP = { merchant: '9910001', key: 'FakeShopKey00001', iv: 'FakeShopIv000002', check: '55667788' };
export const BILL = { merchant: '9910002', key: 'FakeSlipKey00003', iv: 'FakeSlipIv000004' };
/** 編的卡號片段。收到通知時會有，但不能存、不能記 */
export const CARD = { card6no: '483916', card4no: '9052', auth_code: 'M4T8W1' };
/** 綠界原文裡的字，不能進記錄 */
export const RAW = ['餘額不足', '系統忙碌', '無法作廢', '載具有誤', '<html'];
const HOSTS = {
  test: { pay: 'https://payment-stage.ecpay.com.tw', bill: 'https://einvoice-stage.ecpay.com.tw', more: 'https://ecpayment-stage.ecpay.com.tw' },
  live: { pay: 'https://payment.ecpay.com.tw', bill: 'https://einvoice.ecpay.com.tw', more: 'https://ecpayment.ecpay.com.tw' },
};
export const PATH = {
  query: '/Cashier/QueryTradeInfo/V5', detail: '/CreditDetail/QueryTrade/V2', act: '/CreditDetail/DoAction', more: '/1.0.0/CreditDetail/QueryTrade',
  issue: '/B2CInvoice/Issue', find: '/B2CInvoice/GetIssue', void: '/B2CInvoice/Invalid', allow: '/B2CInvoice/Allowance', code: '/B2CInvoice/CheckBarcode',
};

export type Fields = Record<string, string>;
type Any = Record<string, any>;
const encode = (s: string) => encodeURIComponent(s).replace(/~/g, '%7E').replace(/'/g, '%27').replace(/%20/g, '+');
export function mac(f: Fields): string {
  const names = Object.keys(f).filter((k) => k !== 'CheckMacValue').sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const all = [`HashKey=${SHOP.key}`, ...names.map((k) => `${k}=${f[k]}`), `HashIV=${SHOP.iv}`].join('&');
  return createHash('sha256').update(encode(all).toLowerCase()).digest('hex').toUpperCase();
}
export const signed = (f: Fields): Fields => ({ ...f, CheckMacValue: mac(f) });
export const form = (f: Fields) => new URLSearchParams(f).toString();
/** 台灣時間 yyyy/MM/dd HH:mm:ss */
export const taipei = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ').replaceAll('-', '/');
/** /2894/ 的範例是另一種寫法：2016/5/12 下午 07:09:17。月、日不補零，凌晨與中午都是 12 點 */
export const taipei12 = (ms: number) => {
  const [, y, m, d, h, rest] = /^(\d+)\/(\d+)\/(\d+) (\d+)(:.+)$/.exec(taipei(ms))!, hour = Number(h);
  return `${y}/${Number(m)}/${Number(d)} ${hour < 12 ? '上午' : '下午'} ${String(hour % 12 || 12).padStart(2, '0')}${rest}`;
};
function seal(v: unknown, who = BILL) {
  const c = createCipheriv('aes-128-cbc', who.key, who.iv);
  return Buffer.concat([c.update(encode(JSON.stringify(v)), 'utf8'), c.final()]).toString('base64');
}
function unseal(s: string, who = BILL): Any {
  const c = createDecipheriv('aes-128-cbc', who.key, who.iv);
  return JSON.parse(decodeURIComponent(Buffer.concat([c.update(Buffer.from(s, 'base64')), c.final()]).toString('utf8').replace(/\+/g, '%20')));
}

type Close = { status: string; amount: string; sno: string; datetime: string };
export type Trade = { no: string; ecpay: string; amount: number; at: number; paid: boolean; failed: boolean; auth: number; status: string; close: Close[]; refunded: number; fields: Fields };
export type Invoice = { relate: string; number: string; at: number; amount: number; void: boolean; allowances: number[]; data: Any };
/** down：還沒處理就斷線。lost：處理完才斷線。refuse：明確拒絕、沒處理。garbage：看不懂的一頁。moved：轉址到別的地方。hang：等 release() 才處理。403：問太快被擋、沒處理 */
export type Trouble = 'down' | 'lost' | 'refuse' | 'garbage' | 'moved' | 'hang' | '403';

const HOUR = 3600_000, DAY = 24 * HOUR;
let serial = 0; // 同一個資料庫會用到好幾個替身，編號不能重複

export function ecpay({ live = false, now }: { live?: boolean; now: () => number }) {
  const hosts = HOSTS[live ? 'live' : 'test'];
  const trades = new Map<string, Trade>(), invoices = new Map<string, Invoice>();
  const calls: { path: string; ref: string; action?: string; at: number }[] = [], problems: string[] = [];
  const troubles: { path: string; how: Trouble; left: number }[] = [];
  const bad = (what: string) => { problems.push(what); };
  let hanging = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const needs = (what: string, f: Any, rules: Record<string, RegExp>) => {
    for (const [k, rule] of Object.entries(rules)) if (!rule.test(String(f[k] ?? ''))) bad(`${what}：${k} 不對（${JSON.stringify(f[k])}）`);
  };
  const checkMac = (what: string, f: Fields) => { if (f.CheckMacValue !== mac(f)) bad(`${what}：檢查碼不對`); };
  const mine = new RegExp(`^${SHOP.merchant}$`);

  /** 瀏覽器把表單送到綠界：檢查每一格，成立一筆交易 */
  function checkout(action: string, f: Fields): Trade {
    if (action !== `${hosts.pay}/Cashier/AioCheckOut/V5`) bad(`付款網址不對：${action}`);
    needs('產生訂單', f, {
      MerchantID: mine, MerchantTradeNo: /^[A-Za-z0-9]{1,20}$/, MerchantTradeDate: /^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d$/, PaymentType: /^aio$/, TotalAmount: /^[1-9]\d*$/,
      TradeDesc: /^[^<>&%'"]{1,200}$/, ItemName: /^[^<>&%'"]{1,400}$/, ReturnURL: /^https:\/\/[^/]+\/pay\/notify$/, ClientBackURL: /^https:\/\/[^/]+\/pay(\?lang=(zh|en))?$/,
      ChoosePayment: /^Credit$/, EncryptType: /^1$/,
      // 退款前要查信用卡明細，那需要通知裡的授權單號（gwsr），有這個才會給。銀聯卡關帳前不能取消，不收
      NeedExtraPaidInfo: /^Y$/, UnionPay: /^2$/,
      // 不寫是中文
      Language: /^(ENG)?$/,
    });
    checkMac('產生訂單', f);
    if (Math.abs(Date.parse(`${(f.MerchantTradeDate ?? '').replaceAll('/', '-').replace(' ', 'T')}+08:00`) - now()) > 600_000) bad(`產生訂單：MerchantTradeDate 不是現在的台灣時間（${f.MerchantTradeDate}）`);
    if (f.PlatformID) bad('產生訂單：一般商店不能帶 PlatformID');
    // 這個網址由瀏覽器從綠界送過來，內容不能信；結果只看 ReturnURL
    if (f.OrderResultURL) bad('產生訂單：不要用 OrderResultURL');
    if (trades.has(f.MerchantTradeNo!)) bad('產生訂單：MerchantTradeNo 重複');
    const n = ++serial;
    const t: Trade = { no: f.MerchantTradeNo!, ecpay: `26122812${String(n).padStart(8, '0')}`, amount: Number(f.TotalAmount), at: now(), paid: false, failed: false, auth: 20_000_000 + n * 10, status: '未授權', close: [], refunded: 0, fields: f };
    trades.set(t.no, t);
    return t;
  }
  /** 刷卡成功（還沒通知） */
  const pay = (t: Trade) => Object.assign(t, { paid: true, at: now(), status: '已授權' });
  const decline = (t: Trade) => Object.assign(t, { failed: true });
  /** 綠界每天結帳前後的樣子 */
  const settle = (t: Trade, status: '已授權' | '要關帳' | '已關帳') => {
    t.status = status === '已關帳' ? status : '已授權';
    t.close = status === '已授權' ? [] : [{ status, amount: String(t.amount), sno: String(t.auth), datetime: taipei(now()) }];
  };
  /** 額外回傳參數（/5675/），下單時要求才有 */
  const more = (t: Trade): Fields => (t.fields.NeedExtraPaidInfo === 'Y' ? { ...CARD, gwsr: String(t.auth), amount: String(t.amount), eci: '5', process_date: taipei(t.at), staed: '0', stage: '0', stast: '0', red_dan: '0', red_de_amt: '0', red_ok_amt: '0', red_yet: '0' } : {});
  /** 付款結果通知的欄位，還沒簽 */
  const news = (t: Trade, change: Fields = {}): Fields => ({
    MerchantID: SHOP.merchant, MerchantTradeNo: t.no, StoreID: '', RtnCode: t.paid ? '1' : '10100248', RtnMsg: t.paid ? '交易成功' : '拒絕交易', TradeNo: t.ecpay, TradeAmt: String(t.amount),
    PaymentDate: taipei(t.at), PaymentType: 'Credit_CreditCard', PaymentTypeChargeFee: '5', TradeDate: taipei(t.at), SimulatePaid: '0', CustomField1: '', CustomField2: '', CustomField3: '', CustomField4: '',
    ...more(t),
    ...change,
  });
  const notice = (t: Trade, change: Fields = {}) => form(signed(news(t, change)));

  const text = (body: string, type = 'text/html') => new Response(body, { headers: { 'content-type': type } });
  const plain = (f: Fields) => text(Object.entries(f).map(([k, v]) => `${k}=${v}`).join('&'));

  let twist: Fields = {}, forged = false, extra = false, positive = false, zeros = false, twelve = false;
  /** 不存在的手機條碼；財政部維護中 */
  const unknown = new Set<string>();
  let treasury: 'ok' | 'down' = 'ok';
  /** 明細的授權時間改成別的 */
  const authTimes = new Map<Trade, string>();
  function query(f: Fields, refuse: boolean) {
    needs('查詢訂單', f, { MerchantID: mine, MerchantTradeNo: /./, TimeStamp: /^\d{10}$/ });
    checkMac('查詢訂單', f);
    if (Math.abs(Number(f.TimeStamp) * 1000 - now()) > 180_000) bad('查詢訂單：TimeStamp 超過 3 分鐘');
    const t = trades.get(f.MerchantTradeNo!);
    const own = { CustomField1: '', CustomField2: '', CustomField3: '', CustomField4: '' };
    if (!t || refuse) return plain(signed({ MerchantID: SHOP.merchant, MerchantTradeNo: f.MerchantTradeNo!, StoreID: '', TradeNo: '', TradeAmt: '0', PaymentDate: '', PaymentType: '', HandlingCharge: '0', PaymentTypeChargeFee: '0', TradeDate: '', TradeStatus: '10200047', ItemName: '', ...own }));
    const answer = signed({
      // /2890/ 列出的就這些
      MerchantID: SHOP.merchant, MerchantTradeNo: t.no, StoreID: '', TradeNo: t.ecpay, TradeAmt: String(t.amount), PaymentDate: t.paid ? taipei(t.at) : '', PaymentType: t.paid ? 'Credit_CreditCard' : '',
      HandlingCharge: '5', PaymentTypeChargeFee: '5', TradeDate: taipei(t.at), TradeStatus: t.paid ? '1' : t.failed ? '10200095' : '0', ItemName: t.fields.ItemName!, ...own,
      ...(extra && t.paid ? more(t) : {}), ...(forged ? {} : twist),
    });
    return plain(forged ? { ...answer, ...twist } : answer);
  }
  function detail(f: Fields, refuse: boolean) {
    checkMac('信用卡明細', f);
    const t = [...trades.values()].find((x) => String(x.auth) === (f.CreditRefundId ?? '').replace(/^0+/, ''));
    if (f.MerchantID !== SHOP.merchant || f.CreditCheckCode !== SHOP.check) bad('信用卡明細：商店編號或檢查碼設定不對');
    const none = !t?.paid || f.CreditAmount !== String(t.amount);
    if (none) bad('信用卡明細：授權單號或金額不對');
    if (none || refuse) return text(JSON.stringify({ RtnMsg: refuse ? 'error' : 'error_nopay', RtnValue: '' }), 'application/json');
    return text(JSON.stringify({ RtnMsg: '', RtnValue: { TradeID: `${zeros ? '00' : ''}${t.auth}`, amount: String(t.amount), clsamt: t.status === '已關帳' ? String(t.amount) : '0', authtime: authTimes.get(t) ?? (twelve ? taipei12 : taipei)(t.at), status: t.status, close_data: t.close } }), 'application/json');
  }
  /** 用訂單編號查明細（/9088/）：加密的 JSON，用付款那一組金鑰；狀態是英文，沒有 RtnCode */
  function find(body: string, refuse: boolean) {
    let o: Any = {}, d: Any = {};
    try { o = JSON.parse(body); d = unseal(o.Data, SHOP); } catch { bad('用訂單編號查明細：內容解不開'); }
    if (o.MerchantID !== SHOP.merchant || d.MerchantID !== SHOP.merchant || d.PlatformID) bad('用訂單編號查明細：商店編號不對');
    if (!(Math.abs(Number(o.RqHeader?.Timestamp) * 1000 - now()) <= 600_000)) bad('用訂單編號查明細：Timestamp 超過 10 分鐘');
    const say = (v: Any) => text(JSON.stringify({ MerchantID: SHOP.merchant, RpHeader: { Timestamp: Math.floor(now() / 1000) }, TransCode: 1, TransMsg: 'Success', Data: seal(v, SHOP) }), 'application/json');
    const t = trades.get(d.MerchantTradeNo), english = { 已取消: 'Canceled', 已授權: 'Authorized', 要關帳: 'To be captured', 已關帳: 'Captured', 操作取消: 'Operation canceled' } as Fields;
    if (!t?.paid || refuse) return say({ RtnMsg: refuse ? 'error' : 'error_nopay' });
    const CloseData = t.close.length ? t.close.map((c) => ({ Status: english[c.status], Amount: Number(c.amount), DateTime: c.datetime })) : {};
    return say({ RtnMsg: '', RtnValue: { TradeID: t.auth, Amount: t.amount, ClsAmt: t.status === '已關帳' ? t.amount : 0, AuthTime: taipei(t.at), Status: english[t.status] ?? '' }, CloseData });
  }
  /** 自動關帳的取消要在授權隔天 06:00（台灣）之後（/2885/） */
  const nextMorning = (at: number) => Math.floor((at + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR;
  function act(f: Fields, refuse: boolean) {
    checkMac('退款', f);
    const t = trades.get(f.MerchantTradeNo!), clock = taipei(now()).slice(11, 16);
    if (clock >= '20:15' && clock < '20:30') bad('退款：20:15 到 20:30 不能呼叫（文件 2885）');
    const say = (ok: boolean, RtnMsg = '') => plain({ MerchantID: SHOP.merchant, MerchantTradeNo: f.MerchantTradeNo ?? '', TradeNo: f.TradeNo ?? '', RtnCode: ok ? '1' : '0', RtnMsg });
    if (f.Action === 'E' && t && now() < nextMorning(t.at)) { bad('退款：授權隔天 06:00 之前不能送 E（文件 2885）'); return say(false); }
    if (f.MerchantID !== SHOP.merchant || !t?.paid || f.TradeNo !== t.ecpay || f.TotalAmount !== String(t.amount)) { bad('退款：交易編號或金額不對'); return say(false); }
    if (refuse) return say(false, '餘額不足');
    const last = t.close.filter((c) => Number(c.amount) > 0 && !(positive && c.sno === String(t.auth + 1))).at(-1);
    if (f.Action === 'N' && (!last || last.status === '操作取消') && t.status !== '已取消') { t.status = '已取消'; t.refunded += t.amount; return say(true); }
    if (f.Action === 'E' && last?.status === '要關帳') { last.status = t.status = '操作取消'; return say(true); }
    if (f.Action === 'R' && last?.status === '已關帳') {
      t.refunded += t.amount; // 送兩次就真的退兩次，讓檢查看得出來
      t.close.push({ status: '要關帳', amount: String(positive ? t.amount : -t.amount), sno: String(t.auth + 1), datetime: taipei(now()) });
      return say(true);
    }
    return say(false, '狀態不符');
  }

  /** 作廢期限：單數月 13 日過後，前兩個月的不能作廢（文件 7906）。1、2 月的到 3 月 14 日 0 點（台灣） */
  const canVoid = (at: number) => {
    const [y, m] = taipei(at).split('/').map(Number) as [number, number];
    return now() < Date.UTC(y, m + (m % 2), 14) - 8 * 3600_000; // Date.UTC 的月份從 0 算起
  };
  function bill(path: string, body: string, refuse: boolean) {
    let o: Any = {}, d: Any = {};
    try { o = JSON.parse(body); d = unseal(o.Data); } catch { bad(`${path}：內容解不開`); }
    if (o.MerchantID !== BILL.merchant || d.MerchantID !== BILL.merchant || o.PlatformID) bad(`${path}：商店編號不對`);
    if (!(Math.abs(Number(o.RqHeader?.Timestamp) * 1000 - now()) <= 600_000)) bad(`${path}：Timestamp 超過 10 分鐘`);
    const say = (v: Any) => text(JSON.stringify({ PlatformID: '', MerchantID: BILL.merchant, RpHeader: { Timestamp: Math.floor(now() / 1000) }, TransCode: 1, TransMsg: '', Data: seal(v) }), 'application/json');
    if (refuse) return say({ RtnCode: 1999999, RtnMsg: '系統忙碌' }); // 傳輸成功但沒做成：TransCode 仍是 1
    const found = () => [...invoices.values()].find((x) => x.number === d.InvoiceNo && taipei(x.at).slice(0, 10) === String(d.InvoiceDate).replaceAll('-', '/'));
    const left = (x: Invoice) => x.amount - x.allowances.reduce((a, b) => a + b, 0);
    const items = (d.Items ?? []) as Any[], sum = items.reduce((n, i) => n + Number(i.ItemAmount), 0);
    const date = (ms: number) => taipei(ms).replaceAll('/', '-');
    if (path === PATH.issue) {
      needs('開立發票', d, {
        RelateNumber: /^[A-Za-z0-9]{1,50}$/, CustomerIdentifier: /^$/, Donation: /^0$/, Print: /^0$/, TaxType: /^1$/, InvType: /^07$/, vat: /^1$/, SalesAmount: /^[1-9]\d*$/,
        CustomerEmail: /^(?=.{1,80}$)[^@\s;,]+@[^@\s;,]+$/, CarrierType: /^[13]$/, CarrierNum: d.CarrierType === '3' ? /^\/[0-9A-Z+.-]{7}$/ : /^$/,
      });
      if (!items.length || sum !== Number(d.SalesAmount)) bad('開立發票：明細加總和總額不同');
      for (const i of items) if (!i.ItemName || !i.ItemWord || Number(i.ItemPrice) * Number(i.ItemCount) !== Number(i.ItemAmount)) bad('開立發票：明細不對');
      const key = String(d.RelateNumber).toLowerCase();
      if (unknown.has(d.CarrierNum)) return say({ RtnCode: 5000005, RtnMsg: '載具有誤', InvoiceNo: '', InvoiceDate: '', RandomNumber: '' });
      if (invoices.has(key)) return say({ RtnCode: 5000001, RtnMsg: '自訂編號重複', InvoiceNo: '', InvoiceDate: '', RandomNumber: '' });
      const x: Invoice = { relate: d.RelateNumber, number: `XZ${10_000_000 + ++serial}`, at: now(), amount: Number(d.SalesAmount), void: false, allowances: [], data: d };
      invoices.set(key, x);
      return say({ RtnCode: 1, RtnMsg: '開立發票成功', InvoiceNo: x.number, InvoiceDate: date(x.at), RandomNumber: '3917' });
    }
    if (path === PATH.find) {
      const x = d.RelateNumber ? invoices.get(String(d.RelateNumber).toLowerCase()) : found();
      if (!x) return say({ RtnCode: 5000002, RtnMsg: '查無資料' });
      return say({ RtnCode: 1, RtnMsg: '查詢成功', IIS_Mer_ID: BILL.merchant, IIS_Number: x.number, IIS_Relate_Number: x.relate, IIS_Identifier: '0000000000', IIS_Category: 'B2C', IIS_Carrier_Type: x.data.CarrierType, IIS_Carrier_Num: x.data.CarrierNum, IIS_Sales_Amount: x.amount, IIS_Create_Date: date(x.at), IIS_Issue_Status: '1', IIS_Invalid_Status: x.void ? '1' : '0', IIS_Remain_Allowance_Amt: left(x) });
    }
    if (path === PATH.code) {
      needs('驗證手機條碼', d, { BarCode: /^\/[0-9A-Z+.-]{7}$/ });
      if (treasury === 'down') return say({ RtnCode: 9000001, RtnMsg: '呼叫財政部API失敗', IsExist: '' });
      return say({ RtnCode: 1, RtnMsg: '', IsExist: unknown.has(d.BarCode) ? 'N' : 'Y' });
    }
    if (path === PATH.void) {
      const x = found();
      needs('作廢發票', d, { Reason: /^.{1,20}$/ });
      if (!x) bad('作廢發票：號碼或日期不對');
      if (!x || x.void || x.allowances.length || !canVoid(x.at)) return say({ RtnCode: 5000003, RtnMsg: '無法作廢', InvoiceNo: '' });
      x.void = true;
      return say({ RtnCode: 1, RtnMsg: '作廢成功', InvoiceNo: x.number });
    }
    if (path === PATH.allow) {
      const x = found(), amount = Number(d.AllowanceAmount);
      needs('開立折讓', d, { AllowanceNotify: /^[EN]$/, AllowanceAmount: /^[1-9]\d*$/ });
      if (d.AllowanceNotify === 'E' ? !d.NotifyMail : d.NotifyMail) bad('開立折讓：通知方式和 Email 不合');
      if (!x) bad('開立折讓：號碼或日期不對');
      if (!items.length || sum !== amount) bad('開立折讓：明細加總和總額不同');
      if (!x || x.void || amount > left(x)) return say({ RtnCode: 5000004, RtnMsg: '超過可折讓金額', IA_Allow_No: '', IA_Invoice_No: '', IA_Date: '' });
      x.allowances.push(amount);
      return say({ RtnCode: 1, RtnMsg: '成功', IA_Allow_No: `20261228${String(++serial).padStart(8, '0')}`, IA_Invoice_No: x.number, IA_Date: date(now()), IA_Remain_Allowance_Amt: left(x) });
    }
    bad(`沒有這個功能：${path}`);
    return say({ RtnCode: 0, RtnMsg: '' });
  }

  /** 給程式用的 fetch。只認得這個環境的三個網址，其他一律算錯 */
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const r = new Request(input, init), url = new URL(r.url), body = await r.text(), path = url.pathname, invoice = url.origin === hosts.bill, by = url.origin === hosts.more, json = invoice || by;
    if ((!json && url.origin !== hosts.pay) || url.search || r.method !== 'POST') { bad(`連到不該連的地方：${r.method} ${r.url}`); throw new TypeError('fetch failed'); }
    if (r.redirect === 'follow') bad(`${path}：不能跟著轉址走，簽好的內容會送到別處`);
    if (!r.signal || !init?.signal) bad(`${path}：沒有設逾時`);
    if (!(r.headers.get('content-type') ?? '').startsWith(json ? 'application/json' : 'application/x-www-form-urlencoded')) bad(`${path}：Content-Type 不對`);
    const f = json ? {} : (Object.fromEntries(new URLSearchParams(body)) as Fields);
    let ref = f.MerchantTradeNo ?? f.CreditRefundId ?? '';
    if (json) try { const d = unseal(JSON.parse(body).Data, by ? SHOP : BILL); ref = d.RelateNumber ?? d.MerchantTradeNo ?? d.InvoiceNo ?? d.BarCode ?? ''; } catch { /* bill() 會記 */ }
    calls.push({ path, ref, at: now(), ...(f.Action && { action: f.Action }) });
    const trouble = troubles.find((x) => x.left > 0 && [path, `${path}:${f.Action}`, `${path}#${ref}`].includes(x.path)), how = trouble?.how;
    if (trouble) trouble.left--;
    if (how === 'down') throw new TypeError('fetch failed');
    if (how === 'garbage') return new Response('<html>502</html>', { status: 502 });
    if (how === 'moved') return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } });
    if (how === '403') return new Response('<html>403 Forbidden</html>', { status: 403 });
    if (how === 'hang') { hanging.resolve(); await held.promise; }
    const refuse = how === 'refuse';
    const answer = invoice ? bill(path, body, refuse) : by ? (path === PATH.more ? find(body, refuse) : undefined) : path === PATH.query ? query(f, refuse) : path === PATH.detail ? detail(f, refuse) : path === PATH.act ? act(f, refuse) : undefined;
    if (!answer) { bad(`沒有這個功能：${path}`); return new Response('', { status: 404 }); }
    if (how === 'lost') throw new TypeError('terminated');
    return answer;
  }) as typeof fetch;

  return {
    hosts, trades, invoices, calls, problems, fetch: fetcher, checkout, pay, decline, settle, news, notice,
    /** path 可以寫成「路徑:N」只對那個退款動作，或「路徑#編號」只對那一筆有效 */
    trouble: (path: string, how: Trouble, times = 1) => { troubles.push({ path, how, left: times }); },
    calm: () => { troubles.length = 0; },
    /** 查詢訂單的回覆改掉幾格。forge：改了但沒有重簽 */
    twist: (f: Fields, forge = false) => { twist = f; forged = forge; },
    /** 查詢訂單的回覆也帶額外欄位（授權單號） */
    extra: () => { extra = true; },
    /** 退刷在明細裡是正的金額 */
    plus: () => { positive = true; },
    /** 明細的授權單號前面補零，和文件的範例一樣 */
    zeros: () => { zeros = true; },
    /** 明細的授權時間寫成「上午／下午」。文件的說明寫 24 小時制，範例卻是這種 */
    twelve: () => { twelve = true; },
    /** 明細的授權時間 */
    authTime: (t: Trade, v: number | string) => { authTimes.set(t, typeof v === 'number' ? taipei(v) : v); },
    /** 同一個商店的另一筆付款，不是我們的訂單 */
    stranger: (like: Trade) => pay(checkout(`${hosts.pay}/Cashier/AioCheckOut/V5`, signed({ ...like.fields, MerchantTradeNo: `SHOP${++serial}`, MerchantTradeDate: taipei(now()) }))),
    /** 這個手機條碼不存在 */
    noBarcode: (code: string) => { unknown.add(code); },
    treasury: (how: 'ok' | 'down') => { treasury = how; },
    /** 有一個要求停在 hang 的時候才完成 */
    hanging: () => hanging.promise,
    release: () => { held.resolve(); hanging = Promise.withResolvers(); held = Promise.withResolvers(); },
    count: (path: string) => calls.filter((c) => c.path === path).length,
    /** 退款送出去的動作，照順序 */
    acts: () => calls.filter((c) => c.path === PATH.act).map((c) => c.action).join(''),
    invoice: (t: Trade) => invoices.get(t.no.toLowerCase()),
  };
}
export type Ecpay = ReturnType<typeof ecpay>;
