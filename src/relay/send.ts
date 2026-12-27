// 一題：額度檢查 → 送往 AI → 逐段轉回 App → 記費用。不寫任何紀錄，也不把原始錯誤往外傳：裡面可能有金鑰或內容。
import { ApiError, SEND_MS, STREAM_ERROR, type Checked, type Grant, type Quota } from '../contract.ts';
import type { Measured } from './check.ts';
import { isText, makeMeter, parseEvent } from './meter.ts';

/** 金鑰只會送去這裡 */
const AI_URL = 'https://api.anthropic.com/v1/messages';
const AI_VERSION = '2023-06-01';

export type RelayOptions = {
  now: () => number;
  quota: Quota;
  fetch: (request: Request) => Promise<Response>;
  apiKey: string;
  /** 接線要傳 (p) => ctx.waitUntil(p)，每個請求各自一個；直接傳 ctx.waitUntil 會因為沒綁定 this 而丟錯。
   * 沒給或丟錯時照樣結帳，但 App 一斷線，平台可能先收掉 */
  waitUntil?: (work: Promise<unknown>) => void;
};

export async function sendTo({ quota, fetch, apiKey, waitUntil }: RelayOptions, g: Grant, body: Checked, measured: Measured, signal: AbortSignal): Promise<Response> {
  if (signal.aborted) throw new ApiError('ai_failed');
  const call = crypto.randomUUID(), meter = makeMeter(body.model, body.max_tokens, measured);

  const jobs: Promise<void>[] = [];
  /** 立刻開始做。失敗由 quota 自己補做，這裡不讓錯誤流到平台的紀錄 */
  const job = (work: () => Promise<void>) => { jobs.push((async () => { try { await work(); } catch { /* 見上 */ } })()); };
  /** 請平台等到這一題的扣場與結帳都做完；App 斷線後才登記可能來不及 */
  let release!: (work: Promise<unknown>) => void;
  const settled = new Promise<unknown>((ok) => { release = ok; });
  const hold = () => { try { waitUntil?.(settled); } catch { /* 等不了也要照樣結帳 */ } };

  const stop = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, timer: ReturnType<typeof setTimeout> | undefined, texted = false, ended = false;
  /** 說完、出錯、斷線、逾時都走這裡，只算一次。free＝確定沒有花到錢 */
  const end = (free = false) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', leave);
    job(() => quota.settle(g, call, free ? null : meter.usage(), texted));
    release(Promise.all(jobs));
    stop.abort();
    reader?.cancel().catch(() => {});
  };
  const leave = () => end();

  try {
    try { await quota.allow(g, call, meter.most()); } finally { hold(); }
    if (signal.aborted) throw new ApiError('ai_failed');
  } catch (e) {
    end(true); // 還沒送出
    throw e instanceof ApiError ? e : new ApiError('unavailable');
  }

  signal.addEventListener('abort', leave, { once: true });
  timer = setTimeout(leave, SEND_MS);
  timer.unref?.();

  let answer: Response | undefined;
  try {
    answer = await fetch(new Request(AI_URL, {
      method: 'POST',
      redirect: 'manual', // 跟著轉址走會把金鑰帶去別的網站
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': AI_VERSION },
      body: measured.sent,
      signal: stop.signal,
    }));
  } catch { /* 不知道有沒有送到，照估算記 */ }
  if (ended || !answer?.ok || !answer.body) {
    end(answer !== undefined && answer.status >= 400);
    answer?.body?.cancel().catch(() => {});
    throw new ApiError('ai_failed');
  }

  const ai = reader = answer.body.getReader(), decoder = new TextDecoder('utf-8', { ignoreBOM: true }), encoder = new TextEncoder();
  let rest = '', left = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const close = () => {
        if (left) return;
        if (!meter.complete()) controller.enqueue(encoder.encode(STREAM_ERROR));
        end();
        controller.close();
      };
      for (let passed = false; !passed;) {
        const chunk = await ai.read().catch(() => undefined);
        if (ended || !chunk || chunk.done) return close(); // 已經結帳的，後來的文字不可以再送
        rest += decoder.decode(chunk.value, { stream: true });
        // 收齊整個事件才轉送，AI 自己的 error 事件才不會漏出半段
        for (let gap; (gap = /\r?\n\r?\n/.exec(rest)); passed = true) {
          const cut = gap.index + gap[0].length, event = rest.slice(0, cut), data = parseEvent(event);
          rest = rest.slice(cut);
          if (data.type === 'error') return close();
          meter.see(data);
          if (!texted && isText(data)) {
            texted = true;
            job(() => quota.firstText(g));
          }
          controller.enqueue(encoder.encode(event));
        }
      }
    },
    cancel() { left = true; end(); },
  }, { highWaterMark: 0 }); // 不預先讀：App 沒來拿的文字不算送出

  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } });
}
