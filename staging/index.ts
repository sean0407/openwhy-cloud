// 測試環境專用的進入點：後端照舊（src/index.ts 原封不動），只把送往 AI 的要求換成假的回答，所以不需要真的 AI 金鑰、不花錢。
// 正式環境不會有這個檔案：wrangler.jsonc 的 main 是 src/index.ts，它不引入這裡（test/staging/ 守著）。
// 就算拿這個檔案部署到正式環境，ENVIRONMENT 不對，全部回 503，一句假回答都不給。用法見 STAGING.md。
import entry, { Accounts, Signins, Site as RealSite } from '../src/index.ts';
import { randomUUID } from 'node:crypto';
import { bearer, deadline, hash, same, secret, signins } from '../src/auth/common.ts';
import { ApiError, ERRORS } from '../src/contract.ts';

export { Accounts, Signins };

/** 只有這兩種環境。development 只收這台電腦的資料庫，給 scripts/measure-staging.ts --local 用 */
const PLACES = ['staging', 'development'];
const AI_URL = 'https://api.anthropic.com/v1/messages';
/** 假回答的開頭：看到就知道不是真的 AI。進入點只能匯出類別與處理程式，所以不匯出 */
const FAKE = '【測試用的假回答】';
/** 測試用的路徑，要帶 ADMIN_KEY */
const TOOLS = '/__fake';

export type Mark = { at: number; what: 'start' | 'stop' | 'done'; sent: number };
/** 另外用一個叫 fake 的物件記假 AI 送到哪裡、何時停：Worker 的執行個體不只一個，記在記憶體會找不到 */
export class Site extends RealSite {
  async mark(tag: string, what: Mark['what'], sent: number) {
    const key = `f:${tag}`, { storage } = (this as any).ctx, all: Mark[] = await storage.get(key) ?? [];
    await storage.put(key, [...all, { at: Date.now(), what, sent }]);
  }
  async marks(tag: string): Promise<Mark[]> { return await (this as any).ctx.storage.get(`f:${tag}`) ?? []; }
  async forget() {
    const { storage } = (this as any).ctx, keys = [...(await storage.list({ prefix: 'f:', limit: 128 })).keys()];
    if (keys.length) await storage.delete(keys);
    return keys.length;
  }
}
const notes = (env: any) => env.SITE.get(env.SITE.idFromName('fake')) as Site;

/** 題目裡寫 measure:<編號>,first=100,every=50,count=20,burn=0; 就照做：幾毫秒後給第一個字、之後多久一段、共幾段、第幾段之後把 CPU 用完 */
function planOf(body: string) {
  const [, tag, rest = ''] = /measure:([\da-f-]{36})((?:,[a-z]+=\d{1,5})*);/.exec(body) ?? [];
  const n = Object.fromEntries([...rest.matchAll(/([a-z]+)=(\d+)/g)].map(([, k, v]) => [k, Number(v)]));
  return { tag, first: n.first ?? 300, every: n.every ?? 100, count: Math.min(n.count ?? 20, 2000), burn: n.burn ?? 0 };
}
const event = (type: string, data: object = {}) => new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

/** 和真的 AI 一樣，不管對方有沒有在讀，時間到就送下一段；對方放掉才停 */
async function fakeAnswer(request: Request, env: any, ctx: any): Promise<Response> {
  const { tag, first, every, count, burn } = planOf(await request.text());
  let sent = 0, over = false, timer: ReturnType<typeof setTimeout>;
  const note = (what: Mark['what']) => { if (tag) ctx.waitUntil(notes(env).mark(tag, what, sent)); };
  const finish = (what: 'stop' | 'done') => { if (!over) { over = true; clearTimeout(timer); note(what); } };
  request.signal.addEventListener('abort', () => finish('stop'), { once: true });
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      note('start');
      c.enqueue(event('message_start', { message: { model: 'fake', usage: { input_tokens: 100, output_tokens: 1 } } }));
      const next = () => {
        if (over) return;
        c.enqueue(event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: sent ? '字' : FAKE } }));
        if (++sent === burn && env.ENVIRONMENT === 'staging') for (let i = 0; i < 1e10; i++); // 平台會因為超過 CPU 時間整個中斷，結帳來不及做
        if (sent < count) { timer = setTimeout(next, every); return; }
        c.enqueue(event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: sent } }));
        c.enqueue(event('message_stop'));
        finish('done');
        c.close();
      };
      timer = setTimeout(next, first);
    },
    cancel() { finish('stop'); },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/**
 * 代替 Google：給一個剛編出來的虛構人發登入碼，之後照真的 /v1/auth/token 換憑證。
 * 識別碼與信箱都在這裡編，不收外面給的，所以登不進任何既有的帳號。
 */
async function fakeLogin(env: any): Promise<Response> {
  const verifier = secret(), sub = `measure-${randomUUID()}`, from = { challenge: hash(verifier), state: secret(), port: 1024, at: Date.now(), random: secret() };
  return Response.json({ code: await signins(env, deadline(), (s) => s.issue(from, { sub, email: `${sub}@example.com` })), verifier });
}

const refuse = (code: 'unavailable' | 'not_found') => Response.json({ error: { code, message: ERRORS[code].message } }, { status: new ApiError(code).status });
/** 環境不對，或放了真的 AI 金鑰（那就該部署 src/index.ts）：不能用。回傳 null＝可以用 */
function wrong(env: any): string | null {
  if (!PLACES.includes(env.ENVIRONMENT)) return 'the fake AI is only for staging';
  return String(env.ANTHROPIC_API_KEY ?? '').includes('sk-ant') ? 'ANTHROPIC_API_KEY is a real key, deploy src/index.ts instead' : null;
}

export default {
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    const no = wrong(env), { pathname } = new URL(request.url);
    if (no) {
      console.error('[config]', no);
      return refuse('unavailable');
    }
    if (pathname.startsWith(`${TOOLS}/`)) {
      if (!env.ADMIN_KEY || !same(bearer(request), env.ADMIN_KEY)) return refuse('not_found');
      const [, tag] = /^\/__fake\/marks\/([\da-f-]{36})$/.exec(pathname) ?? [];
      if (request.method === 'GET' && tag) return Response.json(await notes(env).marks(tag));
      if (`${request.method} ${pathname}` === `DELETE ${TOOLS}/marks`) return Response.json({ gone: await notes(env).forget() });
      if (`${request.method} ${pathname}` === `POST ${TOOLS}/messages`) return fakeAnswer(request, env, ctx); // 不經過後端，直接問假的 AI
      if (`${request.method} ${pathname}` === `POST ${TOOLS}/login`) return fakeLogin(env).catch(() => refuse('unavailable'));
      return `${request.method} ${pathname}` === `GET ${TOOLS}/` ? Response.json({ fake: true }) : refuse('not_found');
    }
    const ask = (async (...a: Parameters<typeof fetch>) => {
      const r = new Request(...a);
      return r.url === AI_URL ? fakeAnswer(r, env, ctx) : fetch(r);
    }) as typeof fetch;
    return entry.fetch(request, { ...env, deps: { fetch: ask } }, ctx);
  },
  /** 還沒設定付款就不跑：每 10 分鐘叫醒資料庫一次，會吃掉免費額度的九成 */
  async scheduled(event: unknown, env: any): Promise<void> {
    if (!wrong(env) && env.ECPAY_MERCHANT_ID) await entry.scheduled(event, env);
  },
};
