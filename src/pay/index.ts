// 付款：綠界信用卡一次付清、付款頁、退款、電子發票、排程。約定見 CONTRACT.md「付款」。
// index 路由與付款頁的身分；config 設定；ecpay 和綠界說話；settle 記結果、退款、發票、排程；page 頁面。
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { ApiError, type ErrorBody } from '../contract.ts';
import { deadline, limit } from '../auth/common.ts';
import { transact } from '../quota/common.ts';
import { payConfig, type PayConfig, type PayEnv } from './config.ts';
import { PRICE, checkout, makeEcpay, sha, same, type Row } from './ecpay.ts';
import { downPage, goPage, gonePage, isProblem, payPage, unsurePage, type Lang, type Order, type Problem, type View } from './page.ts';
import { note, raised, settleRefund, sweepAll, takeNotice, type Swept, type Tx, type Work } from './settle.ts';

export { payConfig, type PayConfig, type PayEnv, type Swept };

const COOKIE = '__Host-ow_pay', SESSION_SECONDS = 1800, KEY = /^[\w-]{43}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const BARCODE = /^\/[0-9A-Z+.-]{7}$/;
type Seen = { orders: Order[]; left: number };
type Show = (status: number, problem: Problem, seen?: Seen) => Promise<Response>;
/** 退款的每一段最晚停在時限前多久，後面的才來得及：補寫扣場、記退款、等綠界。剩下的給重讀 */
const FLUSH_MS = 3500, RECORD_MS = 1800, ECPAY_MS = 800;
/** 問條碼最晚停在時限前多久，後面還要下單 */
const BARCODE_MS = 2000;
/** 平台在回覆後最多再給 30 秒；自己先停，才留得下紀錄 */
const BEHIND_MS = 25_000;
const newKey = () => randomBytes(32).toString('base64url');
/** 綁住這個 cookie 的表單代碼。前面多了字，和資料庫存的雜湊不同 */
const formKey = (session: string) => sha(`form:${session}`);
const langOf = (v: unknown): Lang => (v === 'en' ? 'en' : 'zh');

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
const plain = (body: string) => new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

/** 超過上限就不再讀 */
async function read(request: Request, most: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((size += part.byteLength) > most) throw new ApiError('too_large');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** 要用到才連線；Workers 的連線不能留給下一個請求，用完一定要 end。連不上約 3 秒放棄，連上了不出聲約 10 秒，有 by 的到 by 為止。
 * 有 by 的一出事就關掉那條連線、下次換新的：還沒提交的才不會之後自己做完 */
function connect(url: string, by = Infinity) {
  let sql: postgres.Sql | undefined;
  const close = async (timeout: number) => { const old = sql; sql = undefined; await old?.end({ timeout }).catch(() => {}); };
  return {
    as: (me: string, until = by): Tx => async (run) => {
      if (Date.now() >= until) throw new ApiError('unavailable');
      const work = transact(sql ??= postgres(url, {
        max: 1, prepare: false, fetch_types: false, connect_timeout: 3, backoff: 0.5, query_timeout: 10, cancel_timeout: 2, onnotice: () => {},
      }), me, run);
      if (until === Infinity) return work;
      try { return await limit(until, work); } catch (e) {
        if (!raised(e)) void close(0);
        throw e;
      }
    },
    end: () => close(5),
  };
}

/** handle：/v1/pay*、/pay*。sweep：Worker 的 scheduled 每 10 分鐘呼叫一次，不丟錯 */
export function createPay(env: PayEnv): { handle(request: Request, by?: number): Promise<Response>; sweep(): Promise<Swept> } {
  const now = env.deps?.now ?? Date.now, at = () => new Date(now());
  let c: PayConfig | null = null, wrong = '';
  const { PAY_SALES: sales = '' } = env, selling = sales === '' || sales === 'on', badSales = !selling && sales !== 'off';
  // 寫錯先當作暫停購買
  if (badSales) console.error('[pay]', 'config', 'PAY_SALES must be on or off');
  // 設定錯了只關閉付款，其他功能照常
  try { c = payConfig(env); } catch (e) {
    wrong = (e as Error).message;
    console.error('[pay]', 'config', wrong);
  }

  /** 有人在等的時候，關連線不多等 */
  const closing = async (work: Promise<void>) => { if (env.waitUntil) env.waitUntil(work); else await work; };
  async function withPay<T>(config: PayConfig, run: (w: Work) => Promise<T>): Promise<T> {
    const db = connect(config.db), tx = db.as('');
    const ec = makeEcpay(config, now, env.deps?.fetch ?? ((...a) => fetch(...a)), (barcode) => tx((q) => (barcode ? q`select ow.pay_pause_barcode(${at()})` : q`select ow.pay_pause(${at()})`)));
    try { return await run({ c: config, ec, tx, now }); } finally { await closing(db.end()); }
  }
  async function withApp<T>(by: number, run: (as: (me: string, until?: number) => Tx) => Promise<T>): Promise<T> {
    const db = connect(env.DATABASE_URL, by);
    try { return await run(db.as); } finally { await closing(db.end()); }
  }
  const see = async (q: postgres.TransactionSql): Promise<Seen> => ({
    orders: [...await q<Order[]>`select * from ow.pay_orders(${at()})`],
    left: Number((await q`select coalesce(sum(delta), 0) as n from ow.credits`)[0]!.n),
  });

  // ── App ──
  async function api(request: Request, path: string, by: number): Promise<Response> {
    const me = await env.identify(request, by);
    if (!me) throw new ApiError('signed_out');
    if (path === 'GET /v1/pay') {
      const { orders, left } = await withApp(by, (as) => as(me.id)(see));
      return json({
        open: !!c && selling, price: PRICE, interviews_left: left,
        orders: orders.map((o) => ({ trade_no: o.trade_no, status: o.status, created_at: o.created_at.getTime(), paid_at: o.paid_at?.getTime() ?? null })),
      });
    }
    const text = await limit(by, read(request, 10_000));
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new ApiError('bad_request'); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'lang')) throw new ApiError('bad_request');
    const { lang = 'zh' } = body as { lang?: unknown };
    if (lang !== 'zh' && lang !== 'en') throw new ApiError('bad_request');
    if (!c) throw new ApiError('unavailable', '付款還沒開放。');
    const ticket = newKey(), [row] = await withApp(by, (as) => as(me.id)((q) => q`select ow.pay_link(${sha(ticket)}, ${at()}) as at`));
    return json({ url: `${c.base}/pay?ticket=${ticket}&lang=${lang}`, expires_at: (row!.at as Date).getTime() });
  }

  // ── 付款頁 ──
  /** 代碼換成 cookie，同時把網址上的代碼拿掉 */
  async function enter(request: Request, ticket: string, lang: Lang, by: number): Promise<Response> {
    // 瀏覽器先偷跑的不算打開
    if (request.headers.has('sec-purpose') || request.headers.get('purpose') === 'prefetch') return downPage(lang, c);
    if (!KEY.test(ticket)) return gonePage(lang, c);
    const session = newKey(), [row] = await withApp(by, (as) => as('')((q) => q`select ow.pay_open(${sha(ticket)}, ${sha(session)}, ${at()}) as yes`));
    if (!row!.yes) return gonePage(lang, c);
    return new Response(null, { status: 303, headers: {
      location: `/pay?lang=${lang}`, 'set-cookie': `${COOKIE}=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}`,
      'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    } });
  }

  async function page(path: string, session: string, lang: Lang, f: Record<string, string>, by: number): Promise<Response> {
    if (!KEY.test(session)) return gonePage(lang, c);
    return withApp(by, async (as) => {
      const [me] = await as('')((q) => q<{ id: string; email: string }[]>`select * from ow.pay_who(${sha(session)}, ${at()})`);
      if (!me) return gonePage(lang, c);
      const mine = as(me.id), show = async (status = 200, problem?: Problem, seen?: Seen) => {
        const v: View = { ...seen ?? await mine(see), email: me.email, selling, form: formKey(session), ...(path === 'POST /pay/buy' && { typed: f }) };
        return payPage(lang, c, v, status, problem);
      };
      if (path === 'GET /pay') return show();
      if (!same(f.form ?? '', formKey(session))) return show(409, 'other_account');
      if (!c) return show(503);
      try {
        return path === 'POST /pay/buy' ? await buy(c, mine, me.email, lang, f, show, by) : await refund(c, (until) => as(me.id, until), me.id, lang, f.order ?? '', show, by);
      } catch (e) {
        const code = raised(e);
        if (code === 'signed_out') return gonePage(lang, c);
        if (!isProblem(code)) throw e;
        return show(code === 'bad_carrier' ? 400 : code === 'too_many_checks' ? 429 : code === 'pay_stopped' ? 503 : code === 'not_found' ? 404 : 409, code);
      }
    });
  }

  /** 不存在的條碼，綠界照樣開得成發票，買的人收不到（實測）。所以要確定存在才放行：可以是 null */
  async function badBarcode(config: PayConfig, mine: Tx, code: string, by: number): Promise<'no_barcode' | 'barcode_unchecked' | null> {
    // 先記一次、提交再問；暫停中不問。太多次會丟 too_many_checks
    const [r] = await mine((q) => q`select ow.pay_check_barcode(${at()}) as yes`);
    if (!r!.yes) return 'barcode_unchecked';
    const asked = withPay(config, ({ ec }) => ec.barcode(code));
    env.waitUntil?.(asked.catch(() => {})); // 不等了也要讓它記下暫停、關掉連線
    try { return await limit(by - BARCODE_MS, asked) ? null : 'no_barcode'; } catch (e) {
      note('buy', '下單前的手機條碼', e);
      return 'barcode_unchecked';
    }
  }
  async function buy(config: PayConfig, mine: Tx, email: string, lang: Lang, f: Record<string, string>, show: Show, by: number): Promise<Response> {
    if (!selling) return show(503, 'sales_off');
    const bad = f.carrier === 'mobile' && BARCODE.test(f.barcode ?? '') ? await badBarcode(config, mine, f.barcode!, by) : null;
    if (bad) return show(bad === 'no_barcode' ? 400 : 503, bad);
    const carrier = f.carrier ?? '';
    let sent = false;
    try {
      const [o] = await mine((q) => { sent = true; return q`select * from ow.pay_start(${carrier}, ${carrier === 'mobile' ? f.barcode ?? '' : null}, ${at()})`; });
      return goPage(lang, config, email, checkout(o!, lang, config));
    } catch (e) {
      if (raised(e) || !sent) throw e; // 確定沒有建單
      note('buy', '不知道建單了沒有', e);
      return downPage(lang, config);
    }
  }

  /** mine：這個帳號的交易，最晚做到什麼時候 */
  async function refund(config: PayConfig, mine: (until: number) => Tx, me: string, lang: Lang, id: string, show: Show, by: number): Promise<Response> {
    if (!UUID.test(id)) return show(404, 'not_found');
    const back = () => new Response(null, { status: 303, headers: { location: `/pay?lang=${lang}`, 'cache-control': 'no-store' } });
    /** 這一次沒收成，或不知道收了沒有；連按兩下時前一次可能已經收了。拿同一把鎖重讀，還在路上的提交有了結果才讀得到。
     * 讀到還是已付款才可以說沒有變動；收下的由排程送去綠界。紀錄用讀到的訂單編號；讀不到時，送來的 id 要標明沒核對過 */
    const look = async (what: string, why: unknown): Promise<Response> => {
      const unread = `未核對的訂單 id=${id.toLowerCase()}`;
      try {
        const seen = await mine(by)(async (q) => {
          await q`select pg_advisory_xact_lock(hashtextextended(${`quota:${me}`}, 0))`;
          return see(q);
        });
        const o = seen.orders.find((x) => x.id === id.toLowerCase());
        note('refund', `${o?.trade_no ?? unread} ${what}`, why);
        if (o) return o.status === 'paid' ? await show(503, 'unavailable', seen) : back();
      } catch (e) {
        note('refund', `${unread} ${what}`, why);
        note('refund', `${unread} 重讀也沒有結果`, e);
      }
      return unsurePage(lang, config);
    };
    // 已經用過、還沒寫進資料庫的扣場要先補寫，不然會退掉用過的
    try {
      if (await limit(by - FLUSH_MS, env.quota(me).flush(by - FLUSH_MS)) !== true) return look('扣場還沒補寫完', null);
    } catch (e) { return look('扣場補寫不進去', e); }
    let o: Row | undefined;
    try {
      [o] = await mine(by - RECORD_MS)((q) => q<Row[]>`select * from ow.pay_refund(${id}, ${at()})`);
    } catch (e) {
      if (raised(e)) throw e; // 資料庫說了不收
      return look('不知道收了沒有', e); // 舊的連線已經關了
    }
    // 場次已經收回並提交。之後出什麼錯都停在處理中，由排程接著做
    let result = 'refunding';
    // tried_at 是空的：綠界要求暫停，這次不送
    if (o!.tried_at) {
      const work = limit(Date.now() + BEHIND_MS, withPay(config, (w) => settleRefund(w, o!, true))).catch((e: unknown) => { note('refund', o!.trade_no, e); return 'refunding'; });
      env.waitUntil?.(work); // 綠界太慢就先回處理中，這裡繼續做
      result = await limit(by - ECPAY_MS, work).catch(() => 'refunding');
    }
    return isProblem(result) ? show(409, result) : back();
  }

  async function notify(request: Request): Promise<Response> {
    if (!c) return plain('0|Error');
    try {
      const body = await read(request, 20_000);
      await withPay(c, (w) => takeNotice(w, body));
      return plain('1|OK');
    } catch (e) {
      // 外面送來的編號還沒核對過，不能照抄
      note('notify', '沒有這張訂單，或資料對不上', e);
      return plain('0|Error');
    }
  }

  async function route(request: Request, by: number): Promise<Response> {
    const url = new URL(request.url), path = `${request.method} ${url.pathname}`;
    if (path === 'GET /v1/pay' || path === 'POST /v1/pay/link') return api(request, path, by);
    if (path === 'POST /pay/notify') return notify(request);
    if (path !== 'GET /pay' && path !== 'POST /pay/buy' && path !== 'POST /pay/refund') throw new ApiError('not_found');
    const f = request.method === 'POST' ? Object.fromEntries(new URLSearchParams(await limit(by, read(request, 10_000)))) : {};
    const lang = langOf(f.lang ?? url.searchParams.get('lang')), ticket = url.searchParams.get('ticket');
    const session = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(request.headers.get('cookie') ?? '')?.[1] ?? '';
    try { return path === 'GET /pay' && ticket !== null ? await enter(request, ticket, lang, by) : await page(path, session, lang, f, by); } catch (e) {
      note('page', path, e);
      // 按退款時走到這裡，都還沒讀到訂單現在怎樣
      return path === 'POST /pay/refund' ? unsurePage(lang, c) : downPage(lang, c, path === 'POST /pay/buy');
    }
  }

  return {
    async handle(request, by = deadline()) {
      try { return await route(request, by); } catch (e) {
        const known = raised(e) === 'signed_out' ? new ApiError('signed_out') : e instanceof ApiError ? e : new ApiError('unavailable');
        if (known !== e) note('api', new URL(request.url).pathname, e);
        return json({ error: { code: known.code, message: known.message } } satisfies ErrorBody, known.status);
      }
    },
    async sweep() {
      try {
        if (c) {
          const { done, stuck } = await withPay(c, sweepAll);
          return { done: done && !badSales, stuck };
        }
        // 金鑰拿掉了，但還有沒做完的：不能說做完
        const [r] = wrong ? [] : await withApp(Infinity, (as) => as('')((q) => q`select ow.pay_unfinished() as yes`));
        return { done: !badSales && r?.yes === false, stuck: [] };
      } catch (e) {
        note('sweep', '沒有跑完', e);
        return { done: false, stuck: [] };
      }
    },
  };
}
