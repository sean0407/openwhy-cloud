// 營運指令：查帳號與訂單、代為退款、停用帳號、AI 費用、停止開關。約定見 CONTRACT.md「營運工具」。
// 只在營運人員自己的電腦執行，src/ 不能引用。每個動作三個交易：先留紀錄、做、記結果。
import postgres from 'postgres';

export type Row = Record<string, any>;
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;
export type Db = { tx<T>(run: (q: Query) => Promise<T>): Promise<T>; end(): Promise<void> };

/** 理由的代碼與句子、每個動作能用哪些：和資料庫的 ow.ops_reason_text、ow.ops_reasons 一樣（test/ops/setup.test.ts 比對）。擋不擋由資料庫說 */
export const REASON: Record<string, string> = {
  customer_request: '客戶要求', duplicate: '重複付款', our_error: '我們弄錯了', abuse: '濫用', security: '資安問題', maintenance: '維護', cost: 'AI 費用異常', legal: '法律要求', resolved: '問題已經處理好',
  investigate: '查問題', ecpay_checked: '已經在綠界後台核對過', barcode_invalid: '手機條碼不能用', restored: '還原後照紀錄補記', other: '其他',
};
const LOOK = ['customer_request', 'investigate', 'security', 'legal', 'other'], ON = ['resolved', 'maintenance', 'our_error', 'restored', 'other'];
const HAND = ['ecpay_checked', 'customer_request', 'duplicate', 'our_error', 'restored', 'legal', 'other'];
export const REASONS: Record<string, string[]> = {
  'account.reveal': LOOK, 'orders.reveal': LOOK, refund: ['customer_request', 'duplicate', 'our_error', 'legal', 'other'],
  'account.stop': ['customer_request', 'abuse', 'security', 'legal', 'other'], 'account.start': ['customer_request', 'our_error', 'resolved', 'legal', 'other'],
  'ai.stop': ['maintenance', 'cost', 'abuse', 'security', 'legal', 'other'], 'signup.stop': ['maintenance', 'abuse', 'security', 'legal', 'other'], 'ai.start': ON, 'signup.start': ON,
  'invoice-ecpay': ['barcode_invalid', 'ecpay_checked', 'customer_request', 'our_error', 'other'], 'close-refund': HAND, 'set-auth': HAND, 'invoice-hand': HAND,
};
const codes = (list: string[]) => list.map((x) => `${x}（${REASON[x]}）`).join('、');

const HELP = `用法：node scripts/ops.ts <指令>
查詢（個資預設遮住，加 --reveal --reason <代碼> 看完整的）
  account <帳號編號｜訂單編號｜Email>　　orders <同上>
查詢
  ai-cost <從> <到>（YYYY-MM-DD，最多 92 天）　　status　　stuck　　log [筆數，最多 500]
會改資料的，都要 --reason <代碼>；先看會改什麼，確定後同一行加 --yes。預覽會說是哪個網站、哪個資料庫
  refund <訂單編號>
  account-stop｜account-start <帳號編號｜訂單編號>
  ai stop｜start　　signup stop｜start
處理 stuck 列出的，先到綠界後台確認；也要 --reason 與 --yes
  close-refund <訂單編號> refunded｜not-refunded
  set-auth <訂單編號> <授權單號>
  invoice-ecpay <訂單編號>
  invoice-hand <訂單編號> issued <發票號碼> <開立時間，例如 2027-03-03T14:05，台灣時間>
  invoice-hand <訂單編號> void｜allowance
理由只能用代碼；每個指令能用的不一樣，用錯時會列出來
  ${codes(Object.keys(REASON))}
要追查時加 --ticket <內部單號>：英數字與連字號，最長 32 字，數字合計 1 到 7 個。理由與單號會永久留在紀錄。`;

const MESSAGES: Record<string, string> = {
  reason_code: '理由要用這個指令的代碼，不能寫文字。', bad_ticket: '內部單號的格式不對：英數字與連字號，1 到 32 字，數字合計 1 到 7 個。', bad_range: '日期範圍不對，一次最多 92 天。',
  not_found: '找不到這個帳號或訂單。', account_gone: '這個帳號已經刪除，場次已經作廢，不能從這裡退款或結成沒退。',
  refund_state: '這張訂單現在的狀態不能這樣做。', refund_late: '已經超過付款後 7 天。', refund_used: '這一場已經用掉了。', refund_open: '有場次還在進行，或剛結束不到 10 分鐘，之後再試。',
  refund_busy: '5 分鐘內剛送出過，等有結果再處理。', auth_state: '這張訂單的授權單號不能改。', auth_taken: '這個授權單號已經在別張訂單上。',
  invoice_busy: '5 分鐘內剛送出過發票，等有結果再處理。', invoice_state: '這張發票現在的狀態不能這樣做。', pay_mismatch: '內容和訂單對不上。', ops_run: '這一次的紀錄不能用了，請重新執行。',
  wrong_site: '設定配錯了，這個網站用的不是這個資料庫。資料庫沒有改。', site_unchecked: '確認不到網站用的是不是這個資料庫：密鑰不對、網站是舊版，或網站現在不能用。資料庫沒有改，好了再執行同一行。',
  flush_failed: '網站沒有確認扣場都寫好了，所以什麼都沒改。稍後再執行同一行。', unavailable: '資料庫連不上或出錯。',
};
const STATUS: Record<string, string> = { pending: '待付款', paid: '已付款', failed: '付款失敗', expired: '已逾時', refunding: '退款處理中', refunded: '已退款' };
const LABEL: Record<string, string> = {
  account: '帳號', email: 'Email', created_at: '建立', disabled_at: '停用', interviews_left: '剩餘場次', ai_micros: '今天的 AI 費用', trade_no: '訂單', amount: '金額', status: '狀態', paid_at: '付款', refund_at: '開始退款', refunded_at: '退款完成',
  invoice: '發票', invoice_number: '發票號碼', refund_block: '現在不能退，因為', closings: '處理紀錄', kind: '種類', since: '從', at: '時間', who: '誰', action: '動作', target: '對象', reason: '理由', ticket: '內部單號', code: '結果',
};
const when = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'medium' }).format(d);
const dollars = (micros: unknown) => `US$${(Number(micros) / 1e6).toFixed(6)}`;
function cell(k: string, v: unknown): string {
  if (v instanceof Date) return when(v);
  if (k === 'ai_micros') return dollars(v);
  if (k === 'status') return STATUS[v as string] ?? String(v);
  if (k === 'refund_block') return MESSAGES[v as string] ?? String(v);
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}
const show = (r: Row) => Object.entries(r).filter(([, v]) => v !== null).map(([k, v]) => `${LABEL[k] ?? k}：${cell(k, v)}`).join('｜').replaceAll('\n', ' ');
const switched = (stopped: unknown) => (stopped ? '停止' : '開著');

/** 真的有這一天才算 */
const day = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
/** 開立時間；沒寫時區就是台灣時間。寫錯是 null */
function moment(s: string): Date | null {
  const [, date, clock, zone] = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:\d{2})?$/.exec(s) ?? [];
  const at = new Date(`${date}T${clock}${zone ?? '+08:00'}`);
  return date && day(date) && !Number.isNaN(at.getTime()) ? at : null;
}
const ORDER = /^OW[0-9A-F]{18}$/, ACCOUNT = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

type Plan = { action: string; target: string | null } & (
  /** 只查：回傳要印的 */
  | { look: (q: Query, run: string) => Promise<string[]>; change?: undefined }
  /** 會改資料的。look 說現在的樣子（找不到就沒有，原因由 change 說），to 是會改成什麼；change 只碰資料庫，沒有 reload 也沒有 late 的要在同一個交易記好 done */
  | {
    look: (q: Query, run: string) => Promise<string[]>; to: string; change: (q: Query, run: string, reason: string | null) => Promise<Row | undefined>;
    /** 先請網站把這張訂單的帳號的扣場寫好 */
    flush?: true;
    /** 改好之後要網站重讀的路徑；網站說好了才算做完 */
    reload?: (changed: Row | undefined) => string;
    /** 只碰資料庫，不必確認網站 */
    offline?: true;
    /** 有這個的是緊急停止：確認不到網站也照做。內容是設定沒配錯的話，最晚什麼時候生效 */
    late?: string;
    done?: string;
  });

/** 看不懂就是 null */
function plan([what, ...a]: string[], reveal: boolean): Plan | null {
  const [x = '', y = '', z = '', v = ''] = a, n = a.length, full = reveal ? '.reveal' : '';
  const account = async (q: Query, run: string) => (await q('select * from ow.ops_account($1, $2)', [run, x])).map(show);
  const orders = async (q: Query, run: string) => (await q('select * from ow.ops_orders($1, $2)', [run, x])).map(show);
  /** 在同一個交易記 done；記不到就整個取消 */
  const seal = async (q: Query, run: string) => { if ((await q("select ow.ops_end($1, 'done') as ok", [run]))[0]!.ok !== true) throw new Error('already ended'); return undefined; };
  const hand = (to: string, call: string, params: unknown[]): Plan => ({
    action: what!, target: x, look: orders, to, offline: true, change: async (q, run, reason) => { await q(`select ow.${call}`, [x, ...params, reason]); return seal(q, run); },
  });
  switch (what) {
    case 'account': return n !== 1 ? null : { action: what + full, target: x, look: account };
    case 'orders': return n !== 1 ? null : { action: what + full, target: x, look: orders };
    case 'ai-cost': return n !== 2 || !day(x) || !day(y) || !(Date.parse(y) >= Date.parse(x)) || Date.parse(y) - Date.parse(x) >= 92 * 86_400_000 ? null : {
      action: what, target: `${x}..${y}`,
      look: async (q, run) => (await q("select to_char(day, 'YYYY-MM-DD') as day, account, micros from ow.ops_ai_cost($1, $2, $3)", [run, x, y])).map((r) => `${r.day ?? `帳號：${r.account}`}｜${dollars(r.micros)}`),
    };
    case 'status': return n ? null : {
      action: what, target: null,
      look: async (q, run) => (await q('select * from ow.ops_status($1)', [run])).map((r) => `${r.name}：${switched(r.stopped)}${r.changed_at ? `（${when(r.changed_at)}，${r.changed_by}）` : ''}`),
    };
    case 'stuck': return n ? null : { action: what, target: null, look: async (q) => (await q('select kind, trade_no, since from ow.pay_stuck(now())')).map(show) };
    case 'log': return n > 1 || (n === 1 && !(/^\d{1,3}$/.test(x) && Number(x) >= 1 && Number(x) <= 500)) ? null : {
      action: what, target: null, look: async (q, run) => (await q('select * from ow.ops_history($1, $2)', [run, n ? Number(x) : 50])).map((r) => show({ ...r, code: r.code ?? '沒有結果，要去查' })),
    };
    case 'refund': return n !== 1 || !ORDER.test(x) ? null : {
      action: what, target: x, look: orders, to: '退款處理中：收回場次，再由排程送到綠界退款。真的做的時候會先請網站補寫扣場，那時才用掉的就不能退', flush: true,
      done: '場次已收回，由排程送到綠界。錢還沒有退，之後用 orders 查結果。', change: async (q, run) => { await q('select ow.ops_refund($1, $2)', [run, x]); return undefined; },
    };
    case 'account-stop': case 'account-start': {
      const active = what === 'account-start';
      return n !== 1 || !(ORDER.test(x) || ACCOUNT.test(x)) ? null : {
        action: active ? 'account.start' : 'account.stop', target: x, look: account, to: active ? '恢復；本人要重新登入' : '停用：馬上不能用，資料不刪',
        change: async (q, run) => (await q('select ow.ops_set_account($1, $2, $3) as id', [run, x, active]))[0], reload: (r) => `/v1/admin/accounts/${r!.id}/reload`,
        ...(!active && { late: '登入、換新、開新的場、付款馬上擋下；已經登入、場次開著的最晚 15 分鐘' }),
      };
    }
    case 'ai': case 'signup': {
      const stop = x === 'stop';
      return n !== 1 || (!stop && x !== 'start') ? null : {
        action: `${what}.${x}`, target: what, to: switched(stop), done: `${what}：${switched(stop)}`,
        look: async (q, run) => (await q('select * from ow.ops_status($1)', [run])).filter((r) => r.name === what).map((r) => `${what} 現在：${switched(r.stopped)}`),
        change: async (q, run) => { await q('select ow.ops_switch($1, $2, $3)', [run, what, stop]); return what === 'signup' && !stop ? seal(q, run) : undefined; },
        ...(what === 'ai' && { reload: () => '/v1/admin/site/reload' }),
        ...(stop && { late: what === 'ai' ? '網站連得到資料庫的話，約 10 分鐘後自己會重讀，那時停止；連不到就不會停' : '新的註冊馬上擋下' }),
      };
    }
    case 'close-refund': return n !== 2 || !ORDER.test(x) || (y !== 'refunded' && y !== 'not-refunded') ? null
      : hand(y === 'refunded' ? '已退款（你已經在綠界後台確認錢退了）' : '已付款，場次加回來（你已經在綠界後台確認錢沒有退）', 'pay_close_refund($1, $2, $3, now())', [y === 'refunded']);
    case 'set-auth': return n !== 2 || !ORDER.test(x) || !/^\d{1,12}$/.test(y) ? null : hand(`授權單號 ${y}`, 'pay_set_auth($1, $2, $3, now())', [y]);
    case 'invoice-ecpay': return n !== 1 || !ORDER.test(x) ? null : hand('發票改存綠界載具，由排程開立', 'pay_invoice_ecpay($1, $2, now())', []);
    case 'invoice-hand': {
      const at = moment(v), issued = y === 'issued';
      if (!ORDER.test(x) || !(issued ? n === 4 && /^[A-Z]{2}\d{8}$/.test(z) && at : n === 2 && (y === 'void' || y === 'allowance'))) return null;
      return hand(issued ? `發票已開立，號碼 ${z}，${when(at!)}` : y === 'void' ? '發票已作廢' : '發票已開折讓', 'pay_invoice_by_hand($1, $2, $3, $4, $5, now())', issued ? [y, z, at] : [y, null, null]);
    }
  }
  return null;
}

/** 打錯是 null：認不得、重複或少了值的參數，都不猜意思 */
function read(args: string[]): { p: Plan; yes: boolean; reason: string | null; ticket: string | null } | null {
  const rest: string[] = [], given = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) { rest.push(a); continue; }
    if (!['--yes', '--reveal', '--reason', '--ticket'].includes(a) || given.has(a)) return null;
    const value = a === '--reason' || a === '--ticket' ? args[++i] : '';
    if (value === undefined || value.startsWith('--')) return null;
    given.set(a, value);
  }
  const yes = given.has('--yes'), reveal = given.has('--reveal'), p = rest.some((s) => !s.trim()) ? null : plan(rest, reveal);
  if (!p || (yes && !p.change) || (reveal && !p.action.endsWith('.reveal'))) return null;
  return { p, yes, reason: given.get('--reason') ?? null, ticket: given.get('--ticket') ?? null };
}

/** 只認得資料庫丟的固定代碼；其他錯誤的內容一律不印 */
const codeIn = (e: unknown) => { const { code, message } = (e ?? {}) as { code?: unknown; message?: string }; return code === 'P0001' && Object.hasOwn(MESSAGES, message ?? '') ? message! : null; };
const UNDO = new Error('undo');

export async function ops(args: string[], { on, admin, say: print, where }: { on: Db; admin: (path: string) => Promise<number>; say: (line: string) => void; where: { site: string; database: string } }): Promise<number> {
  // Email 是別人填的：控制字元會改到終端機的畫面，換成空白
  const say = (line: string) => print(line.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' '));
  const asked = read(args);
  if (!asked) { say(HELP); return 2; }
  const { p, yes, reason, ticket } = asked;
  const places = () => say(`網站：${where.site}｜資料庫：${where.database}`);
  const urgent = () => { if (p.action === 'ai.stop') say('急著停 AI 的話，到 Anthropic 後台停用金鑰。'); };
  const refuse = (code: string) => {
    say(`沒有做：${MESSAGES[code]}`);
    if (code === 'reason_code') say(`這個指令用 --reason 加下面其中一個：${codes(REASONS[p.action] ?? LOOK)}`);
    if (code === 'wrong_site' || code === 'site_unchecked') places();
    if (code === 'unavailable' || code === 'wrong_site') urgent();
    return 1;
  };
  let run: string;
  try {
    const [b] = await on.tx((q) => q('select run, code from ow.ops_begin($1, $2, $3, $4)', [p.action, p.target, reason, ticket]));
    if (b!.code) return refuse(b!.code);
    run = b!.run;
  } catch (e) { return refuse(codeIn(e) ?? 'unavailable'); }
  /** 記結果；false 是已經有結果了 */
  const end = (code: string) => on.tx(async (q) => (await q('select ow.ops_end($1, $2) as ok', [run, code]))[0]!.ok as boolean);
  /** 確定什麼都沒改。結果記不到也沒關係，開頭那一列還在 */
  const stop = async (code: string) => { await end(code).catch(() => {}); return refuse(code); };
  /** 網站回幾號；叫不到是 0 */
  const site = async (path: string) => { try { return await admin(path); } catch { return 0; } };

  if (!p.change || !yes) {
    try {
      const lines = await on.tx((q) => p.look(q, run));
      let block: string | null = null;
      // 真的做一次再全部取消，才知道做不做得到
      if (p.change) await on.tx(async (q) => { await p.change(q, run, reason); throw UNDO; }).catch((e: unknown) => { if (e !== UNDO && !(block = codeIn(e))) throw e; });
      // 先記到結果才印：看過什麼一定查得到
      await end(block ?? (p.change ? 'preview' : 'done'));
      if (p.change) places();
      for (const l of lines.length || block ? lines : ['沒有資料。']) say(l);
      if (block) return refuse(block);
      if (p.change) { say(`會改成：${p.to}`); say('還沒有做。確定的話，同一行加上 --yes 再執行一次。'); }
      return 0;
    } catch (e) { return stop(codeIn(e) ?? 'unavailable'); }
  }

  // 配錯環境時，網站的 flush、reload 照樣說好，其實什麼都沒發生：先問它的資料庫裡有沒有剛剛那一筆
  const check = `/v1/admin/runs/${run}/check`, first = p.offline ? 204 : await site(check), sure = first === 204;
  if (first === 409) return stop('wrong_site');
  if (!sure && !p.late) return stop('site_unchecked');

  if (p.flush) {
    try {
      const [order] = await on.tx((q) => q('select account from ow.ops_orders($1, $2)', [run, p.target]));
      // 沒有這張訂單或帳號已經刪除：沒有扣場要補，原因由下一步說
      if (order?.account && await site(`/v1/admin/accounts/${order.account}/flush`) !== 204) return stop('flush_failed');
    } catch (e) { return stop(codeIn(e) ?? 'unavailable'); }
  }
  const finished = (line: string) => {
    say(line);
    if (p.done) say(p.done);
    return 0;
  };
  let changed: Row | undefined;
  try { changed = await on.tx((q) => p.change(q, run, reason)); } catch (e) {
    const code = codeIn(e);
    if (code) return stop(code);
    // 斷線或資料庫出錯，可能已經提交了。這幾個還沒有記結果，問不出來，但重做不會多改
    if (p.reload || p.late) {
      await end('unavailable').catch(() => {});
      say('不確定有沒有改好：和資料庫的連線出錯。請再執行同一行，重做不會多改。');
      urgent();
      return 1;
    }
    try { if (!(await end('unavailable'))) return finished('這個指令做完了。中間斷線過，已經向資料庫確認。'); } catch {
      say('不確定有沒有做完：連線中斷，也問不到結果。先不要重做，用 log 看這一次的結果，再用 orders 或 status 看現在的狀態。');
      return 1;
    }
    return refuse('unavailable');
  }
  if (!p.reload && !p.late) return finished('這個指令做完了。');
  const heard = !p.reload || await site(p.reload(changed)) === 204;
  if (!sure) {
    // 配錯的網站也會說重讀好了，所以再確認一次才算
    const again = heard ? await site(check) : 0;
    if (again !== 204) {
      await end(again === 409 ? 'wrong_site' : 'site_unchecked').catch(() => {});
      if (again === 409) {
        say(`設定配錯了：資料庫 ${where.database} 已經改了，但網站 ${where.site} 用的是另一個資料庫，沒有停止。`);
        say('先把設定改成要停的那個環境，再執行同一行。改到不該停的資料庫，就用它自己環境的設定執行對應的 start。');
      } else {
        say(`資料庫 ${where.database} 已經改好，但網站沒有確認（${where.site}）。`);
        say(`設定沒有配錯的話：${p.late}。請再執行同一行，直到網站確認；重做不會多改。`);
      }
      urgent();
      return 1;
    }
  } else if (!heard) {
    await end('reload_failed').catch(() => {});
    say('資料庫改好了，但網站沒有確認，所以還沒生效，請再執行同一行。');
    urgent();
    return 1;
  }
  try { await end('done'); } catch {
    say('已經生效，但結果沒有記到。請再執行同一行補記，重做不會多改。');
    return 1;
  }
  return finished(p.reload ? '這個指令做完了，網站已經確認。' : '這個指令做完了。');
}

// ── 連線 ──
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
/** 只收剛好屬於 ow_ops 的登入：NOINHERIT、沒有別的身分、沒有特權，自己也沒有東西或另外給的權限 */
const FIT = `select not (r.rolsuper or r.rolinherit or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls
    or pg_has_role(r.oid, 'ow_ops', 'usage') or pg_has_role(r.oid, 'ow_ops', 'member with admin option')
    or exists (select 1 from pg_roles x where x.oid <> r.oid and pg_has_role(r.oid, x.oid, 'member') <> (x.rolname = 'ow_ops'))
    or exists (select 1 from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and d.deptype in ('a', 'o') and d.classid <> 'pg_database'::regclass)) as fit
  from pg_roles r where r.rolname = session_user`;
/** 每個交易都先切成 ow_ops。不是這台電腦的一定加密，而且驗證憑證與主機名稱；網址裡寫什麼都一樣 */
export async function openDb(url: string): Promise<Db> {
  const u = new URL(url);
  if (!u.hostname || !u.username || u.pathname.length < 2 || ['host', 'dbname'].some((k) => u.searchParams.has(k))) throw new Error('bad url'); // 這兩個參數會蓋過網址上的主機與資料庫，和印出來的不同；沒寫的會改用別的環境變數
  const sql = postgres(url, {
    max: 1, prepare: false, fetch_types: false, connect_timeout: 10, query_timeout: 30, onnotice: () => {},
    ...(!LOCAL.test(u.hostname) && { ssl: { rejectUnauthorized: true } }),
  });
  const end = () => sql.end({ timeout: 5 });
  try {
    if ((await sql.unsafe(FIT))[0]?.fit !== true) throw new Error('not an operator');
  } catch (e) { await end(); throw e; }
  return {
    end,
    tx: (run) => sql.begin('isolation level read committed', async (t) => {
      await t.unsafe("set local role ow_ops; set local lock_timeout = '5s'; set local statement_timeout = '15s'");
      return run(async (text, params) => [...await t.unsafe(text, (params ?? []) as any[])]);
    }) as Promise<any>,
  };
}

if (import.meta.main) {
  const env = (name: string) => process.env[name]?.trim() ?? '';
  /** 只拿主機與名稱來印；寫錯的在連線之前就會擋下 */
  const place = (name: string) => (URL.canParse(env(name)) ? new URL(env(name)) : null);
  let opening: Promise<Db> | undefined;
  /** 用到才連線：打錯的指令不碰資料庫，設定不齊也不連 */
  const open = () => opening ??= (async () => {
    const missing = ['OPS_DATABASE_URL', 'OPS_SITE_URL', 'OPS_ADMIN_KEY'].filter((name) => !env(name));
    if (missing.length) { console.error(`沒有設定 ${missing.join('、')}，所以沒有連線。不會改用別的變數。`); throw new Error('settings'); }
    const site = URL.canParse(env('OPS_SITE_URL')) ? new URL(env('OPS_SITE_URL')) : null;
    if (!site || !(site.protocol === 'https:' || (site.protocol === 'http:' && LOCAL.test(site.hostname)))) { console.error('OPS_SITE_URL 要是 https 的網址，所以沒有連線。'); throw new Error('settings'); }
    try { return await openDb(env('OPS_DATABASE_URL')); } catch (e) { console.error('OPS_DATABASE_URL 連不上、憑證不對，或這個登入不是只屬於 ow_ops。'); throw e; }
  })();
  process.exitCode = await ops(process.argv.slice(2), {
    say: (l) => console.log(l), where: { site: place('OPS_SITE_URL')?.host ?? '', database: `${place('OPS_DATABASE_URL')?.host}${place('OPS_DATABASE_URL')?.pathname}` },
    on: { tx: async (run) => (await open()).tx(run), end: async () => {} },
    async admin(path) {
      const r = await fetch(new URL(env('OPS_SITE_URL')).origin + path, { method: 'POST', headers: { authorization: `Bearer ${env('OPS_ADMIN_KEY')}` }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      r.body?.cancel().catch(() => {});
      return r.status;
    },
  });
  await opening?.then((d) => d.end()).catch(() => {});
}
