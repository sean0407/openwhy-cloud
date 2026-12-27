// 記付款結果、退款、發票、排程。規則在資料庫（db/0002_pay.sql），這裡只問綠界、把確定的結果交給它。
// 等綠界的時候不能開著交易：領一筆、提交、問綠界、再開新的交易記結果。
import type postgres from 'postgres';
import type { PayConfig } from './config.ts';
import { ITEM, Unclear, authNo, cardTime, fromTaipei, parse, taipei, verified, type Ecpay, type Fields, type Row } from './ecpay.ts';

export type Tx = <T>(run: (q: postgres.TransactionSql) => Promise<T>) => Promise<T>;
/** tx 是收款身分（ow_pay）的交易 */
export type Work = { c: PayConfig; ec: Ecpay; tx: Tx; now: () => number };
export type Swept = { done: boolean; stuck: { kind: 'refund' | 'auth' | 'invoice'; trade_no: string; since: Date }[] };

/** 資料庫函式自己丟的代碼，和這一筆的內容有關；其他的才是資料庫出錯，回 undefined */
export const raised = (e: unknown): string | undefined => ((e as { code?: unknown })?.code === 'P0001' ? (e as Error).message : undefined);
/** which 是我方訂單編號。外面送來、還沒和資料庫核對過的不能寫進來；綠界的原文也不行 */
export const note = (what: string, which: string, e: unknown) =>
  console.error('[pay]', what, which, e instanceof Unclear ? e.message : raised(e) ?? (e as { code?: unknown })?.code ?? (e as Error)?.name);

// ── 付款結果 ──
/** 付款成立。金額、訂單、重複由資料庫核對。f 一定要先經過 verified() */
async function paid({ tx, now }: Work, f: Fields) {
  if (!/^[1-9]\d{0,8}$/.test(f.TradeAmt ?? '')) throw new Unclear('bad_amount');
  if (!/^[A-Za-z0-9]{1,20}$/.test(f.TradeNo ?? '')) throw new Unclear('bad_trade_no');
  // 查詢的回覆不一定有授權單號（文件說法不一），沒有就等通知補，或退款時再要
  await tx((q) => q`select ow.pay_paid(${f.MerchantTradeNo ?? ''}, ${Number(f.TradeAmt)}, ${f.TradeNo!}, ${authNo(f.gwsr)}, ${fromTaipei(f.PaymentDate)}, ${new Date(now())})`);
}
const unpaid = ({ tx, now }: Work, no: string, status: 'failed' | 'expired') => tx((q) => q`select ow.pay_unpaid(${no}, ${status}, ${new Date(now())})`);
/** 文件 2878 寫明沒付成的；其他代碼（例如 10300066 結果未定）不算失敗，由排程去查 */
const DECLINED = ['10100248', '10100251', '10100252', '10100254', '10100255', '10100256'];

/** 綠界的付款結果通知。不收就丟錯 */
export async function takeNotice(w: Work, body: string): Promise<void> {
  const f = verified(body, w.c);
  if (f.SimulatePaid === '1') return; // 模擬付款沒有收到錢
  if (f.RtnCode === '1') await paid(w, f);
  else if (DECLINED.includes(f.RtnCode ?? '')) await unpaid(w, f.MerchantTradeNo ?? '', 'failed');
}
/** 補查沒收到通知的訂單 */
async function lookUp(w: Work, o: Row) {
  const f = verified(await w.ec.ask('/Cashier/QueryTradeInfo/V5', { MerchantID: w.c.shop.merchant, MerchantTradeNo: o.trade_no, TimeStamp: String(Math.floor(w.now() / 1000)) }), w.c);
  if (f.MerchantTradeNo !== o.trade_no) throw new Unclear('other_order');
  if (f.TradeStatus === '1') await paid(w, f);
  // 0 是還沒付；10200047 是還沒到過綠界的付款頁（文件沒寫，要核對）。滿一天才算逾時，由資料庫核對
  else if (f.TradeStatus === '0' || f.TradeStatus === '10200047') await unpaid(w, o.trade_no, 'expired');
  else if (f.TradeStatus === '10200095') await unpaid(w, o.trade_no, 'failed');
  else throw new Unclear('query_unknown_state');
}

// ── 退款 ──
const HOUR = 3600_000, DAY = 24 * HOUR;
type Step = 'N' | 'E' | 'R';
/** 授權單號有問題，要馬上通知人 */
class BadAuth extends Unclear {}
/** 問信用卡明細，核對是不是這一張的。status 是整筆的狀態，rows 是關帳紀錄 */
async function detail({ c: { shop }, ec }: Work, o: Row): Promise<{ status: string; rows: { status: string; amount: number }[] }> {
  const text = await ec.ask('/CreditDetail/QueryTrade/V2', { MerchantID: shop.merchant, CreditRefundId: o.auth_no, CreditAmount: String(o.amount), CreditCheckCode: shop.check });
  let v: Row, rows: Awaited<ReturnType<typeof detail>>['rows'];
  try {
    const r = JSON.parse(text) as Row;
    v = r.RtnValue;
    rows = (v.close_data as Row[]).map((x) => ({ status: String(x.status), amount: Number(x.amount) }));
    if (r.RtnMsg || authNo(v.TradeID) !== authNo(o.auth_no) || Number(v.amount) !== o.amount || !rows.every((x) => Math.abs(x.amount) === o.amount)) throw new Error();
  } catch { throw new Unclear('detail_unreadable'); }
  // 授權單號可能填錯，或和別張重複：授權時間要和這張的付款時間差在 1 天以內，不然別張的退款會看成這張的
  let time: number;
  try { time = cardTime(v.authtime).getTime(); } catch { throw new Unclear('detail_bad_auth_time'); }
  if (Math.abs(time - o.paid_at.getTime()) > DAY) throw new BadAuth('detail_auth_time_differs');
  return { status: v.status, rows };
}
/** 看明細決定下一步（文件 2883）。done：已經放棄或已經全額退刷。沒寫在文件裡的組合一律 Unclear */
async function nextStep(w: Work, o: Row): Promise<Step | 'done'> {
  const { status, rows } = await detail(w, o);
  // 我們只做全額，所以每一筆都是全額。退刷是關帳之後再多一筆，負的還是正的文件沒寫清楚，兩種都認
  const live = rows.filter((x) => x.status === '要關帳' || x.status === '已關帳'), [shot, back] = live, last = rows.at(-1);
  if (!shot) {
    const fits = rows.every((x) => x.amount > 0 && ['操作取消', '已取消'].includes(x.status));
    if (fits && status === '已取消') return 'done';
    if (fits && (last ? last.status === '操作取消' : status === '已授權')) return 'N';
  } else if (status !== '已取消' && shot.amount > 0 && last === live.at(-1)) {
    if (live.length === 2 && back && shot.status === '已關帳') return 'done';
    if (live.length === 1 && rows.every((x) => x.amount > 0)) return shot.status === '要關帳' ? 'E' : 'R';
  }
  throw new Unclear('detail_unknown_state');
}
/** 做成是 true，綠界明確說沒做是 false；看不懂、斷線都丟錯 */
async function act({ c, ec, now }: Work, o: Row, Action: Step): Promise<boolean> {
  // 每天 20:15 到 20:30 綠界在結帳，不能呼叫（文件 2885）；前後各留一分鐘
  const clock = taipei(now()).slice(11, 16);
  if (clock >= '20:14' && clock < '20:31') throw new Unclear('closing_time');
  // 自動關帳的要等授權隔天 06:00（台灣）之後才能取消
  if (Action === 'E' && now() < Math.floor((o.paid_at.getTime() + 8 * HOUR) / DAY + 1) * DAY - 2 * HOUR) throw new Unclear('before_next_morning');
  const f = parse(await ec.ask('/CreditDetail/DoAction', { MerchantID: c.shop.merchant, MerchantTradeNo: o.trade_no, TradeNo: o.ecpay_no, Action, TotalAmount: String(o.amount) }));
  if (f.MerchantTradeNo !== o.trade_no || f.TradeNo !== o.ecpay_no || !/^\d+$/.test(f.RtnCode ?? '')) throw new Unclear('refund_unreadable');
  return f.RtnCode === '1';
}
/** 沒做過任何動作、被明確拒絕、再看一次狀態也沒變，才算 false。其他不確定的都丟錯，留在處理中 */
async function giveBack(w: Work, o: Row, first: boolean): Promise<boolean> {
  for (let n = 0; n < 2; n++) {
    const step = await nextStep(w, o);
    if (step === 'done') {
      // 人補的單號可能是同一天的另一筆：不是自己送成的，就要人確認
      if (o.auth_by_hand) throw new BadAuth('detail_done_by_hand_auth');
      return true;
    }
    if (!(await act(w, o, step))) {
      if (first && n === 0 && (await nextStep(w, o)) === step) return false;
      throw new Unclear('refund_refused');
    }
    // E 只是取消關帳，錢還沒退，要再看一次、接著 N
    if (step !== 'E') return true;
  }
  throw new Unclear('refund_unfinished');
}
/** o 是 pay_refund 或 pay_next 給的那一列。first：剛按下退款；排程接手的不知道之前送出過什麼，不能當作沒退。
 * refund_failed 代表沒退，場次已經加回來。要不到授權單號會丟錯，停在處理中 */
export async function settleRefund(w: Work, o: Row, first: boolean): Promise<'refunded' | 'refunding' | 'refund_failed'> {
  const { ec, tx, now } = w;
  if (!o.auth_no) {
    const auth = await ec.findAuth(o);
    // 已付款的只會補上授權單號
    await tx((q) => q`select ow.pay_paid(${o.trade_no}, ${o.amount}, ${o.ecpay_no}, ${auth}, ${o.paid_at}, ${new Date(now())})`);
    o = { ...o, auth_no: auth };
  }
  const back = await giveBack(w, o, first).catch(async (e: unknown) => {
    if (e instanceof BadAuth) await tx((q) => q`select ow.pay_auth_bad(${o.id}, ${o.tries}, ${new Date(now())})`);
    throw e;
  });
  if (back) {
    await tx((q) => q`select ow.pay_refunded(${o.id}, ${new Date(now())})`);
    return 'refunded';
  }
  const [r] = await tx((q) => q`select ow.pay_refund_failed(${o.id}, ${o.tries}) as yes`);
  return r!.yes ? 'refund_failed' : 'refunding';
}

// ── 發票 ──
const NUMBER = /^[A-Z]{2}\d{8}$/;
const line = (i: Row) => [{ ItemSeq: 1, ItemName: ITEM, ItemCount: 1, ItemWord: '式', ItemPrice: i.amount, ItemTaxType: '1', ItemAmount: i.amount }];
/** 用自訂編號查發票。確定沒有是 null；其他查不到的原因丟錯 */
async function findInvoice({ ec }: Work, i: Row): Promise<{ number: string; at: Date; voided: boolean; left: number } | null> {
  const r = await ec.bill('/B2CInvoice/GetIssue', { RelateNumber: i.relate_no });
  if (Number(r.RtnCode) !== 1) {
    // 文件沒有列出查無資料的代碼，只能看文字；認不得的當作不確定
    if (String(r.RtnMsg).includes('查無')) return null;
    throw new Unclear(`invoice_find_${r.RtnCode}`);
  }
  if (String(r.IIS_Relate_Number).toLowerCase() !== i.relate_no.toLowerCase() || Number(r.IIS_Sales_Amount) !== i.amount || String(r.IIS_Issue_Status) !== '1'
    || !NUMBER.test(r.IIS_Number) || !['0', '1'].includes(String(r.IIS_Invalid_Status))) throw new Unclear('invoice_differs');
  return { number: r.IIS_Number, at: fromTaipei(r.IIS_Create_Date), voided: String(r.IIS_Invalid_Status) === '1', left: Number(r.IIS_Remain_Allowance_Amt) };
}
/** 暫停中不問，當成問不到 */
async function barcodeExists({ ec, tx, now }: Work, code: string): Promise<boolean> {
  const [r] = await tx((q) => q`select ow.pay_paused(${new Date(now())}) as yes`);
  return !r!.yes && await ec.barcode(code) === true;
}
async function issue(w: Work, i: Row): Promise<{ number: string; at: Date }> {
  // 上次可能其實開好了。綠界答不出來時可以再送：自訂編號一樣，不會開第二張；連不上就等下次
  if (i.tries > 1) {
    const was = await findInvoice(w, i).catch((e: unknown) => { if (e instanceof Unclear && e.message.startsWith('invoice_find_')) return null; throw e; });
    if (was?.voided) throw new Unclear('invoice_voided_elsewhere');
    if (was) return was;
  }
  const r = await w.ec.bill('/B2CInvoice/Issue', {
    RelateNumber: i.relate_no, CustomerIdentifier: '', CustomerEmail: i.email, Print: '0', Donation: '0', CarrierType: i.carrier === 'mobile' ? '3' : '1', CarrierNum: i.barcode ?? '',
    TaxType: '1', SalesAmount: i.amount, InvType: '07', vat: '1', Items: line(i),
  });
  if (Number(r.RtnCode) !== 1) {
    // 手機條碼第 3 次以後還是被拒：除非確定條碼存在（那是別的原因，等人處理），不然改存綠界載具，馬上可以再領
    if (i.carrier === 'mobile' && i.tries >= 3 && !(await barcodeExists(w, i.barcode))) {
      await w.tx((q) => q`select ow.pay_invoice_to_ecpay(${i.order_id}, ${i.tries}, ${new Date(w.now())})`);
      throw new Unclear('invoice_moved_to_ecpay');
    }
    throw new Unclear(`invoice_issue_${r.RtnCode}`);
  }
  if (!NUMBER.test(r.InvoiceNo)) throw new Unclear('invoice_unreadable');
  return { number: r.InvoiceNo, at: fromTaipei(r.InvoiceDate) };
}
/** 單數月 13 日過後，前兩個月的發票不能作廢（文件 7906）。1、2 月的到 3 月 14 日 0 點為止 */
function canVoid(issued: Date, now: number) {
  const [y, m] = taipei(issued.getTime()).split('/').map(Number) as [number, number];
  return now < Date.UTC(y, m + (m % 2), 14) - 8 * 3600_000; // Date.UTC 的月份從 0 算起
}
/** 退款後作廢，過了期限改開全額折讓。每次先查，上次其實做成的不會再做一次 */
async function cancelInvoice(w: Work, i: Row): Promise<'void' | 'allowance'> {
  const was = await findInvoice(w, i), InvoiceDate = taipei(i.issued_at.getTime()).slice(0, 10).replaceAll('/', '-');
  if (was?.number !== i.number) throw new Unclear('invoice_differs');
  if (was!.voided) return 'void';
  if (canVoid(i.issued_at, w.now())) {
    const r = await w.ec.bill('/B2CInvoice/Invalid', { InvoiceNo: i.number, InvoiceDate, Reason: '訂單全額退款' });
    if (Number(r.RtnCode) !== 1) throw new Unclear(`invoice_void_${r.RtnCode}`);
    return 'void';
  }
  const notify = i.email ? { AllowanceNotify: 'E', NotifyMail: i.email } : { AllowanceNotify: 'N' };
  const r = await w.ec.bill('/B2CInvoice/Allowance', { InvoiceNo: i.number, InvoiceDate, ...notify, AllowanceAmount: i.amount, Items: line(i) });
  // 已經折讓過，綠界會說超過可折讓金額。文件範例裡沒折讓過的發票剩餘也是 0，所以兩個都要符合
  if (Number(r.RtnCode) !== 1 && !(was!.left === 0 && /超過.*折讓/.test(r.RtnMsg))) throw new Unclear(`invoice_allowance_${r.RtnCode}`);
  return 'allowance';
}
async function handleInvoice(w: Work, i: Row) {
  const done = (status: string, number: string | null = null, at: Date | null = null) => w.tx((q) => q`select ow.pay_invoice_done(${i.order_id}, ${i.tries}, ${status}, ${number}, ${at})`);
  if (i.work === 'cancel' && i.number) return done(await cancelInvoice(w, i));
  // 要作廢但沒有號碼：開過就先記下號碼，下一輪再作廢；確定沒開過就不用開
  const made = i.work === 'issue' ? await issue(w, i) : await findInvoice(w, i);
  return made ? done('issued', made.number, made.at) : done('none');
}

// ── 排程 ──
/** 一筆一筆領、一筆一筆做；一筆失敗不影響其他筆。最多 45 秒或約 most 個要求（做到一半的做完），剩下的下次再領。
 * 回傳中間是不是都沒有資料庫錯誤 */
async function each(w: Work, what: string, most: number, claim: (q: postgres.TransactionSql, now: Date) => Promise<Row[]>, work: (o: Row) => Promise<unknown>): Promise<boolean> {
  const end = w.now() + 45_000, stop = w.ec.sent() + most;
  let fine = true;
  try {
    while (w.now() < end && w.ec.sent() < stop) {
      const [o] = await w.tx((q) => claim(q, new Date(w.now())));
      if (!o) break;
      try { await work(o); } catch (e) {
        // 發票的自訂編號就是訂單編號
        note(what, o.trade_no ?? o.relate_no, e);
        // 綠界問不到、這一筆對不上，都不算沒跑完，不然一筆就會讓所有人都不能買
        if (!(e instanceof Unclear) && !raised(e)) fine = false;
      }
    }
  } catch (e) {
    note(what, '領不到工作', e);
    return false;
  }
  return fine;
}
export async function sweepAll(w: Work): Promise<Swept> {
  const orders = (kind: string, most: number, work: (o: Row) => Promise<unknown>) => each(w, kind, most, (q, at) => q`select * from ow.pay_next(${at}, ${kind})`, work);
  // 各有自己的份，待付款再多也擋不到前面的。做到一半的會做完：退款一筆最多 5 個要求、發票 3 個，所以一次最多 16 + 14 + 10 + 4 = 44 個（Workers 免費方案上限 50）
  const fine = [
    await orders('refund', 12, (o) => settleRefund(w, o, false)),
    await each(w, 'invoice', 12, (q, at) => q`select * from ow.pay_invoice_next(${at})`, (i) => handleInvoice(w, i)),
    await orders('pending', 10, (o) => lookUp(w, o)),
    await orders('late', 4, (o) => lookUp(w, o)),
  ].every(Boolean);
  let done = false, stuck: Swept['stuck'] = [];
  try {
    if (fine) {
      await w.tx((q) => q`select ow.pay_swept(${new Date(w.now())})`);
      done = true;
    }
    stuck = [...await w.tx((q) => q<Swept['stuck']>`select * from ow.pay_stuck(${new Date(w.now())})`)].map((s) => ({ ...s }));
  } catch (e) { note('sweep', '沒有記完', e); }
  if (stuck.length) console.error('[pay]', 'stuck', stuck.length, stuck.map((s) => `${s.kind} ${s.trade_no}`).join(', '));
  return { done, stuck };
}
