// 付款頁：繁中與英文。沒有腳本；手機條碼欄位用 CSS 依選項顯示。
import { randomBytes } from 'node:crypto';
import type { PayConfig } from './config.ts';
import { PRICE, payHost, taipei, type Fields } from './ecpay.ts';

export type Lang = 'zh' | 'en';
export type Order = {
  id: string; trade_no: string; status: 'pending' | 'paid' | 'failed' | 'expired' | 'refunding' | 'refunded'; created_at: Date; paid_at: Date | null;
  /** 不能退的原因，null＝可以退 */
  block: string | null; invoice: string | null; number: string | null;
  /** 手機條碼開不成，改存綠界載具了 */
  carrier_changed: boolean;
};
/** 付款頁要的資料。selling：現在能不能買。typed：填錯時留下來的內容 */
export type View = { selling: boolean; email: string; left: number; orders: Order[]; form: string; typed?: Fields };

const zh = {
  title: '買面試場次', account: '帳號', left: (n: number) => `剩 ${n} 場`, test: '測試環境，不會真的扣款。',
  buy: '買 1 場', price: `NT$${PRICE}`, tax: '含稅，信用卡一次付清',
  rules: ['付款 7 天內，這一場沒用過，可以全額退款。', '電子發票開給個人，不能開統一編號，也不能捐贈。'],
  invoice: '電子發票', ecpay: '綠界載具，寄到帳號的 Email', mobile: '手機條碼', code: '手機條碼（/ 開頭，共 8 碼）',
  adds: '場次會加到這個帳號：', submit: '前往付款', seller: '收款單位', taxId: '統一編號',
  orders: '付款紀錄', none: '還沒有付款紀錄。', no: '訂單編號', refund: '退款', sure: '確定退款',
  warn: `NT$${PRICE} 會全額退回付款的信用卡，這 1 場會收回。退款出現在帳單上的時間由發卡銀行決定。`,
  status: { pending: '待付款', paid: '已付款', failed: '付款失敗', expired: '已逾時', refunding: '退款處理中', refunded: '已退款' },
  says: { pending: '還沒收到付款結果。如果已經付款，請過幾分鐘再重新整理。', refunding: '已收到你的退款申請，處理好之後這裡會更新。' },
  moved: '手機條碼開不成發票，已改存綠界載具，寄到你的帳號 Email。',
  bill: '發票', bills: { todo: '開立中', void: '已作廢', allowance: '已折讓', voiding: '作廢處理中' },
  go: '前往綠界付款', leaving: '接下來到綠界的頁面填信用卡資料。',
  closed: '付款還沒開放。', paused: '現在暫停購買。付款紀錄和退款照常。',
  gone: '連結已失效', goneSays: '付款連結只能用一次，付款頁開啟 30 分鐘後也會失效。付款結果不受影響，請回 App 重新打開付款頁。',
  down: '暫時不能使用', downSays: '請稍後再試。', still: '這一次沒有扣款。',
  unsure: '還不能確定', unsureSays: '還不能確定退款有沒有收到。請稍後重新整理付款頁；訂單若仍是已付款，請再按一次。重按不會退兩次。',
  errors: {
    no_barcode: '查不到這個手機條碼。請確認後再填一次，或改選綠界載具。', barcode_unchecked: '現在沒辦法確認這個手機條碼，沒有扣款。請稍後再試，或改選綠界載具。', sales_off: '現在暫停購買，沒有扣款。',
    bad_carrier: '手機條碼不對。請填 / 開頭的 8 碼，或改選綠界載具。',
    email_too_long: '帳號的 Email 太長，開不了電子發票，所以不能付款。', too_many_orders: '待付款的訂單太多了，請稍後再試。',
    too_many_checks: '手機條碼驗證太多次了。請稍後再試，或改選綠界載具。',
    pay_stopped: '付款暫時不能使用，沒有扣款。請稍後再試。', other_account: '這一頁已經過期，或瀏覽器換了帳號。請確認上面的帳號，再按一次。',
    refund_late: '付款超過 7 天，不能退款。', refund_used: '這一場已經用過，不能退款。', refund_open: '有面試進行中或剛結束，現在還不能退款。結束 10 分鐘後再試。',
    refund_state: '這張訂單現在不能退款。', refund_failed: '退款沒有成功，場次已經加回來。請稍後再試。',
    not_found: '找不到這張訂單。', unavailable: '暫時不能退款，錢和場次都沒有變動。請稍後再試。',
  },
};
const en: typeof zh = {
  title: 'Buy an interview', account: 'Account', left: (n) => `Interviews left: ${n}`, test: 'Test environment. No real charge is made.',
  buy: 'Buy 1 interview', price: `NT$${PRICE}`, tax: 'Includes tax. One credit card payment.',
  rules: ['Full refund within 7 days of payment if this interview has not been used.', 'E-invoices are issued to individuals. Company tax IDs and donations are not available.'],
  invoice: 'E-invoice', ecpay: 'ECPay carrier, sent to your account email', mobile: 'Taiwan mobile barcode', code: 'Mobile barcode (8 characters, starts with /)',
  adds: 'The interview is added to this account:', submit: 'Continue to payment', seller: 'Seller', taxId: 'Tax ID',
  orders: 'Payments', none: 'No payments yet.', no: 'Order', refund: 'Refund', sure: 'Confirm refund',
  warn: `NT$${PRICE} goes back in full to the credit card you paid with, and this interview is removed. Your bank decides when it appears on your statement.`,
  status: { pending: 'Waiting for payment', paid: 'Paid', failed: 'Payment failed', expired: 'Expired', refunding: 'Refund in progress', refunded: 'Refunded' },
  says: { pending: 'We do not have a payment result yet. If you have paid, refresh this page in a few minutes.', refunding: 'We have your request. This page will update when it is done.' },
  moved: 'We could not use your mobile barcode for the invoice, so it is now stored in the ECPay carrier and sent to your account email.',
  bill: 'Invoice', bills: { todo: 'being issued', void: 'voided', allowance: 'credited in full', voiding: 'being voided' },
  go: 'Continue to ECPay', leaving: 'Next, enter your card details on the ECPay page.',
  closed: 'Payments are not open yet.', paused: 'Purchases are paused. You can still see your payments and ask for refunds.',
  gone: 'This link has expired', goneSays: 'A payment link works once, and the payment page expires after 30 minutes. Your payment result is not affected. Open the payment page again from the app.',
  down: 'Temporarily unavailable', downSays: 'Please try again later.', still: 'You have not been charged this time.',
  unsure: 'Not confirmed yet', unsureSays: 'We cannot confirm yet whether we have your refund request. Please reload the payment page later. If the order still says Paid, press refund again. Pressing again will not refund you twice.',
  errors: {
    no_barcode: 'We cannot find this mobile barcode. Check it and try again, or choose the ECPay carrier.', barcode_unchecked: 'We cannot check this mobile barcode right now. You have not been charged. Please try again later, or choose the ECPay carrier.', sales_off: 'Purchases are paused. You have not been charged.',
    bad_carrier: 'That mobile barcode is not valid. Enter 8 characters starting with /, or choose the ECPay carrier.',
    email_too_long: 'Your account email is too long for an e-invoice, so you cannot pay.', too_many_orders: 'Too many orders are waiting for payment. Please try again later.',
    too_many_checks: 'Too many mobile barcode checks. Please try again later, or choose the ECPay carrier.',
    pay_stopped: 'Payments are temporarily unavailable. You have not been charged. Please try again later.', other_account: 'This page is out of date, or the browser changed accounts. Check the account above and try again.',
    refund_late: 'It has been more than 7 days since payment, so this cannot be refunded.', refund_used: 'This interview has been used, so it cannot be refunded.', refund_open: 'An interview is in progress or has just ended. Try again 10 minutes after it ends.',
    refund_state: 'This order cannot be refunded now.', refund_failed: 'The refund did not go through, and your interview was added back. Please try again later.',
    not_found: 'We cannot find this order.', unavailable: 'Refunds are temporarily unavailable. Your money and interviews have not changed. Please try again later.',
  },
};
const T = { zh, en };
export type Problem = keyof typeof zh.errors;
export const isProblem = (code: string | undefined): code is Problem => !!code && Object.hasOwn(zh.errors, code);

const CSS = `:root{color-scheme:light dark;--bg:light-dark(#f6f7f8,#121417);--card:light-dark(#fff,#1b1e23);--ink:light-dark(#16191d,#f1f3f5);--dim:light-dark(#565f69,#a7b0ba);--line:light-dark(#d9dde2,#343a42);--edge:light-dark(#8b939d,#7d8793);--main:light-dark(#1d4fc4,#8fb2ff);--on:light-dark(#fff,#10131a);--bad:light-dark(#b01c2a,#ff9099);--bad-soft:light-dark(#fbe5e7,#431f24)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:400 16px/1.6 -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;overflow-wrap:anywhere}
main{max-width:560px;margin:auto;padding:24px 16px 48px;display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
h1,h2,p,ul,fieldset{margin:0;padding:0}
h1{font-size:24px;line-height:1.35}
h2{font-size:18px}
ul{list-style:none}
section,li,form{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
section{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px}
li{gap:4px;padding:12px 0;border-top:1px solid var(--line)}
fieldset{border:0;min-width:0}
legend{padding:0;font-weight:600}
label{display:flex;align-items:center;gap:8px;min-height:44px}
input[type=radio]{width:20px;height:20px;margin:0;flex:none}
.code label{padding-top:4px}
input[type=text]{width:100%;height:44px;padding:0 12px;font:inherit;color:inherit;background:var(--card);border:1px solid var(--edge);border-radius:6px}
form:not(:has([value=mobile]:checked)) .code{display:none}
button{width:100%;min-height:48px;padding:8px 16px;font:inherit;font-weight:600;color:var(--on);background:var(--main);border:0;border-radius:6px;cursor:pointer}
summary{display:flex;align-items:center;width:fit-content;min-width:44px;min-height:44px;color:var(--main);text-decoration:underline;cursor:pointer}
:focus-visible{outline:3px solid var(--main);outline-offset:2px}
.price{font-size:28px;font-weight:600;line-height:1.3}
.dim{color:var(--dim);font-size:14px}
.row{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 12px}
.alert{color:var(--bad);background:var(--bad-soft);border-radius:8px;padding:12px 16px}`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** c 是 null＝付款關閉：頁面上沒有任何表單，只准送到自己 */
function html(lang: Lang, status: number, c: PayConfig | null, title: string, body: string): Response {
  const nonce = randomBytes(16).toString('base64');
  return new Response(`<!doctype html><html lang="${lang === 'en' ? 'en' : 'zh-Hant'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style nonce="${nonce}">${CSS}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'${c ? ` ${payHost(c)}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}
const hidden = (f: Fields) => Object.entries(f).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');

export const gonePage = (lang: Lang, c: PayConfig | null) => html(lang, 401, c, T[lang].gone, `<p>${T[lang].goneSays}</p>`);
/** still：剛才按了下單，而且確定沒有建單 */
export const downPage = (lang: Lang, c: PayConfig | null, still = false) => html(lang, 503, c, T[lang].down, `${still ? `<p>${T[lang].still}</p>` : ''}<p>${T[lang].downSays}</p>`);
/** 按了退款，不知道訂單現在怎樣：這一次或前一次可能已經收下，也可能根本沒送出 */
export const unsurePage = (lang: Lang, c: PayConfig | null) => html(lang, 503, c, T[lang].unsure, `<p>${T[lang].unsureSays}</p>`);

export function goPage(lang: Lang, c: PayConfig, email: string, to: { action: string; fields: Fields }): Response {
  const t = T[lang];
  return html(lang, 200, c, t.go, `<section><p>${t.price} · ${t.buy}</p><p>${t.adds}<br><strong>${esc(email)}</strong></p><p>${t.leaving}</p>
<form action="${esc(to.action)}" method="post">${hidden(to.fields)}<button>${t.go}</button></form></section>`);
}

export function payPage(lang: Lang, c: PayConfig | null, v: View, status = 200, problem?: Problem): Response {
  const t = T[lang], colon = lang === 'en' ? ': ' : '：', mobile = v.typed?.carrier === 'mobile', keep = hidden({ form: v.form, lang });
  const radio = (value: string, on: boolean, text: string) => `<label><input type="radio" name="carrier" value="${value}"${on ? ' checked' : ''}>${text}</label>`;
  const seller = c?.seller ? `<p class="dim">${lang === 'en' ? '' : `${t.seller}${colon}${esc(c.seller.name)}<br>`}${t.taxId}${colon}${c.seller.tax_id}</p>` : '';
  const buy = !c ? `<p>${t.closed}</p>` : !v.selling ? `<section><p>${t.paused}</p>${seller}</section>` : `<section><h2>${t.buy}</h2><div><p class="price">${t.price}</p><p>${t.tax}</p></div><div class="dim">${t.rules.map((x) => `<p>${x}</p>`).join('')}</div>
<form action="/pay/buy" method="post">${keep}<fieldset><legend>${t.invoice}</legend>${radio('ecpay', !mobile, t.ecpay)}${radio('mobile', mobile, t.mobile)}
<div class="code"><label for="barcode">${t.code}</label><input type="text" id="barcode" name="barcode" value="${esc(v.typed?.barcode ?? '')}" autocomplete="off" autocapitalize="characters" spellcheck="false"></div></fieldset>
<p>${t.adds}<br><strong>${esc(v.email)}</strong></p><button>${t.submit}</button></form>
${seller}</section>`;
  const bill = (o: Order) => {
    const state = o.invoice === 'todo' ? (o.status === 'paid' ? t.bills.todo : '') : o.invoice === 'issued' ? (o.status === 'refunded' ? t.bills.voiding : '') : o.invoice === 'void' ? t.bills.void : o.invoice === 'allowance' ? t.bills.allowance : '';
    const text = [o.number, state].filter(Boolean).join(' ');
    return text && `<p class="dim">${t.bill}${colon}${esc(text)}</p>`;
  };
  const order = (o: Order) => {
    const says = o.status === 'pending' || o.status === 'refunding' ? t.says[o.status] : o.status === 'paid' && isProblem(o.block ?? undefined) ? t.errors[o.block as Problem] : '';
    return `<li data-order="${esc(o.trade_no)}"><p class="row"><strong>${t.status[o.status]}</strong><span>${t.price}</span></p><p class="dim row"><span>${t.no}${colon}${esc(o.trade_no)}</span><span>${taipei(o.created_at.getTime()).slice(0, 16)}</span></p>
${bill(o)}${o.carrier_changed ? `<p>${t.moved}</p>` : ''}${says ? `<p>${says}</p>` : ''}${c && o.status === 'paid' && !o.block
    ? `<details><summary>${t.refund}</summary><form action="/pay/refund" method="post">${keep}${hidden({ order: o.id })}<p>${t.warn}</p><button>${t.sure}</button></form></details>` : ''}</li>`;
  };
  return html(lang, status, c, t.title, `<div><p>${t.account}${colon}<strong>${esc(v.email)}</strong></p><p>${t.left(v.left)}</p></div>
${c?.mode === 'test' ? `<p class="dim">${t.test}</p>` : ''}${problem ? `<p class="alert" role="alert">${t.errors[problem]}</p>` : ''}
${buy}<section><h2>${t.orders}</h2>${v.orders.length ? `<ul>${v.orders.map(order).join('')}</ul>` : `<p>${t.none}</p>`}</section>`);
}
